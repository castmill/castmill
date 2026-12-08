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

      assert {:error, {:invalid, "revision"}} =
               OsDisplays.record_report(first.id, report(%{"revision" => 2_147_483_646}))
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

  describe "set_wall/2" do
    setup %{org: org, first: first} do
      third = device(org, "#{@host}-HDMI-A-3", "Third")
      {:ok, first} = OsDisplays.record_report(first.id, report())
      %{first: first, third: third}
    end

    test "stores the wall with a new revision and pushes the PC's whole layout",
         %{first: first, third: third} do
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      assert {:ok, view} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      assert view.revision == 1
      assert view.pending

      assert [%{"grid" => "2x1", "outputs" => ["HDMI-A-1", "HDMI-A-2"], "bezel" => [40, 0]}] =
               view.walls

      assert_receive %{event: "displays", payload: %{host: @host, revision: 1, walls: [_]}}

      # A wall of another device of the PC: the first one stays, whatever the
      # caller last saw, and the message carries both.
      assert {:ok, %{revision: 2}} =
               OsDisplays.set_wall(third, wall(["HDMI-A-3", "HDMI-A-4"], "1x2"))

      assert_receive %{event: "displays", payload: %{revision: 2, walls: [_, _]}}

      # The PC confirmed: no longer pending.
      both = [wall(["HDMI-A-1", "HDMI-A-2"]), wall(["HDMI-A-3", "HDMI-A-4"], "1x2")]

      {:ok, first} =
        OsDisplays.record_report(first.id, report(%{"revision" => 2, "walls" => both}))

      refute OsDisplays.view(first).pending

      # Removing one leaves the other.
      assert {:ok, %{revision: 3, walls: [%{"outputs" => ["HDMI-A-3", "HDMI-A-4"]}]}} =
               OsDisplays.set_wall(first, nil)
    end

    test "needs the wall or nil", %{first: first} do
      assert {:ok, _} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      assert {:error, {:invalid, "wall"}} = OsDisplays.set_wall(first, [])
      assert {:error, {:invalid, "wall"}} = OsDisplays.set_wall(first, "2x1")
      assert [_] = OsDisplays.view(first).walls
    end

    test "goes above the revision the PC runs", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report(%{"revision" => 7}))
      assert {:ok, %{revision: 8}} = OsDisplays.set_wall(first, nil)
    end

    test "refuses invalid walls", %{first: first, third: third} do
      assert {:error, {:invalid, "walls"}} = OsDisplays.set_wall(first, wall(["HDMI-A-1"]))

      assert {:error, {:invalid, "walls"}} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-1"]))

      assert {:error, {:invalid, "walls"}} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"], "5x1"))

      assert {:error, :output_not_available} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-9"]))

      # A device's wall starts at its own output.
      assert {:error, :not_first_output} =
               OsDisplays.set_wall(first, wall(["HDMI-A-2", "HDMI-A-1"]))

      assert Castmill.Repo.all(Castmill.OsDisplays.Layout) == []

      # An output can't be in two walls.
      assert {:ok, _} = OsDisplays.set_wall(third, wall(["HDMI-A-3", "HDMI-A-2"]))

      assert {:error, :output_in_two_walls} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
    end

    test "the PC's refusal of a layout is shown until the next change", %{first: first} do
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))

      assert {:error, :stale} =
               OsDisplays.record_error(first.id, %{"revision" => 9, "error" => "old"})

      assert :ok =
               OsDisplays.record_error(first.id, %{
                 "revision" => 1,
                 "error" => "wall 1 not used: different modes"
               })

      assert OsDisplays.view(first).errors == ["wall 1 not used: different modes"]
      assert {:ok, %{errors: []}} = OsDisplays.set_wall(first, nil)
    end
  end

  describe "two organizations on one PC" do
    setup %{network: network, first: first} do
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      theirs = device(other_org, "#{@host}-HDMI-A-3", "Theirs")
      {:ok, first} = OsDisplays.record_report(first.id, report())
      {:ok, theirs} = OsDisplays.record_report(theirs.id, report())
      %{first: first, theirs: theirs}
    end

    test "an output of the other organization can't be taken", %{first: first} do
      assert {:error, :output_not_available} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-3"]))
    end

    test "a wall the PC runs for the other organization is kept in what the PC is told",
         %{first: first} do
      their_wall = wall(["HDMI-A-3", "HDMI-A-4"])

      {:ok, first} =
        OsDisplays.record_report(first.id, report(%{"revision" => 1, "walls" => [their_wall]}))

      # Its outputs are in use here and its wall isn't shown.
      view = OsDisplays.view(first)
      assert Enum.map(view.outputs, & &1.in_use) == [false, false, true, true]
      assert view.walls == []

      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      assert {:ok, %{revision: 2, walls: [_]}} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))

      assert_receive %{event: "displays", payload: %{revision: 2, walls: walls}}

      assert Enum.map(walls, & &1["outputs"]) == [
               ["HDMI-A-3", "HDMI-A-4"],
               ["HDMI-A-1", "HDMI-A-2"]
             ]
    end

    test "both change the PC before it reports: different revisions, and the one that lost is sent again",
         %{first: first, theirs: theirs} do
      # Both get revision 1; the PC takes theirs and refuses ours.
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(theirs, wall(["HDMI-A-3", "HDMI-A-4"]))
      their_wall = wall(["HDMI-A-3", "HDMI-A-4"])
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      # While the PC still checks their layout, nothing is sent.
      trial = %{"revision" => 1, "walls" => [their_wall], "trial" => true}
      {:ok, _} = OsDisplays.record_report(first.id, report(trial))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50

      # Settled on revision 1 without our wall: ours is sent again as 2.
      {:ok, _} = OsDisplays.record_report(first.id, report(%{trial | "trial" => false}))
      OsDisplays.sync(first.id)
      assert_receive %{event: "displays", payload: %{revision: 2, walls: walls}}

      assert Enum.map(walls, & &1["outputs"]) == [
               ["HDMI-A-3", "HDMI-A-4"],
               ["HDMI-A-1", "HDMI-A-2"]
             ]

      # Once the PC runs both, nothing more is sent.
      {:ok, _} = OsDisplays.record_report(first.id, report(%{"revision" => 2, "walls" => walls}))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50
    end

    test "a layout the PC undid isn't sent again when the other organization's change runs",
         %{first: first, theirs: theirs} do
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      # The PC tried revision 1 and went back.
      trying = %{"revision" => 1, "trial" => true, "walls" => [wall(["HDMI-A-1", "HDMI-A-2"])]}
      {:ok, _} = OsDisplays.record_report(first.id, report(trying))
      OsDisplays.sync(first.id)

      undone = %{
        "undone" => 1,
        "errors" => ["layout 1 undone: no player on HDMI-A-1 within 1m30s"]
      }

      {:ok, _} = OsDisplays.record_report(first.id, report(undone))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50

      assert OsDisplays.view(first).errors == [
               "layout 1 undone: no player on HDMI-A-1 within 1m30s"
             ]

      # Their change runs as revision 2; ours is still missing, and stays so.
      {:ok, theirs} = OsDisplays.record_report(theirs.id, report(Map.put(undone, "revision", 1)))
      assert {:ok, %{revision: 2}} = OsDisplays.set_wall(theirs, wall(["HDMI-A-3", "HDMI-A-4"]))
      running = Map.merge(undone, %{"revision" => 2, "walls" => [wall(["HDMI-A-3", "HDMI-A-4"])]})
      {:ok, _} = OsDisplays.record_report(first.id, report(running))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50

      # A new change from the dashboard sends it again.
      assert {:ok, %{revision: 3, errors: errors}} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))

      assert_receive %{event: "displays", payload: %{revision: 3}}
      refute "the PC undid the layout" in errors
    end

    test "an undo of a later revision that contained our wall on trial marks ours as failed",
         %{first: first, theirs: theirs} do
      ours = wall(["HDMI-A-1", "HDMI-A-2"])
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(first, ours)
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      # Ours is on trial when their revision 2 (with our wall) replaces it.
      {:ok, _} =
        OsDisplays.record_report(
          first.id,
          report(%{"revision" => 1, "trial" => true, "walls" => [ours]})
        )

      OsDisplays.sync(first.id)
      {:ok, _} = OsDisplays.record_report(theirs.id, report(%{"revision" => 1}))
      assert {:ok, %{revision: 2}} = OsDisplays.set_wall(theirs, wall(["HDMI-A-3", "HDMI-A-4"]))

      # The trial of 2 fails: the PC goes back to before both.
      {:ok, _} = OsDisplays.record_report(first.id, report(%{"revision" => 0, "undone" => 2}))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50
      assert [_] = OsDisplays.view(first).errors
    end

    test "an undo of the other organization's layout with the same number isn't ours",
         %{first: first, theirs: theirs} do
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(theirs, wall(["HDMI-A-3", "HDMI-A-4"]))
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      # The PC took theirs, tried it and went back. Ours was never tried.
      trying = %{"revision" => 1, "trial" => true, "walls" => [wall(["HDMI-A-3", "HDMI-A-4"])]}
      {:ok, _} = OsDisplays.record_report(first.id, report(trying))
      OsDisplays.sync(first.id)
      {:ok, _} = OsDisplays.record_report(first.id, report(%{"undone" => 1}))
      OsDisplays.sync(first.id)

      # Not marked as failed, and sent again above the revision the PC took.
      assert_receive %{event: "displays", payload: %{revision: 2, walls: [_]}}
      assert OsDisplays.view(first).errors == []
    end

    test "the next revision is above a layout the PC undid", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report(%{"revision" => 0, "undone" => 5}))
      assert {:ok, %{revision: 6}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
    end

    test "a saved wall isn't sent once one of its outputs belongs to the other organization",
         %{org: org, first: first, theirs: theirs} do
      # Output 4 is free: we put it in a wall, then they register a device on it.
      assert {:ok, _} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-4"]))

      device(
        Castmill.Repo.get!(Castmill.Organizations.Organization, theirs.organization_id),
        "#{@host}-HDMI-A-4",
        "Theirs too"
      )

      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")
      OsDisplays.sync(first.id)
      # The PC never ran it: nothing to send, but the Screens section says
      # why the wall is gone.
      refute_receive %{event: "displays"}, 50
      view = OsDisplays.view(first)
      assert view.walls == []
      assert [message] = view.errors
      assert message =~ "another organization"

      # A new change clears the message.
      second = device(org, "#{@host}-HDMI-A-2", "Second")
      assert {:ok, %{walls: [], errors: []}} = OsDisplays.set_wall(second, nil)
    end

    test "what the other organization stores never reaches this organization's devices",
         %{first: first, theirs: theirs} do
      # Their wall on a free output, saved in Castmill but not run by the PC
      # (as a device registered with a made-up ID of this PC could do).
      assert {:ok, _} = OsDisplays.set_wall(theirs, wall(["HDMI-A-3", "HDMI-A-4"]))

      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50

      assert {:ok, _} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      assert_receive %{event: "displays", payload: %{walls: walls}}
      assert Enum.map(walls, & &1["outputs"]) == [["HDMI-A-1", "HDMI-A-2"]]
    end
  end

  describe "sync/1 and identify/1" do
    test "a joining device gets the layout only if the PC runs an older one", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report())
      {:ok, _} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      OsDisplays.sync(first.id)
      assert_receive %{event: "displays", payload: %{revision: 1}}

      running = %{"revision" => 1, "walls" => [wall(["HDMI-A-1", "HDMI-A-2"])]}
      {:ok, _} = OsDisplays.record_report(first.id, report(running))
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50

      # The PC left the wall out and says why: not sent again either.
      left_out = %{"revision" => 1, "errors" => ["wall 1 not used: different modes"]}
      {:ok, _} = OsDisplays.record_report(first.id, report(left_out))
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
