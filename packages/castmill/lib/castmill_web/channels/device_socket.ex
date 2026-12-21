defmodule CastmillWeb.DeviceSocket do
  @moduledoc """
  The players' socket. Nothing a player sends at connect is trusted: a
  channel authenticates its own join (`devices:<id>` with the device token,
  `registration:<id>` with the registration secret, `register:<hardware_id>`
  with the current pincode).
  """
  use Phoenix.Socket

  ## Channels
  # A pending registration: by its id and secret (current players), or by
  # hardware id and pincode (older players).
  channel "registration:*", CastmillWeb.RegisterChannel
  channel "register:*", CastmillWeb.RegisterChannel
  channel "devices:*", CastmillWeb.DevicesChannel

  # Only the client's address, resolved through the configured trusted
  # proxies (`Utils.RemoteIp`), is kept. The device_id and hardware_id that
  # players pass as connect params are ignored: DevicesChannel uses the
  # device whose token joined.
  @impl true
  def connect(_params, socket, connect_info) do
    {:ok, assign(socket, :device_ip, client_ip(connect_info))}
  end

  @doc false
  def client_ip(%{peer_data: %{address: address}} = connect_info) do
    %Plug.Conn{remote_ip: address, req_headers: Map.get(connect_info, :x_headers) || []}
    |> Utils.RemoteIp.client_ip()
    |> :inet.ntoa()
    |> to_string()
  end

  def client_ip(_connect_info), do: nil

  # Returning `nil` makes this socket anonymous.
  @impl true
  def id(_socket), do: nil
end
