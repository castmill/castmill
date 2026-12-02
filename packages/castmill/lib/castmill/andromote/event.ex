defmodule Castmill.Andromote.Event do
  @moduledoc "Audit record for Andromote enrollment, sessions, file transfers and clipboard use."
  use Ecto.Schema
  import Ecto.Changeset

  @primary_key {:id, :binary_id, autogenerate: true}
  @foreign_key_type :binary_id

  schema "andromote_events" do
    field(:event_type, :string)
    field(:metadata, :map, default: %{})
    field(:ip, :string)

    belongs_to(:device, Castmill.Devices.Device)
    belongs_to(:session, Castmill.Andromote.Session)
    belongs_to(:user, Castmill.Accounts.User)

    timestamps(type: :utc_datetime_usec, updated_at: false)
  end

  def changeset(event, attrs) do
    event
    |> cast(attrs, [:device_id, :session_id, :user_id, :event_type, :metadata, :ip])
    |> validate_required([:device_id, :event_type])
    |> validate_length(:event_type, max: 64)
  end
end
