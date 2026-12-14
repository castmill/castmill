defmodule Castmill.Widgets.WidgetDeletionAssetsTest do
  # Not async: assets use the in-process public storage fake.
  use Castmill.DataCase, async: false

  import Ecto.Query, only: [from: 2]
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Repo
  alias Castmill.Widgets.{Authoring, Packages, WidgetDeferredAsset, WidgetStoredAsset}

  @png <<0x89, "PNG", 13, 10, 26, 10>>

  setup do
    Castmill.PublicStorage.Fake.install()
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})

    {:ok, %{widget: widget}} =
      Authoring.create_widget(organization.id, user.id, %{
        "name" => "Promo #{System.unique_integer([:positive])}",
        "starter" => "announcement"
      })

    {:ok, %{draft: draft}} =
      Authoring.put_asset(organization.id, user.id, widget.id, "images", "logo", "a.png", @png)

    %{organization: organization, widget: widget, key: draft.assets["images"]["logo"]["key"]}
  end

  defp deferred?(key), do: Repo.exists?(from(a in WidgetDeferredAsset, where: a.key == ^key))

  defp stored?(key) do
    Map.has_key?(Castmill.PublicStorage.Fake.files(), key) and
      Repo.exists?(from(a in WidgetStoredAsset, where: a.key == ^key))
  end

  test "deleting an organization widget defers its assets with the deletion", ctx do
    refute deferred?(ctx.key)

    assert {:ok, keys} = Packages.delete_organization_widget(ctx.organization.id, ctx.widget)
    assert ctx.key in keys

    # The caller never got to release them (e.g. its process exited after the
    # deletion committed): the deferred keys outlive the widget's rows.
    assert deferred?(ctx.key)
    assert stored?(ctx.key)

    # So the daily sweep releases them.
    Packages.release_deferred_assets()
    refute stored?(ctx.key)
    refute deferred?(ctx.key)
  end

  test "a deletion that fails after deferring rolls the deferral back", ctx do
    # The widget row refuses deletion, so delete_widget_with_cascade fails
    # after the asset keys were deferred in the same transaction.
    Repo.query!("""
    CREATE FUNCTION pg_temp.refuse_widget_delete() RETURNS trigger AS $$
    BEGIN RAISE EXCEPTION 'widget deletion refused'; END $$ LANGUAGE plpgsql
    """)

    Repo.query!("""
    CREATE TRIGGER refuse_widget_delete BEFORE DELETE ON widgets
    FOR EACH ROW EXECUTE FUNCTION pg_temp.refuse_widget_delete()
    """)

    assert_raise Postgrex.Error, ~r/widget deletion refused/, fn ->
      Packages.delete_organization_widget(ctx.organization.id, ctx.widget)
    end

    refute deferred?(ctx.key)
    Packages.release_deferred_assets()
    assert stored?(ctx.key)
  end

  test "a deletion of another organization's widget defers nothing", ctx do
    other = organization_fixture(%{network_id: network_fixture().id})

    assert Packages.delete_organization_widget(other.id, ctx.widget) == {:error, :not_found}

    refute deferred?(ctx.key)
    Packages.release_deferred_assets()
    assert stored?(ctx.key)
  end
end
