defmodule Castmill.Repo.Migrations.FixRssNewsDataSchema do
  @moduledoc """
  Converts the system RSS News widget's data_schema to Castmill's flat widget
  schema.

  `FixRssNewsWidget` converted only its options_schema; the data_schema was
  still a JSON Schema (`{"type": "object", "properties": {...}}`), which the
  widget schema validator rejects and which made `Resources.get_playlist/1`
  crash (HTTP 500) for any playlist with an RSS News item (issue #706). The
  new schema describes the data `Castmill.Widgets.Integrations.Fetchers.Rss`
  returns.
  """
  use Ecto.Migration

  import Ecto.Query

  alias Castmill.Repo

  @slug "rss-news"

  @item_schema %{
    "id" => "string",
    "title" => "string",
    "description" => "string",
    "link" => "string",
    "image" => "string",
    "imageUrl" => "string",
    "author" => "string",
    "categories" => %{"type" => "list", "items" => "string"},
    "source" => "string",
    "pubDate" => "string",
    "pubDateFormatted" => "string"
  }

  @flat_schema %{
    "feedTitle" => "string",
    "feedDescription" => "string",
    "feedLink" => "string",
    "feedImage" => "string",
    "feedLanguage" => "string",
    "feedFormat" => "string",
    "lastUpdated" => "number",
    "items" => %{
      "type" => "list",
      "items" => %{"type" => "map", "schema" => @item_schema}
    }
  }

  @json_schema %{
    "type" => "object",
    "properties" => %{
      "items" => %{
        "type" => "array",
        "items" => %{
          "type" => "object",
          "properties" => %{
            "title" => %{"type" => "string"},
            "description" => %{"type" => "string"},
            "image" => %{"type" => "string"},
            "source" => %{"type" => "string"},
            "link" => %{"type" => "string"},
            "pubDate" => %{"type" => "string"}
          }
        }
      }
    }
  }

  def up, do: set_data_schema(@flat_schema)

  def down, do: set_data_schema(@json_schema)

  defp set_data_schema(schema) do
    from(w in "widgets", where: w.slug == @slug and w.is_system)
    |> Repo.update_all(
      set: [
        data_schema: schema,
        updated_at: NaiveDateTime.utc_now() |> NaiveDateTime.truncate(:second)
      ]
    )

    :ok
  end
end
