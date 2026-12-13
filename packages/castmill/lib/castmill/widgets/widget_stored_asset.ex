defmodule Castmill.Widgets.WidgetStoredAsset do
  @moduledoc """
  A widget designer asset an organization stored in public storage, kept until
  the file is deleted (`Castmill.Widgets.Packages.release_assets/3`). Its size
  counts toward the organization's storage quota and its network's storage
  limit, once per key. The row outlives the organization (`organization_id`
  becomes nil) while a widget still uses the file, so the network keeps
  counting it.
  """
  use Ecto.Schema

  @primary_key false
  schema "widget_stored_assets" do
    field(:key, :string, primary_key: true)
    field(:size, :integer)
    field(:organization_id, Ecto.UUID)
    field(:network_id, Ecto.UUID)
  end
end
