defmodule Castmill.Widgets.WidgetStoredAsset do
  @moduledoc """
  A widget designer asset an organization stored in public storage, kept until
  the file is deleted (`Castmill.Widgets.Packages.release_assets/3`). Its size
  counts toward the organization's storage quota, once per key.
  """
  use Ecto.Schema

  @primary_key false
  schema "widget_stored_assets" do
    field(:key, :string, primary_key: true)
    field(:size, :integer)
    field(:organization_id, Ecto.UUID)
  end
end
