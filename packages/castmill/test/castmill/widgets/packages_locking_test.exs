defmodule Castmill.Widgets.PackagesLockingTest do
  @moduledoc """
  Package installs racing each other. Runs outside the SQL sandbox so the
  sessions see each other's data and locks; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures

  alias Castmill.Repo
  alias Castmill.Networks.Network
  alias Castmill.Widgets.{Packages, Widget}
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)
    Castmill.PublicStorage.Fake.install()

    network = network_fixture()

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(from(w in Widget, where: w.network_id == ^network.id))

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
end
