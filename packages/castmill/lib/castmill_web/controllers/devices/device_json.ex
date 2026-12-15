defmodule CastmillWeb.DeviceJSON do
  alias Castmill.Devices.Device
  alias Castmill.Devices.DevicesRegistrations
  alias Castmill.Resources.Channel
  alias Castmill.Organizations

  @doc """
  Renders a list of channels
  """
  def index(%{channels: channels}) do
    %{data: for(channel <- channels, do: data(channel))}
  end

  @doc """
  Renders a single device.
  """
  def show(%{device: device}) do
    %{data: data(device)}
  end

  @doc """
  Renders the recovery information for a device.
  """
  def recover(%{device: device}) do
    organization = Organizations.get_organization(device.organization_id)

    network =
      if organization && organization.network_id,
        do: Castmill.Networks.get_network(organization.network_id),
        else: nil

    %{
      data: %{
        id: device.id,
        name: device.name,
        token: device.token,
        organization_name: organization && organization.name,
        network_name: network && network.name
      }
    }
  end

  def recovery_blocked(_assigns) do
    %{
      error: "Device recovery blocked for security reasons",
      error_code: "recovery_blocked"
    }
  end

  defp data(%Device{} = device) do
    %{
      id: device.id,
      name: device.name,
      last_ip: device.last_ip,
      user_agent: device.user_agent,
      version: device.version,
      inserted_at: device.inserted_at,
      updated_at: device.updated_at,
      loc_lat: device.loc_lat,
      loc_long: device.loc_long
    }
  end

  # The id and secret only go to the player that asked for the
  # registration: it listens on registration:<id> with the secret, and
  # presents both to renew its pincode. Older players ignore them.
  defp data(%DevicesRegistrations{} = dr) do
    %{
      hardware_id: dr.hardware_id,
      pincode: dr.pincode,
      registration_id: dr.id,
      registration_secret: dr.secret
    }
  end

  defp data(%Channel{} = channel) do
    %{
      id: channel.id,
      name: channel.name
    }
  end
end
