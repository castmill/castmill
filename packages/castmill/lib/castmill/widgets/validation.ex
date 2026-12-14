defmodule Castmill.Widgets.Validation do
  @moduledoc """
  Dry-run validation of a widget definition: `TemplateBindings` (fmt, list, first,
  editable), `Schema` (options and data schemas, sample data) and `TemplateLint`, as
  one report in the `TemplateLint` finding shape plus an English `message`. Used by the
  MCP `validate_widget` tool through `POST .../widgets/validate`. Saves nothing.

  A widget is valid when the report has no errors. It runs every definition check of
  `Castmill.Widgets.Widget.changeset/2` (field types, and the choices provider, which
  needs `meta`), so a valid definition saves; only the name and its uniqueness are left to
  saving.
  """

  alias Castmill.Widgets.{Schema, TemplateBindings, TemplateLint, Widget}

  @max_findings 200
  # Findings echo template values (keys, font stacks...), so the listed findings also
  # stay under a JSON byte budget: MCP tool results are capped at 100,000 bytes.
  @max_findings_bytes 80_000
  @max_param_length 500

  @doc """
  Returns `%{valid, errors, warnings, findings, truncated}` for a widget (a map with
  string or atom keys, or a `Castmill.Widgets.Widget`). `errors` and `warnings` count
  all findings; `findings` lists at most #{@max_findings}, errors first, whole findings
  within #{@max_findings_bytes} bytes of JSON, with string params and node names cut to
  #{@max_param_length} characters. `truncated` is true when findings were left out.

  Options: `:data` and `:options`, sample data and option values checked against the
  data and options schemas when given; `:findings`, findings of the caller's own checks
  (built with `finding/4`) listed first; `:annotate`, a function applied to each of
  the (at most #{@max_findings}) listed candidates before the byte budget is applied
  (e.g. to add fields), so its work is bounded by the cap, not by the finding count.
  """
  def report(widget, opts \\ []) do
    widget = normalize(widget)
    data = opts[:data]

    data_schema = schema("data-schema", "/data_schema", widget["data_schema"], [])

    options_schema =
      schema("options-schema", "/options_schema", widget["options_schema"],
        choices: true,
        visible_when: true
      )

    findings =
      (opts[:findings] || []) ++
        bindings(widget["template"]) ++
        options_schema ++
        if(options_schema == [],
          do: sample("options", widget["options_schema"], opts[:options]),
          else: []
        ) ++
        choices_provider(widget["options_schema"], widget["meta"]) ++
        cast_errors(widget) ++
        fonts(widget["fonts"]) ++
        data_schema ++
        if(data_schema == [], do: sample("data", widget["data_schema"], data), else: []) ++
        Enum.map(TemplateLint.check(widget, data: data), fn finding ->
          finding = clip_params(finding)
          Map.put(finding, :message, TemplateLint.message(finding))
        end)

    {errors, warnings} = Enum.split_with(findings, &(&1.severity == :error))

    listed =
      (errors ++ warnings)
      |> Enum.take(@max_findings)
      |> Enum.map(opts[:annotate] || (& &1))
      |> within_budget()

    %{
      valid: errors == [],
      errors: length(errors),
      warnings: length(warnings),
      findings: listed,
      truncated: length(listed) < length(findings)
    }
  end

  @doc """
  The English warnings of a saved widget's template (bindings and lint), returned to
  uploaders as `template_warnings`. Errors cannot occur: the changeset rejects them.
  """
  def template_warnings(widget) do
    {_errors, warnings} = TemplateBindings.check(widget.template)

    Enum.map(warnings, &TemplateBindings.describe/1) ++
      Enum.map(TemplateLint.warnings(widget), &TemplateLint.describe/1)
  end

  defp bindings(template) do
    {errors, warnings} = TemplateBindings.locate(template)

    Enum.map(errors, &binding_finding(:error, &1)) ++
      Enum.map(warnings, &binding_finding(:warning, &1))
  end

  # `at` names the components leading to the problem; `path` is its JSON pointer.
  defp binding_finding(severity, {path, message, pointer}) do
    finding(severity, "bindings", "/template" <> pointer, %{
      "at" => Enum.join(path, " > "),
      "message" => message
    })
  end

  # Saving accepts a missing or empty schema (see Widget.validate_schema/3).
  defp schema(_rule, _path, schema, _opts) when schema in [nil, %{}], do: []

  defp schema(rule, path, schema, opts) do
    case Schema.validate_schema(schema, opts) do
      {:ok, _} -> []
      {:error, message} -> [finding(:error, rule, path, %{"message" => to_string(message)})]
    end
  end

  defp choices_provider(options_schema, meta) do
    case Widget.choices_provider_error(options_schema, meta) do
      nil -> []
      message -> [finding(:error, "options-schema", "/options_schema", %{"message" => message})]
    end
  end

  # Values the changeset cannot cast, such as a string `meta` or `fonts`. The template
  # and schemas have checks of their own that reject the same values.
  defp cast_errors(widget) do
    for {field, type} <- Widget.cast_errors(widget),
        field not in [:template, :options_schema, :data_schema] do
      finding(:error, "field", "/#{field}", %{
        "message" => "#{field} must be #{describe_type(type)}"
      })
    end
  end

  # Players load every font entry by its URL under its name.
  defp fonts(fonts) when is_list(fonts) do
    for {font, i} <- Enum.with_index(fonts),
        is_map(font),
        font = normalize(font),
        field = Enum.find(["name", "url"], &(not non_empty_string?(font[&1]))) do
      finding(:error, "field", "/fonts/#{i}", %{
        "message" => "fonts[#{i}].#{field} must be a non-empty string"
      })
    end
  end

  defp fonts(_fonts), do: []

  defp non_empty_string?(value), do: is_binary(value) and String.trim(value) != ""

  defp describe_type(:map), do: "an object"
  defp describe_type(:integer), do: "an integer"
  defp describe_type({:array, :map}), do: "a list of objects"
  defp describe_type(type), do: "a #{inspect(type)}"

  # Omitted sample values (`rule`: "data" or "options") are not checked; anything
  # else must match its schema. Like fixtures, they may hold safe embedded images.
  defp sample(_rule, _schema, nil), do: []

  defp sample(rule, schema, value) do
    case Schema.validate_data(schema || %{}, value, embedded_images: true) do
      {:ok, _} ->
        []

      {:error, message} ->
        [finding(:error, rule, "/" <> rule, %{"message" => to_string(message)})]
    end
  end

  @doc """
  A finding of `rule` (`message_key` "widgetValidation.<rule>") at the JSON pointer
  `path`, with its string params clipped and `params["message"]` as its `message`.
  """
  def finding(severity, rule, path, params) do
    finding =
      clip_params(%{
        severity: severity,
        rule: rule,
        path: path,
        node_name: nil,
        message_key: "widgetValidation." <> rule,
        params: params
      })

    Map.put(finding, :message, finding.params["message"])
  end

  @doc """
  `severity` findings of the `asset` rule for asset reference errors
  (`Castmill.Widgets.PackageProcessor.asset_reference_errors/2`), at their paths.
  """
  def asset_findings(errors, severity) do
    for {path, message} <- errors do
      pointer = path |> Enum.map(&to_string/1) |> Castmill.Widgets.Authoring.Ops.pointer()
      finding(severity, "asset", pointer, %{"message" => message})
    end
  end

  # Node names are echoed too, and can be as long as any template string.
  defp clip_params(finding),
    do: %{finding | params: clip(finding.params), node_name: clip(finding.node_name)}

  defp clip(value) when is_binary(value) do
    if String.length(value) > @max_param_length,
      do: String.slice(value, 0, @max_param_length - 1) <> "…",
      else: value
  end

  defp clip(value) when is_map(value), do: Map.new(value, fn {k, v} -> {k, clip(v)} end)
  defp clip(value) when is_list(value), do: Enum.map(value, &clip/1)
  defp clip(value), do: value

  # Whole findings, in order, while their JSON fits the budget (a finding with a huge
  # path is left out, and the ones after it may still fit).
  defp within_budget(findings) do
    {listed, _bytes} =
      Enum.reduce(findings, {[], 0}, fn finding, {listed, bytes} ->
        size = finding |> Jason.encode!() |> byte_size()

        if bytes + size + 1 <= @max_findings_bytes,
          do: {[finding | listed], bytes + size + 1},
          else: {listed, bytes}
      end)

    Enum.reverse(listed)
  end

  defp normalize(%{__struct__: _} = widget), do: widget |> Map.from_struct() |> normalize()

  defp normalize(widget) when is_map(widget),
    do: Map.new(widget, fn {key, value} -> {to_string(key), value} end)
end
