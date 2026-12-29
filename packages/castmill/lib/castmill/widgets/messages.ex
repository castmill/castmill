defmodule Castmill.Widgets.Messages do
  @moduledoc """
  The system Messages widget owns its item's clock. A background video is
  decoration; its duration and the caller's timing must not trim the sequence.
  """
  import Ecto.Changeset
  import Ecto.Query

  alias Castmill.Repo
  alias Castmill.Resources.{Media, PlaylistItem}
  alias Castmill.Widgets.{Schema, WidgetConfig}

  def configure(changeset, schema) do
    item_id = get_field(changeset, :playlist_item_id)

    with {:ok, options} <- Schema.validate_data(schema, get_field(changeset, :options)),
         {:ok, options} <- background(options, item_id) do
      duration = round(length(options["messages"]) * options["page_duration"] * 1000)

      changeset
      |> put_change(:options, options)
      |> put_change(:derived_duration, duration)
      |> prepare_changes(fn changeset ->
        # Run inside the config write transaction, including optimistic retries.
        from(i in PlaylistItem, where: i.id == ^item_id)
        |> changeset.repo.update_all(set: [duration: duration, offset: 0])

        changeset
      end)
    else
      {:error, message} -> add_error(changeset, :options, message)
    end
  end

  defp background(%{"background" => "none"} = options, _),
    do: {:ok, Map.drop(options, ["image", "video"])}

  defp background(%{"background" => kind} = options, item_id) do
    with {:ok, id} when id > 0 and id <= 9_223_372_036_854_775_807 <-
           Ecto.Type.cast(:integer, options[kind]),
         true <- media_matches?(item_id, id, kind) do
      {:ok, options |> Map.drop(["image", "video"]) |> Map.put(kind, id)}
    else
      _ -> {:error, "Choose a valid #{kind} from this organization"}
    end
  end

  defp media_matches?(item_id, id, kind) do
    from(i in PlaylistItem,
      join: p in assoc(i, :playlist),
      join: m in Media,
      on: m.organization_id == p.organization_id,
      where: i.id == ^item_id and m.id == ^id and like(m.mimetype, ^(kind <> "/%"))
    )
    |> Repo.exists?()
  end

  def protect_timing(item, attrs) do
    timing = [:offset, :duration, "offset", "duration"]

    if Enum.any?(timing, &Map.has_key?(attrs, &1)) and messages_item?(item.id),
      do: Map.drop(attrs, timing),
      else: attrs
  end

  defp messages_item?(item_id) do
    from(c in WidgetConfig,
      join: w in assoc(c, :widget),
      where:
        c.playlist_item_id == ^item_id and w.is_system and
          (w.slug == "messages" or w.meta["system_widget"] == "messages")
    )
    |> Repo.exists?()
  end
end
