defmodule Castmill.OsDisplaysTest do
  use Castmill.DataCase, async: true

  alias Castmill.OsDisplays

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.DevicesFixtures

  @host String.duplicate("ab", 16)
  @other_host String.duplicate("cd", 16)

  defp device(org, hardware_id, name \\ "Screen") do
    {:ok, registration} = device_registration_fixture(%{hardware_id: hardware_id})

    {:ok, {device, _token}} =
      Castmill.Devices.register_device(org.id, registration.pincode, %{name: name})

    device
  end

  defp report(overrides \\ %{}) do
    Map.merge(
      %{
        "host" => @host,
        "revision" => 0,
        "outputs" =>
          for n <- 1..4 do
            %{
              "name" => "HDMI-A-#{n}",
              "connected" => n <= 3,
              "mode" => "1920x1080@60",
              "device" => true
            }
          end,
        "walls" => [],
        "errors" => []
      },
      overrides
    )
  end

  defp wall(outputs, grid \\ "2x1"),
    do: %{"grid" => grid, "outputs" => outputs, "bezel" => [40, 0]}

  setup do
    network = network_fixture()
    org = organization_fixture(%{network_id: network.id})
    first = device(org, "#{@host}-HDMI-A-1", "Left")
    %{network: network, org: org, first: first}
  end

  describe "reports" do
    test "are stored for the PC the device registered with", %{first: first} do
      assert {:ok, device} = OsDisplays.record_report(first.id, report())
      assert length(device.displays_report["outputs"]) == 4
      assert device.displays_report["received_at"]

      # Another PC's ID in the report: refused, nothing stored.
      assert {:error, :host_mismatch} =
               OsDisplays.record_report(
                 first.id,
                 report(%{"host" => @other_host, "revision" => 9})
               )

      assert Castmill.Devices.get_device(first.id).displays_report["revision"] == 0
    end

    test "are refused from devices that aren't Castmill OS devices and when malformed",
         %{org: org, first: first} do
      plain = device(org, "some-android-box")
      assert {:error, :not_castmill_os} = OsDisplays.record_report(plain.id, report())
      assert OsDisplays.view(plain) == nil

      assert {:error, {:invalid, "outputs"}} =
               OsDisplays.record_report(first.id, report(%{"outputs" => [%{"name" => "../x"}]}))

      assert {:error, {:invalid, "revision"}} =
               OsDisplays.record_report(first.id, report(%{"revision" => "1"}))
    end
  end

  describe "the Screens view" do
    test "numbers the outputs and shows the organization's devices on them",
         %{org: org, first: first} do
      assert OsDisplays.view(first) == nil
      second = device(org, "#{@host}-HDMI-A-2", "Right")
      {:ok, first} = OsDisplays.record_report(first.id, report())

      view = OsDisplays.view(first)
      assert view.host == @host
      assert view.output == "HDMI-A-1"
      assert Enum.map(view.outputs, & &1.number) == [1, 2, 3, 4]
      assert [%{device: %{name: "Left"}}, %{device: %{id: id}}, %{device: nil}, _] = view.outputs
      assert id == second.id
      assert Enum.map(view.outputs, & &1.connected) == [true, true, true, false]
      refute Enum.any?(view.outputs, & &1.in_use)
      assert view.walls == []
      refute view.pending
    end

    test "hides another organization's devices and marks their outputs as in use",
         %{network: network, first: first} do
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      device(other_org, "#{@host}-HDMI-A-3", "Theirs")
      {:ok, first} = OsDisplays.record_report(first.id, report())

      view = OsDisplays.view(first)

      assert [%{in_use: false}, %{in_use: false}, %{in_use: true, device: nil}, %{in_use: false}] =
               view.outputs
    end
  end

  describe "set_walls/2" do
    setup %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report())
      %{first: first}
    end

    test "stores the layout with a new revision and pushes all of it", %{first: first} do
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      assert {:ok, view} = OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-2"])])
      assert view.revision == 1
      assert view.pending

      assert [%{"grid" => "2x1", "outputs" => ["HDMI-A-1", "HDMI-A-2"], "bezel" => [40, 0]}] =
               view.walls

      assert_receive %{event: "displays", payload: %{host: @host, revision: 1, walls: [_]}}

      # A second wall: the message carries both.
      both = [wall(["HDMI-A-1", "HDMI-A-2"]), wall(["HDMI-A-3", "HDMI-A-4"], "1x2")]
      assert {:ok, %{revision: 2}} = OsDisplays.set_walls(first, both)
      assert_receive %{event: "displays", payload: %{revision: 2, walls: [_, _]}}

      # The PC confirmed: no longer pending.
      {:ok, first} =
        OsDisplays.record_report(first.id, report(%{"revision" => 2, "walls" => both}))

      refute OsDisplays.view(first).pending
    end

    test "needs a list: nothing at all doesn't remove the walls", %{first: first} do
      assert {:ok, _} = OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-2"])])
      assert {:error, {:invalid, "walls"}} = OsDisplays.set_walls(first, nil)
      assert {:error, {:invalid, "walls"}} = OsDisplays.set_walls(first, %{})
      assert [_] = OsDisplays.view(first).walls
    end

    test "the first change keeps a wall another organization already runs",
         %{network: network, first: first} do
      # Set up on the device itself: Castmill has no layout for the PC yet.
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      device(other_org, "#{@host}-HDMI-A-3", "Theirs")
      running = wall(["HDMI-A-3", "HDMI-A-4"])
      {:ok, first} = OsDisplays.record_report(first.id, report(%{"walls" => [running]}))

      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")
      assert {:ok, _} = OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-2"])])
      assert_receive %{event: "displays", payload: %{walls: walls}}

      assert Enum.map(walls, & &1["outputs"]) == [
               ["HDMI-A-3", "HDMI-A-4"],
               ["HDMI-A-1", "HDMI-A-2"]
             ]
    end

    test "an output in a wall another organization saved is taken before the PC reports it",
         %{network: network, first: first} do
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      theirs = device(other_org, "#{@host}-HDMI-A-3", "Theirs")
      {:ok, theirs} = OsDisplays.record_report(theirs.id, report())
      # They take the free output 4 into their wall; the PC hasn't reported it.
      assert {:ok, _} = OsDisplays.set_walls(theirs, [wall(["HDMI-A-3", "HDMI-A-4"])])

      assert Enum.map(OsDisplays.view(first).outputs, & &1.in_use) == [false, false, true, true]

      assert {:error, :output_not_available} =
               OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-4"])])
    end

    test "goes above the revision the PC runs", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report(%{"revision" => 7}))
      assert {:ok, %{revision: 8}} = OsDisplays.set_walls(first, [])
    end

    test "refuses invalid walls", %{first: first} do
      assert {:error, {:invalid, "walls"}} = OsDisplays.set_walls(first, [wall(["HDMI-A-1"])])

      assert {:error, {:invalid, "walls"}} =
               OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-1"])])

      assert {:error, {:invalid, "walls"}} =
               OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-2"], "5x1")])

      assert {:error, :output_not_available} =
               OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-9"])])

      assert {:error, :output_in_two_walls} =
               OsDisplays.set_walls(first, [
                 wall(["HDMI-A-1", "HDMI-A-2"]),
                 wall(["HDMI-A-2", "HDMI-A-3"])
               ])

      assert Castmill.Repo.all(Castmill.OsDisplays.Layout) == []
    end

    test "can't take an output of another organization, and keeps that organization's wall",
         %{network: network, first: first} do
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      theirs = device(other_org, "#{@host}-HDMI-A-3", "Theirs")
      {:ok, theirs} = OsDisplays.record_report(theirs.id, report())

      assert {:error, :output_not_available} =
               OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-3"])])

      # The other organization builds a wall on its outputs.
      assert {:ok, %{revision: 1}} =
               OsDisplays.set_walls(theirs, [wall(["HDMI-A-3", "HDMI-A-4"])])

      their_wall = wall(["HDMI-A-3", "HDMI-A-4"])

      {:ok, first} =
        OsDisplays.record_report(first.id, report(%{"revision" => 1, "walls" => [their_wall]}))

      # Its outputs are in use here, its wall isn't shown, and a change here
      # sends the PC both walls.
      view = OsDisplays.view(first)
      assert Enum.map(view.outputs, & &1.in_use) == [false, false, true, true]
      assert view.walls == []

      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      assert {:ok, %{revision: 2, walls: [_]}} =
               OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-2"])])

      assert_receive %{event: "displays", payload: %{revision: 2, walls: walls}}

      assert Enum.map(walls, & &1["outputs"]) == [
               ["HDMI-A-3", "HDMI-A-4"],
               ["HDMI-A-1", "HDMI-A-2"]
             ]
    end
  end

  describe "sync/1 and identify/1" do
    test "a joining device gets the layout only if the PC runs an older one", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report())
      {:ok, _} = OsDisplays.set_walls(first, [wall(["HDMI-A-1", "HDMI-A-2"])])
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      OsDisplays.sync(first.id)
      assert_receive %{event: "displays", payload: %{revision: 1}}

      {:ok, _} = OsDisplays.record_report(first.id, report(%{"revision" => 1}))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50
    end

    test "identify names only the outputs the organization may change",
         %{network: network, first: first} do
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      device(other_org, "#{@host}-HDMI-A-2", "Theirs")
      {:ok, first} = OsDisplays.record_report(first.id, report())
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      assert :ok = OsDisplays.identify(first)
      assert_receive %{event: "identify", payload: %{outputs: outputs}}
      assert outputs == %{"HDMI-A-1" => 1, "HDMI-A-3" => 3, "HDMI-A-4" => 4}
    end
  end
end
