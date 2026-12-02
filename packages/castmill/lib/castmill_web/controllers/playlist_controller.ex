defmodule CastmillWeb.PlaylistController do
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Resources
  alias Castmill.Resources.PlaylistItem
  alias Castmill.Widgets
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash

  action_fallback(CastmillWeb.FallbackController)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(
        actor_id,
        action,
        %{
          "organization_id" => organization_id,
          "playlist_id" => playlist_id
        } = params
      )
      when action in [
             :add_item,
             :update_item,
             :update_widget_config,
             :move_item,
             :delete_item,
             :show_item,
             :get_ancestors
           ] do
    with {:ok, playlist_id} <- parse_id(playlist_id),
         %{} = playlist <- Resources.get_playlist_basic(playlist_id),
         true <- playlist.organization_id == organization_id,
         true <-
           Organizations.has_access(
             organization_id,
             actor_id,
             "playlists",
             if(action in [:show_item, :get_ancestors], do: :show, else: :update)
           ),
         true <- related_items_belong_to_playlist?(action, playlist_id, params) do
      {:ok, true}
    else
      _ -> {:ok, false}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash)

  # TODO: It would be better to handle the missing or invalid fields in the changeset
  def add_item(
        %Plug.Conn{
          body_params:
            %{
              "widget_id" => widget_id,
              "offset" => offset,
              "duration" => duration,
              "options" => options
            } = params
        } = conn,
        %{"playlist_id" => playlist_id}
      ) do
    result =
      Resources.insert_item_into_playlist(
        playlist_id,
        params["prev_item_id"],
        widget_id,
        offset,
        duration,
        options
      )

    case result do
      {:ok, item} ->
        notify_devices_of_playlist_update(playlist_id)

        conn
        |> put_status(:created)
        |> put_resp_header("location", ~p"/api/playlists/#{playlist_id}/items/#{item.id}")
        |> render(:show, item: item)

      error ->
        error
    end
  end

  # Catch-all function to handle the case when not all fields are present
  def add_item(conn, %{"playlist_id" => _playlist_id}) do
    conn
    |> put_status(:bad_request)
    |> json(%{error: "Missing required fields"})
  end

  # Updates the duration, offset or transition of an item. A null transition
  # removes the item's override, so the playlist transition applies.
  def update_item(conn, %{
        "playlist_id" => playlist_id,
        "item_id" => item_id,
        "options" => options_params
      })
      when is_map(options_params) do
    with %PlaylistItem{} = item <- Resources.get_playlist_item(playlist_id, item_id),
         {:ok, item} <-
           Resources.update_playlist_item(
             item,
             Map.take(options_params, ["duration", "offset", "transition"])
           ) do
      item = Castmill.Repo.preload(item, :widget_config)
      notify_devices_of_playlist_update(playlist_id)

      conn
      |> put_status(:ok)
      |> render(:show, item: item)
    end
  end

  def update_widget_config(conn, %{
        "playlist_id" => playlist_id,
        "item_id" => item_id,
        "config" => widget_config_params
      }) do
    case Widgets.update_widget_config(
           playlist_id,
           item_id,
           widget_config_params["options"],
           widget_config_params["data"]
         ) do
      {:ok, _} ->
        notify_devices_of_playlist_update(playlist_id)

        conn
        |> send_resp(:no_content, "")

      {:error, :circular_reference} ->
        conn
        |> put_status(:bad_request)
        |> json(%{error: "Cannot select this playlist as it would create a circular reference"})
        |> halt()

      {:error, %Ecto.Changeset{} = changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{
          error: "Invalid widget configuration",
          errors: changeset_errors(changeset)
        })
        |> halt()

      {:error, reason} ->
        conn
        |> put_status(:bad_request)
        |> json(%{error: error_message(reason)})
        |> halt()
    end
  end

  defp changeset_errors(changeset) do
    Ecto.Changeset.traverse_errors(changeset, fn {msg, opts} ->
      Regex.replace(~r"%{(\w+)}", msg, fn _, key ->
        opts |> Keyword.get(String.to_existing_atom(key), key) |> to_string()
      end)
    end)
  end

  defp error_message(reason) when is_binary(reason), do: reason
  defp error_message(reason) when is_atom(reason), do: to_string(reason)
  defp error_message(reason), do: inspect(reason)

  def move_item(conn, %{
        "playlist_id" => playlist_id,
        "item_id" => item_id,
        "target_id" => target_id
      }) do
    # Validate if the target_id is a valid item in the playlist or intended to move the item to the end
    case target_id do
      nil ->
        # Proceed to move the item to the end of the playlist
        perform_move_item(conn, playlist_id, item_id, nil)

      _ ->
        # Attempt to retrieve the target item
        case Resources.get_playlist_item(playlist_id, target_id) do
          nil ->
            # If no item is found, return an error response immediately
            conn
            |> put_status(:bad_request)
            |> json(%{error: "Target item not found in the playlist."})
            |> halt()

          _item ->
            # Proceed if item is found
            perform_move_item(conn, playlist_id, item_id, target_id)
        end
    end
  end

  defp perform_move_item(conn, playlist_id, item_id, target_id) do
    case Resources.move_item_in_playlist(item_id, target_id) do
      {:ok, _} ->
        notify_devices_of_playlist_update(playlist_id)

        # Successfully moved the item
        conn
        |> send_resp(:no_content, "")

      {:error, _} = error ->
        # Handle errors from moving the item
        conn
        |> put_status(:internal_server_error)
        |> json(%{error: "Failed to move item due to #{inspect(error)}"})
        |> halt()
    end
  end

  def show_item(conn, %{"playlist_id" => playlist_id, "id" => id}) do
    with {:ok, %PlaylistItem{} = item} <- Resources.get_playlist_item(playlist_id, id) do
      conn
      |> put_status(:ok)
      |> render(:show, item: item)
    end
  end

  def delete_item(conn, %{"playlist_id" => playlist_id} = params) do
    item_id = params["item_id"] || params["id"]
    {:ok, _} = Resources.remove_item_from_playlist(playlist_id, item_id)
    notify_devices_of_playlist_update(playlist_id)

    conn
    |> send_resp(:no_content, "")
  end

  @doc """
  Notifies the devices playing `playlist_id` or a playlist that contains it (e.g.
  through a layout widget), and the automations that reference them, that its
  content changed.
  """
  def notify_devices_of_playlist_update(playlist_id) when is_binary(playlist_id) do
    notify_devices_of_playlist_update(String.to_integer(playlist_id))
  end

  def notify_devices_of_playlist_update(playlist_id) do
    notify_fn = fn ->
      playlist_ids = [playlist_id | Resources.get_playlist_ancestors(playlist_id)]

      playlist_ids
      |> Enum.flat_map(&Resources.get_channels_using_playlist/1)
      |> Enum.flat_map(&Resources.get_devices_using_channel(&1.id))
      |> Enum.uniq_by(& &1.id)
      |> Enum.each(fn device ->
        Phoenix.PubSub.broadcast(
          Castmill.PubSub,
          "devices:#{device.id}",
          %{event: "playlist_updated", playlist_id: playlist_id}
        )
      end)

      # Devices whose automations reference the playlist refetch their payload
      # (and preload the updated content).
      Enum.each(playlist_ids, fn id ->
        case Resources.get_playlist_basic(id) do
          nil -> :ok
          playlist -> Castmill.Automations.notify_playlist_changed(playlist.organization_id, id)
        end
      end)
    end

    if Application.get_env(:castmill, :async_background_tasks, true) do
      Task.start(notify_fn)
    else
      notify_fn.()
    end
  end

  @doc """
  Returns the list of ancestor playlist IDs for a given playlist.
  Ancestors are playlists that contain layout widgets referencing this playlist.
  This is used to prevent circular references when configuring layout widgets.
  """
  def get_ancestors(conn, %{"playlist_id" => playlist_id}) do
    playlist_id = String.to_integer(playlist_id)
    ancestor_ids = Resources.get_playlist_ancestors(playlist_id)

    conn
    |> put_status(:ok)
    |> json(%{ancestor_ids: ancestor_ids})
  end

  defp related_items_belong_to_playlist?(action, playlist_id, params)
       when action in [
              :update_item,
              :update_widget_config,
              :move_item,
              :delete_item,
              :show_item
            ] do
    item_id = params["item_id"] || params["id"]

    with {:ok, item_id} <- parse_id(item_id),
         %PlaylistItem{} <- Resources.get_playlist_item(playlist_id, item_id),
         true <- target_item_belongs_to_playlist?(action, playlist_id, params) do
      true
    else
      _ -> false
    end
  end

  defp related_items_belong_to_playlist?(:add_item, playlist_id, params),
    do: optional_item_belongs_to_playlist?(playlist_id, params["prev_item_id"])

  defp related_items_belong_to_playlist?(_action, _playlist_id, _params), do: true

  defp target_item_belongs_to_playlist?(:move_item, playlist_id, %{"target_id" => target_id}),
    do: optional_item_belongs_to_playlist?(playlist_id, target_id)

  defp target_item_belongs_to_playlist?(_action, _playlist_id, _params), do: true

  defp optional_item_belongs_to_playlist?(_playlist_id, nil), do: true

  defp optional_item_belongs_to_playlist?(playlist_id, item_id) do
    with {:ok, item_id} <- parse_id(item_id),
         %PlaylistItem{} <- Resources.get_playlist_item(playlist_id, item_id) do
      true
    else
      _ -> false
    end
  end

  defp parse_id(id) when is_integer(id) and id > 0, do: {:ok, id}

  defp parse_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {parsed, ""} when parsed > 0 -> {:ok, parsed}
      _ -> :error
    end
  end

  defp parse_id(_id), do: :error
end
