defmodule CastmillWeb.ResourceUpdatesChannelTest do
  use CastmillWeb.ChannelCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.MediasFixtures

  alias Castmill.{Organizations, Repo}
  alias CastmillWeb.ResourceUpdatesChannel

  test "an already joined socket stops forwarding after membership expires" do
    network = network_fixture()
    org = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{network_id: network.id})
    {:ok, _} = Organizations.add_user(org.id, user.id, :admin)
    media = media_fixture(%{organization_id: org.id})

    {:ok, _, socket} =
      CastmillWeb.UserSocket
      |> socket(user.id, %{user: user})
      |> subscribe_and_join(ResourceUpdatesChannel, "resource:media:#{media.id}")

    assert {:noreply, _} = ResourceUpdatesChannel.handle_info(%{progress: 1}, socket)
    assert_push "update", %{progress: 1}

    membership = Organizations.get_organizations_user(org.id, user.id)

    membership
    |> Ecto.Changeset.change(
      expires_at: DateTime.utc_now() |> DateTime.add(-60) |> DateTime.truncate(:second)
    )
    |> Repo.update!()

    assert {:stop, :normal, _} = ResourceUpdatesChannel.handle_info(%{progress: 2}, socket)
    refute_push "update", %{progress: 2}
  end
end
