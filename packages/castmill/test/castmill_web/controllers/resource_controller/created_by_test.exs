defmodule CastmillWeb.ResourceController.CreatedByTest do
  # Resources record the user who created them, and the dashboard lists show
  # it (see Castmill.Resources.Creator).
  use CastmillWeb.ConnCase, async: true

  alias Castmill.Repo
  alias Castmill.Resources.Playlist

  import Castmill.AccountsFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id, name: "Ada Lovelace"})

    access_token =
      access_token_fixture(%{
        secret: "creator:#{System.unique_integer([:positive])}",
        user_id: user.id,
        is_root: true
      })

    conn =
      conn
      |> put_req_header("accept", "application/json")
      |> put_req_header("authorization", "Bearer #{access_token.secret}")

    {:ok, conn: conn, user: user, organization: organization}
  end

  defp list(conn, organization, resources) do
    conn
    |> get("/api/organizations/#{organization.id}/#{resources}")
    |> json_response(200)
    |> Map.fetch!("data")
  end

  test "playlists, channels and layouts show who created them", %{
    conn: conn,
    user: user,
    organization: organization
  } do
    creator = %{"id" => user.id, "name" => "Ada Lovelace"}

    for {resources, key, attrs} <- [
          {"playlists", "playlist", %{"name" => "Morning"}},
          {"channels", "channel", %{"name" => "Lobby", "timezone" => "UTC"}},
          {"layouts", "layout", %{"name" => "Split", "aspect_ratio" => "16:9"}}
        ] do
      post(conn, "/api/organizations/#{organization.id}/#{resources}", %{key => attrs})
      |> json_response(201)

      assert [%{"created_by" => ^creator}] =
               conn
               |> list(organization, resources)
               |> Enum.filter(&(&1["name"] == attrs["name"]))
    end
  end

  test "the creator can't be chosen or changed by the client", %{
    conn: conn,
    user: user,
    organization: organization
  } do
    other = user_fixture(%{organization_id: organization.id})

    %{"data" => %{"id" => id}} =
      conn
      |> post("/api/organizations/#{organization.id}/playlists", %{
        "playlist" => %{"name" => "Spoofed", "created_by_id" => other.id}
      })
      |> json_response(201)

    assert Repo.get!(Playlist, id).created_by_id == user.id

    put(conn, "/api/organizations/#{organization.id}/playlists/#{id}", %{
      "update" => %{"name" => "Renamed", "created_by_id" => other.id}
    })

    assert Repo.get!(Playlist, id).created_by_id == user.id
  end

  test "a registered device shows who registered it", %{
    conn: conn,
    user: user,
    organization: organization
  } do
    device_registration_fixture(%{pincode: "CREATOR1"})

    conn
    |> post("/api/organizations/#{organization.id}/devices", %{
      "name" => "Lobby TV",
      "pincode" => "CREATOR1"
    })
    |> json_response(201)

    creator = %{"id" => user.id, "name" => "Ada Lovelace"}

    assert [%{"name" => "Lobby TV", "created_by" => ^creator}] =
             list(conn, organization, "devices")
  end

  test "a device's default channel and playlist have its creator", %{
    conn: conn,
    user: user,
    organization: organization
  } do
    device_registration_fixture(%{pincode: "CREATOR2"})

    {:ok, _} =
      Castmill.Devices.register_device(
        organization.id,
        "CREATOR2",
        %{name: "Hall TV", created_by_id: user.id},
        %{add_default_channel: true}
      )

    creator = %{"id" => user.id, "name" => "Ada Lovelace"}

    assert [%{"name" => "Hall TV Default", "created_by" => ^creator}] =
             list(conn, organization, "channels")

    assert [%{"name" => "Hall TV Default", "created_by" => ^creator}] =
             list(conn, organization, "playlists")
  end

  test "resources stay when their creator is deleted", %{
    conn: conn,
    user: user,
    organization: organization
  } do
    other = user_fixture(%{organization_id: organization.id})

    {:ok, playlist} =
      Castmill.Resources.create_playlist(%{
        name: "Orphan",
        organization_id: organization.id,
        created_by_id: other.id
      })

    Repo.delete!(other)

    assert Repo.get!(Playlist, playlist.id).created_by_id == nil
    assert [%{"name" => "Orphan", "created_by" => nil}] = list(conn, organization, "playlists")
    assert user.id
  end

  test "JSON outside the dashboard lists, e.g. for devices, has no creator", %{
    user: user,
    organization: organization
  } do
    {:ok, playlist} =
      Castmill.Resources.create_playlist(%{
        name: "Player",
        organization_id: organization.id,
        created_by_id: user.id
      })

    refute playlist |> Jason.encode!() |> Jason.decode!() |> Map.has_key?("created_by")
  end
end
