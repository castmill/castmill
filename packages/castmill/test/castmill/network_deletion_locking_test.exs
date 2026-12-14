defmodule Castmill.NetworkDeletionLockingTest do
  @moduledoc """
  Deleting a network takes its locks in the global order (feeds, then
  organizations, then the network), so writers that lock a feed or an
  organization before referencing the network serialize with it instead of
  deadlocking. Runs outside the SQL sandbox so the sessions see each other's
  data and locks; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Networks, Quotas, Repo}
  alias Castmill.Feeds.{Feed, FeedMedia}
  alias Castmill.Networks.Network
  alias Castmill.Widgets.{NetworkAccess, NetworkWidgetOrganization, Widget, WidgetStoredAsset}
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)
    Castmill.PublicStorage.Fake.install()

    network = network_fixture()

    organization =
      organization_fixture(%{
        network: network,
        name: "Network deletion #{System.unique_integer([:positive])}"
      })

    # The network's default plan refers to it; it is not deleted with it.
    Repo.update_all(from(n in Network, where: n.id == ^network.id),
      set: [default_plan_id: nil]
    )

    Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(c in Castmill.StorageCleanups.StorageCleanup,
          where: fragment("?->>'key' LIKE ?", c.data, ^"%#{network.id}%")
        )
      )

      Repo.delete_all(from(a in WidgetStoredAsset, where: a.network_id == ^network.id))

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.network_id == ^network.id)
      )

      Repo.delete_all(from(n in Network, where: n.id == ^network.id))
    end)

    %{network: Repo.get!(Network, network.id), organization: organization}
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")

    cond do
      waiting >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock, got #{waiting}")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end

  test "a designer upload storing an asset during the deletion does not deadlock", %{
    network: network,
    organization: organization
  } do
    test_pid = self()
    key = "widget-assets/#{network.id}/late.png"

    # A designer upload: it takes the storage lock (organization row first),
    # then records its asset, which references the network.
    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          :ok = Quotas.lock_storage(organization.id)
          send(test_pid, :storage_locked)
          receive do: (:finish -> :ok)

          Repo.insert!(%WidgetStoredAsset{
            key: key,
            size: 10,
            organization_id: organization.id,
            network_id: network.id
          })
        end)
      end)

    assert_receive :storage_locked, 5_000

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    # The deletion waits for the upload, which then records its asset.
    await_lock_waiters(1)
    send(upload.pid, :finish)

    assert {:ok, _} = Task.await(upload, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Network, network.id)
    refute Repo.get_by(WidgetStoredAsset, key: key)
  end

  test "a feed media download finishing during the deletion does not deadlock", %{
    network: network,
    organization: organization
  } do
    test_pid = self()

    feed =
      %Feed{}
      |> Feed.create_changeset(organization.id, %{name: "Posts"})
      |> Repo.insert!()

    url = "https://example.com/photo.jpg"

    media =
      Repo.insert!(%FeedMedia{
        feed_id: feed.id,
        organization_id: organization.id,
        original_url: url,
        url_hash: FeedMedia.hash_url(url),
        status: "pending"
      })

    # A download finishing (`Feeds.Media`): it holds the feed's lock, then
    # reserves storage (locking the organization) and records its object.
    download =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Repo.one!(from(f in Feed, where: f.id == ^feed.id, lock: "FOR UPDATE"))
          send(test_pid, :feed_locked)
          receive do: (:finish -> :ok)

          # The result does not matter here (the plan is gone), only its lock.
          _ = Quotas.reserve_storage(organization.id, 10)

          media
          |> Ecto.Changeset.change(storage_key: "feeds/#{feed.id}/late.jpg", status: "ready")
          |> Repo.update!()
        end)
      end)

    assert_receive :feed_locked, 5_000

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    # The deletion waits for the download, which then reserves its storage.
    await_lock_waiters(1)
    send(download.pid, :finish)

    assert {:ok, _} = Task.await(download, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Network, network.id)
    refute Repo.get(Feed, feed.id)
  end

  test "an organization added before the network is locked is locked and deleted too", %{
    network: network,
    organization: organization
  } do
    test_pid = self()

    # A writer holds the organization so the deletion waits after locking
    # the feeds, before it locks the network.
    holder =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, _} = Castmill.Organizations.lock_organization(organization.id)
          send(test_pid, :organization_locked)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :organization_locked, 5_000

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    await_lock_waiters(1)

    added =
      organization_fixture(%{
        network: network,
        name: "Added #{System.unique_integer([:positive])}"
      })

    send(holder.pid, :finish)
    assert {:ok, :ok} = Task.await(holder, 10_000)

    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Network, network.id)
    refute Castmill.Organizations.get_organization(added.id)
  end

  test "a network widget access change during the deletion does not deadlock", %{
    network: network,
    organization: organization
  } do
    test_pid = self()
    widget = widget_fixture(%{is_system: false, network_id: network.id})
    now = DateTime.utc_now() |> DateTime.truncate(:second)

    Repo.insert_all(NetworkWidgetOrganization, [
      %{widget_id: widget.id, organization_id: organization.id, inserted_at: now, updated_at: now}
    ])

    # Another session holding the widget's access row makes the access
    # change wait in the middle of its write, after the locks it takes first.
    holder =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Repo.all(
            from(nwo in NetworkWidgetOrganization,
              where: nwo.widget_id == ^widget.id,
              lock: "FOR UPDATE"
            )
          )

          send(test_pid, :row_locked)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :row_locked, 5_000

    # Selecting the organizations writes rows referencing the network and the
    # organization (the network's deletion cascades to the widget).
    writer =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        NetworkAccess.set_access(network.id, widget.id, "selected")
      end)

    await_lock_waiters(1)

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    await_lock_waiters(2)
    send(holder.pid, :finish)
    assert {:ok, :ok} = Task.await(holder, 10_000)

    assert {:ok, entry} = Task.await(writer, 10_000)
    assert entry.widget.id == widget.id
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Network, network.id)
    refute Repo.get(Widget, widget.id)
  end

  test "an access writer referencing an organization created after its locks does not deadlock",
       %{network: network} do
    test_pid = self()
    widget = widget_fixture(%{is_system: false, network_id: network.id})

    # An access change: it locks the network's organizations and the network,
    # then writes rows referencing the network's organizations.
    writer =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          :ok = NetworkAccess.lock_network(network.id)
          send(test_pid, :network_locked)
          receive do: (:finish -> :ok)

          added =
            Repo.one!(
              from(o in Castmill.Organizations.Organization,
                where: o.network_id == ^network.id,
                order_by: o.id,
                limit: 1
              )
            )

          now = DateTime.utc_now() |> DateTime.truncate(:second)

          Repo.insert_all(NetworkWidgetOrganization, [
            %{widget_id: widget.id, organization_id: added.id, inserted_at: now, updated_at: now}
          ])
        end)
      end)

    assert_receive :network_locked, 5_000

    # Created meanwhile, sorting before the organizations the writer locked,
    # so the deletion locks it before waiting for them.
    suffix = :crypto.strong_rand_bytes(6) |> Base.encode16(case: :lower)

    %Castmill.Organizations.Organization{id: "00000000-0000-4000-8000-" <> suffix}
    |> Castmill.Organizations.Organization.changeset(%{
      name: "Added #{System.unique_integer([:positive])}",
      network_id: network.id
    })
    |> Repo.insert!()

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    await_lock_waiters(1)
    send(writer.pid, :finish)

    assert {:ok, _} = Task.await(writer, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Network, network.id)
    refute Repo.get(Widget, widget.id)
  end

  test "a widget scope transfer during the deletion does not deadlock", %{
    network: network,
    organization: organization
  } do
    test_pid = self()
    widget = widget_fixture(%{is_system: false, organization_id: organization.id})

    # Another session locks the network, so the deletion stops there, holding
    # the organizations' locks, and is first in line for the network.
    holder =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Repo.all(from(n in Network, where: n.id == ^network.id, lock: "FOR UPDATE"))
          send(test_pid, :network_locked)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :network_locked, 5_000

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    await_lock_waiters(1)

    # Moving the organization's widget to the network references the network
    # (after the deletion): it must wait for the deletion before locking the
    # widget, which the deletion locks once it has the network.
    transfer =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Castmill.Widgets.set_widget_scope(widget, %{
          organization_id: nil,
          network_id: network.id
        })
      end)

    await_lock_waiters(2)
    send(holder.pid, :finish)
    assert {:ok, :ok} = Task.await(holder, 10_000)

    assert {:ok, _} = Task.await(deletion, 10_000)
    assert {:error, :not_found} = Task.await(transfer, 10_000)
    refute Repo.get(Network, network.id)
    refute Repo.get(Widget, widget.id)
  end

  test "a package installed during the deletion has its assets cleaned up", %{
    network: network
  } do
    test_pid = self()
    widget = widget_fixture(%{is_system: false, network_id: network.id})
    key = "widget-assets/#{widget.slug}/new.png"

    # An installation of a new version of the widget: it holds the slug's and
    # the widget's locks while it stores and commits the package's assets.
    install =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Castmill.Widgets.Packages.lock_slug(widget.slug)
          Repo.one!(from(w in Widget, where: w.id == ^widget.id, lock: "FOR UPDATE"))
          send(test_pid, :widget_locked)
          receive do: (:finish -> :ok)

          Repo.insert!(%Castmill.Widgets.WidgetPackage{
            widget_id: widget.id,
            version: 1,
            filename: "widget.zip",
            content_type: "application/zip",
            size: 1,
            sha256: "0",
            content: "0",
            asset_keys: [key]
          })
        end)
      end)

    assert_receive :widget_locked, 5_000

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        result = Networks.delete_network(network)
        {result, deleted_keys([])}
      end)

    await_lock_waiters(1)
    send(install.pid, :finish)

    assert {:ok, _} = Task.await(install, 10_000)
    assert {{:ok, _}, deleted} = Task.await(deletion, 10_000)
    refute Repo.get(Widget, widget.id)
    assert key in deleted
  end

  test "a package creating a network widget during the deletion does not deadlock", %{
    network: network
  } do
    test_pid = self()
    slug = "locking-#{network.id}"

    package =
      Path.join(System.tmp_dir!(), "package-#{System.unique_integer([:positive])}.zip")

    {:ok, _} =
      :zip.create(String.to_charlist(package), [
        {~c"widget.json",
         Jason.encode!(%{
           "name" => "Locking #{slug}",
           "slug" => slug,
           "template" => %{"type" => "image", "name" => "logo", "opts" => %{"url" => "x"}},
           "assets" => %{"images" => %{"logo" => %{"path" => "assets/images/logo.png"}}}
         })},
        {~c"assets/images/logo.png", <<137, 80, 78, 71, 13, 10, 26, 10>>}
      ])

    on_exit(fn -> File.rm(package) end)

    # Another session key-share locks the network, so the deletion stops
    # there, holding the organizations' locks.
    holder =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Repo.all(from(n in Network, where: n.id == ^network.id, lock: "FOR KEY SHARE"))
          send(test_pid, :network_locked)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :network_locked, 5_000

    # The installation stops while storing the package's assets, before it
    # inserts the widget (referencing the network) and writes its access.
    store = fn key, _body, _type ->
      send(test_pid, {:storing, self()})
      receive do: (:store -> :ok)
      {:ok, "https://cdn.test/" <> key}
    end

    install =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Castmill.Widgets.Packages.install(
          network.id,
          %Plug.Upload{path: package, filename: "w.zip", content_type: "application/zip"},
          store: store,
          delete: fn _key -> :ok end
        )
      end)

    assert_receive {:storing, installer}, 5_000

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Networks.delete_network(network)
      end)

    await_lock_waiters(1)
    send(installer, :store)

    # Let the installation run until it finishes or waits for a lock before
    # the holder lets the deletion lock the network.
    await_until(fn -> waiting_locks() >= 2 or not Process.alive?(install.pid) end)
    send(holder.pid, :finish)
    assert {:ok, :ok} = Task.await(holder, 10_000)

    assert {:ok, %{created: true, widget: widget}} = Task.await(install, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Network, network.id)
    refute Repo.get(Widget, widget.id)
  end

  defp waiting_locks do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")
    waiting
  end

  defp await_until(condition, attempts \\ 100) do
    cond do
      condition.() -> :ok
      attempts == 0 -> flunk("Timed out waiting")
      true -> Process.sleep(20) && await_until(condition, attempts - 1)
    end
  end

  defp deleted_keys(keys) do
    receive do
      {:feed_media_deleted, key} -> deleted_keys([key | keys])
    after
      0 -> keys
    end
  end
end
