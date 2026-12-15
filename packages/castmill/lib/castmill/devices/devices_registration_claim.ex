defmodule Castmill.Devices.DevicesRegistrationClaim do
  @moduledoc """
  A registration that was claimed in the dashboard, kept for
  `handoff_seconds/0` so that its requester gets the device's credentials
  even when it missed the claim's `device:registered`
  (`Castmill.Devices.reissue_claimed_registration/1`). Reissue is valid only
  for the token generation present at claim time; authenticated joins and
  successful recoveries retire claims. See "Registration, pincodes and
  recovery" in `agents/systems/CASTMILL-OS.md`.
  """
  use Castmill.Schema

  @handoff_seconds 10 * 60

  def handoff_seconds, do: @handoff_seconds

  # The id of the claimed registration.
  @primary_key {:id, Ecto.UUID, autogenerate: false}
  @foreign_key_type Ecto.UUID

  schema "devices_registration_claims" do
    field :hardware_id, :string
    field :pincode, :string
    field :secret_hash, :binary, redact: true
    field :secret_bound_at, :utc_datetime
    field :token_hash, :string, redact: true
    field :claimed_at, :utc_datetime
    belongs_to :device, Castmill.Devices.Device
  end
end
