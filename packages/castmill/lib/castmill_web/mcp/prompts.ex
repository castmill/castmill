defmodule CastmillWeb.MCP.Prompts do
  @moduledoc """
  Prompts exposed by the Castmill MCP server (`prompts/list`, `prompts/get`).

  Prompts are workflow templates for the widget authoring tools, so each one is
  only listed to agents that `tools/list` offers its tool to.
  """

  alias CastmillWeb.MCP.Tools

  @prompts [
    %{
      "name" => "design_widget",
      "title" => "Design a widget",
      "description" =>
        "Design and publish a new widget from a brief: starter, patches, validation, publish.",
      "arguments" => [
        %{
          "name" => "brief",
          "description" => "What the widget shows and how",
          "required" => true
        },
        %{"name" => "aspect_ratio", "description" => "e.g. 16:9 or 9:16", "required" => false}
      ],
      "tool" => "create_widget"
    },
    %{
      "name" => "make_responsive",
      "title" => "Make a widget responsive",
      "description" =>
        "Adapt a widget draft to portrait, square and wide screens with @shape breakpoints.",
      "arguments" => [
        %{"name" => "widget_id", "description" => "The widget to adapt", "required" => true}
      ],
      "tool" => "patch_widget_draft"
    }
  ]

  @doc "The prompts in the MCP `prompts/list` format that `agent` may use."
  def list(agent) do
    for prompt <- @prompts,
        Tools.available?(agent, prompt["tool"]),
        do: Map.delete(prompt, "tool")
  end

  @doc """
  Renders a prompt as an MCP `GetPromptResult`, or returns `{:error, message}` for
  an unknown or unavailable prompt or a missing required argument.
  """
  def get(agent, name, args) do
    with %{} = prompt <- Enum.find(list(agent), &(&1["name"] == name)),
         [] <- missing(prompt, args) do
      {:ok,
       %{
         "description" => prompt["description"],
         "messages" => [
           %{"role" => "user", "content" => %{"type" => "text", "text" => text(name, args)}}
         ]
       }}
    else
      nil -> {:error, "Unknown prompt: #{name}"}
      missing -> {:error, "Missing required arguments: #{Enum.join(missing, ", ")}"}
    end
  end

  defp missing(prompt, args) do
    for %{"name" => arg, "required" => true} <- prompt["arguments"],
        not (is_binary(args[arg]) and args[arg] != ""),
        do: arg
  end

  defp text("design_widget", args) do
    aspect =
      if is_binary(args["aspect_ratio"]), do: " for #{args["aspect_ratio"]} screens", else: ""

    """
    Design a Castmill widget#{aspect} from this brief:

    #{args["brief"]}

    1. Read the castmill://docs/widget-authoring resource: components, bindings, em units, \
    @shape breakpoints and the Chrome 38 rules every template must follow.
    2. Call list_widget_starters and pick the closest starter (Blank if none fits). Call \
    create_widget with it.
    3. Read the outline (get_widget_draft) and build the design with patch_widget_draft, a \
    few ops per call: address nodes as node:<$id>, size everything in em, keep the root's \
    fontScale, and bind every text and colour a user may change to an option in \
    options_schema (with its label in translations). Upload images and fonts with \
    upload_widget_asset and use the returned {{asset:...}} reference. Pass the latest \
    revision as base_revision; on a 409 conflict, re-read the draft and re-apply.
    4. Add realistic sample data with set_widget_fixture.
    5. Run validate_widget with draft: true and fix every error (and the warnings you can).
    6. Summarize the design and ask the human to confirm before calling publish_widget.
    """
  end

  defp text("make_responsive", args) do
    """
    Make the draft of widget #{args["widget_id"]} look right on portrait, square, wide and \
    ultrawide screens, not just landscape.

    1. Read castmill://docs/widget-authoring ("Visibility and breakpoints"). @shape needs \
    fontScale: true on the root. Read the outline (get_widget_draft) for the root's $id and \
    set it with patch_widget_draft {op: "add", path: "node:<root $id>/fontScale", value: \
    true} (add also replaces an existing value).
    2. Keep each node's unfiltered style as the landscape composition. For every group or \
    text node whose layout must change, fetch it first (get_widget_draft node_id) and keep \
    its existing $styles rules: when it has a $styles list, append each rule with \
    patch_widget_draft {op: "add", path: "node:<$id>/$styles/-", value: {filter: \
    {"@shape": "portrait"}, style: {"flex-direction": "column", width: "100%"}}}; only \
    when it has none, add the list with {op: "add", path: "node:<$id>/$styles", value: \
    [<rule>]} (an add on /$styles replaces the whole list). Only group and text apply \
    $styles: wrap other components in a group. Use em and % so sizes follow the zone.
    3. Use filter on a node to show it on some shapes only, and switch bindings on @shape \
    with a default case for values that differ per shape.
    4. Run validate_widget with draft: true and fix every error. Summarize the layout of \
    each shape and ask the human to confirm before publishing.
    """
  end
end
