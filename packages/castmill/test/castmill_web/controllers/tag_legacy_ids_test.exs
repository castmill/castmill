defmodule CastmillWeb.TagLegacyIdsTest do
  use CastmillWeb.ConnCase, async: false

  alias Castmill.Organizations
  alias Castmill.Repo
  alias Castmill.Repo.Migrations.NormalizeResourceTagIds
  alias Castmill.Tags
  alias Castmill.Tags.ResourceTag

  import Castmill.DevicesFixtures
  import Castmill.MediasFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.TagsFixtures

  unless Code.ensure_loaded?(NormalizeResourceTagIds) do
    Code.require_file(
      "../../../priv/repo/migrations/20261210100000_normalize_resource_tag_ids.exs",
      __DIR__
    )
  end

  @moduletag :e2e

  test "legacy associations are deduplicated and remain accessible", %{conn: conn} do
    network = network_fixture()
    org = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(org.id, user.id, :admin)
    conn = conn |> put_req_header("accept", "application/json") |> put_bearer_auth(user)

    media = media_fixture(%{organization_id: org.id})
    device = device_fixture(%{organization_id: org.id})
    tag = tag_fixture(%{organization_id: org.id})
    other_tag = tag_fixture(%{organization_id: org.id})
    media_id = to_string(media.id)
    device_id = device.id

    for id <- [media_id, "00#{media_id}", "+0#{media_id}"] do
      {:ok, _} = Tags.tag_resource(tag.id, :media, id)
    end

    {:ok, _} = Tags.tag_resource(other_tag.id, :media, "000#{media_id}")
    {:ok, _} = Tags.tag_resource(tag.id, :device, String.upcase(device_id))
    {:ok, _} = Tags.tag_resource(tag.id, :device, String.replace(device_id, "-", ""))
    {:ok, _} = Tags.tag_resource(other_tag.id, :device, "not-a-uuid")
    {:ok, _} = Tags.tag_resource(other_tag.id, :media, "not-an-integer")

    for _ <- 1..2 do
      Ecto.Migration.Runner.run(
        Repo,
        Repo.config(),
        20_261_210_100_000,
        NormalizeResourceTagIds,
        :forward,
        :up,
        :up,
        log: false
      )
    end

    assert Repo.get_by!(ResourceTag, tag_id: tag.id, resource_type: :media).resource_id ==
             media_id

    assert Repo.get_by!(ResourceTag, tag_id: tag.id, resource_type: :device).resource_id ==
             device_id

    assert Repo.get_by!(ResourceTag,
             tag_id: other_tag.id,
             resource_type: :device,
             resource_id: "not-a-uuid"
           )

    assert Repo.get_by!(ResourceTag,
             tag_id: other_tag.id,
             resource_type: :media,
             resource_id: "not-an-integer"
           )

    assert Tags.get_resource_ids_with_tags(:media, [tag.id, other_tag.id], :all) == [media_id]

    base = "/dashboard/organizations/#{org.id}"
    media_path = "#{base}/medias/#{media_id}/tags"
    device_path = "#{base}/devices/#{device_id}/tags"
    tag_id = tag.id

    assert %{"data" => media_tags} = conn |> get(media_path) |> json_response(200)
    assert Enum.sort(Enum.map(media_tags, & &1["id"])) == Enum.sort([tag.id, other_tag.id])
    assert %{"data" => [%{"id" => ^tag_id}]} = conn |> get(device_path) |> json_response(200)

    assert %{"success" => true} =
             conn |> delete("#{media_path}/#{tag_id}") |> json_response(200)

    assert %{"data" => []} = conn |> put(device_path, %{tag_ids: []}) |> json_response(200)
    assert Tags.get_resource_tags(:device, device_id) == []

    assert %{"count" => 1} =
             conn
             |> delete("#{base}/tags/#{other_tag.id}/bulk", %{
               resource_type: "media",
               resource_ids: [media_id]
             })
             |> json_response(200)

    assert Tags.get_resource_tags(:media, media_id) == []
  end
end
