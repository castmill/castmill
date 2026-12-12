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

  @doc """
  Returns `%{valid, errors, warnings, findings, truncated}` for a widget (a map with
  string or atom keys, or a `Castmill.Widgets.Widget`). `errors` and `warnings` count
  all findings; `findings` lists at most #{@max_findings}, errors first.

  Options: `:data`, sample data checked against the data schema.
  """
  def report(widget, opts \\ []) do
    widget = normalize(widget)
    data = opts[:data]

    findings =
      bindings(widget["template"]) ++
        schema("options-schema", "/options_schema", widget["options_schema"],
          choices: true,
          visible_when: true
        ) ++
        schema("data-schema", "/data_schema", widget["data_schema"], []) ++
        sample_data(widget["data_schema"], data) ++
        Enum.map(
          TemplateLint.check(widget, data: data),
          &Map.put(&1, :message, TemplateLint.message(&1))
        )

    {errors, warnings} = Enum.split_with(findings, &(&1.severity == :error))

    %{
      valid: errors == [],
      errors: length(errors),
      warnings: length(warnings),
      findings: Enum.take(errors ++ warnings, @max_findings),
      truncated: length(findings) > @max_findings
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
      {:error, message} -> [finding(:error, rule, path, %{"message" => message})]
    end
  end

  defp sample_data(schema, data) when is_map(schema) and is_map(data) do
    case Schema.validate_data(schema, data) do
      {:ok, _} -> []
      {:error, message} -> [finding(:error, "data", "/data", %{"message" => to_string(message)})]
    end
  end

  defp sample_data(_schema, _data), do: []

  defp finding(severity, rule, path, %{"message" => message} = params) do
    %{
      severity: severity,
      rule: rule,
      path: path,
      node_name: nil,
      message_key: "widgetValidation." <> rule,
      params: params,
      message: message
    }
  end

  defp normalize(%{__struct__: _} = widget), do: widget |> Map.from_struct() |> normalize()

  defp normalize(widget) when is_map(widget),
    do: Map.new(widget, fn {key, value} -> {to_string(key), value} end)
end
