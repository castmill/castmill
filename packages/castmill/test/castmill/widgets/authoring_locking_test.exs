defmodule Castmill.Widgets.AuthoringLockingTest do
  @moduledoc """
  Draft writes racing a publish. Runs outside the SQL sandbox so the sessions
  see each other's data and locks; it deletes what it creates.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Repo
  alias Castmill.Widgets.{Authoring, WidgetPackage}
  alias Ecto.Adapters.SQL.Sandbox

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
end
