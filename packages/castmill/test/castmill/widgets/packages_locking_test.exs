defmodule Castmill.Widgets.PackagesLockingTest do
  @moduledoc """
  Package installs racing each other, clones and network deletion. Runs outside the SQL sandbox so the
  sessions see each other's data and locks; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.{Networks, Organizations, Repo}
  alias Castmill.Networks.Network
  alias Castmill.Widgets.{Packages, Widget, WidgetDeferredAsset}
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)
    Castmill.PublicStorage.Fake.install()

    network = network_fixture()

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(c in Castmill.StorageCleanups.StorageCleanup,
          where: fragment("?->>'key' LIKE ?", c.data, ^"%#{network.id}%")
        )
      )

      Repo.delete_all(from(w in Widget, where: w.network_id == ^network.id))

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.network_id == ^network.id)
      )

      # The network's default plan refers to it.
      Repo.update_all(from(n in Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      Repo.delete_all(from(n in Network, where: n.id == ^network.id))
    end)

    %{network: network}
  end

  # A package with an image asset (`body`) and, optionally, a template image
  # using another widget's stored asset by URL.
  defp package(slug, body, url \\ nil) do
    path = Path.join(System.tmp_dir!(), "package-#{System.unique_integer([:positive])}.zip")

    template =
      if url,
        do: %{"type" => "image", "name" => "other", "opts" => %{"url" => url}},
        else: %{"type" => "image", "name" => "logo", "opts" => %{"url" => "x"}}

    {:ok, _} =
      :zip.create(String.to_charlist(path), [
        {~c"widget.json",
         Jason.encode!(%{
           "name" => "Locking #{slug}",
           "slug" => slug,
           "template" => template,
           "assets" => %{"images" => %{"logo" => %{"path" => "assets/images/logo.png"}}}
         })},
        {~c"assets/images/logo.png", body}
      ])

    on_exit(fn -> File.rm(path) end)
    %Plug.Upload{path: path, filename: "w.zip", content_type: "application/zip"}
  end

  defp store(test_pid) do
    fn key, _body, _type ->
      send(test_pid, {:storing, self()})
      receive do: (:store -> :ok)
      {:ok, "https://cdn.test/" <> key}
    end
  end

  defp install_async(network_id, upload, store) do
    Task.async(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      try do
        Packages.install(network_id, upload, store: store, delete: fn _key -> :ok end)
      rescue
        error -> {:raised, error}
      end
    end)
  end

  # Runs `fun` in its own session, returning what it raised instead of crashing.
  defp session(fun) do
    Task.async(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      try do
        fun.()
      rescue
        error -> {:raised, error}
      end
    end)
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    cond do
      waiting_locks() >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end

  defp deadlock?({:raised, %Postgrex.Error{postgres: %{code: :deadlock_detected}}}), do: true
  defp deadlock?(_result), do: false

  defp waiting_locks do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")
    waiting
  end

  # Waits until the installer stores an asset (returning its pid) or waits for a
  # lock (returning nil).
  defp storing_or_waiting(attempts \\ 100) do
    receive do
      {:storing, installer} -> installer
    after
      20 ->
        cond do
          waiting_locks() >= 1 -> nil
          attempts == 0 -> flunk("Timed out waiting")
          true -> storing_or_waiting(attempts - 1)
        end
    end
  end

  test "an install whose tracker a release forgets before it locks tracks it again", %{
    network: network
  } do
    test_pid = self()
    slug = "tracked-#{System.unique_integer([:positive])}"
    body = <<137, 80, 78, 71, 13, 10, 26, 10, "tracked">>
    key = Packages.asset_key(slug, "assets/images/logo.png", body)
    tracked? = fn -> Repo.exists?(from(a in WidgetDeferredAsset, where: a.key == ^key)) end

    # Another session holds the network, so the install waits there after
    # tracking its keys and before taking the slug's asset lock.
    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM networks WHERE id = $1 FOR UPDATE", [
      Ecto.UUID.dump!(network.id)
    ])

    # Whether the stored file has a tracker a later sweep could reclaim it by,
    # were the install to die before committing.
    store = fn key, _body, _type ->
      send(test_pid, {:tracked_when_stored, tracked?.()})
      {:ok, "https://cdn.test/" <> key}
    end

    install = install_async(network.id, package(slug, body), store)

    await_lock_waiters(1)
    assert tracked?.()

    # A release of the slug finds the key unused (nothing stored or uses it yet).
    assert :ok = Packages.release_assets(slug, [], delete: fn _key -> :ok end)
    refute tracked?.()

    Postgrex.query!(holder, "COMMIT", [])

    result = Task.await(install, 10_000)
    Repo.delete_all(from(a in WidgetDeferredAsset, where: a.slug == ^slug))
    assert {:ok, _} = result
    assert_received {:tracked_when_stored, true}
  end

  test "updates referencing each other's assets do not deadlock", %{network: network} do
    test_pid = self()
    png = <<137, 80, 78, 71, 13, 10, 26, 10>>
    stored = fn key, _body, _type -> {:ok, "https://cdn.test/" <> key} end

    url = fn slug ->
      "https://cdn.test/" <> Packages.asset_key(slug, "assets/images/logo.png", png)
    end

    slug_a = "locking-a-#{network.id}"
    slug_b = "locking-b-#{network.id}"

    for slug <- [slug_a, slug_b] do
      assert {:ok, %{created: true}} =
               Packages.install(network.id, package(slug, png), store: stored)
    end

    # New versions, each using the other widget's asset.
    a = install_async(network.id, package(slug_a, png <> "a", url.(slug_b)), store(test_pid))
    assert_receive {:storing, installer_a}, 5_000

    b = install_async(network.id, package(slug_b, png <> "b", url.(slug_a)), store(test_pid))
    storing_b = storing_or_waiting()

    # Unless it deadlocks, B either waits for A's slug lock (slug order,
    # before its own) until A commits, or stores its asset concurrently.
    send(installer_a, :store)

    installer_b =
      storing_b ||
        receive do
          {:storing, installer} -> installer
        after
          5_000 -> flunk("B did not store its asset")
        end

    send(installer_b, :store)

    assert {:ok, %{created: false}} = Task.await(a, 10_000)
    assert {:ok, %{created: false}} = Task.await(b, 10_000)
  end

  test "an install, a clone and a network deletion do not deadlock", %{network: network} do
    png = <<137, 80, 78, 71, 13, 10, 26, 10>>
    stored = fn key, _body, _type -> {:ok, "https://cdn.test/" <> key} end
    slug = "locking-clone-#{network.id}"

    [_a, b] =
      for i <- 1..2 do
        organization_fixture(%{network: network, name: "Locking #{i} #{network.id}"}).id
      end
      |> Enum.sort()

    assert {:ok, %{created: true}} =
             Packages.install(network.id, package(slug, png), store: stored)

    # A clone of the widget from organization B: it locks its organization,
    # then the widget's asset lock (`Authoring.clone/4`).
    test_pid = self()

    clone =
      session(fn ->
        Repo.transaction(fn ->
          {:ok, _network_id} = Organizations.lock_organization(b)
          send(test_pid, :organization_locked)
          receive do: (:lock_assets -> Packages.lock_assets([slug]))
        end)
      end)

    assert_receive :organization_locked, 5_000

    # The deletion locks A, then waits for B.
    deletion = session(fn -> Networks.delete_network(Repo.get!(Network, network.id)) end)
    await_lock_waiters(1)

    # A new version: it waits for A. Holding the widget's asset lock meanwhile
    # would close a cycle once the clone waits for that lock.
    upload = package(slug, png <> "v2")
    install = session(fn -> Packages.install(network.id, upload, store: stored) end)
    await_lock_waiters(2)

    send(clone.pid, :lock_assets)

    results = for task <- [clone, deletion, install], do: Task.await(task, 15_000)
    refute Enum.any?(results, &deadlock?/1), inspect(results)
    assert [{:ok, :ok}, {:ok, _deleted}, _install] = results
    refute Repo.get(Network, network.id)
  end
end
