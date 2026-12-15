defmodule Castmill.Resources.PlaylistItem do
  use Castmill.Schema
  import Ecto.Changeset

  @derive {Jason.Encoder,
           only: [:id, :duration, :offset, :transition, :inserted_at, :updated_at, :widget_config]}
  schema "playlists_items" do
    field :duration, :integer
    field :offset, :integer

    belongs_to :prev_item, Castmill.Resources.PlaylistItem, foreign_key: :prev_item_id
    belongs_to :next_item, Castmill.Resources.PlaylistItem, foreign_key: :next_item_id

    belongs_to :playlist, Castmill.Resources.Playlist
    has_one :widget_config, Castmill.Widgets.WidgetConfig

    belongs_to :transitions, Castmill.Widgets.Transition, foreign_key: :transition_id
    # Transition into this item from the previous one (from the last item for
    # the first), overriding the playlist's settings.transition. nil keeps
    # the playlist transition; see Castmill.Resources.PlaylistTransition.
    field :transition, :map, source: :transition_opts

    timestamps()
  end

  @doc false
  def changeset(item, attrs) do
    item
    |> cast(attrs, [:duration, :offset, :transition, :playlist_id, :prev_item_id, :next_item_id])
    |> validate_required([:duration, :offset, :playlist_id])
    |> Castmill.Resources.PlaylistTransition.validate_change(:transition)
  end
end
