defmodule CastmillWeb.ResourceController.DevicesTest do
  use CastmillWeb.ConnCase, async: true

  alias Castmill.Teams

  import Castmill.AccountsFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.TeamsFixtures
  import Castmill.DevicesFixtures

  @moduletag :e2e

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{organization_id: organization.id})
    team = team_fixture(%{organization_id: organization.id})
    {:ok, _result} = Teams.add_user_to_team(team.id, user.id, :member)

    access_token =
      access_token_fixture(%{
        secret: "testuser:testpass:#{System.unique_integer([:positive])}",
        user_id: user.id,
        is_root: true
      })

    conn =
      conn
      |> put_req_header("accept", "application/json")
      |> put_req_header("authorization", "Bearer #{access_token.secret}")

    {:ok, conn: conn, user: user, organization: organization, team: team}
  end

  describe "create devices" do
    @valid_pincode "DEADBEEF"
    @invalid_pincode "INVALID"

    test "registers a new device", %{conn: conn, organization: organization} do
      device_registration_fixture(%{hardware_id: "some hardware id", pincode: "DEADBEEF"})

      device_params = %{
        "name" => "new_device",
        "pincode" => @valid_pincode
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 201)

      assert %{
               "data" => %{
                 "name" => "new_device"
               }
             } = response
    end

    test "persists an offline device setting and broadcasts the saved orientation", %{
      conn: conn,
      organization: organization
    } do
      device = device_fixture(%{organization_id: organization.id, online: false})
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")

      response =
        conn
        |> patch("/api/organizations/#{organization.id}/devices/#{device.id}", %{
          "update" => %{"orientation" => 90}
        })
        |> json_response(200)

      assert response["orientation"] == 90
      assert Castmill.Devices.get_device(device.id).orientation == 90
      assert_receive %{event: "orientation_updated", orientation: 90}
    end

    test "sets and clears the device location", %{conn: conn, organization: organization} do
      device = device_fixture(%{organization_id: organization.id})
      path = "/api/organizations/#{organization.id}/devices/#{device.id}"

      response =
        conn
        |> patch(path, %{
          "update" => %{"loc_lat" => 59.33, "loc_long" => 18.07, "loc_address" => "Stockholm"}
        })
        |> json_response(200)

      assert response["loc_lat"] == 59.33 and response["loc_long"] == 18.07
      assert response["loc_address"] == "Stockholm"

      assert %{loc_lat: 59.33, loc_long: 18.07, loc_address: "Stockholm"} =
               Castmill.Devices.get_device(device.id)

      listing =
        conn
        |> get("/api/organizations/#{organization.id}/devices")
        |> json_response(200)

      assert Enum.any?(listing["data"], fn item ->
               item["id"] == device.id and item["loc_address"] == "Stockholm"
             end)

      conn
      |> patch(path, %{"update" => %{"loc_lat" => nil, "loc_long" => nil, "loc_address" => nil}})
      |> json_response(200)

      assert %{loc_lat: nil, loc_long: nil, loc_address: nil} =
               Castmill.Devices.get_device(device.id)
    end

    test "clears a stale address when coordinates change without an address", %{
      conn: conn,
      organization: organization
    } do
      device =
        device_fixture(%{
          organization_id: organization.id,
          loc_lat: 59.33,
          loc_long: 18.07,
          loc_address: "Stockholm"
        })

      path = "/api/organizations/#{organization.id}/devices/#{device.id}"

      unchanged =
        conn
        |> patch(path, %{"update" => %{"loc_lat" => 59.33, "loc_long" => 18.07}})
        |> json_response(200)

      assert unchanged["loc_address"] == "Stockholm"

      response =
        conn
        |> patch(path, %{"update" => %{"loc_lat" => 40.4, "loc_long" => -3.7}})
        |> json_response(200)

      assert response["loc_address"] == nil

      assert %{loc_lat: 40.4, loc_long: -3.7, loc_address: nil} =
               Castmill.Devices.get_device(device.id)
    end

    test "rejects a location out of range or with one coordinate", %{
      conn: conn,
      organization: organization
    } do
      device = device_fixture(%{organization_id: organization.id})
      path = "/api/organizations/#{organization.id}/devices/#{device.id}"

      for update <- [
            %{"loc_lat" => 91, "loc_long" => 0},
            %{"loc_lat" => 0, "loc_long" => -181},
            %{"loc_lat" => 10}
          ] do
        conn |> patch(path, %{"update" => update}) |> json_response(422)
      end

      assert %{loc_lat: nil, loc_long: nil} = Castmill.Devices.get_device(device.id)
    end

    test "ignores fields that only the server sets", %{conn: conn, organization: organization} do
      device = device_fixture(%{organization_id: organization.id})
      other = organization_fixture(%{network_id: organization.network_id, name: "Other org"})

      conn
      |> patch("/api/organizations/#{organization.id}/devices/#{device.id}", %{
        "update" => %{
          "name" => "Lobby screen",
          "organization_id" => other.id,
          "hardware_id" => "stolen",
          "online" => true,
          "version" => "9.9.9"
        }
      })
      |> json_response(200)

      saved = Castmill.Devices.get_device(device.id)
      assert saved.name == "Lobby screen"
      assert saved.organization_id == organization.id
      assert saved.hardware_id == device.hardware_id
      assert saved.version == device.version
    end

    test "rejects invalid orientation without changing the saved value", %{
      conn: conn,
      organization: organization
    } do
      device = device_fixture(%{organization_id: organization.id, orientation: 270})

      response =
        conn
        |> patch("/api/organizations/#{organization.id}/devices/#{device.id}", %{
          "update" => %{"orientation" => "90"}
        })
        |> json_response(422)

      assert response["errors"]["orientation"]
      assert Castmill.Devices.get_device(device.id).orientation == 270
    end

    test "does not broadcast an unchanged orientation", %{conn: conn, organization: organization} do
      device = device_fixture(%{organization_id: organization.id})
      Phoenix.PubSub.subscribe(Castmill.PubSub, "devices:#{device.id}")

      conn
      |> patch("/api/organizations/#{organization.id}/devices/#{device.id}", %{
        "update" => %{"orientation" => 0}
      })
      |> json_response(200)

      refute_receive %{event: "orientation_updated"}
    end

    test "cannot rotate a device in another organization", %{
      conn: conn,
      organization: organization
    } do
      other =
        organization_fixture(%{network_id: organization.network_id, name: "Other organization"})

      device = device_fixture(%{organization_id: other.id})

      conn
      |> patch("/api/organizations/#{organization.id}/devices/#{device.id}", %{
        "update" => %{"orientation" => 90}
      })
      |> json_response(404)

      assert Castmill.Devices.get_device(device.id).orientation == 0
    end

    test "guests cannot save orientation", %{conn: conn, organization: organization, user: user} do
      Castmill.Organizations.update_role(organization.id, user.id, :guest)

      token =
        access_token_fixture(%{secret: "orientation:guest", user_id: user.id, is_root: false})

      conn = put_req_header(conn, "authorization", "Bearer " <> token.secret)
      device = device_fixture(%{organization_id: organization.id})

      conn
      |> patch("/api/organizations/#{organization.id}/devices/#{device.id}", %{
        "update" => %{"orientation" => 90}
      })
      |> json_response(403)

      assert Castmill.Devices.get_device(device.id).orientation == 0
    end

    test "registers a new device with an api-requested pincode", %{
      conn: conn,
      organization: organization
    } do
      registration_params = %{
        "hardware_id" => "some hardware id",
        "location" => %{
          "latitude" => 55.7298126,
          "longitude" => 13.2001097
        },
        "timezone" => "Europe/Stocholm"
      }

      conn =
        conn
        |> put_req_header("user-agent", "some user agent")
        |> post("/registrations", registration_params)

      %{
        "data" => %{
          "pincode" => pincode
        }
      } = json_response(conn, 201)

      device_params = %{
        "name" => "new_device",
        "pincode" => pincode
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 201)

      assert %{
               "data" => %{
                 "name" => "new_device"
               }
             } = response
    end

    test "fails to register a device with invalid pincode", %{
      conn: conn,
      organization: organization
    } do
      device_params = %{
        "name" => "new_device",
        "pincode" => @invalid_pincode
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 422)

      assert %{"errors" => %{"pincode" => ["Invalid pincode"]}} = response
    end

    test "fails to register a device with expired pincode", %{
      conn: conn,
      organization: organization
    } do
      # Create a device registration with an expired pincode
      {:ok, expired_registration} =
        device_registration_fixture(%{
          hardware_id: "expired_hardware",
          pincode: "EXPIRED1"
        })

      # Update the registration to set expires_at to the past
      # Use DateTime.truncate to remove microseconds for :utc_datetime fields
      expired_datetime =
        DateTime.utc_now()
        |> DateTime.add(-3600, :second)
        |> DateTime.truncate(:second)

      Castmill.Repo.update!(
        Ecto.Changeset.change(expired_registration, %{
          expires_at: expired_datetime
        })
      )

      device_params = %{
        "name" => "expired_device",
        "pincode" => "EXPIRED1"
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 422)

      assert %{"errors" => %{"pincode" => ["Pincode has expired"]}} = response
    end

    test "registers a device with case-insensitive pincode (lowercase)", %{
      conn: conn,
      organization: organization
    } do
      device_registration_fixture(%{hardware_id: "hardware_lowercase", pincode: "DEADBEEF"})

      device_params = %{
        "name" => "device_lowercase",
        "pincode" => "deadbeef"
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 201)

      assert %{
               "data" => %{
                 "name" => "device_lowercase"
               }
             } = response
    end

    test "registers a device with case-insensitive pincode (mixed case)", %{
      conn: conn,
      organization: organization
    } do
      device_registration_fixture(%{hardware_id: "hardware_mixed", pincode: "DEADBEEF"})

      device_params = %{
        "name" => "device_mixed",
        "pincode" => "DeAdBeEf"
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 201)

      assert %{
               "data" => %{
                 "name" => "device_mixed"
               }
             } = response
    end

    test "fails to register a new device with missing parameters", %{
      conn: conn,
      organization: organization
    } do
      device_params = %{
        "name" => "new_device"
        # pincode is missing in this test
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)

      assert json_response(conn, 400)
    end
  end

  describe "list devices" do
    test "lists all devices", %{conn: conn, organization: organization} do
      device_registration_fixture(%{hardware_id: "some hardware id", pincode: @valid_pincode})

      device_params = %{
        "name" => "device1",
        "pincode" => @valid_pincode
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 201)

      assert %{
               "data" => %{
                 "name" => "device1"
               }
             } = response

      conn = get(conn, "/api/organizations/#{organization.id}/devices")
      response = json_response(conn, 200)

      assert %{
               "data" => [
                 %{
                   "name" => "device1"
                 }
               ],
               "count" => 1
             } = response
    end

    test "returns forbidden when auto recovery is blocked by IP mismatch", %{
      conn: conn,
      organization: organization
    } do
      registration_params = %{
        "hardware_id" => "blocked-hardware-id",
        "location" => %{
          "latitude" => 55.7298126,
          "longitude" => 13.2001097
        },
        "timezone" => "Europe/Stockholm"
      }

      conn =
        conn
        |> put_req_header("user-agent", "some user agent")
        |> post("/registrations", registration_params)

      %{
        "data" => %{
          "pincode" => pincode
        }
      } = json_response(conn, 201)

      device_params = %{
        "name" => "blocked_device",
        "pincode" => pincode
      }

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      %{"data" => %{"id" => device_id}} = json_response(conn, 201)

      device = Castmill.Devices.get_device(device_id)

      {:ok, _} =
        Castmill.Devices.update_device(device, %{last_ip: "10.0.0.10", autorecover_until: nil})

      conn =
        conn
        |> recycle()
        |> put_req_header("user-agent", "some user agent")
        |> post("/registrations", registration_params)

      assert %{
               "error_code" => "recovery_blocked"
             } = json_response(conn, 403)
    end

    test "lists devices with pagination", %{conn: conn, organization: organization} do
      # Create some devices
      for i <- 1..5 do
        device_registration_fixture(%{hardware_id: "hardware#{i}", pincode: "DEADBEEF#{i}"})
        device_params = %{"name" => "device#{i}", "pincode" => "DEADBEEF#{i}"}
        post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      end

      # Request the first page with 2 items per page
      conn = get(conn, "/api/organizations/#{organization.id}/devices", %{page: 1, page_size: 2})
      response = json_response(conn, 200)

      # Assert the first page contains the first 2 items
      assert %{
               "data" => [
                 %{"name" => "device1"},
                 %{"name" => "device2"}
               ],
               "count" => 5
             } = response

      # Request the second page
      conn = get(conn, "/api/organizations/#{organization.id}/devices", %{page: 2, page_size: 2})
      response = json_response(conn, 200)

      # Assert the second page contains the next 2 items
      assert %{
               "data" => [
                 %{"name" => "device3"},
                 %{"name" => "device4"}
               ],
               "count" => 5
             } = response
    end

    test "searches devices by name", %{conn: conn, organization: organization} do
      # Create some devices
      for i <- 1..2 do
        device_registration_fixture(%{hardware_id: "hardware#{i}", pincode: "DEADBEEF#{i}"})
        device_params = %{"name" => "device#{i}", "pincode" => "DEADBEEF#{i}"}
        post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      end

      # Search for devices with the term "device1"
      conn = get(conn, "/api/organizations/#{organization.id}/devices", %{search: "device1"})
      response = json_response(conn, 200)

      # Assert only the "device1" is returned
      assert %{"data" => [%{"name" => "device1"}], "count" => 1} = response
    end

    test "searches devices by name and applies pagination", %{
      conn: conn,
      organization: organization
    } do
      # Create several devices to test pagination
      for i <- 1..10 do
        padded_i = String.pad_leading("#{i}", 2, "0")

        device_registration_fixture(%{
          hardware_id: "hardware#{padded_i}",
          pincode: "DEADBEEF#{padded_i}"
        })

        device_params = %{"name" => "device#{padded_i}", "pincode" => "DEADBEEF#{padded_i}"}
        post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      end

      # Create a few other devices that won't match the search term to test search
      for i <- 11..15 do
        padded_i = String.pad_leading("#{i}", 2, "0")

        device_registration_fixture(%{
          hardware_id: "other_hardware#{padded_i}",
          pincode: "BEEFDEAD#{padded_i}"
        })

        device_params = %{"name" => "other#{padded_i}", "pincode" => "BEEFDEAD#{padded_i}"}
        post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      end

      # Search for devices with the term "device", but only get the first 5 results (first page)
      conn =
        get(conn, "/api/organizations/#{organization.id}/devices", %{
          search: "device",
          page: 1,
          page_size: 5
        })

      response = json_response(conn, 200)

      # Assert the first page contains the first 5 devices
      assert %{
               "data" => [
                 %{"name" => "device01"},
                 %{"name" => "device02"},
                 %{"name" => "device03"},
                 %{"name" => "device04"},
                 %{"name" => "device05"}
               ],
               # Total count of devices matching the search term
               "count" => 10
             } = response

      # Now, request the second page of the search results
      conn =
        get(conn, "/api/organizations/#{organization.id}/devices", %{
          search: "device",
          page: 2,
          page_size: 5
        })

      response = json_response(conn, 200)

      # Assert the second page contains the next set of devices
      assert %{
               "data" => [
                 %{"name" => "device06"},
                 %{"name" => "device07"},
                 %{"name" => "device08"},
                 %{"name" => "device09"},
                 %{"name" => "device10"}
               ],
               # Total count of devices matching the search term remains the same
               "count" => 10
             } = response
    end
  end

  describe "update device" do
    test "updates autorecover_until and persists null when disabling", %{
      conn: conn,
      organization: organization
    } do
      device_registration_fixture(%{hardware_id: "hardware-update-1", pincode: "UPDDEAD1"})
      device_params = %{"name" => "device-update-1", "pincode" => "UPDDEAD1"}

      create_conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      %{"data" => %{"id" => device_id}} = json_response(create_conn, 201)

      future_time =
        DateTime.utc_now() |> DateTime.add(3600, :second) |> DateTime.truncate(:second)

      conn =
        patch(
          conn,
          "/api/organizations/#{organization.id}/devices/#{device_id}",
          %{"update" => %{"autorecover_until" => future_time}}
        )

      assert json_response(conn, 200)

      assert %Castmill.Devices.Device{autorecover_until: %DateTime{}} =
               Castmill.Devices.get_device(device_id)

      conn =
        patch(
          conn,
          "/api/organizations/#{organization.id}/devices/#{device_id}",
          %{"update" => %{"autorecover_until" => nil}}
        )

      assert json_response(conn, 200)

      assert %Castmill.Devices.Device{autorecover_until: nil} =
               Castmill.Devices.get_device(device_id)
    end
  end

  describe "delete device" do
    test "deletes an existing device successfully", %{conn: conn, organization: organization} do
      # Create a device using a POST request
      device_registration_fixture(%{hardware_id: "hardware1", pincode: "DEADBEEF1"})
      device_params = %{"name" => "device1", "pincode" => "DEADBEEF1"}

      post_device_response =
        post(conn, "/api/organizations/#{organization.id}/devices", device_params)

      created_device = json_response(post_device_response, 201)

      # Deleting the device
      conn =
        delete(
          conn,
          "/api/organizations/#{organization.id}/devices/#{created_device["data"]["id"]}"
        )

      assert response(conn, 204)

      # Verifying the device is deleted by checking if it's still in the list
      conn = get(conn, "/api/organizations/#{organization.id}/devices")
      response = json_response(conn, 200)

      assert %{"count" => 0} = response
    end

    test "fails to delete a non-existent device", %{conn: conn, organization: organization} do
      # Attempting to delete a device with an invalid ID
      conn = delete(conn, "/api/organizations/#{organization.id}/devices/0")
      assert response(conn, 404)

      # Verifying the response message
      response = json_response(conn, 404)
      assert %{"errors" => ["Device not found"]} = response
    end
  end

  describe "full lifecycle of a device" do
    test "create, list, and delete a device", %{conn: conn, organization: organization} do
      # Registering a new device
      hardware_id = "lifecycle_hardware_id"
      pincode = "LIFEDEAD"
      device_registration_fixture(%{hardware_id: hardware_id, pincode: pincode})
      device_params = %{"name" => "lifecycle_device", "pincode" => pincode}

      conn = post(conn, "/api/organizations/#{organization.id}/devices", device_params)
      response = json_response(conn, 201)
      created_device_id = response["data"]["id"]

      assert %{
               "data" => %{
                 "name" => "lifecycle_device"
               }
             } = response

      # Listing devices to ensure the device exists
      conn = get(conn, "/api/organizations/#{organization.id}/devices")
      list_response = json_response(conn, 200)
      assert %{"count" => 1} = list_response
      assert Enum.any?(list_response["data"], fn device -> device["id"] == created_device_id end)

      # Deleting the device
      conn = delete(conn, "/api/organizations/#{organization.id}/devices/#{created_device_id}")
      assert response(conn, 204)

      # Listing devices again to ensure the device was deleted
      conn = get(conn, "/api/organizations/#{organization.id}/devices")
      final_list_response = json_response(conn, 200)
      assert %{"count" => 0} = final_list_response
    end
  end
end
