defmodule Castmill.Widgets.TemplateBindings do
  @moduledoc """
  Validates the formatting bindings of a widget template (`fmt`, `list` and `first`,
  see `agents/systems/TEMPLATE-VALUE-FORMATTING.md`), so template mistakes are caught
  when a widget is created or uploaded rather than on a screen.

  The grammar and formatter list mirror the player
  (`packages/player/src/widgets/template/format`); keep them in sync.
  """

  # name => {min_args, max_args}
  @formatters %{
    "number" => {0, 3},
    "date" => {1, 2},
    "timed" => {0, 0},
    "upper" => {0, 0},
    "lower" => {0, 0},
    "capitalize" => {0, 0},
    "trim" => {0, 0},
    "truncate" => {1, 1},
    "default" => {1, 1}
  }

  @list_keys ~w(key items where sort desc item skip limit join)
  @editable_keys ~w(key label multiline max_length)

  @doc "Default and largest `max_length` of an editable text."
  def default_max_length, do: 500
  def max_max_length, do: 5_000
  @operators ~w(eq neq gt gte lt lte present)

  # A plain string that looks like a placeholder, e.g. "{data.price | number} kr":
  # probably a `fmt` missing its {"fmt": …} wrapper. Paths start with data., options.,
  # $ or @, so CSS such as "{fill:red}" does not match.
  @placeholder_like ~r/\{\s*(?:data\.|options\.|\$|@)[^{}]*\}/

  @doc "The formatter names and their argument counts."
  def formatters, do: @formatters

  @doc """
  Returns `{errors, warnings}` for a template. Each entry is `{path, message}`, where
  the path names the components and keys leading to the problem.

  A template nested deeper than players check is not walked: `Castmill.Widgets.TemplateLint`
  reports it (`template-depth`), and saving rejects it.
  """
  def check(template) do
    {errors, warnings} = locate(template)
    drop_pointer = fn {path, message, _pointer} -> {path, message} end
    {Enum.map(errors, drop_pointer), Enum.map(warnings, drop_pointer)}
  end

  @doc """
  Like `check/1`, with entries `{path, message, pointer}`: `pointer` is the JSON
  pointer, relative to the template, of the value with the problem (`""` for the
  template itself).
  """
  def locate(template) do
    if Castmill.Widgets.TemplateLint.too_deep?(template) do
      {[], []}
    else
      {errors, warnings} = walk(template, [], {[], []})
      {Enum.reverse(errors), Enum.reverse(warnings)}
    end
  end

  @doc "Returns `:ok` or `{:error, messages}` (warnings are ignored)."
  def validate(template) do
    case check(template) do
      {[], _warnings} -> :ok
      {errors, _warnings} -> {:error, Enum.map(errors, &describe/1)}
    end
  end

  @doc "Formats a `{path, message}` entry for display."
  def describe({path, message}) do
    case path do
      [] -> message
      _ -> "#{Enum.join(path, " > ")}: #{message}"
    end
  end

  # --- traversal --------------------------------------------------------------

  defp walk(%{"fmt" => fmt} = map, path, acc) do
    acc =
      if is_binary(fmt) do
        case parse(fmt) do
          :ok -> acc
          {:error, message} -> error(acc, path, "invalid fmt #{inspect(fmt)}: #{message}")
        end
      else
        error(acc, path, "fmt must be a string")
      end

    map |> Map.delete("fmt") |> walk(path, acc)
  end

  defp walk(%{"list" => list} = map, path, acc) do
    acc =
      if is_map(list) do
        walk_list(list, [seg("list") | path], acc)
      else
        error(acc, [seg("list") | path], "list must be an object")
      end

    map |> Map.delete("list") |> walk(path, acc)
  end

  defp walk(%{"first" => first} = map, path, acc) do
    acc =
      if is_list(first) and first != [] do
        first
        |> Enum.with_index()
        |> Enum.reduce(acc, fn {value, index}, acc ->
          walk(value, [{"first[#{index}]", ["first", "#{index}"]} | path], acc)
        end)
      else
        error(acc, path, "first must be a non-empty list")
      end

    map |> Map.delete("first") |> walk(path, acc)
  end

  defp walk(%{"switch" => %{"cases" => cases} = switch} = map, path, acc)
       when is_map(cases) do
    acc =
      switch
      |> Map.delete("cases")
      |> walk([seg("switch") | path], acc)

    acc =
      cases
      |> Enum.sort_by(fn {label, _value} -> to_string(label) end)
      |> Enum.reduce(acc, fn {label, value}, acc ->
        walk(value, [seg(to_string(label)), seg("cases"), seg("switch") | path], acc)
      end)

    map |> Map.delete("switch") |> walk(path, acc)
  end

  defp walk(map, path, acc) when is_map(map) do
    segment = fn key ->
      {if(is_binary(map["name"]), do: "#{map["name"]}.#{key}", else: key), [key]}
    end

    acc = check_editable(map, path, segment, acc)

    map
    |> Enum.sort_by(fn {key, _} -> key end)
    |> Enum.reduce(acc, fn {key, value}, acc ->
      walk(value, [segment.(to_string(key)) | path], acc)
    end)
  end

  defp walk(list, path, acc) when is_list(list) do
    list
    |> Enum.with_index()
    |> Enum.reduce(acc, fn {value, index}, acc -> walk(value, [index_seg(index) | path], acc) end)
  end

  defp walk(string, path, acc) when is_binary(string) do
    if Regex.match?(@placeholder_like, string) do
      warning(acc, path, "#{inspect(string)} looks like a format text; wrap it as {\"fmt\": …}")
    else
      acc
    end
  end

  defp walk(_value, _path, acc), do: acc

  # --- editable texts (see agents/systems/IN-PLACE-TEXT-EDITING.md) -------------

  defp check_editable(%{"editable" => editable} = component, path, segment, acc) do
    path = [segment.("editable") | path]

    cond do
      component["type"] != "text" ->
        error(acc, path, "editable is only supported on text components")

      not is_map(editable) ->
        error(acc, path, "editable must be an object")

      true ->
        acc
        |> check_editable_keys(editable, path)
        |> check_editable_key(editable["key"], path)
        |> check_type(
          editable,
          "label",
          path,
          &(is_binary(&1) or is_map(&1)),
          "a string or a binding"
        )
        |> check_type(editable, "multiline", path, &is_boolean/1, "a boolean")
        |> check_type(
          editable,
          "max_length",
          path,
          &(is_integer(&1) and &1 > 0 and &1 <= max_max_length()),
          "an integer from 1 to #{max_max_length()}"
        )
        |> check_text_transform(component, path)
    end
  end

  defp check_editable(_component, _path, _segment, acc), do: acc

  defp check_editable_keys(acc, editable, path) do
    case Map.keys(editable) -- @editable_keys do
      [] -> acc
      unknown -> error(acc, path, "unknown editable keys #{Enum.join(Enum.sort(unknown), ", ")}")
    end
  end

  defp check_editable_key(acc, key, path) do
    cond do
      is_binary(key) and String.trim(key) != "" and String.length(key) <= 200 ->
        acc

      is_map(key) and map_size(key) > 0 ->
        acc

      true ->
        error(acc, path, "editable needs a key (a string of up to 200 characters, or a binding)")
    end
  end

  # Overrides are shown exactly as typed, but text-transform still changes their case.
  defp check_text_transform(acc, component, path) do
    styles =
      [
        component["style"]
        | Enum.map(List.wrap(component["$styles"]), &(is_map(&1) && &1["style"]))
      ]

    if Enum.any?(styles, &(is_map(&1) and Map.has_key?(&1, "text-transform"))) do
      warning(
        acc,
        path,
        "an editable text uses text-transform, which also changes edited texts; use the upper/lower formatters instead"
      )
    else
      acc
    end
  end

  @doc """
  Lists the editable texts of a template as `%{key: key, max_length: n, multiline: bool}`.
  `key` is the override key, or `nil` when it comes from a binding (e.g. texts in lists).
  """
  def editables(template), do: template |> collect_editables([]) |> Enum.reverse()

  defp collect_editables(%{"type" => "text", "editable" => %{} = editable} = map, acc) do
    key = editable["key"]

    entry = %{
      key: if(is_binary(key), do: key),
      max_length:
        case editable["max_length"] do
          n when is_integer(n) and n > 0 -> min(n, max_max_length())
          _ -> default_max_length()
        end,
      multiline: editable["multiline"] == true
    }

    map |> Map.delete("editable") |> collect_editables([entry | acc])
  end

  defp collect_editables(map, acc) when is_map(map),
    do: Enum.reduce(map, acc, fn {_key, value}, acc -> collect_editables(value, acc) end)

  defp collect_editables(list, acc) when is_list(list),
    do: Enum.reduce(list, acc, &collect_editables/2)

  defp collect_editables(_value, acc), do: acc

  defp walk_list(list, path, acc) do
    acc =
      case Map.keys(list) -- @list_keys do
        [] -> acc
        unknown -> error(acc, path, "unknown list keys #{Enum.join(Enum.sort(unknown), ", ")}")
      end

    acc =
      cond do
        is_binary(list["key"]) and not Map.has_key?(list, "items") ->
          acc

        is_list(list["items"]) and not Map.has_key?(list, "key") ->
          walk(list["items"], [seg("items") | path], acc)

        true ->
          error(acc, path, "list needs either a key (string) or items (list)")
      end

    acc =
      case list["where"] do
        nil -> acc
        where when is_list(where) -> check_conditions(where, [seg("where") | path], acc)
        _ -> error(acc, path, "where must be a list of conditions")
      end

    acc =
      if Map.has_key?(list, "item"), do: walk(list["item"], [seg("item") | path], acc), else: acc

    acc
    |> check_type(list, "sort", path, &is_binary/1, "a key path")
    |> check_type(list, "desc", path, &is_boolean/1, "a boolean")
    |> check_type(list, "skip", path, &(is_integer(&1) and &1 >= 0), "a non-negative integer")
    |> check_type(list, "limit", path, &(is_integer(&1) and &1 >= 0), "a non-negative integer")
    |> check_type(list, "join", path, &is_binary/1, "a string")
  end

  defp check_conditions(conditions, path, acc) do
    conditions
    |> Enum.with_index()
    |> Enum.reduce(acc, fn {condition, index}, acc ->
      condition_path = [index_seg(index) | path]

      with true <- is_map(condition) || :not_map,
           true <- is_binary(condition["key"]) || :no_key,
           [_op] <- Map.keys(condition) -- ["key"],
           [] <- (Map.keys(condition) -- ["key"]) -- @operators,
           true <- valid_present?(condition) || :bad_present do
        acc
      else
        :not_map ->
          error(acc, condition_path, "a condition must be an object")

        :no_key ->
          error(acc, condition_path, "a condition needs a key")

        :bad_present ->
          error(acc, condition_path, "present must be a boolean")

        [] ->
          error(acc, condition_path, "a condition needs one of #{Enum.join(@operators, ", ")}")

        ops ->
          error(
            acc,
            condition_path,
            "a condition takes exactly one of #{Enum.join(@operators, ", ")} (got #{Enum.join(Enum.sort(ops), ", ")})"
          )
      end
    end)
  end

  defp valid_present?(%{"present" => present}), do: is_boolean(present)
  defp valid_present?(_condition), do: true

  defp check_type(acc, map, key, path, valid?, description) do
    if Map.has_key?(map, key) and not valid?.(map[key]),
      do: error(acc, path, "#{key} must be #{description}"),
      else: acc
  end

  # A path segment: its label (shown) and the JSON keys it stands for.
  defp seg(key), do: {key, [key]}
  defp index_seg(index), do: {"[#{index}]", ["#{index}"]}

  # Paths are built in reverse (prepending is linear in the depth) and read in order here.
  defp error({errors, warnings}, path, message),
    do: {[entry(path, message) | errors], warnings}

  defp warning({errors, warnings}, path, message),
    do: {errors, [entry(path, message) | warnings]}

  defp entry(path, message) do
    path = Enum.reverse(path)

    pointer =
      for {_label, keys} <- path, key <- keys, into: "" do
        "/" <> (key |> String.replace("~", "~0") |> String.replace("/", "~1"))
      end

    {Enum.map(path, &elem(&1, 0)), message, pointer}
  end

  # --- fmt grammar ---------------------------------------------------------------

  @doc """
  Parses a `fmt` text and checks its formatters. Returns `:ok` or `{:error, message}`.
  """
  def parse(fmt) when is_binary(fmt) do
    with {:ok, _segments} <- segments(fmt), do: :ok
  end

  @doc """
  Parses a `fmt` text into `{:ok, segments}` or `{:error, message}`, like `parseFmt` in
  the player: each segment is a literal string or `{path, [{formatter, args}]}`.
  """
  def segments(fmt) when is_binary(fmt), do: literal(String.graphemes(fmt), 0, "", [])

  defp literal([], _pos, text, acc), do: {:ok, Enum.reverse(push_literal(acc, text))}
  defp literal(["{", "{" | rest], pos, text, acc), do: literal(rest, pos + 2, text <> "{", acc)
  defp literal(["}", "}" | rest], pos, text, acc), do: literal(rest, pos + 2, text <> "}", acc)
  defp literal(["}" | _], pos, _text, _acc), do: {:error, "unexpected \"}\" at position #{pos}"}

  defp literal(["{" | rest], pos, text, acc) do
    with {:ok, [[path] | formatters] = parts, rest, next} <-
           placeholder(rest, pos + 1, [[]], "", nil, 0, pos),
         :ok <- check_placeholder(parts, pos) do
      segment = {path, Enum.map(formatters, fn [name | args] -> {name, args} end)}
      literal(rest, next, "", [segment | push_literal(acc, text)])
    else
      {:ok, parts, _rest, _next} -> check_placeholder(parts, pos)
      error -> error
    end
  end

  defp literal([char | rest], pos, text, acc), do: literal(rest, pos + 1, text <> char, acc)

  defp push_literal(acc, ""), do: acc
  defp push_literal(acc, text), do: [text | acc]

  # Collects "|"-separated parts of ":"-separated items until the closing "}".
  defp placeholder([], _pos, _parts, _current, _quoted, _bracket_depth, start),
    do: {:error, "unclosed placeholder at position #{start}"}

  defp placeholder(["'" | rest], pos, parts, current, quoted, bracket_depth, start) do
    if is_nil(quoted) and String.trim(current) == "",
      do: quote_value(rest, pos + 1, parts, "", pos, bracket_depth, start),
      else: {:error, "unexpected quote at position #{pos}"}
  end

  defp placeholder([char | rest], pos, parts, current, quoted, bracket_depth, start)
       when char in ["|", "}"] or (char == ":" and bracket_depth == 0) do
    parts = finish_item(parts, current, quoted)

    case char do
      "|" -> placeholder(rest, pos + 1, parts ++ [[]], "", nil, 0, start)
      ":" -> placeholder(rest, pos + 1, parts, "", nil, 0, start)
      "}" -> {:ok, parts, rest, pos + 1}
    end
  end

  defp placeholder(["{" | _], pos, _parts, _current, _quoted, _bracket_depth, _start),
    do: {:error, "unexpected \"{\" at position #{pos}"}

  defp placeholder([char | rest], pos, parts, current, quoted, bracket_depth, start) do
    if not is_nil(quoted) and char != " ",
      do: {:error, "unexpected text after quote at position #{pos}"},
      else:
        placeholder(
          rest,
          pos + 1,
          parts,
          current <> char,
          quoted,
          update_bracket_depth(bracket_depth, char),
          start
        )
  end

  defp quote_value([], _pos, _parts, _value, quote_pos, _bracket_depth, _start),
    do: {:error, "unclosed quote at position #{quote_pos}"}

  defp quote_value(["'", "'" | rest], pos, parts, value, quote_pos, bracket_depth, start),
    do: quote_value(rest, pos + 2, parts, value <> "'", quote_pos, bracket_depth, start)

  defp quote_value(["'" | rest], pos, parts, value, _quote_pos, bracket_depth, start),
    do: placeholder(rest, pos + 1, parts, "", value, bracket_depth, start)

  defp quote_value([char | rest], pos, parts, value, quote_pos, bracket_depth, start),
    do: quote_value(rest, pos + 1, parts, value <> char, quote_pos, bracket_depth, start)

  defp update_bracket_depth(depth, "["), do: depth + 1
  defp update_bracket_depth(depth, "]"), do: max(depth - 1, 0)
  defp update_bracket_depth(depth, _char), do: depth

  defp finish_item(parts, current, quoted) do
    item = if is_nil(quoted), do: String.trim(current), else: quoted
    List.update_at(parts, -1, &(&1 ++ [item]))
  end

  defp check_placeholder([path_part | formatter_parts], pos) do
    case path_part do
      [path] when path != "" -> check_formatters(formatter_parts, pos)
      _ -> {:error, "missing path at position #{pos}"}
    end
  end

  defp check_formatters([], _pos), do: :ok

  defp check_formatters([[name | args] | rest], pos) do
    case Map.fetch(@formatters, name) do
      {:ok, {min, max}} when length(args) >= min and length(args) <= max ->
        check_formatters(rest, pos)

      {:ok, {min, max}} ->
        expected = if min == max, do: "#{min}", else: "#{min} to #{max}"
        {:error, "formatter \"#{name}\" takes #{expected} argument(s)"}

      :error when name == "" ->
        {:error, "missing formatter name at position #{pos}"}

      :error ->
        {:error, "unknown formatter \"#{name}\""}
    end
  end
end
