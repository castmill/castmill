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

  describe "a layout the PC undid" do
    setup %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report())
      %{first: first}
    end

    test "is shown as failed and not sent again until it is changed", %{first: first} do
      assert {:ok, %{revision: 1}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      undone = %{
        "undone" => 1,
        "errors" => ["layout 1 undone: no player on HDMI-A-1 within 1m30s"]
      }

      # Also when no report arrived during the trial.
      {:ok, _} = OsDisplays.record_report(first.id, report(undone))
      OsDisplays.sync(first.id)
      OsDisplays.sync(first.id)
      refute_receive %{event: "displays"}, 50

      assert OsDisplays.view(first).errors == [
               "layout 1 undone: no player on HDMI-A-1 within 1m30s"
             ]

      # A new change goes out above the revision the PC used up.
      assert {:ok, %{revision: 2}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
      assert_receive %{event: "displays", payload: %{revision: 2}}
    end

    test "the next revision is above it even without a saved layout", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report(%{"revision" => 0, "undone" => 5}))
      assert {:ok, %{revision: 6}} = OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))
    end
  end

  describe "a PC shared with another organization" do
    setup %{network: network, first: first} do
      other_org = organization_fixture(%{network_id: network.id, name: "Other"})
      {:ok, first} = OsDisplays.record_report(first.id, report())
      %{first: first, other_org: other_org}
    end

    test "can't be changed or identified, and nothing is sent to it",
         %{first: first, other_org: other_org} do
      # Ours alone: a wall is saved, the PC hasn't applied it yet.
      assert {:ok, %{revision: 1, shared: false}} =
               OsDisplays.set_wall(first, wall(["HDMI-A-1", "HDMI-A-2"]))

      # A device of another organization registers on the PC (hardware IDs
      # come from the device: it need not really be on it).
      theirs = device(other_org, "#{@host}-HDMI-A-3", "Theirs")
      {:ok, theirs} = OsDisplays.record_report(theirs.id, report())

      for d <- [first, theirs] do
        assert {:error, :shared_pc} = OsDisplays.set_wall(d, wall(["HDMI-A-1", "HDMI-A-2"]))
        assert {:error, :shared_pc} = OsDisplays.set_wall(d, nil)
        assert {:error, :shared_pc} = OsDisplays.identify(d)
      end

      # Our pending wall is not sent any more, and theirs' joining sends nothing.
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{theirs.id}")
      OsDisplays.sync(first.id)
      OsDisplays.sync(theirs.id)
      refute_receive %{event: "displays"}, 50

      # The Screens section shows what the PC runs, and their screen as in use.
      view = OsDisplays.view(first)
      assert view.shared
      refute view.pending
      assert view.walls == []
      assert Enum.map(view.outputs, & &1.in_use) == [false, false, true, false]
      assert Enum.at(view.outputs, 2).device == nil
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

    test "identify names every output of the PC with its number", %{first: first} do
      {:ok, first} = OsDisplays.record_report(first.id, report())
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{first.id}")

      assert :ok = OsDisplays.identify(first)
      assert_receive %{event: "identify", payload: %{outputs: outputs}}

      assert outputs == %{
               "HDMI-A-1" => 1,
               "HDMI-A-2" => 2,
               "HDMI-A-3" => 3,
               "HDMI-A-4" => 4
             }
    end
  end
end
