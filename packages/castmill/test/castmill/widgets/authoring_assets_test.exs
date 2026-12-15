defmodule Castmill.Widgets.AuthoringAssetsTest do
  # Not async: assets use the in-process public storage fake.
  use Castmill.DataCase, async: false

  import Ecto.Query, only: [from: 2]
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.{Networks, Quotas, Repo, Resources}
  alias Castmill.Widgets.{AssetStorage, Authoring, PackageProcessor, Packages, WidgetDraft}

  @png <<0x89, "PNG", 13, 10, 26, 10>>

  # Records which asset locks this connection holds while a file is stored.
  defmodule LockProbe do
    @behaviour Castmill.PublicStorage

    def put(key, body, content_type) do
      send(self(), {:locks_while_storing, Process.get(:probe_locks, []) |> Enum.filter(&held?/1)})
      Castmill.PublicStorage.Fake.put(key, body, content_type)
    end

    def delete(key), do: Castmill.PublicStorage.Fake.delete(key)

    def url(key), do: Castmill.PublicStorage.Fake.url(key)

    def held?(name) do
      %{rows: [[held]]} =
        Repo.query!(
          """
          SELECT count(*) > 0 FROM pg_locks
          WHERE locktype = 'advisory' AND pid = pg_backend_pid()
            AND objid = (hashtext($1)::bigint & 4294967295)::oid
          """,
          [name]
        )

      held
    end
  end

  # A process dying between a write's commit and the storage deletes it runs
  # afterwards: deleting a file raises.
  defmodule CrashOnDelete do
    @behaviour Castmill.PublicStorage

    def put(key, body, content_type), do: Castmill.PublicStorage.Fake.put(key, body, content_type)
    def delete(_key), do: raise("crashed before the release")
    def url(key), do: Castmill.PublicStorage.Fake.url(key)
  end

  setup do
    Castmill.PublicStorage.Fake.install()
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})
    %{network: network, organization: organization, user: user}
  end

  defp create(ctx) do
    {:ok, %{widget: widget}} =
      Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
        "name" => "Promo #{System.unique_integer([:positive])}",
        "starter" => "announcement"
      })

    widget
  end

  defp put(ctx, widget, name, body),
    do:
      Authoring.put_asset(
        ctx.organization.id,
        ctx.user.id,
        widget.id,
        "images",
        name,
        "a.png",
        body
      )

  defp image(bytes), do: @png <> :binary.copy("a", bytes)

  # The advisory locks and table reads `fun` makes, in order (the sandbox keeps
  # transaction locks until the test ends, so pg_locks can't tell calls apart).
  defp record_queries(fun) do
    test = self()
    id = "queries-#{System.unique_integer()}"

    :telemetry.attach(
      id,
      [:castmill, :repo, :query],
      fn _event, _measurements, %{query: query, params: params}, _ ->
        if self() == test do
          case Regex.run(~r/pg_advisory_xact_lock|FROM "(\w+)"/, query) do
            ["pg_advisory_xact_lock"] -> send(test, {:query, {:lock, hd(params)}})
            [_, table] -> send(test, {:query, {:from, table}})
            nil -> :ok
          end
        end
      end,
      nil
    )

    try do
      fun.()
    after
      :telemetry.detach(id)
    end

    collect_queries([])
  end

  # The SQL of the queries `fun` makes.
  defp record_sql(fun) do
    test = self()
    id = "sql-#{System.unique_integer()}"

    :telemetry.attach(
      id,
      [:castmill, :repo, :query],
      fn _, _, %{query: query}, _ -> if self() == test, do: send(test, {:query, query}) end,
      nil
    )

    try do
      fun.()
    after
      :telemetry.detach(id)
    end

    collect_queries([])
  end

  defp collect_queries(acc) do
    receive do
      {:query, query} -> collect_queries([query | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end

  test "another organization's widget is not found, whatever the content", ctx do
    widget = create(ctx)
    other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})

    for body <- ["not an image", image(10)] do
      assert {:error, :not_found} =
               Authoring.put_asset(other.id, ctx.user.id, widget.id, "images", "a", "a.png", body)
    end
  end

  # Pads the widget's draft with a fixture to `bytes` of JSON (as ops count
  # them) through ops, or straight in its row when that is over the budget (a
  # draft from before writes outside ops kept it). Returns the draft.
  defp fill_draft(ctx, widget, bytes) do
    {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)
    fixture = %{"name" => "Pad", "data" => %{"pad" => ""}}
    size = draft |> WidgetDraft.document() |> Jason.encode!() |> byte_size()
    # The comma before the fixture and the fixture itself.
    pad = bytes - size - 1 - byte_size(Jason.encode!(fixture))
    fixture = put_in(fixture, ["data", "pad"], String.duplicate("x", pad))

    if bytes <= 8_000_000 do
      op = %{"op" => "add", "path" => "/fixtures/-", "value" => fixture}

      {:ok, %{draft: draft}} =
        Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, draft.revision, [op])

      draft
    else
      draft |> Ecto.Changeset.change(fixtures: draft.fixtures ++ [fixture]) |> Repo.update!()
    end
  end

  defp draft_bytes(draft), do: draft |> WidgetDraft.document() |> Jason.encode!() |> byte_size()

  test "an upload that would take the draft over the byte budget is refused", ctx do
    widget = create(ctx)
    draft = fill_draft(ctx, widget, 8_000_000 - 100)

    assert {:error, {:invalid_document, "the draft would exceed " <> _}} =
             put(ctx, widget, "logo", image(10))

    {:ok, after_upload} = Authoring.get_draft(ctx.organization.id, widget.id)
    assert after_upload.revision == draft.revision
    assert after_upload.assets == draft.assets
    assert after_upload.asset_keys == draft.asset_keys
    assert Authoring.storage_used(ctx.organization.id) == 0
  end

  test "a description that would take the draft over the byte budget is refused", ctx do
    widget = create(ctx)
    draft = fill_draft(ctx, widget, 8_000_000 - 20)
    description = String.duplicate("d", 200)

    assert {:error, {:invalid_document, "the draft would exceed " <> _}} =
             Authoring.update_details(ctx.organization.id, ctx.user.id, widget.id, %{
               "description" => description
             })

    # The widget row rolls back with the draft.
    refute Repo.get!(Castmill.Widgets.Widget, widget.id).description == description
    {:ok, after_update} = Authoring.get_draft(ctx.organization.id, widget.id)
    assert after_update.revision == draft.revision
    assert draft_bytes(after_update) <= 8_000_000
  end

  test "a draft over the byte budget still takes writes that don't grow it", ctx do
    widget = create(ctx)
    {:ok, _} = put(ctx, widget, "logo", image(10))
    draft = fill_draft(ctx, widget, 8_000_100)

    # The same size of other content: the entry keeps its size, as ops allow.
    assert {:ok, %{draft: replaced}} = put(ctx, widget, "logo", @png <> :binary.copy("b", 10))
    assert replaced.revision > draft.revision
    assert draft_bytes(replaced) == draft_bytes(draft)

    # Growing it is refused.
    assert {:error, {:invalid_document, "the draft would exceed " <> _}} =
             put(ctx, widget, "banner", image(10))
  end

  test "storing a key that is already stored needs no more quota", ctx do
    Quotas.set_organization_quota(ctx.organization.id, :storage, 1)
    widget = create(ctx)
    body = image(600_000)

    assert {:ok, _} = put(ctx, widget, "logo", body)
    # The same file again (e.g. a retried upload) has the same key.
    assert {:ok, _} = put(ctx, widget, "logo", body)
    assert Authoring.storage_used(ctx.organization.id) == byte_size(body)

    assert {:error, :quota_exceeded} = put(ctx, widget, "other", image(600_001))
  end

  test "keys a kept version retains still count after the draft drops them", ctx do
    widget = create(ctx)
    body = image(10)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", body)

    {:ok, _} = Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

    {:ok, _} =
      Authoring.delete_asset(ctx.organization.id, ctx.user.id, widget.id, "images", "logo")

    assert Authoring.storage_used(ctx.organization.id) == byte_size(body)
    assert Authoring.network_storage_used(ctx.network.id) == byte_size(body)
    assert Quotas.get_network_storage_used(ctx.network.id) == byte_size(body)
  end

  test "designer uploads count in the organization's current network", ctx do
    widget = create(ctx)
    body = image(10)
    {:ok, _} = put(ctx, widget, "logo", body)

    other = network_fixture()

    {:ok, _} =
      Castmill.Organizations.update_organization(ctx.organization, %{network_id: other.id})

    assert Authoring.network_storage_used(ctx.network.id) == 0
    assert Authoring.network_storage_used(other.id) == byte_size(body)
    assert Quotas.get_network_storage_used(other.id) == byte_size(body)
  end

  test "designer uploads of a moved organization survive deleting its former network", ctx do
    widget = create(ctx)
    body = image(10)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", body)

    other = network_fixture()

    {:ok, organization} =
      Castmill.Organizations.update_organization(ctx.organization, %{network_id: other.id})

    Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^ctx.network.id),
      set: [default_plan_id: nil]
    )

    Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^ctx.network.id))
    {:ok, _} = Networks.delete_network(ctx.network)

    assert Repo.get(Castmill.Widgets.WidgetStoredAsset, key)
    assert Authoring.storage_used(organization.id) == byte_size(body)
    assert Authoring.network_storage_used(other.id) == byte_size(body)
  end

  test "updating a moved organization from a stale struct keeps its uploads in its network",
       ctx do
    widget = create(ctx)
    body = image(10)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", body)

    other = network_fixture()

    {:ok, _} =
      Castmill.Organizations.update_organization(ctx.organization, %{network_id: other.id})

    # `ctx.organization` still has the former network.
    {:ok, _} = Castmill.Organizations.update_organization(ctx.organization, %{name: "Renamed"})

    assert Repo.get!(Castmill.Widgets.WidgetStoredAsset, key).network_id == other.id
    assert Authoring.network_storage_used(ctx.network.id) == 0
    assert Authoring.network_storage_used(other.id) == byte_size(body)
  end

  test "deleting a network deletes the designer uploads of its organizations", ctx do
    widget = create(ctx)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", image(10))

    Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^ctx.network.id),
      set: [default_plan_id: nil]
    )

    Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^ctx.network.id))
    {:ok, _} = Networks.delete_network(ctx.network)

    refute Repo.get(Castmill.Widgets.WidgetStoredAsset, key)
    # Its file is released too, not left in public storage.
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "deleting a network keeps the designer uploads widgets elsewhere still use", ctx do
    widget = create(ctx)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", image(10))

    # A widget in another network shares the key (as clones do).
    other = organization_fixture(%{network_id: network_fixture().id})
    user = user_fixture(%{organization_id: other.id})
    kept = create(%{ctx | organization: other, user: user})
    {:ok, _} = Authoring.get_draft(other.id, kept.id)

    Repo.update_all(from(d in WidgetDraft, where: d.widget_id == ^kept.id),
      set: [asset_keys: [key]]
    )

    Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^ctx.network.id),
      set: [default_plan_id: nil]
    )

    Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^ctx.network.id))
    {:ok, _} = Networks.delete_network(ctx.network)

    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "releasing no keys skips the asset key lookups" do
    sql = record_sql(fn -> :ok = Packages.release_assets("nothing-deferred", []) end)
    refute Enum.any?(sql, &String.contains?(&1, "&&"))
  end

  test "the asset key overlap lookups are indexed" do
    for table <- ["widget_drafts", "widget_packages"] do
      %{rows: rows} =
        Repo.query!(
          "SELECT indexdef FROM pg_indexes WHERE tablename = $1 AND indexdef LIKE '%gin (asset_keys)%'",
          [table]
        )

      assert [[_]] = rows, "#{table}.asset_keys has no GIN index"
    end
  end

  test "a moved organization's retained uploads count in its network when deleted", ctx do
    widget = create(ctx)
    body = image(10)
    {:ok, _} = put(ctx, widget, "logo", body)

    other = network_fixture()

    {:ok, organization} =
      Castmill.Organizations.update_organization(ctx.organization, %{network_id: other.id})

    {:ok, _} =
      Castmill.Widgets.set_widget_scope(widget, %{organization_id: nil, network_id: other.id})

    {:ok, _} = Castmill.Organizations.delete_organization(organization)

    assert Authoring.network_storage_used(ctx.network.id) == 0
    assert Authoring.network_storage_used(other.id) == byte_size(body)
  end

  test "the storage quota and slug locks are held while the file is stored", ctx do
    Application.put_env(:castmill, :public_storage, LockProbe)
    {:ok, _} = Networks.set_storage_limit(ctx.network, 10)
    widget = create(ctx)
    locks = ["widget-package:#{widget.slug}", "storage-quota:#{ctx.network.id}"]
    Process.put(:probe_locks, locks)

    assert {:ok, _} = put(ctx, widget, "logo", image(10))
    assert_received {:locks_while_storing, ^locks}
  end

  test "deleting an asset the draft references by URL is refused", ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))
    url = draft.assets["images"]["logo"]["url"]

    {:ok, _} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, draft.revision, [
        %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}
      ])

    assert {:error, :asset_in_use} =
             Authoring.delete_asset(ctx.organization.id, ctx.user.id, widget.id, "images", "logo")
  end

  test "deleting an asset referenced by a placeholder with whitespace is refused", ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))

    # Publishing resolves it like `{{asset:images.logo}}`.
    {:ok, _} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, draft.revision, [
        %{
          "op" => "add",
          "path" => "/template/style/background",
          "value" => "url({{\n\tasset:images.logo\n}})"
        }
      ])

    assert {:error, :asset_in_use} =
             Authoring.delete_asset(ctx.organization.id, ctx.user.id, widget.id, "images", "logo")
  end

  test "replacing an asset the draft references by URL is refused, by placeholder allowed",
       ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))
    %{"url" => url, "key" => key} = draft.assets["images"]["logo"]

    # Only by placeholder: the placeholder follows the new content.
    {:ok, _} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, draft.revision, [
        %{
          "op" => "add",
          "path" => "/template/style/background",
          "value" => "{{asset:images.logo}}"
        }
      ])

    assert {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(11))
    %{"url" => url2, "key" => key2} = draft.assets["images"]["logo"]
    refute key in draft.asset_keys or url == url2

    {:ok, _} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, draft.revision, [
        %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url2})"}
      ])

    assert {:error, :asset_in_use} = put(ctx, widget, "logo", image(12))
    # The same content keeps its key, so it can be uploaded again.
    assert {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(11))
    assert key2 in draft.asset_keys
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key2)
  end

  test "releasing keeps keys saved items of any widget reference, locking their owner", ctx do
    widget =
      widget_fixture(%{
        is_system: false,
        organization_id: ctx.organization.id,
        options_schema: %{"title" => %{"type" => "string"}}
      })

    key = "widget-assets/clone-source/0123456789abcdef/images/a.png"
    playlist = playlist_fixture(%{organization_id: ctx.organization.id, name: "Lobby"})

    {:ok, _} =
      Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000, %{
        "title" => "https://cdn.test/" <> key
      })

    test = self()

    delete = fn key ->
      send(test, {:deleted, key})
      :ok
    end

    Packages.release_assets("a-clone", [key], delete: delete)
    refute_received {:deleted, ^key}

    Repo.delete!(playlist)
    # The deferred key is retried by a later release that wasn't passed it.
    queries = record_queries(fn -> Packages.release_assets("a-clone", [], delete: delete) end)
    assert_received {:deleted, ^key}
    assert {:lock, "widget-package:clone-source"} in queries
  end

  test "releasing keeps keys any widget row's icons or fonts reference", ctx do
    test = self()

    delete = fn key ->
      send(test, {:deleted, key})
      :ok
    end

    icon = "widget-assets/clone-source/0123456789abcdef/icon.png"
    small = "widget-assets/clone-source/1123456789abcdef/small.png"
    font = "widget-assets/clone-source/2123456789abcdef/fonts/a.woff2"

    # A clone keeps its source's icon and font URLs on its row, outside its draft.
    clone =
      widget_fixture(%{
        is_system: false,
        organization_id: ctx.organization.id,
        icon: "https://cdn.test/" <> icon,
        small_icon: "https://cdn.test/" <> small,
        fonts: [%{"name" => "A", "url" => "https://cdn.test/" <> font}]
      })

    Packages.release_assets("clone-source", [icon, small, font], delete: delete)
    refute_received {:deleted, _}

    clone |> Ecto.Changeset.change(icon: nil, small_icon: nil, fonts: []) |> Repo.update!()
    Packages.release_assets("clone-source", [], delete: delete)
    assert_received {:deleted, ^icon}
    assert_received {:deleted, ^small}
    assert_received {:deleted, ^font}
  end

  test "clone reads its source holding the source's asset lock", ctx do
    source = create(ctx)
    {:ok, _} = put(ctx, source, "logo", image(10))

    queries =
      record_queries(fn ->
        assert {:ok, _} = Authoring.clone(ctx.organization.id, ctx.user.id, source.id)
      end)

    lock = {:lock, "widget-package:#{source.slug}"}
    assert lock in queries
    assert index(queries, lock) < index(queries, {:from, "widget_drafts"})
  end

  test "deleting a widget collects its keys under its asset lock and releases them", ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))
    [key] = draft.asset_keys
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    queries =
      record_queries(fn ->
        conn =
          CastmillWeb.OrganizationController.delete_widget(Phoenix.ConnTest.build_conn(), %{
            "organization_id" => ctx.organization.id,
            "widget_id" => widget.id
          })

        assert conn.status == 204
      end)

    assert index(queries, {:lock, "widget-package:#{widget.slug}"}) <
             index(queries, {:from, "widget_packages"})

    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  defp index(queries, query), do: Enum.find_index(queries, &(&1 == query))

  test "deleting a widget read before a scope change moved it away deletes nothing", ctx do
    widget = create(ctx)
    other = organization_fixture(%{network_id: ctx.network.id, name: "Other"})
    {:ok, _} = Castmill.Widgets.set_widget_scope(widget, %{organization_id: other.id})

    assert Packages.delete_organization_widget(ctx.organization.id, widget) ==
             {:error, :not_found}

    assert Repo.get(Castmill.Widgets.Widget, widget.id)
  end

  test "deleting the organization releases its designer uploads", ctx do
    widget = create(ctx)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", image(10))

    {:ok, _} = Castmill.Organizations.delete_organization(ctx.organization)

    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    assert Repo.all(Castmill.StorageCleanups.StorageCleanup) == []
  end

  test "deleting the organization retries designer uploads it could not delete", ctx do
    widget = create(ctx)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", image(10))

    Castmill.PublicStorage.Fake.fail(:unavailable)
    {:ok, _} = Castmill.Organizations.delete_organization(ctx.organization)
    Process.delete({Castmill.PublicStorage.Fake, :fail})

    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    assert [_ | _] = Repo.all(Castmill.StorageCleanups.StorageCleanup)

    Castmill.StorageCleanups.run()

    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    assert Repo.all(Castmill.StorageCleanups.StorageCleanup) == []
  end

  test "deleting the organization releases its own widgets' version assets", ctx do
    widget = create(ctx)
    key = Packages.asset_key(widget.slug, "assets/images/v.png", "v")
    {:ok, _} = Castmill.PublicStorage.Fake.put(key, "v", "image/png")

    Repo.insert!(%Castmill.Widgets.WidgetPackage{
      widget_id: widget.id,
      version: 99,
      filename: "widget.json",
      content_type: "application/json",
      size: 2,
      sha256: "0",
      content: "{}",
      asset_keys: [key]
    })

    {:ok, _} = Castmill.Organizations.delete_organization(ctx.organization)

    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "deleting the organization keeps designer uploads a widget still uses", ctx do
    widget = create(ctx)
    {:ok, %{draft: %{asset_keys: [key]}}} = put(ctx, widget, "logo", image(10))

    {:ok, _} =
      Castmill.Widgets.set_widget_scope(widget, %{
        organization_id: nil,
        network_id: ctx.network.id
      })

    {:ok, _} = Castmill.Organizations.delete_organization(ctx.organization)

    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    # The retained bytes still count toward the network's storage limit.
    assert Authoring.network_storage_used(ctx.network.id) == byte_size(image(10))
  end

  test "lock_snapshot holds the asset locks of the slugs owning its keys" do
    Repo.transaction(fn ->
      keys = ["widget-assets/owner-a/1/a.png", "widget-assets/owner-b/2/b.png"]
      assert {:v, ^keys} = Packages.lock_snapshot(fn -> {:v, keys} end)
      assert LockProbe.held?("widget-package:owner-a")
      assert LockProbe.held?("widget-package:owner-b")
    end)
  end

  test "lock_snapshot takes the locks of owners it discovers in slug order" do
    Repo.transaction(fn ->
      key = "widget-assets/owner-a/1/a.png"

      queries =
        record_queries(fn ->
          assert {:v, [^key]} = Packages.lock_snapshot(fn -> {:v, [key]} end, ["owner-b"])
        end)

      # "owner-a" sorts first: the held "owner-b" lock is released and both
      # are taken again in order.
      assert [
               {:lock, "widget-package:owner-b"},
               {:lock, "widget-package:owner-a"},
               {:lock, "widget-package:owner-b"}
             ] = Enum.filter(queries, &match?({:lock, _}, &1))

      assert LockProbe.held?("widget-package:owner-a")
      assert LockProbe.held?("widget-package:owner-b")

      # Owners that sort after the held locks start over too: the snapshot may
      # hold rows, which come after every asset lock.
      key = "widget-assets/owner-c/1/c.png"

      queries =
        record_queries(fn ->
          assert {:v, [^key]} = Packages.lock_snapshot(fn -> {:v, [key]} end, ["owner-b"])
        end)

      assert [
               {:lock, "widget-package:owner-b"},
               {:lock, "widget-package:owner-b"},
               {:lock, "widget-package:owner-c"}
             ] = Enum.filter(queries, &match?({:lock, _}, &1))
    end)
  end

  # An organization widget uploaded as a ZIP, its image asset (`bytes` long)
  # kept in its local assets directory.
  defp zip_widget(ctx, bytes \\ 10) do
    slug = "zip-#{System.unique_integer([:positive])}"
    url = "#{AssetStorage.widget_assets_url(slug)}/images/a.png"
    file = Path.join(AssetStorage.widget_assets_dir(slug), "images/a.png")
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, image(bytes))
    on_exit(fn -> AssetStorage.delete_assets(slug) end)

    widget_fixture(%{
      is_system: false,
      slug: slug,
      organization_id: ctx.organization.id,
      icon: url,
      template: %{"type" => "image", "name" => "i", "opts" => %{"url" => url}}
    })
  end

  test "clones of ZIP-uploaded widgets get their own copy of its local assets", ctx do
    source = zip_widget(ctx)
    slug = source.slug

    {:ok, %{widget: clone, draft: draft}} =
      Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

    on_exit(fn -> AssetStorage.delete_assets(clone.slug) end)
    clone_url = "#{AssetStorage.widget_assets_url(clone.slug)}/images/a.png"
    assert clone.icon == clone_url
    assert draft.template["opts"]["url"] == clone_url

    AssetStorage.delete_assets(slug)
    assert File.exists?(Path.join(AssetStorage.widget_assets_dir(clone.slug), "images/a.png"))
  end

  test "widgets without a slug have no local assets: cloned and deleted without them", ctx do
    source =
      widget_fixture(%{
        is_system: false,
        slug: nil,
        organization_id: ctx.organization.id,
        template: %{"type" => "image", "name" => "i", "opts" => %{"url" => "/widget_assets/"}}
      })

    assert {:ok, %{widget: clone}} = Authoring.clone(ctx.organization.id, ctx.user.id, source.id)
    on_exit(fn -> AssetStorage.delete_assets(clone.slug) end)
    refute File.exists?(AssetStorage.widget_assets_dir(clone.slug))
    assert Authoring.storage_used(ctx.organization.id) == 0

    assert AssetStorage.existing_assets_dir(nil) == nil
    assert AssetStorage.delete_assets(nil) == :ok
    assert Packages.delete_local_assets(nil) == :ok
  end

  test "uploads to a widget without a slug are refused (its keys are under the slug)", ctx do
    widget =
      widget_fixture(%{is_system: false, slug: nil, organization_id: ctx.organization.id})

    assert {:error, {:invalid_asset, _}} =
             Authoring.put_asset(
               ctx.organization.id,
               ctx.user.id,
               widget.id,
               "images",
               "a",
               "a.png",
               image(10)
             )

    assert Authoring.storage_used(ctx.organization.id) == 0
  end

  test "a clone's copy of local assets counts in the storage quota until it is deleted", ctx do
    Quotas.set_organization_quota(ctx.organization.id, :storage, 1)
    source = zip_widget(ctx, 600_000)
    size = byte_size(image(600_000))

    {:ok, %{widget: clone}} = Authoring.clone(ctx.organization.id, ctx.user.id, source.id)
    on_exit(fn -> AssetStorage.delete_assets(clone.slug) end)

    assert Authoring.storage_used(ctx.organization.id) == size
    assert Authoring.network_storage_used(ctx.network.id) == size

    # A second copy no longer fits.
    assert {:error, :quota_exceeded} =
             Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

    # Kept while a widget has the slug.
    Packages.delete_local_assets(clone.slug)
    assert Authoring.storage_used(ctx.organization.id) == size
    assert File.dir?(AssetStorage.widget_assets_dir(clone.slug))

    Repo.delete!(clone)
    Packages.delete_local_assets(clone.slug)
    assert Authoring.storage_used(ctx.organization.id) == 0
    refute File.exists?(AssetStorage.widget_assets_dir(clone.slug))
  end

  test "a clone whose copy of local assets fails leaves no copy behind", ctx do
    source = zip_widget(ctx)
    unreadable = Path.join(AssetStorage.widget_assets_dir(source.slug), "images/b.png")
    File.write!(unreadable, image(10))
    File.chmod!(unreadable, 0o000)
    on_exit(fn -> File.chmod(unreadable, 0o644) end)
    name = "Partial copy #{System.unique_integer([:positive])}"
    slug = Packages.slugify(name)
    on_exit(fn -> AssetStorage.delete_assets(slug) end)

    assert {:error, "Failed to copy assets: " <> _} =
             Authoring.clone(ctx.organization.id, ctx.user.id, source.id, name)

    refute File.exists?(AssetStorage.widget_assets_dir(slug))
    assert Authoring.storage_used(ctx.organization.id) == 0
  end

  test "a clone's copy of local assets replaces files left under its slug", ctx do
    source = zip_widget(ctx)
    name = "Reused slug #{System.unique_integer([:positive])}"
    slug = Packages.slugify(name)
    leftover = Path.join(AssetStorage.widget_assets_dir(slug), "images/old.png")
    File.mkdir_p!(Path.dirname(leftover))
    File.write!(leftover, image(10))
    on_exit(fn -> AssetStorage.delete_assets(slug) end)

    assert {:ok, %{widget: %{slug: ^slug}}} =
             Authoring.clone(ctx.organization.id, ctx.user.id, source.id, name)

    refute File.exists?(leftover)
    assert File.exists?(Path.join(AssetStorage.widget_assets_dir(slug), "images/a.png"))
  end

  test "the daily sweep deletes stale local asset directories no widget has", ctx do
    source = zip_widget(ctx)
    stale = "orphan-#{System.unique_integer([:positive])}"
    fresh = "orphan-#{System.unique_integer([:positive])}"

    for slug <- [stale, fresh] do
      File.mkdir_p!(Path.join(AssetStorage.widget_assets_dir(slug), "images"))
      on_exit(fn -> AssetStorage.delete_assets(slug) end)
    end

    old = System.os_time(:second) - 25 * 3600

    for slug <- [stale, source.slug],
        do: File.touch!(AssetStorage.widget_assets_dir(slug), old)

    Packages.release_orphaned_local_assets()

    refute File.exists?(AssetStorage.widget_assets_dir(stale))
    assert File.dir?(AssetStorage.widget_assets_dir(fresh))
    assert File.dir?(AssetStorage.widget_assets_dir(source.slug))
  end

  test "an upload failing after storing its file leaves it to the next release", ctx do
    widget = create(ctx)
    body = image(10)
    key = Packages.asset_key(widget.slug, "assets/images/logo.png", body)
    # Aborts the transaction once the file is stored, so the manifest write raises.
    Castmill.PublicStorage.Fake.on_put(fn -> Repo.query("SELECT 1/0") end)

    assert_raise Postgrex.Error, fn -> put(ctx, widget, "logo", body) end
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    Packages.release_deferred_assets()
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "a clone reserves its copy of local assets under the storage quota lock", ctx do
    source = zip_widget(ctx)

    queries =
      record_queries(fn ->
        {:ok, %{widget: clone}} = Authoring.clone(ctx.organization.id, ctx.user.id, source.id)
        on_exit(fn -> AssetStorage.delete_assets(clone.slug) end)
      end)

    quota = Enum.find_index(queries, &(&1 == {:lock, "storage-quota:#{ctx.network.id}"}))
    names = Enum.find_index(queries, &(&1 == {:lock, "widget-names"}))
    assert quota && names && quota < names
  end

  test "a clone whose local-asset URLs get longer is checked against the byte budget", ctx do
    source = zip_widget(ctx)
    prefix = AssetStorage.widget_assets_url(source.slug) <> "/"
    # Just under the budget with the source's URLs; the clone's slug, from a
    # long name, makes every one of them longer.
    refs = String.duplicate(prefix, div(7_900_000, byte_size(prefix)))
    name = "A long widget name that makes a longer slug #{System.unique_integer([:positive])}"

    Repo.update_all(from(w in Castmill.Widgets.Widget, where: w.id == ^source.id),
      set: [
        name: name,
        template: %{"type" => "image", "name" => refs, "opts" => %{"url" => prefix <> "a.png"}}
      ]
    )

    assert {:error, {:invalid_document, "the draft would exceed " <> _}} =
             Authoring.clone(ctx.organization.id, ctx.user.id, source.id)

    refute Repo.get_by(Castmill.Widgets.Widget, name: name <> " (2)")
    assert Authoring.storage_used(ctx.organization.id) == 0
  end

  test "designer uploads are stored with the MIME type of their file name", ctx do
    widget = create(ctx)
    svg = ~s|<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>|

    assert {:ok, "image/svg+xml"} = PackageProcessor.validate_asset("images", "logo.svg", svg)
    assert {:ok, "text/css"} = PackageProcessor.validate_asset("styles", "a.css", "a { }")

    {:ok, %{draft: %{asset_keys: [key]}}} =
      Authoring.put_asset(
        ctx.organization.id,
        ctx.user.id,
        widget.id,
        "images",
        "v",
        "v.svg",
        svg
      )

    assert {^svg, "image/svg+xml"} = Castmill.PublicStorage.Fake.files()[key]
  end

  defp use_asset_ops,
    do: [
      %{
        "op" => "replace",
        "path" => "/template",
        "value" => %{
          "type" => "image",
          "name" => "i",
          "opts" => %{"url" => "{{asset:images.logo}}"}
        }
      }
    ]

  defp asset_findings(report), do: Enum.filter(report.findings, &(&1.rule == "asset"))

  test "drafts of ZIP-uploaded widgets resolve the assets their manifest lists by path", ctx do
    slug = "zip-#{System.unique_integer([:positive])}"
    path = "assets/images/logo.png"
    file = Path.join(AssetStorage.widget_assets_dir(slug), path)
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, image(10))
    on_exit(fn -> AssetStorage.delete_assets(slug) end)

    widget =
      widget_fixture(%{
        is_system: false,
        slug: slug,
        organization_id: ctx.organization.id,
        template: %{"type" => "image", "name" => "i", "opts" => %{"url" => "x"}},
        assets: %{"images" => %{"logo" => %{"path" => path}}}
      })

    {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)
    url = "#{CastmillWeb.Endpoint.url()}#{AssetStorage.widget_assets_url(slug)}/#{path}"
    assert draft.assets["images"]["logo"]["url"] == url

    {:ok, %{draft: draft, report: report}} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, use_asset_ops())

    assert asset_findings(report) == []

    assert {:ok, published} =
             Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)

    assert published.widget.template["opts"]["url"] == url
  end

  test "drafts of installed packages resolve their assets by storage key", ctx do
    slug = "pkg-#{System.unique_integer([:positive])}"
    path = "assets/images/logo.png"
    key = Packages.asset_key(slug, path, "v")

    widget =
      widget_fixture(%{
        is_system: false,
        slug: slug,
        organization_id: ctx.organization.id,
        template: %{"type" => "image", "name" => "i", "opts" => %{"url" => "x"}},
        assets: %{"images" => %{"logo" => %{"path" => path}}}
      })

    Repo.insert!(%Castmill.Widgets.WidgetPackage{
      widget_id: widget.id,
      version: 1,
      filename: "widget.zip",
      content_type: "application/zip",
      size: 2,
      sha256: "0",
      content: "PK",
      asset_keys: [key]
    })

    {:ok, draft} = Authoring.get_draft(ctx.organization.id, widget.id)

    assert draft.assets["images"]["logo"] == %{
             "path" => path,
             "url" => Castmill.PublicStorage.Fake.url(key),
             "key" => key
           }

    {:ok, %{report: report}} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, use_asset_ops())

    assert asset_findings(report) == []
  end

  test "releasing keeps keys another widget's draft document references", ctx do
    test = self()

    delete = fn key ->
      send(test, {:deleted, key})
      :ok
    end

    source = create(ctx)
    {:ok, %{draft: source_draft}} = put(ctx, source, "logo", image(10))
    %{"url" => url, "key" => key} = source_draft.assets["images"]["logo"]
    widget = create(ctx)

    ops = [
      %{
        "op" => "replace",
        "path" => "/template",
        "value" => %{"type" => "image", "name" => "i", "opts" => %{"url" => url}}
      }
    ]

    {:ok, %{draft: draft}} =
      Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, ops)

    refute key in draft.asset_keys

    # The source drops it; the other draft's URL keeps it.
    Repo.update_all(from(d in Castmill.Widgets.WidgetDraft, where: d.widget_id == ^source.id),
      set: [asset_keys: []]
    )

    Packages.release_assets(source.slug, [key], delete: delete)
    refute_received {:deleted, _}

    Repo.delete_all(Castmill.Widgets.WidgetDraft)
    Packages.release_assets(source.slug, [], delete: delete)
    assert_received {:deleted, ^key}
  end

  test "ops can't reference a widget asset that was released", ctx do
    source = create(ctx)
    {:ok, %{draft: source_draft}} = put(ctx, source, "logo", image(10))
    url = source_draft.assets["images"]["logo"]["url"]

    {:ok, _} =
      Authoring.delete_asset(ctx.organization.id, ctx.user.id, source.id, "images", "logo")

    widget = create(ctx)
    op = %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}

    assert {:error, {:invalid_document, _}} =
             Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, [op])

    # References the draft already had don't block later writes.
    assert {:ok, _} =
             Authoring.apply_ops(ctx.organization.id, ctx.user.id, source.id, 2, [
               %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}
             ])
  end

  test "releasing keeps a key while another key with the same content is used", ctx do
    source = create(ctx)
    {:ok, _} = put(ctx, source, "one", image(10))
    {:ok, %{draft: draft}} = put(ctx, source, "two", image(10))
    %{"url" => url, "key" => one} = draft.assets["images"]["one"]
    two = draft.assets["images"]["two"]["key"]
    assert Path.dirname(one) == Path.dirname(two) and one != two

    {:ok, _} =
      Authoring.delete_asset(ctx.organization.id, ctx.user.id, source.id, "images", "one")

    # Kept with its sibling: its directory still counts as present.
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), one)

    widget = create(ctx)
    op = %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}
    assert {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, [op])

    # Released together once nothing uses or references the directory.
    Repo.delete_all(from(d in Castmill.Widgets.WidgetDraft, where: d.widget_id == ^widget.id))

    {:ok, _} =
      Authoring.delete_asset(ctx.organization.id, ctx.user.id, source.id, "images", "two")

    files = Castmill.PublicStorage.Fake.files()
    refute Map.has_key?(files, one) or Map.has_key?(files, two)

    other = create(ctx)

    assert {:error, {:invalid_document, _}} =
             Authoring.apply_ops(ctx.organization.id, ctx.user.id, other.id, 0, [op])
  end

  test "releasing keeps keys another widget's draft translations or settings reference", ctx do
    test = self()

    delete = fn key ->
      send(test, {:deleted, key})
      :ok
    end

    translated = "widget-assets/clone-source/0123456789abcdef/images/a.png"
    setting = "widget-assets/clone-source/1123456789abcdef/images/b.png"
    widget = create(ctx)
    query = from(d in Castmill.Widgets.WidgetDraft, where: d.widget_id == ^widget.id)

    Repo.update_all(query,
      set: [
        translations: %{"en" => %{"logo" => "https://cdn.test/" <> translated}},
        settings: %{"poster" => "https://cdn.test/" <> setting}
      ]
    )

    Packages.release_assets("clone-source", [translated, setting], delete: delete)
    refute_received {:deleted, _}

    Repo.update_all(query, set: [translations: %{}, settings: %{}])
    Packages.release_assets("clone-source", [], delete: delete)
    assert_received {:deleted, ^translated}
    assert_received {:deleted, ^setting}
  end

  test "ops referencing another widget's asset hold its owner's asset lock", ctx do
    source = create(ctx)
    {:ok, %{draft: source_draft}} = put(ctx, source, "logo", image(10))
    url = source_draft.assets["images"]["logo"]["url"]
    widget = create(ctx)
    op = %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}

    queries =
      record_queries(fn ->
        assert {:ok, _} =
                 Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, [op])
      end)

    assert {:lock, "widget-package:#{source.slug}"} in queries
  end

  test "releasing keeps keys a widget row's options or data schema references", ctx do
    test = self()

    delete = fn key ->
      send(test, {:deleted, key})
      :ok
    end

    option = "widget-assets/clone-source/0123456789abcdef/images/a.png"
    data = "widget-assets/clone-source/1123456789abcdef/images/b.png"

    # A published default outlives its draft: the row keeps it after the draft drops it.
    widget =
      widget_fixture(%{is_system: false, organization_id: ctx.organization.id})
      |> Ecto.Changeset.change(
        options_schema: %{"bg" => %{"type" => "url", "default" => "https://cdn.test/" <> option}},
        data_schema: %{"img" => %{"type" => "url", "default" => "https://cdn.test/" <> data}}
      )
      |> Repo.update!()

    Packages.release_assets("clone-source", [option, data], delete: delete)
    refute_received {:deleted, _}

    widget |> Ecto.Changeset.change(options_schema: %{}, data_schema: %{}) |> Repo.update!()
    Packages.release_assets("clone-source", [], delete: delete)
    assert_received {:deleted, ^option}
    assert_received {:deleted, ^data}
  end

  test "creating a widget from sections checks and locks the assets they reference", ctx do
    source = create(ctx)
    {:ok, %{draft: source_draft}} = put(ctx, source, "logo", image(10))
    url = source_draft.assets["images"]["logo"]["url"]
    template = %{"type" => "image", "name" => "i", "opts" => %{"url" => url}}

    create = fn ->
      Authoring.create_widget(ctx.organization.id, ctx.user.id, %{
        "name" => "Copy",
        "template" => template
      })
    end

    queries = record_queries(fn -> assert {:ok, _} = create.() end)
    assert {:lock, "widget-package:#{source.slug}"} in queries

    Repo.delete_all(from(d in Castmill.Widgets.WidgetDraft, where: d.widget_id != ^source.id))

    {:ok, _} =
      Authoring.delete_asset(ctx.organization.id, ctx.user.id, source.id, "images", "logo")

    refute Map.has_key?(
             Castmill.PublicStorage.Fake.files(),
             source_draft.assets["images"]["logo"]["key"]
           )

    assert {:error, {:invalid_document, _}} = create.()
  end

  test "uploads with a category that is not a string are invalid", ctx do
    widget = create(ctx)

    assert {:error, {:invalid_asset, _}} =
             Authoring.put_asset(
               ctx.organization.id,
               ctx.user.id,
               widget.id,
               %{},
               "logo",
               "a.png",
               image(1)
             )
  end

  test "an unknown category is refused before its key is tracked or stored", ctx do
    widget = create(ctx)

    for category <- ["../../other/x", "unknown"] do
      assert {:error, {:invalid_asset, "Unknown asset category" <> _}} =
               Authoring.put_asset(
                 ctx.organization.id,
                 ctx.user.id,
                 widget.id,
                 category,
                 "logo",
                 "a.png",
                 image(1)
               )
    end

    refute Repo.exists?(
             from(a in Castmill.Widgets.WidgetDeferredAsset, where: a.slug == ^widget.slug)
           )

    assert Castmill.PublicStorage.Fake.files() == %{}
  end

  test "a filename with a disallowed extension is refused before its key is built", ctx do
    widget = create(ctx)

    for filename <- ["a.\\x", "a.\0", "a.exe", "a"] do
      assert {:error, {:invalid_asset, "images must be one of" <> _}} =
               Authoring.put_asset(
                 ctx.organization.id,
                 ctx.user.id,
                 widget.id,
                 "images",
                 "logo",
                 filename,
                 image(1)
               )
    end

    refute Repo.exists?(
             from(a in Castmill.Widgets.WidgetDeferredAsset, where: a.slug == ^widget.slug)
           )

    assert Castmill.PublicStorage.Fake.files() == %{}
  end

  test "removing a deleted widget's asset URL from a draft releases the asset", ctx do
    source = create(ctx)
    {:ok, %{draft: source_draft}} = put(ctx, source, "logo", image(10))
    %{"url" => url, "key" => key} = source_draft.assets["images"]["logo"]
    widget = create(ctx)
    op = %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}
    {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, [op])

    {:ok, keys} = Packages.delete_organization_widget(ctx.organization.id, source)
    Packages.release_assets(source.slug, keys)
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    remove = %{"op" => "remove", "path" => "/template/style/background-image"}
    {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 1, [remove])
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  # A widget whose draft references (by URL) an asset of a deleted widget,
  # which is kept only because of that reference.
  defp referenced_deleted_asset(ctx) do
    source = create(ctx)
    {:ok, %{draft: source_draft}} = put(ctx, source, "logo", image(10))
    %{"url" => url, "key" => key} = source_draft.assets["images"]["logo"]
    widget = create(ctx)
    op = %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}
    {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 0, [op])

    {:ok, keys} = Packages.delete_organization_widget(ctx.organization.id, source)
    Packages.release_assets(source.slug, keys)
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    {widget, url, key}
  end

  test "deleting the widget referencing a deleted widget's asset releases the asset", ctx do
    {widget, _url, key} = referenced_deleted_asset(ctx)

    {:ok, keys} = Packages.delete_organization_widget(ctx.organization.id, widget)
    Packages.release_assets(widget.slug, keys)
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "a deleted widget's asset URL is kept while a version using it is kept", ctx do
    {widget, _url, key} = referenced_deleted_asset(ctx)
    assert {:ok, _} = Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, 1)

    remove = %{"op" => "remove", "path" => "/template/style/background-image"}
    {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 1, [remove])
    # The published widget row still references it.
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    # Version 1 is kept (it can be restored) and still uses it.
    for _ <- 2..10,
        do: {:ok, _} = Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, 2)

    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    # Version 11 drops version 1.
    assert {:ok, %{version: 11}} =
             Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, 2)

    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "deleting a widget releases a deleted widget's asset only its kept versions used",
       ctx do
    {widget, _url, key} = referenced_deleted_asset(ctx)
    assert {:ok, _} = Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, 1)

    remove = %{"op" => "remove", "path" => "/template/style/background-image"}
    {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 1, [remove])
    assert {:ok, _} = Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, 2)
    # Only version 1 still uses it.
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    {:ok, keys} = Packages.delete_organization_widget(ctx.organization.id, widget)
    Packages.release_assets(widget.slug, keys)
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "the daily sweep releases assets whose saved playlist item reference is gone", ctx do
    {widget, url, key} = referenced_deleted_asset(ctx)
    item_widget = widget_fixture(%{is_system: false, organization_id: ctx.organization.id})
    playlist = playlist_fixture(%{organization_id: ctx.organization.id, name: "Lobby"})

    {:ok, _} =
      Resources.insert_item_into_playlist(playlist.id, nil, item_widget.id, 0, 1000, %{
        "image" => url
      })

    remove = %{"op" => "remove", "path" => "/template/style/background-image"}
    {:ok, _} = Authoring.apply_ops(ctx.organization.id, ctx.user.id, widget.id, 1, [remove])
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)

    Repo.delete!(playlist)
    Packages.release_deferred_assets()
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
  end

  test "checking asset directories looks them up in the reference index only", ctx do
    {_widget, url, _key} = referenced_deleted_asset(ctx)
    [dir] = Packages.asset_dirs(url)
    gone = for i <- 1..20, do: "widget-assets/gone/#{String.pad_leading("#{i}", 16, "0")}/"

    queries = record_sql(fn -> assert Packages.missing_asset_dirs([dir | gone]) == gone end)

    # One indexed lookup, whatever the number of directories; no source table
    # (other widgets' or tenants' rows) is read.
    assert [sql] = queries
    assert sql =~ "widget_asset_dir_refs"

    for {schema, _} <- Packages.dir_sources(),
        do: refute(sql =~ ~s|"#{schema.__schema__(:source)}"|)
  end

  test "the reference index triggers watch every directory source column" do
    triggers =
      Repo.query!("""
      SELECT c.relname, t.tgargs FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
      WHERE t.tgname = 'widget_asset_dir_refs_sync'
      """).rows
      |> Map.new(fn [table, args] -> {table, args |> String.split(<<0>>, trim: true)} end)

    sources =
      Map.new(Packages.dir_sources(), fn {schema, fields} ->
        {schema.__schema__(:source), Enum.map(fields, &"#{schema.__schema__(:field_source, &1)}")}
      end)

    assert triggers == sources
  end

  test "the reference index follows inserts, updates and deletes of each source", ctx do
    dir = "widget-assets/indexed/0000000000000001/"
    url = "https://cdn.example.com/#{dir}a.png"
    playlist = playlist_fixture(%{organization_id: ctx.organization.id, name: "Indexed"})
    item_widget = widget_fixture(%{is_system: false, organization_id: ctx.organization.id})

    assert Packages.missing_asset_dirs([dir]) == [dir]

    {:ok, item} =
      Resources.insert_item_into_playlist(playlist.id, nil, item_widget.id, 0, 1000, %{
        "image" => url
      })

    assert Packages.missing_asset_dirs([dir]) == []

    config = Repo.get_by!(Castmill.Widgets.WidgetConfig, playlist_item_id: item.id)
    config |> Ecto.Changeset.change(options: %{}) |> Repo.update!()
    assert Packages.missing_asset_dirs([dir]) == [dir]

    item_widget |> Ecto.Changeset.change(icon: url) |> Repo.update!()
    assert Packages.missing_asset_dirs([dir]) == []

    Repo.delete!(playlist)
    Repo.delete!(item_widget)
    assert Packages.missing_asset_dirs([dir]) == [dir]
  end

  test "assets that could not be deleted are retried by storage cleanups" do
    key = "widget-assets/gone/0123456789abcdef/images/a.png"
    {:ok, _} = Castmill.PublicStorage.Fake.put(key, "v", "image/png")

    assert {:error, {:not_deleted, [^key]}} =
             Packages.release_assets("gone", [key], delete: fn _key -> {:error, :unavailable} end)

    assert [%{kind: "widget_asset_keys", data: %{"slug" => "gone", "keys" => [^key]}}] =
             Repo.all(Castmill.StorageCleanups.StorageCleanup)

    # A retry that fails again keeps the one row.
    Castmill.PublicStorage.Fake.fail(:unavailable)
    assert %{failed: 1} = Castmill.StorageCleanups.run()
    Process.delete({Castmill.PublicStorage.Fake, :fail})
    assert [_] = Repo.all(Castmill.StorageCleanups.StorageCleanup)

    assert %{done: 1} = Castmill.StorageCleanups.run()
    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    assert Repo.all(Castmill.StorageCleanups.StorageCleanup) == []
  end

  # Runs `fun` (a draft write) crashing once it committed, before its dropped
  # keys are released.
  defp crash_before_release(fun) do
    Application.put_env(:castmill, :public_storage, CrashOnDelete)

    try do
      assert_raise RuntimeError, "crashed before the release", fun
    after
      Application.put_env(:castmill, :public_storage, Castmill.PublicStorage.Fake)
    end
  end

  # The dropped `key` outlived the crash; the daily sweep releases it.
  defp assert_released_by_sweep(ctx, key, kept_bytes) do
    assert Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    assert Repo.exists?(from(a in Castmill.Widgets.WidgetDeferredAsset, where: a.key == ^key))

    Packages.release_deferred_assets()

    refute Map.has_key?(Castmill.PublicStorage.Fake.files(), key)
    assert Authoring.storage_used(ctx.organization.id) == kept_bytes
  end

  test "an asset deleted from a draft is released by the sweep after a crash", ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))
    key = draft.assets["images"]["logo"]["key"]

    crash_before_release(fn ->
      Authoring.delete_asset(ctx.organization.id, ctx.user.id, widget.id, "images", "logo")
    end)

    assert {:ok, %{assets: %{"images" => images}}} =
             Authoring.get_draft(ctx.organization.id, widget.id)

    refute Map.has_key?(images, "logo")
    assert_released_by_sweep(ctx, key, 0)
  end

  test "a replaced asset is released by the sweep after a crash", ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))
    key = draft.assets["images"]["logo"]["key"]

    crash_before_release(fn -> put(ctx, widget, "logo", image(20)) end)

    assert_released_by_sweep(ctx, key, byte_size(image(20)))
  end

  test "an asset a discarded draft dropped is released by the sweep after a crash", ctx do
    widget = create(ctx)
    {:ok, %{draft: draft}} = put(ctx, widget, "logo", image(10))
    {:ok, _} = Authoring.publish(ctx.organization.id, ctx.user.id, widget.id, draft.revision)
    {:ok, %{draft: draft}} = put(ctx, widget, "extra", image(20))
    key = draft.assets["images"]["extra"]["key"]

    crash_before_release(fn ->
      Authoring.discard_draft(ctx.organization.id, ctx.user.id, widget.id)
    end)

    assert {:ok, %{asset_keys: asset_keys}} = Authoring.get_draft(ctx.organization.id, widget.id)
    refute key in asset_keys
    assert_released_by_sweep(ctx, key, byte_size(image(10)))
  end
end
