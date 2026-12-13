defmodule CastmillWeb.TagControllerScopeTest do
  @moduledoc """
  Tag endpoints only operate on tags, tag groups and resources of the
  organization in the URL. Records of other organizations are not found.
  """
  use CastmillWeb.ConnCase, async: true

  alias Castmill.Organizations
  alias Castmill.Repo
  alias Castmill.Tags

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.MediasFixtures
  import Castmill.DevicesFixtures
  import Castmill.PlaylistsFixtures
  import Castmill.ChannelsFixtures
  import Castmill.TagsFixtures

  @moduletag :e2e

  @resource_types [
    {:media, "medias"},
    {:device, "devices"},
    {:playlist, "playlists"},
    {:channel, "channels"}
  ]

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    other = organization_fixture(%{network_id: network.id, name: "Other organization"})

    user = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(organization.id, user.id, :admin)

    conn =
      conn
      |> put_req_header("accept", "application/json")
      |> put_bearer_auth(user)

    {:ok, conn: conn, network: network, org: organization, other: other}
  end

  defp create_resource(:media, org), do: media_fixture(%{organization_id: org.id})
  defp create_resource(:device, org), do: device_fixture(%{organization_id: org.id})
  defp create_resource(:playlist, org), do: playlist_fixture(%{organization_id: org.id})

  defp create_resource(:channel, org),
    do: channel_fixture(%{organization_id: org.id, timezone: "Europe/Stockholm"})

  defp tag_ids(type, resource) do
    type
    |> Tags.get_resource_tags(to_string(resource.id))
    |> Enum.map(& &1.id)
    |> Enum.sort()
  end

  defp base(org), do: "/dashboard/organizations/#{org.id}"

  # ==========================================================================
  # Tag groups
  # ==========================================================================

  describe "tag groups of another organization" do
    setup %{other: other} do
      %{group: tag_group_fixture(%{organization_id: other.id, name: "Foreign"})}
    end

    test "are not found when shown", %{conn: conn, org: org, group: group} do
      conn = get(conn, "#{base(org)}/tag-groups/#{group.id}")
      assert %{"error" => "Tag group not found"} = json_response(conn, 404)
    end

    test "are not found when updated", %{conn: conn, org: org, group: group} do
      conn = put(conn, "#{base(org)}/tag-groups/#{group.id}", %{name: "Changed"})
      assert json_response(conn, 404)
      assert Tags.get_tag_group(group.id).name == "Foreign"
    end

    test "are not found when deleted", %{conn: conn, org: org, group: group} do
      conn = delete(conn, "#{base(org)}/tag-groups/#{group.id}")
      assert json_response(conn, 404)
      assert Tags.get_tag_group(group.id)
    end

    test "are rejected when creating a tag", %{conn: conn, org: org, group: group} do
      conn = post(conn, "#{base(org)}/tags", %{name: "New", tag_group_id: group.id})

      assert %{"errors" => %{"tag_group_id" => _}} = json_response(conn, 422)
      assert Tags.list_tags(org.id) == []
    end

    test "are rejected when updating a tag", %{conn: conn, org: org, group: group} do
      tag = tag_fixture(%{organization_id: org.id})

      conn = put(conn, "#{base(org)}/tags/#{tag.id}", %{tag_group_id: group.id})

      assert %{"errors" => %{"tag_group_id" => _}} = json_response(conn, 422)
      assert Tags.get_tag(tag.id).tag_group_id == nil
    end
  end

  describe "tag groups of the same organization" do
    test "can be shown, updated and deleted", %{conn: conn, org: org} do
      group = tag_group_fixture(%{organization_id: org.id, name: "Mine"})

      assert %{"data" => %{"name" => "Mine"}} =
               conn |> get("#{base(org)}/tag-groups/#{group.id}") |> json_response(200)

      assert %{"data" => %{"name" => "Renamed"}} =
               conn
               |> put("#{base(org)}/tag-groups/#{group.id}", %{name: "Renamed"})
               |> json_response(200)

      assert %{"success" => true} =
               conn |> delete("#{base(org)}/tag-groups/#{group.id}") |> json_response(200)
    end

    test "can be assigned when creating and updating tags", %{conn: conn, org: org} do
      group = tag_group_fixture(%{organization_id: org.id})
      group_id = group.id

      assert %{"data" => %{"id" => tag_id, "tag_group_id" => ^group_id}} =
               conn
               |> post("#{base(org)}/tags", %{name: "Grouped", tag_group_id: group.id})
               |> json_response(201)

      assert %{"data" => %{"tag_group_id" => nil}} =
               conn
               |> put("#{base(org)}/tags/#{tag_id}", %{tag_group_id: nil})
               |> json_response(200)

      assert %{"data" => %{"tag_group_id" => ^group_id}} =
               conn
               |> put("#{base(org)}/tags/#{tag_id}", %{tag_group_id: to_string(group.id)})
               |> json_response(200)
    end
  end

  # ==========================================================================
  # Tags
  # ==========================================================================

  describe "tags of another organization" do
    setup %{other: other} do
      %{tag: tag_fixture(%{organization_id: other.id, name: "Foreign"})}
    end

    test "are not found when shown", %{conn: conn, org: org, tag: tag} do
      conn = get(conn, "#{base(org)}/tags/#{tag.id}")
      assert %{"error" => "Tag not found"} = json_response(conn, 404)
    end

    test "are not found when updated", %{conn: conn, org: org, tag: tag} do
      conn = put(conn, "#{base(org)}/tags/#{tag.id}", %{name: "Changed"})
      assert json_response(conn, 404)
      assert Tags.get_tag(tag.id).name == "Foreign"
    end

    test "are not found when deleted", %{conn: conn, org: org, tag: tag} do
      conn = delete(conn, "#{base(org)}/tags/#{tag.id}")
      assert json_response(conn, 404)
      assert Tags.get_tag(tag.id)
    end

    test "are not found when bulk tagging", %{conn: conn, org: org, tag: tag} do
      media = create_resource(:media, org)

      conn =
        post(conn, "#{base(org)}/tags/#{tag.id}/bulk", %{
          resource_type: "media",
          resource_ids: [media.id]
        })

      assert json_response(conn, 404)
      assert tag_ids(:media, media) == []
    end

    test "are not found when bulk untagging", %{conn: conn, org: org, tag: tag} do
      media = create_resource(:media, org)
      {:ok, _} = Tags.tag_resource(tag.id, :media, to_string(media.id))

      conn =
        delete(conn, "#{base(org)}/tags/#{tag.id}/bulk", %{
          resource_type: "media",
          resource_ids: [media.id]
        })

      assert json_response(conn, 404)
      assert tag_ids(:media, media) == [tag.id]
    end

    test "are not in the stats", %{conn: conn, org: org} do
      own = tag_fixture(%{organization_id: org.id})
      own_id = own.id

      assert %{"data" => [%{"tag" => %{"id" => ^own_id}}]} =
               conn |> get("#{base(org)}/tags/stats") |> json_response(200)
    end
  end

  describe "tags of the same organization" do
    test "can be shown, updated and deleted", %{conn: conn, org: org} do
      tag = tag_fixture(%{organization_id: org.id, name: "Mine"})

      assert %{"data" => %{"name" => "Mine"}} =
               conn |> get("#{base(org)}/tags/#{tag.id}") |> json_response(200)

      assert %{"data" => %{"name" => "Renamed"}} =
               conn
               |> put("#{base(org)}/tags/#{tag.id}", %{name: "Renamed"})
               |> json_response(200)

      assert %{"success" => true} =
               conn |> delete("#{base(org)}/tags/#{tag.id}") |> json_response(200)
    end
  end

  # ==========================================================================
  # Resource tags, per resource type
  # ==========================================================================

  for {type, segment} <- @resource_types do
    describe "#{type} resources of another organization" do
      setup %{org: org, other: other} do
        %{
          own_tag: tag_fixture(%{organization_id: org.id}),
          foreign_tag: tag_fixture(%{organization_id: other.id}),
          own_resource: create_resource(unquote(type), org),
          foreign_resource: create_resource(unquote(type), other)
        }
      end

      test "are not found when reading their tags", ctx do
        {:ok, _} =
          Tags.tag_resource(ctx.foreign_tag.id, unquote(type), to_string(ctx.foreign_resource.id))

        conn =
          get(ctx.conn, "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.foreign_resource.id}/tags")

        assert %{"error" => "Resource not found"} = json_response(conn, 404)
      end

      test "are not found when tagging", ctx do
        conn =
          post(
            ctx.conn,
            "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.foreign_resource.id}/tags",
            %{
              tag_id: ctx.own_tag.id
            }
          )

        assert json_response(conn, 404)
        assert tag_ids(unquote(type), ctx.foreign_resource) == []
      end

      test "are not found when untagging", ctx do
        {:ok, _} =
          Tags.tag_resource(ctx.foreign_tag.id, unquote(type), to_string(ctx.foreign_resource.id))

        conn =
          delete(
            ctx.conn,
            "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.foreign_resource.id}/tags/#{ctx.foreign_tag.id}"
          )

        assert json_response(conn, 404)
        assert tag_ids(unquote(type), ctx.foreign_resource) == [ctx.foreign_tag.id]
      end

      test "are not found when setting tags", ctx do
        {:ok, _} =
          Tags.tag_resource(ctx.foreign_tag.id, unquote(type), to_string(ctx.foreign_resource.id))

        conn =
          put(ctx.conn, "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.foreign_resource.id}/tags", %{
            tag_ids: [ctx.own_tag.id]
          })

        assert json_response(conn, 404)
        assert tag_ids(unquote(type), ctx.foreign_resource) == [ctx.foreign_tag.id]
      end

      test "reject the whole bulk tag request", ctx do
        conn =
          post(ctx.conn, "#{base(ctx.org)}/tags/#{ctx.own_tag.id}/bulk", %{
            resource_type: unquote(segment),
            resource_ids: [ctx.own_resource.id, ctx.foreign_resource.id]
          })

        assert %{"error" => _} = json_response(conn, 422)
        assert tag_ids(unquote(type), ctx.own_resource) == []
        assert tag_ids(unquote(type), ctx.foreign_resource) == []
      end

      test "reject the whole bulk untag request", ctx do
        for resource <- [ctx.own_resource, ctx.foreign_resource] do
          {:ok, _} = Tags.tag_resource(ctx.own_tag.id, unquote(type), to_string(resource.id))
        end

        conn =
          delete(ctx.conn, "#{base(ctx.org)}/tags/#{ctx.own_tag.id}/bulk", %{
            resource_type: unquote(segment),
            resource_ids: [ctx.own_resource.id, ctx.foreign_resource.id]
          })

        assert %{"error" => _} = json_response(conn, 422)
        assert tag_ids(unquote(type), ctx.own_resource) == [ctx.own_tag.id]
        assert tag_ids(unquote(type), ctx.foreign_resource) == [ctx.own_tag.id]
      end
    end

    describe "#{type} resources of the same organization" do
      setup %{org: org, other: other} do
        %{
          own_tag: tag_fixture(%{organization_id: org.id}),
          other_own_tag: tag_fixture(%{organization_id: org.id}),
          foreign_tag: tag_fixture(%{organization_id: other.id}),
          resource: create_resource(unquote(type), org)
        }
      end

      test "can be tagged, read, set and untagged", ctx do
        path = "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.resource.id}/tags"
        resource_id = to_string(ctx.resource.id)
        own_tag_id = ctx.own_tag.id

        assert %{"data" => %{"tag_id" => ^own_tag_id, "resource_id" => ^resource_id}} =
                 ctx.conn |> post(path, %{tag_id: own_tag_id}) |> json_response(201)

        assert %{"data" => [%{"id" => ^own_tag_id}]} =
                 ctx.conn |> get(path) |> json_response(200)

        assert %{"data" => [_, _]} =
                 ctx.conn
                 |> put(path, %{tag_ids: [own_tag_id, to_string(ctx.other_own_tag.id)]})
                 |> json_response(200)

        assert tag_ids(unquote(type), ctx.resource) ==
                 Enum.sort([own_tag_id, ctx.other_own_tag.id])

        assert %{"success" => true} =
                 ctx.conn |> delete("#{path}/#{own_tag_id}") |> json_response(200)

        assert tag_ids(unquote(type), ctx.resource) == [ctx.other_own_tag.id]

        assert %{"data" => []} = ctx.conn |> put(path, %{tag_ids: []}) |> json_response(200)
        assert tag_ids(unquote(type), ctx.resource) == []
      end

      test "can be bulk tagged and untagged", ctx do
        second = create_resource(unquote(type), ctx.org)
        bulk_path = "#{base(ctx.org)}/tags/#{ctx.own_tag.id}/bulk"
        body = %{resource_type: unquote(segment), resource_ids: [ctx.resource.id, second.id]}

        assert %{"success" => true, "count" => 2} =
                 ctx.conn |> post(bulk_path, body) |> json_response(200)

        assert tag_ids(unquote(type), second) == [ctx.own_tag.id]

        assert %{"success" => true, "count" => 2} =
                 ctx.conn |> delete(bulk_path, body) |> json_response(200)

        assert tag_ids(unquote(type), ctx.resource) == []
      end

      test "cannot be tagged with tags of another organization", ctx do
        path = "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.resource.id}/tags"

        conn = post(ctx.conn, path, %{tag_id: ctx.foreign_tag.id})
        assert %{"error" => "Tag not found"} = json_response(conn, 404)
        assert tag_ids(unquote(type), ctx.resource) == []
      end

      test "reject setting tags of another organization as a whole", ctx do
        path = "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.resource.id}/tags"
        {:ok, _} = Tags.tag_resource(ctx.own_tag.id, unquote(type), to_string(ctx.resource.id))

        conn = put(ctx.conn, path, %{tag_ids: [ctx.other_own_tag.id, ctx.foreign_tag.id]})

        assert %{"error" => _} = json_response(conn, 422)
        assert tag_ids(unquote(type), ctx.resource) == [ctx.own_tag.id]
      end

      test "keep tags of another organization when untagging by their id", ctx do
        {:ok, _} =
          Tags.tag_resource(ctx.foreign_tag.id, unquote(type), to_string(ctx.resource.id))

        conn =
          delete(
            ctx.conn,
            "#{base(ctx.org)}/#{unquote(segment)}/#{ctx.resource.id}/tags/#{ctx.foreign_tag.id}"
          )

        assert json_response(conn, 404)
        assert tag_ids(unquote(type), ctx.resource) == [ctx.foreign_tag.id]
      end
    end
  end

  # ==========================================================================
  # Malformed input
  # ==========================================================================

  describe "malformed ids" do
    test "are not found", %{conn: conn, org: org} do
      tag = tag_fixture(%{organization_id: org.id})
      media = create_resource(:media, org)

      for path <- [
            "#{base(org)}/tags/abc",
            "#{base(org)}/tag-groups/abc",
            "#{base(org)}/tags/99999999999999999999999",
            "#{base(org)}/medias/abc/tags",
            "#{base(org)}/devices/not-a-uuid/tags",
            "#{base(org)}/devices/123/tags",
            "#{base(org)}/widgets/1/tags"
          ] do
        assert conn |> get(path) |> json_response(404), path
      end

      assert conn
             |> post("#{base(org)}/medias/#{media.id}/tags", %{tag_id: "abc"})
             |> json_response(404)

      assert conn
             |> delete("#{base(org)}/medias/#{media.id}/tags/abc")
             |> json_response(404)

      assert conn
             |> put("#{base(org)}/medias/#{media.id}/tags", %{tag_ids: ["abc"]})
             |> json_response(422)

      assert conn
             |> post("#{base(org)}/tags/abc/bulk", %{resource_type: "media", resource_ids: [1]})
             |> json_response(404)

      assert conn
             |> post("#{base(org)}/tags/#{tag.id}/bulk", %{
               resource_type: "devices",
               resource_ids: ["not-a-uuid"]
             })
             |> json_response(422)

      assert conn
             |> post("#{base(org)}/tags/#{tag.id}/bulk", %{
               resource_type: "widgets",
               resource_ids: [media.id]
             })
             |> json_response(404)

      assert Repo.aggregate(Castmill.Tags.ResourceTag, :count) == 0
    end

    test "that are not strings or integers reject bulk requests", %{conn: conn, org: org} do
      tag = tag_fixture(%{organization_id: org.id})
      media = create_resource(:media, org)
      device = create_resource(:device, org)

      for {resource_type, own_id} <- [{"medias", media.id}, {"devices", device.id}],
          bad_id <- [%{"a" => 1}, [own_id], nil, 1.5, true] do
        body = %{"resource_type" => resource_type, "resource_ids" => [own_id, bad_id]}

        assert conn |> post("#{base(org)}/tags/#{tag.id}/bulk", body) |> json_response(422)
        assert conn |> delete("#{base(org)}/tags/#{tag.id}/bulk", body) |> json_response(422)
      end

      assert Repo.aggregate(Castmill.Tags.ResourceTag, :count) == 0
    end
  end

  describe "resource ids in non-canonical form" do
    test "are stored in canonical form", %{conn: conn, org: org} do
      tag = tag_fixture(%{organization_id: org.id})
      media = create_resource(:media, org)
      device = create_resource(:device, org)
      upper_device_id = String.upcase(device.id)
      padded_media_id = "00#{media.id}"

      assert conn
             |> post("#{base(org)}/devices/#{upper_device_id}/tags", %{tag_id: tag.id})
             |> json_response(201)

      assert conn
             |> post("#{base(org)}/medias/#{padded_media_id}/tags", %{tag_id: tag.id})
             |> json_response(201)

      assert tag_ids(:device, device) == [tag.id]
      assert tag_ids(:media, media) == [tag.id]

      assert %{"data" => [%{"id" => tag_id}]} =
               conn |> get("#{base(org)}/devices/#{upper_device_id}/tags") |> json_response(200)

      assert tag_id == tag.id

      assert conn
             |> delete("#{base(org)}/medias/#{padded_media_id}/tags/#{tag.id}")
             |> json_response(200)

      assert tag_ids(:media, media) == []

      assert conn
             |> put("#{base(org)}/devices/#{upper_device_id}/tags", %{tag_ids: []})
             |> json_response(200)

      assert tag_ids(:device, device) == []
    end

    test "are stored in canonical form by bulk requests", %{conn: conn, org: org} do
      tag = tag_fixture(%{organization_id: org.id})
      media = create_resource(:media, org)
      device = create_resource(:device, org)

      assert %{"count" => 1} =
               conn
               |> post("#{base(org)}/tags/#{tag.id}/bulk", %{
                 resource_type: "devices",
                 resource_ids: [String.upcase(device.id)]
               })
               |> json_response(200)

      assert %{"count" => 1} =
               conn
               |> post("#{base(org)}/tags/#{tag.id}/bulk", %{
                 resource_type: "medias",
                 resource_ids: ["0#{media.id}"]
               })
               |> json_response(200)

      assert tag_ids(:device, device) == [tag.id]
      assert tag_ids(:media, media) == [tag.id]

      assert %{"count" => 1} =
               conn
               |> delete("#{base(org)}/tags/#{tag.id}/bulk", %{
                 resource_type: "medias",
                 resource_ids: ["0#{media.id}"]
               })
               |> json_response(200)

      assert tag_ids(:media, media) == []
    end
  end

  # ==========================================================================
  # Read-only endpoints
  # ==========================================================================

  describe "color palette and stats" do
    setup %{network: network, org: org} do
      member = user_fixture(%{network_id: network.id})
      {:ok, _} = Organizations.add_user(org.id, member.id, :member)
      %{member: member}
    end

    test "are readable by organization members", %{conn: conn, org: org, member: member} do
      conn = put_bearer_auth(conn, member)
      tag_fixture(%{organization_id: org.id})

      assert %{"data" => [_ | _]} = conn |> get("#{base(org)}/tags/colors") |> json_response(200)
      assert %{"data" => [_]} = conn |> get("#{base(org)}/tags/stats") |> json_response(200)
    end

    test "are not readable by users outside the organization", %{
      conn: conn,
      network: network,
      org: org,
      other: other
    } do
      outsider = user_fixture(%{network_id: network.id})
      {:ok, _} = Organizations.add_user(other.id, outsider.id, :admin)
      conn = put_bearer_auth(conn, outsider)

      assert conn |> get("#{base(org)}/tags/colors") |> json_response(403)
      assert conn |> get("#{base(org)}/tags/stats") |> json_response(403)
      assert conn |> get("#{base(other)}/tags/colors") |> json_response(200)
    end
  end
end
