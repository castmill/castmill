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

        Authoring.put_fixture(org_id, nil, widget.id, "Flags", %{
          "data" => %{"flag" => "yes"}
        })
      end)

    await_lock_waiters(1)
    send(schema_change.pid, :finish)
    assert {:ok, :ok} = Task.await(schema_change)

    assert {:error, :conflict, current} = Task.await(fixture, 10_000)
    assert current.data_schema["flag"] == "boolean"
    refute Enum.any?(current.fixtures, &(&1["name"] == "Flags"))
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
