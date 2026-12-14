defmodule Castmill.Widgets.AuthoringLockingTest do
  @moduledoc """
  Draft writes racing a publish. Runs outside the SQL sandbox so the sessions
  see each other's data and locks; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.Repo
  alias Castmill.Widgets

  alias Castmill.Widgets.{
    Authoring,
    Packages,
    Widget,
    WidgetDeferredAsset,
    WidgetDraft,
    WidgetPackage
  }

  alias Ecto.Adapters.SQL.Sandbox

  @png <<0x89, "PNG", 13, 10, 26, 10, "v1">>

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)
    Castmill.PublicStorage.Fake.install()

    network = network_fixture()

    organization =
      organization_fixture(%{
        network: network,
        name: "Authoring #{System.unique_integer([:positive])}"
      })

    other =
      organization_fixture(%{
        network: network,
        name: "Other #{System.unique_integer([:positive])}"
      })

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)

      Repo.delete_all(
        from(w in Castmill.Widgets.Widget, where: w.organization_id == ^organization.id)
      )

      Repo.delete_all(from(w in Castmill.Widgets.Widget, where: w.organization_id == ^other.id))

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization,
          where: o.id in ^[organization.id, other.id]
        )
      )

      # The network's default plan refers to it.
      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    %{organization: organization, other: other}
  end

  # A separate session for holding locks across the code under test.
  defp start_holder do
    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    holder
  end

  defp await_lock_waiters(count, attempts \\ 100) do
    %{rows: [[waiting]]} = Repo.query!("SELECT count(*) FROM pg_locks WHERE NOT granted")

    cond do
      waiting >= count -> :ok
      attempts == 0 -> flunk("Expected #{count} sessions waiting for a lock, got #{waiting}")
      true -> Process.sleep(20) && await_lock_waiters(count, attempts - 1)
    end
  end

  # Waits for each of `sessions` (backend pids, see `session/0`) to wait for a
  # lock. Unlike `await_lock_waiters/1`, sessions of other tests waiting for
  # their own locks don't count.
  defp await_waiting(sessions, attempts \\ 100) do
    %{rows: [[waiting]]} =
      Repo.query!(
        "SELECT count(DISTINCT pid) FROM pg_locks WHERE NOT granted AND pid = ANY($1)",
        [sessions]
      )

    cond do
      waiting == length(sessions) -> :ok
      attempts == 0 -> flunk("Expected #{length(sessions)} sessions waiting, got #{waiting}")
      true -> Process.sleep(20) && await_waiting(sessions, attempts - 1)
    end
  end

  # The backend pid of the calling process's database session.
  defp session do
    %{rows: [[pid]]} = Repo.query!("SELECT pg_backend_pid()")
    pid
  end

  test "a discard waiting for a publish resets to the version it records", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()

    {:ok, %{widget: widget, draft: draft}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Promo", "starter" => "announcement"})

    {:ok, _} = Authoring.publish(org_id, nil, widget.id, draft.revision)

    # The next version changes a field and uses an asset.
    png = <<0x89, "PNG", 13, 10, 26, 10, "v2">>

    {:ok, %{draft: draft}} =
      Authoring.put_asset(org_id, nil, widget.id, "images", "logo", "logo.png", png)

    {:ok, %{draft: draft}} =
      Authoring.apply_ops(org_id, nil, widget.id, draft.revision, [
        %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}
      ])

    # A publish held open after recording its version.
    publish =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, %{version: version}} = Authoring.publish(org_id, nil, widget.id, draft.revision)
          send(test_pid, :published)
          receive do: (:finish -> :ok)
          version
        end)
      end)

    assert_receive :published, 5_000

    discard =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.discard_draft(org_id, nil, widget.id)
      end)

    # The discard waits for the publish to commit.
    await_lock_waiters(1)
    send(publish.pid, :finish)
    assert {:ok, version} = Task.await(publish)

    assert {:ok, %{draft: discarded}} = Task.await(discard, 10_000)

    package = Repo.get_by!(WidgetPackage, widget_id: widget.id, version: version)
    assert package.asset_keys != []
    assert discarded.asset_keys == package.asset_keys
    assert discarded.settings["aspect_ratio"] == "1:1"
    assert discarded.assets == draft.assets
  end

  test "an op referencing an asset being released waits for it and is refused", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()

    {:ok, %{widget: source}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Source", "starter" => "announcement"})

    {:ok, %{draft: source_draft}} =
      Authoring.put_asset(org_id, nil, source.id, "images", "logo", "logo.png", @png)

    url = source_draft.assets["images"]["logo"]["url"]

    {:ok, %{widget: widget}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Target", "starter" => "announcement"})

    # The source's asset is removed and released (deleted), uncommitted.
    release =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, _} = Authoring.delete_asset(org_id, nil, source.id, "images", "logo")
          send(test_pid, :released)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :released, 5_000

    op = %{"op" => "add", "path" => "/template/style/background-image", "value" => "url(#{url})"}

    write =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.apply_ops(org_id, nil, widget.id, 0, [op])
      end)

    # The op waits for the release to commit, then sees the asset is gone.
    await_lock_waiters(1)
    send(release.pid, :finish)
    assert {:ok, _} = Task.await(release)
    assert {:error, {:invalid_document, _}} = Task.await(write, 10_000)
    assert Repo.get_by!(WidgetDraft, widget_id: widget.id).revision == 0
  end

  test "a release waits for an uncommitted playlist item save referencing the asset", %{
    organization: organization
  } do
    test_pid = self()
    slug = "held-#{System.unique_integer([:positive])}"
    key = "widget-assets/#{slug}/0123456789abcdef/images/logo.png"
    item_widget = widget_fixture(%{is_system: false, organization_id: organization.id})
    playlist = playlist_fixture(%{organization_id: organization.id, name: "Lobby"})

    # A playlist item save referencing the asset, held open before commit.
    save =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, _} =
            Castmill.Resources.insert_item_into_playlist(
              playlist.id,
              nil,
              item_widget.id,
              0,
              1000,
              %{"image" => "https://cdn.test/#{key}"}
            )

          send(test_pid, :saved)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :saved, 5_000

    release =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Packages.release_assets(slug, [key],
          delete: fn key ->
            send(test_pid, {:deleted, key})
            :ok
          end
        )
      end)

    # The release waits for the save to commit, then sees its reference.
    await_lock_waiters(1)
    send(save.pid, :finish)
    assert {:ok, _} = Task.await(save)
    assert :ok = Task.await(release, 10_000)
    refute_received {:deleted, ^key}
    assert Repo.exists?(from(a in WidgetDeferredAsset, where: a.key == ^key))

    Repo.delete!(playlist)
    Repo.delete_all(from(a in WidgetDeferredAsset, where: a.slug == ^slug))
  end

  test "a playlist item save referencing its widget's assets and a publish don't deadlock", %{
    organization: organization
  } do
    test_pid = self()
    widget = widget_fixture(%{is_system: false, organization_id: organization.id})
    playlist = playlist_fixture(%{organization_id: organization.id, name: "Lobby"})
    url = "https://cdn.test/widget-assets/#{widget.slug}/0123456789abcdef/images/logo.png"

    in_session = fn fun ->
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        try do
          Repo.transaction(fun)
        rescue
          error in Postgrex.Error -> {:error, error.postgres.code}
        end
      end)
    end

    # The save holds its widget lock (`lock: true`), then writes options newly
    # referencing the widget's own asset directory.
    save =
      in_session.(fn ->
        true = Widgets.available?(organization.id, widget.id, lock: true)
        send(test_pid, :locked)
        receive do: (:go -> :ok)

        {:ok, _} =
          Castmill.Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000, %{
            "image" => url
          })
      end)

    assert_receive :locked, 5_000

    # Publish's lock order: the slug's asset lock, then the widget row.
    publish =
      in_session.(fn ->
        Packages.lock_slug(widget.slug)
        Widgets.lock_widget!(widget.id)
      end)

    await_lock_waiters(1)
    send(save.pid, :go)

    assert {:ok, _} = Task.await(save, 10_000)
    assert {:ok, _} = Task.await(publish, 10_000)

    Repo.delete!(playlist)
  end

  # Runs `operation` while another session holds the widget's slug lock
  # exclusively and then locks the widget row for update (publish's lock
  # order). Both finish when `operation` takes the slug locks of what it newly
  # references before the widget row; the reverse order deadlocks.
  defp against_publish_lock_order(widget, operation) do
    test_pid = self()

    in_session = fn fun ->
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        try do
          Repo.transaction(fun)
        rescue
          error in Postgrex.Error -> {:error, error.postgres.code}
        end
      end)
    end

    publish =
      in_session.(fn ->
        Packages.lock_slug(widget.slug)
        send(test_pid, :slug_locked)
        receive do: (:go -> :ok)
        Widgets.lock_widget!(widget.id)
      end)

    assert_receive :slug_locked, 5_000
    task = in_session.(fn -> operation.() end)

    await_lock_waiters(1)
    send(publish.pid, :go)

    assert {:ok, _} = Task.await(publish, 10_000)
    Task.await(task, 10_000)
  end

  defp widget_using_own_asset(organization) do
    slug = "own-asset-#{System.unique_integer([:positive])}"
    url = "https://cdn.test/widget-assets/#{slug}/0123456789abcdef/images/logo.png"

    widget =
      widget_fixture(%{
        is_system: false,
        slug: slug,
        organization_id: organization.id,
        template: %{"type" => "image", "name" => "logo", "opts" => %{"url" => url}}
      })

    {widget, url}
  end

  test "a draft's first access and a publish don't deadlock", %{organization: organization} do
    {widget, _url} = widget_using_own_asset(organization)

    # Creating the draft newly references the widget's own asset directory.
    assert {:ok, {:ok, %WidgetDraft{}}} =
             against_publish_lock_order(widget, fn ->
               Authoring.get_draft(organization.id, widget.id)
             end)
  end

  test "a description synced to the draft and a publish don't deadlock", %{
    organization: organization
  } do
    {widget, url} = widget_using_own_asset(organization)
    widget = Repo.update!(Ecto.Changeset.change(widget, template: %{"type" => "group"}))
    {:ok, _draft} = Authoring.get_draft(organization.id, widget.id)

    # The synced description newly references the widget's own asset directory.
    assert {:ok, {:ok, %Widget{}}} =
             against_publish_lock_order(widget, fn ->
               Authoring.update_details(organization.id, nil, widget.id, %{
                 "name" => widget.name,
                 "description" => "Logo: #{url}"
               })
             end)

    assert Repo.get_by!(WidgetDraft, widget_id: widget.id).settings["description"] =~ url
  end

  # A widget of `organization` whose published template references a stored
  # asset of each of `owners` (slugs).
  defp widget_referencing(organization, slug, owners) do
    items =
      for owner <- owners do
        url = "https://cdn.test/widget-assets/#{owner}/0123456789abcdef/images/logo.png"
        %{"type" => "image", "name" => owner, "opts" => %{"url" => url}}
      end

    widget_fixture(%{
      is_system: false,
      slug: slug,
      organization_id: organization.id,
      template: %{"type" => "group", "components" => items}
    })
  end

  # Runs `operation` while another session holds `owner`'s asset lock
  # exclusively, and checks that while `operation` waits for it, it holds no
  # lock on the rows of `widgets` (every asset lock comes before the rows).
  defp waits_for_owner_before_rows(owner, widgets, operation) do
    test_pid = self()

    holder =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Packages.lock_slug(owner)
          send(test_pid, :owner_locked)
          receive do: (:go -> :ok)
        end)
      end)

    assert_receive :owner_locked, 5_000

    task =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        operation.()
      end)

    await_lock_waiters(1)

    for widget <- widgets do
      assert {:error, :row_free} =
               Repo.transaction(fn ->
                 Repo.query!("SELECT 1 FROM widgets WHERE id = $1 FOR UPDATE NOWAIT", [widget.id])
                 Repo.rollback(:row_free)
               end),
             "the widget row #{widget.slug} was locked while waiting for an asset lock"
    end

    send(holder.pid, :go)
    assert {:ok, :ok} = Task.await(holder, 10_000)
    Task.await(task, 10_000)
  end

  test "a publish takes the locks of the owners its draft references before the widget row", %{
    organization: organization
  } do
    n = System.unique_integer([:positive])
    owner = "zzz-#{n}"
    widget = widget_referencing(organization, "aaa-#{n}", [owner])
    {:ok, draft} = Authoring.get_draft(organization.id, widget.id)

    assert {:ok, %{widget: %Widget{published: true}}} =
             waits_for_owner_before_rows(owner, [widget], fn ->
               Authoring.publish(organization.id, nil, widget.id, draft.revision)
             end)
  end

  test "a clone takes the locks of the owners its rows reference before the source row", %{
    organization: organization
  } do
    n = System.unique_integer([:positive])
    owner = "zzz-#{n}"
    source = widget_referencing(organization, "aaa-#{n}", [owner])

    assert {:ok, %{widget: %Widget{}}} =
             waits_for_owner_before_rows(owner, [source], fn ->
               Authoring.clone(organization.id, nil, source.id)
             end)
  end

  test "publishes of two widgets referencing each other's assets don't deadlock", %{
    organization: organization
  } do
    n = System.unique_integer([:positive])
    {slug_a, slug_b} = {"aaa-#{n}", "bbb-#{n}"}

    widgets = [
      widget_referencing(organization, slug_a, [slug_b]),
      widget_referencing(organization, slug_b, [slug_a])
    ]

    drafts = Enum.map(widgets, &elem(Authoring.get_draft(organization.id, &1.id), 1))
    test_pid = self()

    # Both slugs are held so the publishes start together once they're freed.
    holder =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Packages.lock_assets([slug_a, slug_b])
          send(test_pid, :locked)
          receive do: (:go -> :ok)
        end)
      end)

    assert_receive :locked, 5_000

    publishes =
      for {widget, draft} <- Enum.zip(widgets, drafts) do
        Task.async(fn ->
          :ok = Sandbox.checkout(Repo, sandbox: false)

          try do
            Authoring.publish(organization.id, nil, widget.id, draft.revision)
          rescue
            error in Postgrex.Error -> {:error, error.postgres.code}
          end
        end)
      end

    await_lock_waiters(2)
    send(holder.pid, :go)
    assert {:ok, :ok} = Task.await(holder, 10_000)

    for publish <- publishes,
        do: assert({:ok, %{widget: %Widget{published: true}}} = Task.await(publish, 10_000))
  end

  test "an upload taking the storage quota lock waits for owners it discovers first", %{
    organization: organization
  } do
    # The widget's first draft references an asset of a slug sorting after its own.
    n = System.unique_integer([:positive])
    owner = "zzz-#{n}"
    url = "https://cdn.test/widget-assets/#{owner}/0123456789abcdef/images/logo.png"

    widget =
      widget_fixture(%{
        is_system: false,
        slug: "aaa-#{n}",
        organization_id: organization.id,
        template: %{"type" => "image", "name" => "logo", "opts" => %{"url" => url}}
      })

    test_pid = self()

    in_session = fn fun ->
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        try do
          Repo.transaction(fun)
        rescue
          error in Postgrex.Error -> {:error, error.postgres.code}
        end
      end)
    end

    # A storage writer of the owner: its slug lock, then the storage quota lock.
    writer =
      in_session.(fn ->
        Packages.lock_slug(owner)
        send(test_pid, :slug_locked)
        receive do: (:go -> :ok)
        Castmill.Quotas.lock_storage(organization.id)
      end)

    assert_receive :slug_locked, 5_000

    upload =
      in_session.(fn ->
        Authoring.put_asset(organization.id, nil, widget.id, "images", "x", "x.png", @png)
      end)

    await_lock_waiters(1)
    send(writer.pid, :go)

    assert {:ok, :ok} = Task.await(writer, 10_000)
    assert {:ok, {:ok, %{draft: %WidgetDraft{}}}} = Task.await(upload, 10_000)
  end

  test "a widget added to an organization while its network is deleted is cleaned up", %{
    organization: organization
  } do
    network = Repo.get!(Castmill.Networks.Network, organization.network_id)
    slug = "net-race-#{System.unique_integer([:positive])}"
    dir = Castmill.Widgets.AssetStorage.widget_assets_dir(slug)
    on_exit(fn -> File.rm_rf!(dir) end)
    test_pid = self()

    # A package upload inserts the widget, then stores its assets.
    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, widget} =
            Widgets.create_organization_widget(organization.id, %{
              "name" => slug,
              "slug" => slug,
              "template" => %{"type" => "group"}
            })

          send(test_pid, :inserted)
          receive do: (:go -> :ok)
          File.mkdir_p!(dir)
          File.write!(Path.join(dir, "logo.png"), "x")
          widget
        end)
      end)

    assert_receive :inserted, 5_000

    Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id),
      set: [default_plan_id: nil]
    )

    Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^network.id))

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Castmill.Networks.delete_network(network)
      end)

    await_lock_waiters(1)
    send(upload.pid, :go)

    assert {:ok, _} = Task.await(upload, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get_by(Widget, slug: slug)
    refute File.exists?(dir), "the deleted widget's assets were left in storage"
  end

  test "a clone waiting for the source's asset lock sees access changed meanwhile", %{
    organization: organization,
    other: other
  } do
    org_id = organization.id
    test_pid = self()

    {:ok, %{widget: widget}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Moved", "starter" => "announcement"})

    # The widget moves to another organization while its asset lock is held.
    move =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          Castmill.Widgets.Packages.lock_slug(widget.slug)
          {:ok, _} = Castmill.Widgets.set_widget_scope(widget, %{organization_id: other.id})
          send(test_pid, :moved)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :moved, 5_000

    clone =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.clone(org_id, nil, widget.id)
      end)

    await_lock_waiters(1)
    send(move.pid, :finish)
    assert {:ok, _} = Task.await(move)

    assert {:error, :not_found} = Task.await(clone, 10_000)
  end

  test "concurrent creates and clones get distinct names and slugs", %{organization: organization} do
    org_id = organization.id
    test_pid = self()
    name = "Race #{System.unique_integer([:positive])}"

    {:ok, %{widget: source}} =
      Authoring.create_widget(org_id, nil, %{
        "name" => "Source #{name}",
        "starter" => "announcement"
      })

    # A create holding its transaction open after inserting the widget.
    first =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, %{widget: widget}} =
            Authoring.create_widget(org_id, nil, %{"name" => name, "starter" => "announcement"})

          send(test_pid, :created)
          receive do: (:finish -> :ok)
          widget
        end)
      end)

    assert_receive :created, 5_000

    others = [
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.create_widget(org_id, nil, %{"name" => name, "starter" => "announcement"})
      end),
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.clone(org_id, nil, source.id, name)
      end)
    ]

    await_lock_waiters(2)
    send(first.pid, :finish)
    assert {:ok, first} = Task.await(first)

    widgets =
      [
        first
        | Enum.map(others, &(Task.await(&1, 10_000) |> then(fn {:ok, %{widget: w}} -> w end)))
      ]

    assert Enum.sort(Enum.map(widgets, & &1.name)) == [name, "#{name} (2)", "#{name} (3)"]
    assert widgets |> Enum.map(& &1.slug) |> Enum.uniq() |> length() == 3
  end

  test "a create retries when another writer takes its name and slug before committing", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()
    name = "Upload #{System.unique_integer([:positive])}"

    # Another writer (e.g. a ZIP upload storing its assets) holding its widget
    # uncommitted, without the authoring allocation lock.
    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, widget} =
            Widgets.create_organization_widget(org_id, %{
              "name" => name,
              "slug" => Castmill.Widgets.Packages.slugify(name),
              "template" => %{"type" => "text", "opts" => %{"text" => "Hi"}}
            })

          send(test_pid, :inserted)
          receive do: (:finish -> :ok)
          widget
        end)
      end)

    assert_receive :inserted, 5_000

    create =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.create_widget(org_id, nil, %{"name" => name, "starter" => "announcement"})
      end)

    await_lock_waiters(1)
    send(upload.pid, :finish)
    assert {:ok, uploaded} = Task.await(upload)

    assert {:ok, %{widget: widget}} = Task.await(create, 10_000)
    assert widget.name == "#{name} (2)"
    assert widget.slug != uploaded.slug
  end

  test "a create waits for an uncommitted rename to its name and numbers its own", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()
    name = "Renamed #{System.unique_integer([:positive])}"

    {:ok, %{widget: widget}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Before", "starter" => "announcement"})

    rename =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, renamed} = Authoring.update_details(org_id, nil, widget.id, %{"name" => name})
          send(test_pid, :renamed)
          receive do: (:finish -> :ok)
          renamed
        end)
      end)

    assert_receive :renamed, 5_000

    create =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.create_widget(org_id, nil, %{"name" => name, "starter" => "announcement"})
      end)

    await_lock_waiters(1)
    send(rename.pid, :finish)
    assert {:ok, %{name: ^name}} = Task.await(rename)
    assert {:ok, %{widget: created}} = Task.await(create, 10_000)
    assert created.name == "#{name} (2)"
  end

  test "concurrent uploads and renames can't commit the same name", %{organization: organization} do
    org_id = organization.id
    test_pid = self()
    name = "Zip #{System.unique_integer([:positive])}"

    upload = fn slug ->
      Widgets.create_organization_widget(org_id, %{
        "name" => name,
        "slug" => slug,
        "template" => %{"type" => "text", "opts" => %{"text" => "Hi"}}
      })
    end

    {:ok, %{widget: other}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Other", "starter" => "announcement"})

    # An upload holding its widget uncommitted (e.g. while storing its assets).
    first =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, widget} = upload.("zip-a-#{System.unique_integer([:positive])}")
          send(test_pid, :inserted)
          receive do: (:finish -> :ok)
          widget
        end)
      end)

    assert_receive :inserted, 5_000

    others = [
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        upload.("zip-b-#{System.unique_integer([:positive])}")
      end),
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.update_details(org_id, nil, other.id, %{"name" => String.upcase(name)})
      end)
    ]

    await_lock_waiters(2)
    send(first.pid, :finish)
    assert {:ok, %{name: ^name}} = Task.await(first)

    for task <- others do
      assert {:error, %Ecto.Changeset{errors: [name: {"has already been taken", _}]}} =
               Task.await(task, 10_000)
    end

    assert Repo.aggregate(
             from(w in Widget, where: fragment("lower(?)", w.name) == ^String.downcase(name)),
             :count
           ) == 1
  end

  test "an upload referencing another widget's assets takes their lock before the name lock", %{
    organization: organization
  } do
    org_id = organization.id
    owner = "owner-#{System.unique_integer([:positive])}"

    # A writer (e.g. a clone of a widget using the owner's assets) holding the
    # owner's asset lock, which then takes the name lock.
    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT pg_advisory_xact_lock(hashtext($1))", [
      "widget-package:#{owner}"
    ])

    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Widgets.create_organization_widget(org_id, %{
          "name" => "Zip #{System.unique_integer([:positive])}",
          "slug" => "zip-#{System.unique_integer([:positive])}",
          "template" => %{
            "type" => "text",
            "opts" => %{"text" => "widget-assets/#{owner}/0123456789abcdef/logo.png"}
          }
        })
      end)

    await_lock_waiters(1)

    # The upload waits for the owner's lock without holding the name lock.
    Postgrex.query!(holder, "SET LOCAL lock_timeout = '2s'", [])
    Postgrex.query!(holder, "SELECT pg_advisory_xact_lock(hashtext($1))", ["widget-names"])
    Postgrex.query!(holder, "COMMIT", [])

    assert {:ok, %Widget{}} = Task.await(upload, 10_000)
  end

  test "an asset upload and the organization's deletion are serialized, without deadlock", %{
    organization: organization
  } do
    org_id = organization.id

    {:ok, %{widget: widget, draft: draft}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Racing", "starter" => "announcement"})

    # Another session holds the draft, so the upload waits after locking the
    # widget (and, first, the organization).
    holder = start_holder()

    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM widget_drafts WHERE id = $1 FOR UPDATE", [draft.id])

    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.put_asset(org_id, nil, widget.id, "images", "logo", "logo.png", @png)
      end)

    await_lock_waiters(1)

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Castmill.Organizations.delete_organization(organization)
      end)

    await_lock_waiters(2)
    Postgrex.query!(holder, "COMMIT", [])

    assert {:ok, _} = Task.await(upload, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Widget, widget.id)
  end

  test "an upload whose tracker a release forgets before it locks tracks it again", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()

    {:ok, %{widget: widget}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Tracked", "starter" => "announcement"})

    key = Packages.asset_key(widget.slug, "assets/images/logo.png", @png)

    # Another session holds the organization, so the upload waits there after
    # tracking its key and before taking the slug's asset lock.
    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM organizations WHERE id = $1 FOR UPDATE", [
      Ecto.UUID.dump!(org_id)
    ])

    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        # Whether the stored file has a tracker a later sweep could reclaim it by,
        # were the upload to die before committing.
        Castmill.PublicStorage.Fake.on_put(fn ->
          tracked = Repo.exists?(from(a in WidgetDeferredAsset, where: a.key == ^key))
          send(test_pid, {:tracked_when_stored, tracked})
        end)

        send(test_pid, {:session, session()})
        Authoring.put_asset(org_id, nil, widget.id, "images", "logo", "logo.png", @png)
      end)

    assert_receive {:session, upload_session}, 5_000
    await_waiting([upload_session])
    assert Repo.exists?(from(a in WidgetDeferredAsset, where: a.key == ^key))

    # A release of the slug finds the key unused (nothing stored or uses it yet).
    assert :ok = Packages.release_assets(widget.slug, [], delete: fn _key -> :ok end)
    refute Repo.exists?(from(a in WidgetDeferredAsset, where: a.key == ^key))

    Postgrex.query!(holder, "COMMIT", [])

    assert {:ok, _} = Task.await(upload, 10_000)
    assert_received {:tracked_when_stored, true}
  end

  test "a clone and the organization's deletion are serialized, without deadlock", %{
    organization: organization
  } do
    org_id = organization.id

    {:ok, %{widget: source}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Cloned", "starter" => "announcement"})

    # Another session holds the name allocation lock, so the clone waits there
    # after share-locking the source widget (and, first, the organization).
    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])
    Postgrex.query!(holder, "SELECT pg_advisory_xact_lock(hashtext($1))", ["widget-names"])

    clone =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.clone(org_id, nil, source.id)
      end)

    await_lock_waiters(1)

    deletion =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Castmill.Organizations.delete_organization(organization)
      end)

    await_lock_waiters(2)
    Postgrex.query!(holder, "COMMIT", [])

    assert {:ok, %{widget: cloned}} = Task.await(clone, 10_000)
    assert {:ok, _} = Task.await(deletion, 10_000)
    refute Repo.get(Widget, source.id)
    refute Repo.get(Widget, cloned.id)
  end

  test "a local assets cleanup waits for the slug's writer and keeps what it commits" do
    alias Castmill.Widgets.AssetStorage

    slug = "zip-#{System.unique_integer([:positive])}"
    file = Path.join(AssetStorage.widget_assets_dir(slug), "images/a.png")
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, "png")
    on_exit(fn -> File.rm_rf!(AssetStorage.widget_assets_dir(slug)) end)

    # Another session writes the slug's directory for a widget it has not
    # committed yet (a clone or ZIP upload), holding the name lock it took to
    # insert it.
    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])
    Postgrex.query!(holder, "SELECT pg_advisory_xact_lock(hashtext($1))", ["widget-names"])

    test_pid = self()

    cleanup =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        send(test_pid, {:session, session()})
        Packages.delete_local_assets(slug)
      end)

    assert_receive {:session, cleanup_session}, 5_000
    await_waiting([cleanup_session])

    # Inserted without an organization, which takes no name lock.
    widget = widget_fixture(%{is_system: false, slug: slug})
    Postgrex.query!(holder, "COMMIT", [])

    result = Task.await(cleanup, 10_000)
    Repo.delete!(widget)
    assert :ok = result
    assert File.exists?(file)
  end

  test "a clone copying local assets takes no asset lock after the name lock", %{
    organization: organization
  } do
    alias Castmill.Widgets.AssetStorage

    slug = "zip-#{System.unique_integer([:positive])}"
    url = "#{AssetStorage.widget_assets_url(slug)}/images/a.png"
    file = Path.join(AssetStorage.widget_assets_dir(slug), "images/a.png")
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, "png")
    on_exit(fn -> File.rm_rf!(AssetStorage.widget_assets_dir(slug)) end)

    source =
      widget_fixture(%{
        is_system: false,
        slug: slug,
        organization_id: organization.id,
        template: %{"type" => "image", "name" => "i", "opts" => %{"url" => url}}
      })

    # Another session holds the clone's target slug's asset lock, as a clone
    # of a widget referencing a deleted widget's keys under that slug does
    # before taking the name lock. Waiting for it while holding the name lock
    # would deadlock with that session.
    name = "Lock order #{System.unique_integer([:positive])}"
    target = Packages.slugify(name)
    on_exit(fn -> File.rm_rf!(AssetStorage.widget_assets_dir(target)) end)

    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT pg_advisory_xact_lock(hashtext($1))", [
      "widget-package:#{target}"
    ])

    clone =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.clone(organization.id, nil, source.id, name)
      end)

    # It finishes without waiting for that lock.
    result = Task.yield(clone, 5_000)
    Postgrex.query!(holder, "COMMIT", [])
    unless result, do: Task.await(clone, 10_000)

    assert {:ok, {:ok, %{widget: %{slug: ^target}}}} = result
    assert File.exists?(Path.join(AssetStorage.widget_assets_dir(target), "images/a.png"))
  end

  test "concurrent clones can't copy local assets past the storage quota together", %{
    organization: organization
  } do
    alias Castmill.Widgets.AssetStorage

    # A ZIP-uploaded widget whose local assets fit the quota once, not twice.
    Castmill.Quotas.set_organization_quota(organization.id, :storage, 1)
    slug = "zip-#{System.unique_integer([:positive])}"
    url = "#{AssetStorage.widget_assets_url(slug)}/images/a.png"
    file = Path.join(AssetStorage.widget_assets_dir(slug), "images/a.png")
    File.mkdir_p!(Path.dirname(file))
    File.write!(file, :binary.copy("a", 600_000))
    # Files only: the network's deletion deletes the rows counting them.
    on_exit(fn -> File.rm_rf!(AssetStorage.widget_assets_dir(slug)) end)

    source =
      widget_fixture(%{
        is_system: false,
        slug: slug,
        organization_id: organization.id,
        template: %{"type" => "image", "name" => "i", "opts" => %{"url" => url}}
      })

    # The clones wait for the storage quota lock another session holds (or
    # for the first one), then check the quota one after the other.
    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT pg_advisory_xact_lock(hashtext($1))", [
      "storage-quota:#{organization.network_id}"
    ])

    test_pid = self()

    clones =
      for _ <- 1..2 do
        Task.async(fn ->
          :ok = Sandbox.checkout(Repo, sandbox: false)
          send(test_pid, {:session, session()})
          Authoring.clone(organization.id, nil, source.id)
        end)
      end

    sessions =
      for _ <- clones do
        assert_receive {:session, session}, 5_000
        session
      end

    await_waiting(sessions)
    Postgrex.query!(holder, "COMMIT", [])

    results = Enum.map(clones, &Task.await(&1, 10_000))

    for {:ok, %{widget: clone}} <- results,
        do: on_exit(fn -> File.rm_rf!(AssetStorage.widget_assets_dir(clone.slug)) end)

    outcomes =
      Enum.map(results, fn
        {:ok, _} -> :ok
        {:error, reason} -> reason
      end)

    assert Enum.sort(outcomes) == [:ok, :quota_exceeded]

    assert Authoring.storage_used(organization.id) == 600_000
  end

  test "an upload records the network its organization is moving to", %{
    organization: organization
  } do
    org_id = organization.id

    {:ok, %{widget: widget, draft: draft}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Moving", "starter" => "announcement"})

    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])
    Postgrex.query!(holder, "SELECT id FROM widget_drafts WHERE id = $1 FOR UPDATE", [draft.id])

    upload =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Authoring.put_asset(org_id, nil, widget.id, "images", "logo", "logo.png", @png)
      end)

    await_lock_waiters(1)
    target = network_fixture()

    # Registered after the setup's cleanup, so it runs first.
    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)
      Repo.delete_all(from(w in Widget, where: w.organization_id == ^org_id))
      Repo.delete_all(from(o in Castmill.Organizations.Organization, where: o.id == ^org_id))

      Repo.update_all(from(n in Castmill.Networks.Network, where: n.id == ^target.id),
        set: [default_plan_id: nil]
      )

      Repo.delete_all(from(p in Castmill.Quotas.Plan, where: p.network_id == ^target.id))
      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^target.id))
      Sandbox.checkin(Repo)
    end)

    # The move waits for the upload, which has locked the organization.
    move =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        Castmill.Organizations.update_organization(organization, %{network_id: target.id})
      end)

    await_lock_waiters(2)
    Postgrex.query!(holder, "COMMIT", [])

    assert {:ok, %{draft: %{asset_keys: [key]}}} = Task.await(upload, 10_000)
    assert {:ok, _} = Task.await(move, 10_000)
    assert Repo.get!(Castmill.Widgets.WidgetStoredAsset, key).network_id == target.id
  end

  # Locks the organization in another session, as its deletion does first,
  # runs `fun` until it waits for that lock, checks it holds none of the locks
  # the deletion takes next (`free_sql` runs without waiting), and lets it go on.
  defp waits_for_organization(organization, free_sql, fun) do
    holder = start_holder()
    Postgrex.query!(holder, "BEGIN", [])

    Postgrex.query!(holder, "SELECT id FROM organizations WHERE id = $1 FOR UPDATE", [
      Ecto.UUID.dump!(organization.id)
    ])

    task =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        fun.()
      end)

    await_lock_waiters(1)
    {sql, params} = free_sql
    assert %{rows: [[true]]} = Postgrex.query!(holder, sql, params)
    Postgrex.query!(holder, "ROLLBACK", [])
    Task.await(task, 10_000)
  end

  test "ops wait for the organization before locking the draft", %{organization: organization} do
    org_id = organization.id

    {:ok, %{widget: widget, draft: draft}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Edited", "starter" => "announcement"})

    free = {"SELECT true FROM widget_drafts WHERE id = $1 FOR UPDATE NOWAIT", [draft.id]}

    assert {:ok, _} =
             waits_for_organization(organization, free, fn ->
               Authoring.apply_ops(org_id, nil, widget.id, draft.revision, [
                 %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}
               ])
             end)
  end

  test "a create waits for the organization before taking other locks", %{
    organization: organization
  } do
    free = {"SELECT pg_try_advisory_xact_lock(hashtext($1))", ["widget-names"]}

    assert {:ok, _} =
             waits_for_organization(organization, free, fn ->
               Authoring.create_widget(organization.id, nil, %{
                 "name" => "Created",
                 "starter" => "announcement"
               })
             end)
  end

  test "a fixture validated before a concurrent schema change conflicts", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()

    {:ok, %{widget: widget, draft: draft}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Sampled", "starter" => "announcement"})

    # A schema change held open, so the fixture write reads the draft before it.
    schema_change =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, _} =
            Authoring.apply_ops(org_id, nil, widget.id, draft.revision, [
              %{"op" => "add", "path" => "/data_schema/flag", "value" => "boolean"}
            ])

          send(test_pid, :schema_changed)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :schema_changed, 5_000

    fixture =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        send(test_pid, {:session, session()})

        Authoring.put_fixture(org_id, nil, widget.id, "Flags", %{
          "data" => %{"flag" => "yes"}
        })
      end)

    assert_receive {:session, fixture_session}, 5_000
    await_waiting([fixture_session])
    send(schema_change.pid, :finish)
    assert {:ok, :ok} = Task.await(schema_change)

    assert {:error, :conflict, current} = Task.await(fixture, 10_000)
    assert current.data_schema["flag"] == "boolean"
    refute Enum.any?(current.fixtures, &(&1["name"] == "Flags"))
  end

  test "a fixture validated before a concurrent removal of its asset conflicts", %{
    organization: organization
  } do
    org_id = organization.id
    test_pid = self()

    {:ok, %{widget: widget}} =
      Authoring.create_widget(org_id, nil, %{"name" => "Pictured", "starter" => "announcement"})

    {:ok, _} = Authoring.put_asset(org_id, nil, widget.id, "images", "logo", "logo.png", @png)

    # The asset's removal held open, so the fixture write reads the draft before it.
    removal =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, _} = Authoring.delete_asset(org_id, nil, widget.id, "images", "logo")
          send(test_pid, :removed)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :removed, 5_000

    fixture =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        send(test_pid, {:session, session()})

        Authoring.put_fixture(org_id, nil, widget.id, "Pictured", %{
          "options" => %{"title" => "{{asset:images.logo}}"}
        })
      end)

    assert_receive {:session, fixture_session}, 5_000
    await_waiting([fixture_session])
    send(removal.pid, :finish)
    assert {:ok, :ok} = Task.await(removal)

    assert {:error, :conflict, current} = Task.await(fixture, 10_000)
    assert current.assets["images"] == %{}
    refute Enum.any?(current.fixtures, &(&1["name"] == "Pictured"))
  end

  describe "an organization losing its widget while an operation waits for its lock" do
    setup %{organization: organization} do
      {:ok, %{widget: widget, draft: draft}} =
        Authoring.create_widget(organization.id, nil, %{
          "name" => "Transferred",
          "starter" => "announcement"
        })

      {:ok, _} = Authoring.publish(organization.id, nil, widget.id, draft.revision)

      {:ok, %{draft: draft}} =
        Authoring.put_asset(organization.id, nil, widget.id, "images", "logo", "logo.png", @png)

      %{widget: Repo.get!(Widget, widget.id), revision: draft.revision}
    end

    test "can't read (or create) its draft", ctx do
      Repo.delete_all(from(d in WidgetDraft, where: d.widget_id == ^ctx.widget.id))

      assert {:error, :not_found} =
               after_transfer(ctx, &Authoring.get_draft(&1, ctx.widget.id))

      refute Repo.get_by(WidgetDraft, widget_id: ctx.widget.id)
    end

    test "can't apply ops", ctx do
      op = %{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}

      assert {:error, :not_found} =
               after_transfer(
                 ctx,
                 &Authoring.apply_ops(&1, nil, ctx.widget.id, ctx.revision, [op])
               )

      assert_draft_unchanged(ctx)
    end

    test "can't write fixtures", ctx do
      assert {:error, :not_found} =
               after_transfer(ctx, &Authoring.put_fixture(&1, nil, ctx.widget.id, "Other", %{}))

      assert_draft_unchanged(ctx)
    end

    test "can't update its details", ctx do
      assert {:error, :not_found} =
               after_transfer(
                 ctx,
                 &Authoring.update_details(&1, nil, ctx.widget.id, %{"name" => "Taken"})
               )

      assert Repo.get!(Widget, ctx.widget.id).name == ctx.widget.name
    end

    test "can't discard its draft", ctx do
      assert {:error, :not_found} =
               after_transfer(ctx, &Authoring.discard_draft(&1, nil, ctx.widget.id))

      assert_draft_unchanged(ctx)
    end

    test "can't publish it", ctx do
      assert {:error, :not_found} =
               after_transfer(ctx, &Authoring.publish(&1, nil, ctx.widget.id, ctx.revision))

      assert Repo.aggregate(
               from(p in WidgetPackage, where: p.widget_id == ^ctx.widget.id),
               :count
             ) ==
               1
    end

    test "can't upload or delete assets", ctx do
      assert {:error, :not_found} =
               after_transfer(
                 ctx,
                 &Authoring.put_asset(&1, nil, ctx.widget.id, "images", "new", "new.png", @png)
               )

      assert_draft_unchanged(ctx)

      # Transferred back, for a second run.
      {:ok, _} = Widgets.set_widget_scope(ctx.widget, %{organization_id: ctx.organization.id})
      widget = Repo.get!(Widget, ctx.widget.id)

      assert {:error, :not_found} =
               after_transfer(
                 %{ctx | widget: widget},
                 &Authoring.delete_asset(&1, nil, widget.id, "images", "logo")
               )

      assert_draft_unchanged(ctx)
    end
  end

  # Runs `operation.(organization_id)` while the widget's transfer to `other`
  # is uncommitted, so the operation passes its first ownership check and waits
  # for the widget's lock; then commits the transfer and returns the result.
  defp after_transfer(%{organization: organization, other: other, widget: widget}, operation) do
    test_pid = self()

    move =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)

        Repo.transaction(fn ->
          {:ok, _} = Widgets.set_widget_scope(widget, %{organization_id: other.id})
          send(test_pid, :moved)
          receive do: (:finish -> :ok)
        end)
      end)

    assert_receive :moved, 5_000

    task =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        operation.(organization.id)
      end)

    await_lock_waiters(1)
    send(move.pid, :finish)
    assert {:ok, _} = Task.await(move)
    Task.await(task, 10_000)
  end

  defp assert_draft_unchanged(%{widget: widget, revision: revision}),
    do: assert(Repo.get_by!(WidgetDraft, widget_id: widget.id).revision == revision)
end
