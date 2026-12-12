defmodule Castmill.Widgets.Validation do
  @moduledoc """
  Dry-run validation of a widget definition: `TemplateBindings` (fmt, list, first,
  editable), `Schema` (options and data schemas, sample data) and `TemplateLint`, as
  one report in the `TemplateLint` finding shape plus an English `message`. Used by the
  MCP `validate_widget` tool through `POST .../widgets/validate`. Saves nothing.

  A widget is valid when the report has no errors: the same errors make
  `Castmill.Widgets.Widget.changeset/2` reject it.
  """

  alias Castmill.Widgets.{Schema, TemplateBindings, TemplateLint}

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

  Options: `:data`, sample data checked against the data schema.
  """
  def report(widget, opts \\ []) do
    widget = normalize(widget)
    data = opts[:data]

    data_schema = schema("data-schema", "/data_schema", widget["data_schema"], [])

    findings =
      bindings(widget["template"]) ++
        schema("options-schema", "/options_schema", widget["options_schema"],
          choices: true,
          visible_when: true
        ) ++
        data_schema ++
        if(data_schema == [], do: sample_data(widget["data_schema"], data), else: []) ++
        Enum.map(TemplateLint.check(widget, data: data), fn finding ->
          finding = clip_params(finding)
          Map.put(finding, :message, TemplateLint.message(finding))
        end)

    {errors, warnings} = Enum.split_with(findings, &(&1.severity == :error))
    listed = within_budget(Enum.take(errors ++ warnings, @max_findings))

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
    {errors, warnings} = TemplateBindings.check(template)

    Enum.map(errors, &binding_finding(:error, &1)) ++
      Enum.map(warnings, &binding_finding(:warning, &1))
  end

  # TemplateBindings paths name components, not JSON pointers.
  defp binding_finding(severity, {path, message}) do
    finding(severity, "bindings", "/template", %{
      "at" => Enum.join(path, " > "),
      "message" => message
    })
  end

  # Saving accepts a missing or empty schema (it is never cast as a change).
  defp schema(_rule, _path, schema, _opts) when schema in [nil, %{}], do: []

  defp schema(rule, path, schema, opts) do
    case Schema.validate_schema(schema, opts) do
      {:ok, _} -> []
      {:error, message} -> [finding(:error, rule, path, %{"message" => to_string(message)})]
    end
  end

  defp sample_data(schema, data) when is_map(schema) and is_map(data) do
    case Schema.validate_data(schema, data) do
      {:ok, _} -> []
      {:error, message} -> [finding(:error, "data", "/data", %{"message" => to_string(message)})]
    end
  end

  defp sample_data(_schema, _data), do: []

  defp finding(severity, rule, path, params) do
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
