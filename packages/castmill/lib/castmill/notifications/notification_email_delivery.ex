defmodule Castmill.Notifications.NotificationEmailDelivery do
  use Castmill.Schema

  @primary_key {:id, :binary_id, autogenerate: true}

  schema "notification_email_deliveries" do
    field :recipient_email, :string
    field :email_data, :map
    field :claimed_at, :utc_datetime
    field :delivered_at, :utc_datetime
    field :expires_at, :utc_datetime

    timestamps(type: :utc_datetime)
  end
end
