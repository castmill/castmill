defmodule CastmillWeb.WidgetDesignerChannel do
  @moduledoc """
  Live sync of the widget designer: `widget_designer:<widget_id>`, for the
  organization's own widgets and users who may author them (widgets
  `:update`). See `agents/systems/WIDGET-AUTHORING.md`. The join reply is
  `%{user_id}`, so clients can tell their own presence apart.

    * Pushes `"draft"` after every draft write (`Castmill.Widgets.Authoring`
      broadcasts on this topic): `%{widget_id, revision, ops, actor_id,
      actor_name}`; `ops` is nil for discard, publish and writes that gave
      new nodes `$id`s (refetch the draft), and publish adds
      `published_version`.
    * Tracks who has the designer open (`CastmillWeb.Presence`, pushed as
      `"presence_state"` and `"presence_diff"`), with each session's view state,
      which clients set with `"view"`: the selected node `$id`, active fixture,
      shape, size and preview time. `designer_state/1` reads it (e.g. for MCP).
  """
  use CastmillWeb, :channel

  alias Castmill.{Organizations, Widgets}
  alias Castmill.Widgets.Authoring
  alias CastmillWeb.Presence

  @view_keys ~w(selected fixture shape size time)

  @impl true
  def join("widget_designer:" <> widget_id, _params, socket) do
    with {id, ""} <- Integer.parse(widget_id),
         %{organization_id: organization_id} when is_binary(organization_id) <-
           Widgets.get_widget(id),
         true <- authorized?(organization_id, socket.assigns.user.id) do
      send(self(), :after_join)
      # The user id lets the client tell its own presence apart.
      {:ok, %{user_id: socket.assigns.user.id},
       assign(socket, widget_id: id, organization_id: organization_id)}
    else
      _ -> {:error, %{reason: "unauthorized"}}
    end
  end

  @impl true
  def handle_in("view", %{} = view, socket) do
    view = view |> Map.take(@view_keys) |> Map.filter(fn {_k, v} -> small?(v) end)
    {:ok, _ref} = Presence.update(socket, socket.assigns.user.id, &Map.put(&1, :view, view))
    {:reply, :ok, socket}
  end

  def handle_in(_event, _payload, socket), do: {:reply, {:error, %{reason: "unknown"}}, socket}

  @impl true
  def handle_info(:after_join, socket) do
    user = socket.assigns.user
    {:ok, _ref} = Presence.track(socket, user.id, %{name: user.name, view: %{}})
    push(socket, "presence_state", Presence.list(socket))
    {:noreply, socket}
  end

  # Access is checked again, so a member who lost it stops receiving writes.
  def handle_info({:widget_draft, payload}, socket) do
    if authorized?(socket.assigns.organization_id, socket.assigns.user.id) do
      push(socket, "draft", payload)
      {:noreply, socket}
    else
      {:stop, :normal, socket}
    end
  end

  @doc """
  The open designer sessions of a widget: `[%{user_id, name, view}]`, one per
  open designer (a user may have several).
  """
  def designer_state(widget_id) do
    for {user_id, %{metas: metas}} <- Presence.list(Authoring.topic(widget_id)),
        meta <- metas,
        do: %{user_id: user_id, name: meta.name, view: meta.view}
  end

  defp authorized?(organization_id, user_id),
    do: Organizations.has_access(organization_id, user_id, "widgets", :update)

  # View state values are short scalars (a node id, a fixture name, "16:9", ms).
  defp small?(value) when is_binary(value), do: byte_size(value) <= 128
  defp small?(value), do: is_number(value) or is_nil(value) or is_boolean(value)
end
