defmodule CastmillWeb.DeviceController do
  require Logger

  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Organizations
  alias Castmill.Devices
  alias Castmill.Resources

  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @device_info_keys ~w(
    appType
    appVersion
    appCommit
    appPlatform
    os
    hardware
    environmentVersion
    chromiumVersion
    v8Version
    nodeVersion
    userAgent
    cpu
    memory
    gpu
    display
  )
  # Whether the player renders on the GPU.
  @graphics_acceleration_values ~w(hardware software)
  # Video formats the player decodes in hardware, e.g. ["H.264", "HEVC"].
  @max_video_decoding_length 16
  @device_capability_keys ~w(
    restart
    quit
    reboot
    shutdown
    update
    updateFirmware
    orientation
    remote_management
    gpu
    css_hardware
  )
  # Hardware capabilities that count something, e.g. display outputs.
  @device_capability_count_keys ~w(display_outputs max_videos)
  @max_device_capability_count 64
  # Automation capabilities are lists of supported source/action types.
  @device_capability_list_keys ~w(automation_sources automation_actions)
  @max_device_capability_list_length 32
  @max_device_info_value_bytes 1024
  # Web platform features the player has (the legacy adapter reports them;
  # they size the rollout of device keys).
  @device_info_boolean_keys ~w(cryptoSubtle indexedDB secureContext)
  # POST /registrations per client address and minute. Leaves room for a
  # dozen screens behind one NAT that poll every 5 seconds (older players
  # waiting for recovery).
  @registrations_per_minute 120

  @impl CastmillWeb.AccessActorBehaviour

  # Channels can only be assigned to devices of the same organization.
  def check_access(actor_id, :add_channel, %{
        "device_id" => device_id,
        "channel_id" => channel_id
      }) do
    device = Devices.get_device(device_id)
    channel = Resources.get_channel(channel_id)

    {:ok,
     not is_nil(device) and not is_nil(channel) and
       device.organization_id == channel.organization_id and
       (actor_id == device_id or
          Organizations.has_access(device.organization_id, actor_id, "devices", :add_channel))}
  end

  def check_access(actor_id, action, %{"device_id" => device_id})
      when action in [
             :send_command,
             :get_cache,
             :delete_cache,
             :get_channels,
             :add_channel,
             :remove_channel,
             :list_events,
             :delete_events,
             :get_telemetry,
             :get_timers,
             :set_timers,
             :get_schedule,
             :set_schedule,
             :get_automations
           ] do
    # Device can access its own resources for these actions
    if actor_id == device_id do
      {:ok, true}
    else
      device = Devices.get_device(device_id)
      organization_id = device.organization_id

      if Organizations.has_access(organization_id, actor_id, "devices", action) do
        {:ok, true}
      else
        # TODO: Check if the actor has access via teams
        {:ok, false}
      end
    end
  end

  # For get_playlist action in dashboard context:
  # - If actor is the device itself, check if playlist is assigned to it
  # - If actor is a user, check if they have access to view the device
  #   (users who can see devices can see the preview/playlist content)
  def check_access(actor_id, :get_playlist, %{
        "device_id" => device_id,
        "playlist_id" => playlist_id
      }) do
    # Device can access its own assigned playlists
    if actor_id == device_id do
      {:ok, Devices.has_access_to_playlist(device_id, playlist_id)}
    else
      # For dashboard users: if they can view the device, they can view the preview
      # But we still verify the playlist is actually assigned to this device for security
      device = Devices.get_device(device_id)

      if device do
        organization_id = device.organization_id
        # Use :get_channels action which maps to :show permission (viewing devices)
        user_can_view_device =
          Organizations.has_access(organization_id, actor_id, "devices", :get_channels)

        playlist_assigned = Devices.has_access_to_playlist(device_id, playlist_id)

        {:ok, user_can_view_device and playlist_assigned}
      else
        {:ok, false}
      end
    end
  end

  # A device will have access for most actions on itself (but not all,
  # like sending commands to itself, removing itself, etc).
  # TODO: add when clause to limit the actions that are allowed
  def check_access(actor_id, _action, %{"device_id" => device_id}) do
    {:ok, actor_id == device_id}
  end

  # Default implementation for other actions not explicitly handled above
  def check_access(_actor_id, _action, _params) do
    {:ok, false}
  end

  plug(
    AuthorizeDash,
    %{}
    when action in [
           :send_command,
           :get_cache,
           :delete_cache,
           :delete_events,
           :add_channel,
           :remove_channel,
           :get_channels,
           :get_playlist,
           :list_events,
           :get_telemetry,
           :get_timers,
           :set_timers,
           :get_schedule,
           :set_schedule,
           :get_automations
         ]
  )

  def home(conn, _params) do
    # The dashboard of this server, for the player's registration QR code.
    render(conn, :device, layout: false, dashboard_url: dashboard_url())
  end

  # DASHBOARD_URL, else the dashboard of the server's only network. With
  # several networks none is chosen: the QR code could open the wrong one.
  defp dashboard_url do
    case System.get_env("DASHBOARD_URL") do
      url when url in [nil, ""] -> single_network_dashboard_url()
      url -> url
    end
  end

  defp single_network_dashboard_url do
    with %Castmill.Networks.Network{} = network <- Castmill.Networks.only_network(),
         domain when domain not in [nil, ""] <- Castmill.Networks.public_domain(network) do
      Castmill.Networks.dashboard_url(%{network | domain: domain})
    else
      _ ->
        warn_no_dashboard_url()
        nil
    end
  end

  # Once per server start, so a missing registration QR code shows up in the
  # logs without repeating on every player page load.
  defp warn_no_dashboard_url do
    key = {__MODULE__, :no_dashboard_url_warned}

    unless :persistent_term.get(key, false) do
      :persistent_term.put(key, true)

      Logger.warning(
        "DASHBOARD_URL is not set and this server does not have exactly one network " <>
          "with a domain: players show their registration pincode without a QR code"
      )
    end
  end

  def show(conn, _params) do
    device = conn.assigns.current_actor
    json(conn, %{data: %{id: device.id, name: device.name}})
  end

  def info(conn, %{"info" => info}) when is_map(info) do
    device = conn.assigns.current_actor
    info = sanitize_device_info(info)

    case Devices.update_device(device, Map.merge(%{info: info}, reported_version(info))) do
      {:ok, device} ->
        # Let open dashboards refresh capabilities without a page reload.
        Phoenix.PubSub.broadcast(Castmill.PubSub, "device_updates:#{device.id}", %{
          info: device.info
        })

        send_resp(conn, :no_content, "")

      {:error, changeset} ->
        {:error, changeset}
    end
  end

  def info(conn, _params), do: send_resp(conn, :bad_request, "")

  # The version column (listed and sorted in the dashboard) holds a
  # placeholder from registration until the player reports its version.
  @max_version_length 255
  defp reported_version(%{"appVersion" => version})
       when is_binary(version) and version != "" and
              byte_size(version) <= @max_version_length,
       do: %{version: version}

  defp reported_version(_info), do: %{}

  # Keeps the metadata this server knows, dropping unknown or invalid
  # entries, so players newer than the server can still report the rest.
  defp sanitize_device_info(info) do
    info
    |> Enum.flat_map(fn
      {"capabilities", value} when is_map(value) ->
        [{"capabilities", sanitize_device_capabilities(value)}]

      {key, value} ->
        if valid_device_info_entry?(key, value), do: [{key, value}], else: []
    end)
    |> Map.new()
  end

  defp valid_device_info_entry?(key, value) do
    (key in @device_info_keys and is_binary(value) and
       byte_size(value) <= @max_device_info_value_bytes) or
      (key in @device_info_boolean_keys and is_boolean(value)) or
      (key == "graphicsAcceleration" and value in @graphics_acceleration_values) or
      (key == "videoDecoding" and valid_video_decoding?(value))
  end

  defp valid_video_decoding?(value) when is_list(value) do
    length(value) <= @max_video_decoding_length and
      Enum.all?(value, &(is_binary(&1) and byte_size(&1) <= 64))
  end

  defp valid_video_decoding?(_value), do: false

  defp sanitize_device_capabilities(capabilities) do
    Map.filter(capabilities, fn {key, value} ->
      (key in @device_capability_keys and is_boolean(value)) or
        (key in @device_capability_list_keys and valid_capability_list?(value)) or
        (key in @device_capability_count_keys and is_integer(value) and value >= 0 and
           value <= @max_device_capability_count)
    end)
  end

  defp valid_capability_list?(value) when is_list(value) do
    length(value) <= @max_device_capability_list_length and
      Enum.all?(value, &(is_binary(&1) and byte_size(&1) <= 64))
  end

  defp valid_capability_list?(_value), do: false

  @doc """
  `POST /registrations`: a player asks for a pincode, or to recover a device
  that lost its credentials. See "Registration, pincodes and recovery" in
  `agents/systems/CASTMILL-OS.md`.
  """
  def start_registration(conn, %{"hardware_id" => hardware_id, "timezone" => timezone} = params)
      when is_binary(hardware_id) do
    client_ip = Utils.RemoteIp.client_ip(conn)

    case Castmill.RateLimiter.allow({:registrations, client_ip}, @registrations_per_minute) do
      :ok ->
        do_start_registration(conn, hardware_id, timezone, params, ip_string(client_ip))

      {:error, :rate_limited} ->
        conn
        |> put_resp_header("retry-after", "60")
        |> put_status(:too_many_requests)
        |> json(%{error: "Too many registration requests", error_code: "rate_limited"})
    end
  end

  def start_registration(conn, _params) do
    conn
    |> put_status(:bad_request)
    |> json(%{error: "hardware_id and timezone are required"})
  end

  defp do_start_registration(conn, hardware_id, timezone, params, device_ip) do
    location = if is_map(params["location"]), do: params["location"], else: %{}

    device_attrs = %{
      hardware_id: hardware_id,
      device_ip: device_ip,
      user_agent: get_req_header(conn, "user-agent") |> List.first() |> truncate(255),
      timezone: timezone,
      loc_lat: location["latitude"],
      loc_long: location["longitude"],
      version: "0.0.1"
    }

    registration_opts = [
      registration_id: string_param(params["registration_id"]),
      registration_secret: string_param(params["registration_secret"])
    ]

    # The requester of a registration claimed while it wasn't listening gets
    # the credentials; a device with this hardware id may otherwise be
    # recovered while its owner allows it; otherwise the player gets a
    # pincode.
    case reissue_or_recover(hardware_id, device_ip, registration_opts) do
      {:ok, device} ->
        Logger.info("Device recovered: #{device.id}")

        conn
        |> put_status(:ok)
        |> render(:recover, device: device)

      {:error, :recovery_blocked} ->
        conn
        |> put_status(:forbidden)
        |> render(:recovery_blocked)

      {:error, :not_found} ->
        case Devices.create_device_registration(device_attrs, registration_opts) do
          {:ok, registration} ->
            Logger.info("Registration pincode issued")

            conn
            |> put_status(:created)
            |> render(:show, device: registration)

          {:error, {:registration_in_use, retry_after}} ->
            conn
            |> put_resp_header("retry-after", Integer.to_string(retry_after))
            |> put_status(:conflict)
            |> json(%{
              error: "A player is showing a pincode for this hardware id",
              error_code: "registration_in_use",
              retry_after: retry_after
            })

          {:error, %Ecto.Changeset{} = changeset} ->
            Logger.warning(
              "Device registration failed: #{inspect(Keyword.keys(changeset.errors))}"
            )

            conn
            |> put_status(:unprocessable_entity)
            |> json(%{error: "Failed to create device"})
        end

      {:error, reason} ->
        Logger.error("Device recovery failed: #{inspect(reason)}")

        conn
        |> put_status(:internal_server_error)
        |> json(%{error: "Failed to create device"})
    end
  end

  defp reissue_or_recover(hardware_id, device_ip, registration_opts) do
    with id when is_binary(id) <- registration_opts[:registration_id],
         secret when is_binary(secret) <- registration_opts[:registration_secret],
         {:ok, device} <- Devices.reissue_claimed_registration({:secret, id, secret}) do
      {:ok, device}
    else
      _ -> Devices.recover_device(hardware_id, ip: device_ip)
    end
  end

  defp ip_string(ip), do: ip |> :inet.ntoa() |> to_string()

  defp string_param(value) when is_binary(value) and byte_size(value) <= 256, do: value
  defp string_param(_value), do: nil

  defp truncate(nil, _max), do: nil
  defp truncate(value, max) when byte_size(value) <= max, do: value
  defp truncate(value, max), do: String.slice(value, 0, max)

  @get_cache_pagination_schema %{
    device_id: [type: :string],
    type: [type: :string, in: ["code", "data", "media"], default: "data"],
    page: [type: :integer, number: [min: 1]],
    page_size: [type: :integer, number: [min: 1, max: 100]],
    key: [type: :string],
    direction: [type: :string, in: ["ascending", "descending"]]
  }

  def get_cache(conn, %{"device_id" => device_id} = params) do
    with {:ok, params} <- Tarams.cast(params, @get_cache_pagination_schema) do
      pid = self()

      # Serialize PID to a string and encode it to be used as a reference
      ref =
        pid
        |> :erlang.term_to_binary()
        |> Base.url_encode64()

      # TODO: If the device is offline, we should just return error.

      # Broadcast to the Device channel. Currently we do not wait for a response.
      Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", %{
        get: "cache",
        payload: %{
          resource: "cache",
          opts: %{
            page: params.page,
            page_size: params.page_size,
            type: params.type,
            ref: ref
          }
        }
      })

      # Wait for the response
      receive do
        {:device_response, data} ->
          conn
          |> put_status(:ok)
          |> json(name_cache_entries(device_id, data))
      after
        5_000 ->
          conn
          |> put_status(:bad_request)
          |> json(%{error: "No response from WebSocket client"})
      end
    else
      {:error, errors} ->
        conn
        |> put_status(:bad_request)
        |> Phoenix.Controller.json(%{errors: errors})
        |> halt()
    end
  end

  # Devices only report cached URLs; add resource names for the dashboard.
  defp name_cache_entries(device_id, %{"data" => entries} = page) when is_list(entries) do
    case Devices.get_device(device_id) do
      %{organization_id: organization_id} ->
        %{page | "data" => Devices.name_cache_entries(organization_id, entries)}

      _ ->
        page
    end
  end

  defp name_cache_entries(_device_id, page), do: page

  @delete_cache_schema %{
    device_id: [type: :string],
    type: [type: :string, in: ["code", "data", "media", "all"]],
    urls: [type: {:array, :string}]
  }

  def delete_cache(conn, %{"device_id" => device_id} = params) do
    with {:ok, params} <- Tarams.cast(params, @delete_cache_schema),
         :ok <- validate_cache_delete_params(params) do
      pid = self()

      # Serialize PID to a string and encode it to be used as a reference
      ref =
        pid
        |> :erlang.term_to_binary()
        |> Base.url_encode64()

      # Broadcast delete command to the Device channel
      Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", %{
        delete: "cache",
        payload: %{
          resource: "cache",
          opts: %{
            type: params.type,
            urls: params.urls,
            ref: ref
          }
        }
      })

      # Wait for the response
      receive do
        {:device_response, data} ->
          conn
          |> put_status(:ok)
          |> json(data)
      after
        cache_delete_timeout(params.type) ->
          conn
          |> put_status(:bad_request)
          |> json(%{error: "No response from device"})
      end
    else
      {:error, :empty_urls} ->
        conn
        |> put_status(:bad_request)
        |> Phoenix.Controller.json(%{
          errors: %{urls: ["must contain at least one URL unless type is all"]}
        })
        |> halt()

      {:error, errors} ->
        conn
        |> put_status(:bad_request)
        |> Phoenix.Controller.json(%{errors: errors})
        |> halt()
    end
  end

  defp validate_cache_delete_params(%{type: "all"}), do: :ok
  defp validate_cache_delete_params(%{urls: [_ | _]}), do: :ok
  defp validate_cache_delete_params(_), do: {:error, :empty_urls}

  # Full native-storage cleanup can take longer than a regular per-entry deletion.
  defp cache_delete_timeout("all"), do: 60_000
  defp cache_delete_timeout(_type), do: 5_000

  def get_telemetry(conn, %{"device_id" => device_id}) do
    pid = self()

    ref =
      pid
      |> :erlang.term_to_binary()
      |> Base.url_encode64()

    Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", %{
      get: "telemetry",
      payload: %{
        resource: "telemetry",
        opts: %{
          ref: ref
        }
      }
    })

    receive do
      {:device_response, data} ->
        conn
        |> put_status(:ok)
        |> json(data)
    after
      5_000 ->
        conn
        |> put_status(:request_timeout)
        |> json(%{error: "No response from device. It may be offline."})
    end
  end

  def get_timers(conn, %{"device_id" => device_id}) do
    pid = self()

    ref =
      pid
      |> :erlang.term_to_binary()
      |> Base.url_encode64()

    Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", %{
      get: "timers",
      payload: %{
        resource: "timers",
        opts: %{
          ref: ref
        }
      }
    })

    receive do
      {:device_response, data} ->
        conn
        |> put_status(:ok)
        |> json(data)
    after
      5_000 ->
        conn
        |> put_status(:request_timeout)
        |> json(%{error: "No response from device. It may be offline."})
    end
  end

  @set_timers_schema %{
    device_id: [type: :string],
    on: [type: {:array, :map}],
    off: [type: {:array, :map}]
  }

  def set_timers(conn, %{"device_id" => device_id} = params) do
    with {:ok, params} <- Tarams.cast(params, @set_timers_schema) do
      pid = self()

      ref =
        pid
        |> :erlang.term_to_binary()
        |> Base.url_encode64()

      Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", %{
        set: "timers",
        payload: %{
          resource: "timers",
          timers: %{
            on: params.on,
            off: params.off
          },
          opts: %{
            ref: ref
          }
        }
      })

      receive do
        {:device_response, data} ->
          conn
          |> put_status(:ok)
          |> json(data)
      after
        5_000 ->
          conn
          |> put_status(:request_timeout)
          |> json(%{error: "No response from device. It may be offline."})
      end
    else
      {:error, errors} ->
        conn
        |> put_status(:bad_request)
        |> Phoenix.Controller.json(%{errors: errors})
        |> halt()
    end
  end

  # ── Schedule endpoints ──────────────────────────────────────────────

  @doc """
  Get the schedule for a device from the database.
  """
  def get_schedule(conn, %{"device_id" => device_id}) do
    case Devices.get_device_schedule(device_id) do
      {:ok, schedule} ->
        entries =
          case schedule do
            %{"entries" => e} -> e
            _ -> []
          end

        conn
        |> put_status(:ok)
        |> json(%{entries: entries, timers: Devices.schedule_to_timers(entries)})

      {:error, :not_found} ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Device not found"})
    end
  end

  @set_schedule_schema %{
    device_id: [type: :string],
    entries: [type: {:array, :map}]
  }

  @doc """
  Set the schedule for a device. Saves to DB and pushes timers to the device.
  """
  def set_schedule(conn, %{"device_id" => device_id} = params) do
    with {:ok, params} <- Tarams.cast(params, @set_schedule_schema) do
      entries = params.entries || []

      case Devices.set_device_schedule(device_id, entries) do
        {:ok, _device} ->
          # Convert schedule to timers and push to device
          timers = Devices.schedule_to_timers(entries)
          timers_sent = push_timers_to_device(device_id, timers)

          conn
          |> put_status(:ok)
          |> json(%{success: true, timers_sent: timers_sent})

        {:error, reason} ->
          conn
          |> put_status(:bad_request)
          |> json(%{error: inspect(reason)})
      end
    else
      {:error, errors} ->
        conn
        |> put_status(:bad_request)
        |> json(%{errors: errors})
    end
  end

  defp push_timers_to_device(device_id, timers) do
    pid = self()

    ref =
      pid
      |> :erlang.term_to_binary()
      |> Base.url_encode64()

    Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", %{
      set: "timers",
      payload: %{
        resource: "timers",
        timers: %{
          on: timers.on,
          off: timers.off
        },
        opts: %{
          ref: ref
        }
      }
    })

    receive do
      {:device_response, _data} ->
        true
    after
      5_000 ->
        false
    end
  end

  # Not used?
  def index(conn, params) do
    devices = Organizations.list_devices(params)
    render(conn, :index, devices: devices)
  end

  @doc """
    Returns channels associated to this player. The dashboard also gets the
    playlists they play (see `Devices.list_channels_with_playback/1`).
  """
  def get_channels(conn, %{"device_id" => device_id}) do
    channels =
      if conn.assigns[:with_playback],
        do: Devices.list_channels_with_playback(device_id),
        else: Devices.list_channels(device_id)

    conn
    |> put_status(:ok)
    |> put_resp_header("content-type", "application/json")
    |> json(%{data: channels})
  end

  @doc """
    Returns the given playlist.
    Authorization is handled by check_access/3 which verifies:
    - For devices: the playlist is assigned to the device via a channel
    - For dashboard users: the user can view the device AND the playlist is assigned to it
  """
  def get_playlist(conn, %{"device_id" => _device_id, "playlist_id" => playlist_id}) do
    case Resources.get_playlist(playlist_id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Playlist not found"})

      playlist ->
        conn
        |> put_status(:ok)
        |> put_resp_header("content-type", "application/json")
        |> json(playlist)
    end
  end

  @doc """
    Returns the payload the device needs to evaluate its effective
    automations (see `Castmill.Automations.device_payload/2`).
  """
  def get_automations(conn, %{"device_id" => device_id}) do
    case Devices.get_device(device_id) do
      nil ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "Device not found"})

      device ->
        json(conn, %{data: Castmill.Automations.device_payload(device)})
    end
  end

  @doc """
    Adds a channel to a device
  """
  def add_channel(conn, %{"device_id" => device_id, "channel_id" => channel_id}) do
    with {:ok, _device} <- Devices.add_channel(device_id, channel_id) do
      # Get the full channel data to send to the device
      channel = Castmill.Resources.get_channel(channel_id)

      # Notify the device about the new channel via WebSocket
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "devices:#{device_id}",
        %{
          event: "channel_added",
          channel: %{
            id: channel.id,
            name: channel.name,
            timezone: channel.timezone,
            default_playlist_id: channel.default_playlist_id,
            entries: []
          }
        }
      )

      Castmill.Automations.notify_channel_membership_changed(device_id, channel_id)

      conn
      |> put_status(:ok)
      |> send_resp(200, "")
    end
  end

  @doc """
    Removes a channel from a device
  """
  def remove_channel(conn, %{"device_id" => device_id, "channel_id" => channel_id}) do
    with {num_deleted, nil} <- Devices.remove_channel(device_id, channel_id) do
      # Notify the device about the removed channel via WebSocket
      Phoenix.PubSub.broadcast(
        Castmill.PubSub,
        "devices:#{device_id}",
        %{
          event: "channel_removed",
          channel_id: String.to_integer(channel_id)
        }
      )

      Castmill.Automations.notify_channel_membership_changed(device_id, channel_id)

      conn
      |> put_status(:ok)
      |> json(%{message: "#{num_deleted} channels removed successfully"})
    else
      {:error, reason} ->
        conn
        |> put_status(:bad_request)
        |> json(%{error: "Failed to remove channel", reason: reason})
    end
  end

  @doc """
    Creates a device and adds it to an organization.
    Not used?
  """
  def create(conn, %{"name" => name, "pincode" => pincode, "organization_id" => organization_id}) do
    case Castmill.Devices.register_device(organization_id, pincode, %{name: name}, %{
           created_by_id: CastmillWeb.CurrentUser.id(conn)
         }) do
      {:ok, {device, _token}} ->
        conn
        |> put_status(:created)
        |> put_resp_header("location", ~p"/devices/#{device.id}")
        |> render(:show, device: device)

      {:error, :invalid_pincode} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: %{pincode: ["Invalid pincode"]}})

      {:error, :pincode_expired} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{errors: %{pincode: ["Pincode has expired"]}})

      {:error, :quota_exceeded} ->
        conn
        |> put_status(:forbidden)
        |> json(%{errors: %{quota: ["Device quota exceeded"]}})

      {:error, changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> put_view(CastmillWeb.ChangesetJSON)
        |> render("error.json", changeset: changeset)
    end
  end

  def create(conn, %{}) do
    conn
    |> put_status(:bad_request)
    |> json(%{error: "The fields 'name', 'pincode' and 'organization_id' are required"})
  end

  @doc """
    Sends a command to a device.
  """
  @allowed_commands [
    "restart_app",
    "restart_device",
    "refresh",
    "clear_cache",
    "update_app",
    "update_firmware"
  ]

  def send_command(conn, %{"device_id" => device_id, "command" => command})
      when command in @allowed_commands do
    # Update commands install the newest version (see Castmill.PlayerUpdates).
    message =
      with true <- command in ["update_app", "update_firmware"],
           %{} = device <- Devices.get_device(device_id),
           %{} = target <- Castmill.PlayerUpdates.target_for(device, command) do
        %{command: command, target: target}
      else
        _ -> %{command: command}
      end

    # Broadcast to the Device channel. Currently we do not wait for a response.
    Phoenix.PubSub.broadcast(Castmill.PubSub, "devices:#{device_id}", message)

    conn
    |> put_status(:ok)
    |> send_resp(200, "")
  end

  def send_command(conn, %{"device_id" => _device_id, "command" => command}) do
    conn
    |> put_status(:bad_request)
    |> json(%{error: "The command '#{command}' is not allowed"})
  end

  def send_command(conn, %{}) do
    conn
    |> put_status(:bad_request)
    |> json(%{error: "The fields 'device_id' and 'command' are required"})
  end

  @doc """
    Lists the device events
  """
  def list_events(conn, %{"device_id" => _device_id} = params) do
    with {:ok, params} <-
           Tarams.cast(params, %{
             device_id: [type: :string, required: true],
             page: [type: :integer, number: [min: 1], default: 1],
             page_size: [type: :integer, number: [min: 1, max: 100], default: 10],
             search: :string,
             key: [type: :string, default: "timestamp"],
             direction: [type: :string, default: "descending"],
             types: :string
           }) do
      response = %{
        data: Devices.list_devices_events(params),
        count: Devices.count_devices_events(params)
      }

      conn
      |> put_status(:ok)
      |> json(response)
    else
      {:error, errors} ->
        conn
        |> put_status(:bad_request)
        |> Phoenix.Controller.json(%{errors: errors})
        |> halt()
    end
  end

  @doc """
    Deletes device events
  """
  def delete_events(conn, %{"device_id" => _device_id} = params) do
    with {:ok, params} <-
           Tarams.cast(params, %{
             device_id: [type: :string, required: true],
             type: [type: :string]
           }) do
      deleted_count = Devices.delete_devices_events(params)

      conn
      |> put_status(:ok)
      |> json(%{success: true, deleted: deleted_count})
    else
      {:error, errors} ->
        conn
        |> put_status(:bad_request)
        |> Phoenix.Controller.json(%{errors: errors})
        |> halt()
    end
  end
end
