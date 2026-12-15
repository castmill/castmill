defmodule Castmill.Widgets.Authoring.Starters do
  @moduledoc """
  The starter widgets new widgets are created from (`priv/widget_starters/*.json`),
  served to the dashboard's "New widget" dialog and to MCP.

  A starter file has `id`, `name`, `description`, `aspect_ratio`, `order`,
  `translations` (name, description and option labels in the nine dashboard
  locales) and the draft sections it starts with: `template` (a `fontScale`
  template that passes the template lint without findings), `options_schema`,
  `data_schema`, `fonts`, `fixtures` and optionally `active_fixture` and
  `update_interval_seconds`.
  """

  alias Castmill.Widgets.Schema

  @dir Path.expand("../../../../priv/widget_starters", __DIR__)
  @paths @dir |> Path.join("*.json") |> Path.wildcard() |> Enum.sort()
  for path <- @paths, do: @external_resource(path)
  # Recompile when a starter is added or removed.
  @paths_hash :erlang.md5(@paths)
  def __mix_recompile__?,
    do: :erlang.md5(@dir |> Path.join("*.json") |> Path.wildcard() |> Enum.sort()) != @paths_hash

  @starters @paths
            |> Enum.map(&(&1 |> File.read!() |> Jason.decode!()))
            |> Enum.sort_by(&{&1["order"], &1["id"]})

  @doc """
  The starters, in display order, without their draft sections:
  `%{id, name, description, aspect_ratio, translations}` (translations of the
  name and description only).

  With `preview: true`, each also has `preview`: what a live thumbnail
  renders (`template`, `options_schema`, `data_schema`, `fonts` and the active
  `fixture`).
  """
  def list(opts \\ []) do
    Enum.map(@starters, fn starter ->
      starter
      |> Map.take(~w(id name description aspect_ratio))
      |> Map.put(
        "translations",
        Map.new(starter["translations"], fn {locale, t} ->
          {locale, Map.take(t, ~w(name description))}
        end)
      )
      |> then(&if(opts[:preview], do: Map.put(&1, "preview", preview(starter)), else: &1))
    end)
  end

  defp preview(starter) do
    fixtures = starter["fixtures"] || []

    starter
    |> Map.take(~w(template options_schema data_schema fonts))
    |> Map.put(
      "fixture",
      Enum.find(fixtures, &(&1["name"] == starter["active_fixture"])) || List.first(fixtures)
    )
  end

  @doc "A starter by id: `{:ok, starter}` or `:error`."
  def get(id) do
    case Enum.find(@starters, &(&1["id"] == id)) do
      nil -> :error
      starter -> {:ok, starter}
    end
  end

  @doc "The draft document a starter starts with (see `Castmill.Widgets.WidgetDraft`)."
  def document(starter) do
    %{
      "template" => starter["template"],
      "options_schema" => starter["options_schema"] || %{},
      "data_schema" => starter["data_schema"] || %{},
      # The starter's own name and description are not the new widget's.
      "translations" =>
        Map.new(starter["translations"] || %{}, fn {locale, t} ->
          {locale, Map.drop(t, ["name", "description"])}
        end),
      "fonts" => starter["fonts"] || [],
      "assets" => %{},
      "fixtures" =>
        Enum.map(starter["fixtures"] || [], &with_defaults(&1, starter["options_schema"])),
      "active_fixture" => starter["active_fixture"],
      "settings" => %{
        "description" => nil,
        "aspect_ratio" => starter["aspect_ratio"],
        "update_interval_seconds" => starter["update_interval_seconds"] || 60
      }
    }
  end

  @doc """
  A fixture with the `options_schema` defaults of the options it does not set
  (its own values are kept). The preview resolves options from the fixture (and
  the bindings' own defaults), not from the options schema. A fixture whose
  options don't match the schema is returned as it is.

  `resolve` maps the options to the values to validate (e.g. asset placeholders
  replaced with their URLs); the fixture keeps its own (unresolved) values.
  """
  def with_defaults(fixture, options_schema, resolve \\ &Function.identity/1) do
    options = fixture["options"] || %{}
    resolved = resolve.(options)

    case Schema.validate_data(options_schema, resolved, embedded_images: true) do
      {:ok, validated} -> Map.put(fixture, "options", keep_own(options, resolved, validated))
      {:error, _} -> fixture
    end
  end

  # The validated options (the fixture's values with the defaults, nested ones
  # too) plus the values validation leaves out, such as unknown keys, also in
  # list items (validation keeps every item, in order). A value `resolve`
  # changed (a placeholder) stays as the fixture had it.
  defp keep_own(raw, resolved, validated) when is_map(raw) and is_map(validated) do
    resolved = if is_map(resolved), do: resolved, else: raw

    Map.merge(raw, validated, fn key, raw, validated ->
      keep_own(raw, Map.get(resolved, key, raw), validated)
    end)
  end

  defp keep_own(raw, resolved, validated)
       when is_list(raw) and is_list(validated) and length(raw) == length(validated) do
    resolved = if is_list(resolved) and length(resolved) == length(raw), do: resolved, else: raw
    Enum.zip_with([raw, resolved, validated], fn [r, rs, v] -> keep_own(r, rs, v) end)
  end

  defp keep_own(raw, resolved, _validated) when raw != resolved, do: raw
  defp keep_own(_raw, _resolved, validated), do: validated
end
