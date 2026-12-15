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
      shape, size and preview time. `designer_state/2` reads it (e.g. for MCP).
  """
  use CastmillWeb, :channel

  alias Castmill.{Organizations, Widgets}
  alias Castmill.Widgets.Authoring
  alias CastmillWeb.Presence

  @view_keys ~w(selected fixture shape size time)
  # The longest fixture name authoring accepts, in codepoints.
  @max_fixture_name 255

  # Presence diffs carry the other sessions' names and view state, so they are
  # access checked like draft writes.
  intercept ["presence_diff"]

  @impl true
  def join("widget_designer:" <> widget_id, _params, socket) do
    with {id, ""} <- Integer.parse(widget_id),
         %{organization_id: organization_id} when is_binary(organization_id) <-
           Widgets.get_widget(id),
         true <- authorized?(id, organization_id, socket.assigns.user.id) do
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
    view = view |> Map.take(@view_keys) |> Map.filter(&valid_view?/1)

    if still_authorized?(socket) do
      {:ok, _ref} = Presence.update(socket, socket.assigns.user.id, &Map.put(&1, :view, view))
      {:reply, :ok, socket}
    else
      {:stop, :normal, {:error, %{reason: "unauthorized"}}, socket}
    end
  end

  def handle_in(_event, _payload, socket), do: {:reply, {:error, %{reason: "unknown"}}, socket}

  # Access may have been lost between join and this message, so it is checked
  # before tracking the session and pushing the others' names and view state.
  @impl true
  def handle_info(:after_join, socket) do
    if still_authorized?(socket) do
      user = socket.assigns.user
      organization_id = socket.assigns.organization_id

      {:ok, _ref} =
        Presence.track(socket, user.id, %{
          name: user.name,
          view: %{},
          organization_id: organization_id
        })

      presences = current_authors(Presence.list(socket), organization_id)
      push(socket, "presence_state", presences)
      {:noreply, assign(socket, :shown_refs, refs(presences))}
    else
      {:stop, :normal, socket}
    end
  end

  def handle_info({:widget_draft, payload}, socket),
    do: push_if_authorized(socket, "draft", payload)

  # Joins are filtered like `"presence_state"` (the topic outlives a transfer,
  # so it may carry the previous owner's sessions); leaves are pushed only for
  # the sessions this client was shown, so it still removes them.
  @impl true
  def handle_out("presence_diff", diff, socket) do
    if still_authorized?(socket) do
      shown = Map.get(socket.assigns, :shown_refs, MapSet.new())
      joins = current_authors(diff.joins, socket.assigns.organization_id)
      leaves = shown_sessions(diff.leaves, shown)

      if map_size(joins) > 0 or map_size(leaves) > 0,
        do: push(socket, "presence_diff", %{joins: joins, leaves: leaves})

      shown = shown |> MapSet.difference(refs(leaves)) |> MapSet.union(refs(joins))
      {:noreply, assign(socket, :shown_refs, shown)}
    else
      {:stop, :normal, socket}
    end
  end

  # The sessions (presence metas, by `phx_ref`) among `presences` in `shown`.
  defp shown_sessions(presences, shown) do
    for {key, %{metas: metas} = presence} <- presences,
        metas = Enum.filter(metas, &MapSet.member?(shown, &1.phx_ref)),
        metas != [],
        into: %{},
        do: {key, %{presence | metas: metas}}
  end

  defp refs(presences),
    do:
      for(
        {_key, %{metas: metas}} <- presences,
        meta <- metas,
        into: MapSet.new(),
        do: meta.phx_ref
      )

  # Access is checked again before every push, so a member who lost it, or
  # whose organization no longer owns the widget, stops receiving updates.
  defp push_if_authorized(socket, event, payload) do
    if still_authorized?(socket) do
      push(socket, event, payload)
      {:noreply, socket}
    else
      {:stop, :normal, socket}
    end
  end

  defp still_authorized?(%{assigns: assigns}),
    do: authorized?(assigns.widget_id, assigns.organization_id, assigns.user.id)

  @doc """
  The open designer sessions of a widget: `[%{user_id, name, view}]`, one per
  open designer (a user may have several).
  """
  def designer_state(widget_id, organization_id) do
    for {user_id, %{metas: metas}} <-
          current_authors(Presence.list(Authoring.topic(widget_id)), organization_id),
        meta <- metas,
        do: %{user_id: user_id, name: meta.name, view: meta.view}
  end

  # Sessions (presence metas) opened for the given (already authorized)
  # organization by users who may still author its widgets. A session's
  # presence lingers until its channel handles its next message, so sessions
  # opened for a previous owner (e.g. after the widget moved to another
  # organization, even by a user who belongs to both) or by users who lost
  # access are filtered out before being exposed to anyone.
  defp current_authors(presences, organization_id) do
    for {user_id, %{metas: metas} = presence} <- presences,
        metas = Enum.filter(metas, &(Map.get(&1, :organization_id) == organization_id)),
        metas != [],
        Organizations.has_access(organization_id, user_id, "widgets", :update),
        into: %{},
        do: {user_id, %{presence | metas: metas}}
  end

  # The organization owns the widget (now) and the user may author its widgets.
  defp authorized?(widget_id, organization_id, user_id) do
    Widgets.get_organization_widget(organization_id, widget_id) != nil and
      Organizations.has_access(organization_id, user_id, "widgets", :update)
  end

  # The fixture is any name a draft's fixture may have (`Castmill.Widgets.Authoring`
  # accepts up to 255 codepoints); other view state values are
  # short scalars (a node id, "16:9", ms).
  defp valid_view?({"fixture", name}) when is_binary(name),
    do: length(String.codepoints(name)) <= @max_fixture_name

  defp valid_view?({_key, value}), do: small?(value)

  defp small?(value) when is_binary(value), do: byte_size(value) <= 128
  defp small?(value), do: is_number(value) or is_nil(value) or is_boolean(value)
end
