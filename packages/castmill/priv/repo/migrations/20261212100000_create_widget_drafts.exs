defmodule Castmill.Repo.Migrations.CreateWidgetDrafts do
  use Ecto.Migration

  # Widget authoring (Castmill.Widgets.Authoring): the designer and MCP edit a
  # server-side draft per widget; players only see a widget's published version.
  def change do
    # Widgets created in the designer are unpublished until their first publish:
    # they are hidden from playlists. Every existing widget is published.
    alter table(:widgets) do
      add(:published, :boolean, null: false, default: true)
    end

    create table(:widget_drafts) do
      add(:widget_id, references(:widgets, on_delete: :delete_all), null: false)
      add(:revision, :integer, null: false, default: 0)
      add(:template, :map, null: false)
      add(:options_schema, :map, null: false, default: %{})
      add(:data_schema, :map, null: false, default: %{})
      add(:translations, :map, null: false, default: %{})
      add(:fonts, {:array, :map}, null: false, default: [])
      # The asset manifest ({category: {name: {path, url, key}}}); `{{asset:...}}`
      # placeholders stay as written until publish.
      add(:assets, :map, null: false, default: %{})
      # The public storage keys the manifest uses, kept while the draft uses them.
      add(:asset_keys, {:array, :string}, null: false, default: [])
      add(:fixtures, {:array, :map}, null: false, default: [])
      add(:active_fixture, :string)
      add(:settings, :map, null: false, default: %{})
      add(:updated_by_id, references(:users, type: :uuid, on_delete: :nilify_all))

      timestamps(type: :utc_datetime)
    end

    create(unique_index(:widget_drafts, [:widget_id]))

    # The last writes to a draft, to rebase writes based on an older revision.
    create table(:widget_draft_ops) do
      add(:draft_id, references(:widget_drafts, on_delete: :delete_all), null: false)
      add(:revision, :integer, null: false)
      add(:ops, {:array, :map}, null: false, default: [])
      # JSON pointers the write changed or tested ("" is the whole draft).
      add(:touched, {:array, :string}, null: false, default: [])
      add(:actor_id, references(:users, type: :uuid, on_delete: :nilify_all))

      timestamps(type: :utc_datetime, updated_at: false)
    end

    create(unique_index(:widget_draft_ops, [:draft_id, :revision]))
  end
end
