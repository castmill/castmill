defmodule Castmill.Repo.Migrations.IndexWidgetLowerNames do
  use Ecto.Migration

  # Widget names are compared ignoring case (`Castmill.Widgets.Widget.name_taken?/3`)
  # and numbered copies are found by prefix (`Castmill.Widgets.Authoring`), under
  # the global name lock: `text_pattern_ops` serves both `=` and `LIKE 'prefix%'`.
  def change do
    create(index(:widgets, ["lower(name) text_pattern_ops"], name: :widgets_lower_name_index))
  end
end
