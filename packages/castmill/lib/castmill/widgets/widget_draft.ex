defmodule Castmill.Widgets.WidgetDraft do
  @moduledoc """
  The draft of an organization widget that the designer and MCP edit (one per
  widget). Players only see the widget's published version. See
  `Castmill.Widgets.Authoring`.
  """
  use Ecto.Schema

  @derive {Jason.Encoder,
           only: [
             :widget_id,
             :revision,
             :template,
             :options_schema,
             :data_schema,
             :translations,
             :fonts,
             :assets,
             :fixtures,
             :active_fixture,
             :settings,
             :updated_by_id,
             :updated_at
           ]}
  schema "widget_drafts" do
    field(:revision, :integer, default: 0)
    field(:template, :map)
    field(:options_schema, :map, default: %{})
    field(:data_schema, :map, default: %{})
    field(:translations, :map, default: %{})
    field(:fonts, {:array, :map}, default: [])
    field(:assets, :map, default: %{})
    field(:asset_keys, {:array, :string}, default: [])
    field(:fixtures, {:array, :map}, default: [])
    field(:active_fixture, :string)
    field(:settings, :map, default: %{})
    field(:updated_by_id, Ecto.UUID)

    belongs_to(:widget, Castmill.Widgets.Widget)

    timestamps(type: :utc_datetime)
  end

  @doc "The sections of a draft document, as they are addressed by ops (`/template/...`)."
  def sections,
    do:
      ~w(template options_schema data_schema translations fonts assets fixtures active_fixture settings)

  @doc "The draft's document: its sections as a map with string keys."
  def document(%__MODULE__{} = draft),
    do: Map.new(sections(), &{&1, Map.fetch!(draft, String.to_existing_atom(&1))})
end

defmodule Castmill.Widgets.WidgetDraftOp do
  @moduledoc false
  # One write to a draft (`Castmill.Widgets.Authoring.apply_ops/5`), kept for a
  # while to rebase writes based on older revisions.
  use Ecto.Schema

  schema "widget_draft_ops" do
    field(:revision, :integer)
    field(:ops, {:array, :map}, default: [])
    field(:touched, {:array, :string}, default: [])
    field(:actor_id, Ecto.UUID)
    belongs_to(:draft, Castmill.Widgets.WidgetDraft)

    timestamps(type: :utc_datetime, updated_at: false)
  end
end
