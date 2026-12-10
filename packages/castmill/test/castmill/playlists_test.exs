defmodule Castmill.PlaylistsTest do
  use Castmill.DataCase

  alias Castmill.Resources.Playlist
  alias Castmill.Files

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures
  import Castmill.MediasFixtures
  import Castmill.FilesFixtures

  @moduletag :playlist_data_case

  alias Castmill.Resources

  describe "playlists" do
    test "get_playlist/1 includes the network's display locale for template formatting" do
      network = network_fixture(%{default_locale: "sv"})
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})

      fetched = Resources.get_playlist(playlist.id)

      assert fetched.locale == "sv"
      assert fetched |> Jason.encode!() |> Jason.decode!() |> Map.get("locale") == "sv"

      # Playlists not loaded for playback carry no locale.
      refute playlist |> Jason.encode!() |> Jason.decode!() |> Map.has_key?("locale")
    end

    test "get_playlist/1 applies data_schema defaults and skips shorthand type fields" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})

      widget =
        widget_fixture(%{
          data_schema: %{
            "count" => "number",
            "title" => %{"type" => "string", "default" => "Hello"}
          }
        })

      {:ok, _item} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)

      [item] = Resources.get_playlist(playlist.id).items

      assert item.config.data == %{"title" => "Hello"}
    end

    test "get_playlist/1 loads playlists with an RSS News item" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("rss-news")

      assert Castmill.Widgets.Schema.validate_schema(widget.data_schema) == {:ok, nil}

      {:ok, _item} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)

      assert [%{widget: %{slug: "rss-news"}}] = Resources.get_playlist(playlist.id).items
    end

    test "list_playlists/1 returns all playlists" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})

      assert Resources.list_resources(Playlist, %{organization_id: organization.id}) == [playlist]
    end

    test "insert_item_into_playlist/6 inserts items at the begining of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item4} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == Enum.map([item4, item3, item2, item1], fn item -> item.id end)
    end

    test "insert_item_into_playlist/6 inserts items at the end of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, item1.id, widget.id, 0, 423)

      {:ok, item3} =
        Resources.insert_item_into_playlist(playlist.id, item2.id, widget.id, 0, 1231)

      {:ok, item4} =
        Resources.insert_item_into_playlist(playlist.id, item3.id, widget.id, 0, 8675)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == Enum.map([item1, item2, item3, item4], fn item -> item.id end)
    end

    test "insert_item_into_playlist/6 inserts items in random orders in the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, item1.id, widget.id, 0, 423)

      {:ok, item3} =
        Resources.insert_item_into_playlist(playlist.id, item1.id, widget.id, 0, 1231)

      {:ok, item4} =
        Resources.insert_item_into_playlist(playlist.id, item2.id, widget.id, 0, 8675)

      {:ok, item5} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item6} = Resources.insert_item_into_playlist(playlist.id, item3.id, widget.id, 0, 423)

      {:ok, item7} =
        Resources.insert_item_into_playlist(playlist.id, item2.id, widget.id, 0, 1231)

      {:ok, item8} =
        Resources.insert_item_into_playlist(playlist.id, item5.id, widget.id, 0, 8675)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)

      assert playlist_items ==
               Enum.map([item5, item8, item1, item3, item6, item2, item7, item4], fn item ->
                 item.id
               end)
    end

    test "remove_item_from_playlist/1 removes one item of a playlist of size 1" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)

      Resources.remove_item_from_playlist(playlist.id, item1.id)

      playlist_items = Resources.get_playlist_items(playlist.id)
      assert playlist_items == []
    end

    test "remove_item_from_playlist/1 removes the first item of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)

      Resources.remove_item_from_playlist(playlist.id, item3.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == [item2.id, item1.id]
    end

    test "remove_item_from_playlist/1 removes the last item of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)

      Resources.remove_item_from_playlist(playlist.id, item1.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == [item3.id, item2.id]
    end

    test "remove_item_from_playlist/1 removes items from the middle of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, item1.id, widget.id, 0, 423)

      {:ok, item3} =
        Resources.insert_item_into_playlist(playlist.id, item1.id, widget.id, 0, 1231)

      {:ok, item4} =
        Resources.insert_item_into_playlist(playlist.id, item2.id, widget.id, 0, 8675)

      {:ok, item5} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item6} = Resources.insert_item_into_playlist(playlist.id, item3.id, widget.id, 0, 423)

      {:ok, item7} =
        Resources.insert_item_into_playlist(playlist.id, item2.id, widget.id, 0, 1231)

      {:ok, item8} =
        Resources.insert_item_into_playlist(playlist.id, item5.id, widget.id, 0, 8675)

      Resources.remove_item_from_playlist(playlist.id, item3.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)

      assert playlist_items ==
               Enum.map([item5, item8, item1, item6, item2, item7, item4], fn item -> item.id end)

      Resources.remove_item_from_playlist(playlist.id, item2.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)

      assert playlist_items ==
               Enum.map([item5, item8, item1, item6, item7, item4], fn item -> item.id end)
    end

    test "move_item_in_playlist/2 moves an item from one position to another in the middle of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item8} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item7} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item6} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item5} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      {:ok, item4} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      Resources.move_item_in_playlist(item7.id, item4.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)

      assert playlist_items ==
               Enum.map([item1, item2, item3, item4, item7, item5, item6, item8], fn item ->
                 item.id
               end)
    end

    test "move_item_in_playlist/2 moves an item from one position to the beginning of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item8} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item7} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item6} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item5} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      {:ok, item4} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      Resources.move_item_in_playlist(item5.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)

      assert playlist_items ==
               Enum.map([item5, item1, item2, item3, item4, item6, item7, item8], fn item ->
                 item.id
               end)
    end

    test "move_item_in_playlist/2 moves an item from one position to the end of the playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item8} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item7} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item6} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item5} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      {:ok, item4} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 12345)
      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 423)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      Resources.move_item_in_playlist(item5.id, item8.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)

      assert playlist_items ==
               Enum.map([item1, item2, item3, item4, item6, item7, item8, item5], fn item ->
                 item.id
               end)
    end

    test "move_item_in_playlist/2 swaps items in a playlist composed of 2 items" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      Resources.move_item_in_playlist(item1.id, item2.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == Enum.map([item2, item1], fn item -> item.id end)
    end

    test "move_item_in_playlist/2 moves item to the same position in a playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      Resources.move_item_in_playlist(item1.id, item1.id)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == Enum.map([item1, item2], fn item -> item.id end)
    end

    test "move_item_in_playlist/2 keeps the only item when moving it to the beginning" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)

      assert {:ok, _} = Resources.move_item_in_playlist(item.id)
      assert Enum.map(Resources.get_playlist_items(playlist.id), & &1.id) == [item.id]

      reloaded = Castmill.Repo.get!(Castmill.Resources.PlaylistItem, item.id)
      assert reloaded.prev_item_id == nil
      assert reloaded.next_item_id == nil
    end

    test "move_item_in_playlist/2 moving the first item to the beginning is a no-op" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)

      assert {:ok, _} = Resources.move_item_in_playlist(item1.id, nil)

      assert Enum.map(Resources.get_playlist_items(playlist.id), & &1.id) ==
               Enum.map([item1, item2, item3], & &1.id)
    end

    test "move_item_in_playlist/2 accepts string ids and no-ops when already in place" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item3} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)
      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000)

      assert {:ok, _} =
               Resources.move_item_in_playlist(to_string(item2.id), to_string(item1.id))

      assert {:ok, nil} = Resources.move_item_in_playlist(to_string(item2.id), item2.id)

      assert Enum.map(Resources.get_playlist_items(playlist.id), & &1.id) ==
               Enum.map([item1, item2, item3], & &1.id)

      assert {:ok, _} =
               Resources.move_item_in_playlist(to_string(item1.id), to_string(item3.id))

      assert Enum.map(Resources.get_playlist_items(playlist.id), & &1.id) ==
               Enum.map([item2, item3, item1], & &1.id)
    end

    test "delete_playlist/1 deletes a playlist" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id})
      widget = Castmill.Widgets.get_widget_by_slug("image")

      {:ok, item2} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231)
      {:ok, item1} = Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 8675)

      Resources.delete_playlist(playlist)

      playlist_items = Enum.map(Resources.get_playlist_items(playlist.id), fn item -> item.id end)
      assert playlist_items == []

      assert Repo.get_by(Resources.Playlist, id: playlist.id) == nil
      assert Repo.get_by(Resources.PlaylistItem, id: item1.id) == nil
      assert Repo.get_by(Resources.PlaylistItem, id: item2.id) == nil
    end

    test "count_resources" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      _playlist1 = playlist_fixture(%{organization_id: organization.id, name: "Apples"})
      _playlist2 = playlist_fixture(%{organization_id: organization.id, name: "Bananas"})
      _playlist3 = playlist_fixture(%{organization_id: organization.id, name: "Oranges"})
      _playlist4 = playlist_fixture(%{organization_id: organization.id, name: "Pears"})
      _playlist5 = playlist_fixture(%{organization_id: organization.id, name: "Blueberries"})

      assert Resources.count_resources(Playlist, %{organization_id: organization.id, search: "a"}) ==
               4
    end

    test "transforms playlist items correctly" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist = playlist_fixture(%{organization_id: organization.id, name: "Apples"})
      widget = Castmill.Widgets.get_widget_by_slug("image")
      media = media_fixture(%{organization_id: organization.id, name: "Test Media"})

      {:ok, file} =
        file_fixture(%{
          organization_id: organization.id,
          uri: "https://www.youtube.com/watch?v=1",
          name: "file1"
        })

      assert Files.add_file_to_media(file.id, media.id, "default")

      {:ok, _} =
        Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1231, %{
          "image" => "#{media.id}",
          "duration" => 15
        })

      fetched_playlist = Resources.get_playlist(playlist.id)

      [%{config: %Castmill.Widgets.WidgetConfig{options: options}}] = fetched_playlist.items

      assert %{"image" => %Castmill.Resources.Media{id: fetched_media_id, name: fetched_name}} =
               options

      assert fetched_media_id == media.id
      assert fetched_name == "Test Media"

      assert %{"image" => %{files: %{"default" => %{id: file_id}}}} = options

      assert file_id == file.id
    end
  end

  describe "pagination" do
    @describetag :pagination

    test "list playlists returns the specified number of playlists" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist1 = playlist_fixture(%{organization_id: organization.id})
      playlist2 = playlist_fixture(%{organization_id: organization.id})
      _playlist3 = playlist_fixture(%{organization_id: organization.id})
      _playlist4 = playlist_fixture(%{organization_id: organization.id})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               page: 1,
               page_size: 2,
               search: nil
             }) == [playlist1, playlist2]
    end

    test "list playlists returns all playlists when the limit is greater than the number of playlists" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      playlist1 = playlist_fixture(%{organization_id: organization.id})
      playlist2 = playlist_fixture(%{organization_id: organization.id})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               page: 1,
               page_size: 5,
               search: nil
             }) == [playlist1, playlist2]
    end

    test "list playlists returns the specified number of playlists starting at the specified offset" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      _playlist1 = playlist_fixture(%{organization_id: organization.id})
      _playlist2 = playlist_fixture(%{organization_id: organization.id})
      _playlist3 = playlist_fixture(%{organization_id: organization.id})
      playlist4 = playlist_fixture(%{organization_id: organization.id})
      playlist5 = playlist_fixture(%{organization_id: organization.id})
      playlist6 = playlist_fixture(%{organization_id: organization.id})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               page: 2,
               page_size: 3,
               search: nil
             }) == [
               playlist4,
               playlist5,
               playlist6
             ]
    end

    test "list playlists returns the remaining playlists when limit + offset is greater than the number of playlists" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      _playlist1 = playlist_fixture(%{organization_id: organization.id})
      _playlist2 = playlist_fixture(%{organization_id: organization.id})
      _playlist3 = playlist_fixture(%{organization_id: organization.id})
      playlist4 = playlist_fixture(%{organization_id: organization.id})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               page_size: 3,
               page: 2,
               search: nil
             }) == [playlist4]
    end
  end

  describe "filter" do
    @describetag :filter

    test "list playlists returns the playlists that match the specified filter" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      _playlist1 = playlist_fixture(%{organization_id: organization.id, name: "Apples"})
      playlist2 = playlist_fixture(%{organization_id: organization.id, name: "Bananas"})
      _playlist3 = playlist_fixture(%{organization_id: organization.id, name: "Oranges"})
      _playlist4 = playlist_fixture(%{organization_id: organization.id, name: "Pears"})
      playlist5 = playlist_fixture(%{organization_id: organization.id, name: "Blueberries"})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               search: "B",
               page: 1,
               page_size: 10
             }) == [
               playlist2,
               playlist5
             ]

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               search: "Bl",
               page: 1,
               page_size: 10
             }) == [playlist5]

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               search: "Bla",
               page: 1,
               page_size: 10
             }) == []
    end

    test "list playlists filter is case insensitive" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      _playlist1 = playlist_fixture(%{organization_id: organization.id, name: "Apples"})
      _playlist2 = playlist_fixture(%{organization_id: organization.id, name: "Bananas"})
      playlist3 = playlist_fixture(%{organization_id: organization.id, name: "Oranges"})
      _playlist4 = playlist_fixture(%{organization_id: organization.id, name: "Pears"})
      _playlist5 = playlist_fixture(%{organization_id: organization.id, name: "Blueberries"})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               search: "or",
               page: 1,
               page_size: 10
             }) == [playlist3]
    end

    test "list playlists matches within name" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})
      _playlist1 = playlist_fixture(%{organization_id: organization.id, name: "Apples"})
      playlist2 = playlist_fixture(%{organization_id: organization.id, name: "Bananas"})
      _playlist3 = playlist_fixture(%{organization_id: organization.id, name: "Oranges"})
      _playlist4 = playlist_fixture(%{organization_id: organization.id, name: "Pears"})
      _playlist5 = playlist_fixture(%{organization_id: organization.id, name: "Blueberries"})

      assert Resources.list_resources(Playlist, %{
               organization_id: organization.id,
               search: "ana",
               page: 1,
               page_size: 10
             }) == [playlist2]
    end
  end

  describe "playlist aspect ratio validation" do
    test "accepts valid aspect ratio" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      playlist =
        playlist_fixture(%{
          organization_id: organization.id,
          settings: %{aspect_ratio: %{width: 16, height: 9}}
        })

      # Verify playlist was created with settings
      assert playlist.settings != nil
      assert is_map(playlist.settings)
    end

    test "updates playlist aspect ratio" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      playlist =
        playlist_fixture(%{
          organization_id: organization.id,
          settings: %{aspect_ratio: %{width: 16, height: 9}}
        })

      {:ok, updated_playlist} =
        Castmill.Resources.update(playlist, %{
          settings: %{aspect_ratio: %{width: 9, height: 16}}
        })

      # Verify update succeeded
      assert updated_playlist.settings != nil
      assert is_map(updated_playlist.settings)
    end
  end

  describe "playlist item transition validation" do
    alias Castmill.Resources.PlaylistItem

    defp item_changeset(transition) do
      PlaylistItem.changeset(%PlaylistItem{}, %{
        "duration" => 10_000,
        "offset" => 0,
        "playlist_id" => 1,
        "transition" => transition
      })
    end

    test "accepts an override, none or nil for the playlist transition" do
      assert item_changeset(%{"type" => "cube", "duration" => "short"}).valid?
      assert item_changeset(%{"type" => "none"}).valid?
      assert item_changeset(nil).valid?
    end

    test "rejects invalid overrides" do
      for transition <- [%{"type" => "zoom"}, %{"type" => "flip", "duration" => 5}] do
        changeset = item_changeset(transition)
        refute changeset.valid?
        assert {_, _} = changeset.errors[:transition]
      end
    end
  end

  describe "playlist transition validation" do
    alias Castmill.Resources.Playlist

    defp transition_changeset(transition) do
      Playlist.changeset(%Playlist{}, %{
        "name" => "Playlist",
        "organization_id" => Ecto.UUID.generate(),
        "settings" => %{
          "aspect_ratio" => %{"width" => 16, "height" => 9},
          "transition" => transition
        }
      })
    end

    test "accepts string-keyed settings without a transition" do
      changeset =
        Playlist.changeset(%Playlist{}, %{
          "name" => "Playlist",
          "organization_id" => Ecto.UUID.generate(),
          "settings" => %{"aspect_ratio" => %{"width" => 16, "height" => 9}}
        })

      assert changeset.valid?
    end

    test "accepts every transition type and duration" do
      for type <- ["none", "crossfade", "sweep-right", "side-scroll", "flip", "cube"],
          duration <- ["short", "medium", "long"] do
        assert transition_changeset(%{"type" => type, "duration" => duration}).valid?
      end

      assert transition_changeset(%{"type" => "crossfade"}).valid?
      assert transition_changeset(nil).valid?
    end

    test "accepts atom keys" do
      changeset =
        Playlist.changeset(%Playlist{}, %{
          name: "Playlist",
          organization_id: Ecto.UUID.generate(),
          settings: %{transition: %{type: "sweep-right", duration: "long"}}
        })

      assert changeset.valid?
    end

    test "rejects unknown types, durations and fields" do
      for transition <- [
            %{"type" => "zoom", "duration" => "short"},
            %{"duration" => "short"},
            %{"type" => "crossfade", "duration" => 1000},
            %{"type" => "crossfade", "duration" => "short", "ease" => "linear"},
            "crossfade"
          ] do
        changeset = transition_changeset(transition)
        refute changeset.valid?
        assert {_, _} = changeset.errors[:settings]
      end
    end

    test "persists the transition and keeps other settings" do
      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      playlist =
        playlist_fixture(%{
          organization_id: organization.id,
          settings: %{"aspect_ratio" => %{"width" => 16, "height" => 9}}
        })

      {:ok, updated} =
        Castmill.Resources.update(playlist, %{
          settings:
            Map.put(playlist.settings, "transition", %{
              "type" => "crossfade",
              "duration" => "short"
            })
        })

      assert updated.settings["transition"] == %{"type" => "crossfade", "duration" => "short"}
      assert updated.settings["aspect_ratio"] == %{"width" => 16, "height" => 9}

      assert {:error, _} =
               Castmill.Resources.update(updated, %{
                 settings: %{"transition" => %{"type" => "wipe", "duration" => "short"}}
               })
    end
  end
end
