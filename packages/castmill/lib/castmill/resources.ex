defmodule Castmill.Resources do
  @moduledoc """
  The Resources context.

  This context handles all operations related to resources that are owned by an organization,
  such as:
  - Medias
  - Playlists
  - Widgets
  - Caledars
  """
  import Ecto.Query, warn: false
  alias Castmill.Repo

  alias Castmill.Resources.Media
  alias Castmill.Resources.Playlist
  alias Castmill.Resources.Layout
  alias Castmill.Resources.PlaylistItem
  alias Castmill.Resources.Channel
  alias Castmill.Resources.ChannelEntry
  alias Castmill.Resources.Creator

  alias Castmill.Devices.Device

  alias Castmill.Organizations.Organization

  alias Castmill.Protocol.Access
  alias Castmill.QueryHelpers

  alias Castmill.Files.FilesMedias

  alias Castmill.Tags

  @doc """
    Can access the resource.
    User can only access a resource if he has access to the organization that owns the resource
    and has the right access level.

    Access level is defined when adding a user to an organization via the organization_users table.
  """
  def canAccessResource(resource, user, action) do
    if is_nil(user) do
      {:error, "No user provided"}
    else
      # Determine if the user has access to the media that belongs to the organization
      organization_id = resource.organization_id

      ou = Castmill.Organizations.get_organizations_user(organization_id, user.id)

      type = Castmill.Protocol.Resource.type(resource)

      if ou !== nil && Castmill.Organizations.has_access(organization_id, user.id, type, action) do
        {:ok, true}
      else
        # Not sure yet if we should test if use has access to this media through a team
        # or if we should have another access protocol for teams :/
        {:ok, false}
      end
    end
  end

  defimpl Access, for: Media do
    def canAccess(resource, user, action) do
      Castmill.Resources.canAccessResource(resource, user, action)
    end
  end

  defimpl Access, for: Playlist do
    def canAccess(resource, user, action) do
      Castmill.Resources.canAccessResource(resource, user, action)
    end
  end

  defimpl Access, for: Channel do
    def canAccess(resource, user, action) do
      Castmill.Resources.canAccessResource(resource, user, action)
    end
  end

  defimpl Access, for: Layout do
    def canAccess(resource, user, action) do
      Castmill.Resources.canAccessResource(resource, user, action)
    end
  end

  # defimpl Access, for: Device do
  #  def canAccess(resource, user, action) do
  #    Castmill.Resources.canAccessResource(resource, user, action)
  #  end
  # end

  alias Castmill.Protocol.Resource

  defimpl Resource, for: Media do
    def type(_value), do: "media"
  end

  defimpl Resource, for: Playlist do
    def type(_value), do: "playlist"
  end

  defimpl Resource, for: Channel do
    def type(_value), do: "channel"
  end

  defimpl Resource, for: Layout do
    def type(_value), do: "layout"
  end

  defimpl Resource, for: Device do
    def type(_value), do: "device"
  end

  # Quota enforcement helper functions
  defp check_resource_quota(organization_id, schema_module, resource_type) do
    current_count = get_quota_used_for_organization(organization_id, schema_module)
    max_quota = Castmill.Quotas.get_quota_for_organization(organization_id, resource_type)

    if current_count < max_quota do
      :ok
    else
      {:error, :quota_exceeded}
    end
  end

  defp get_quota_used_for_organization(organization_id, schema_module) do
    from(r in schema_module,
      where: r.organization_id == ^organization_id,
      select: count(r.id)
    )
    |> Repo.one()
  end

  @doc """
  Creates a playlist
  """
  def create_playlist(attrs \\ %{}, opts \\ []) do
    organization_id = Map.get(attrs, "organization_id") || Map.get(attrs, :organization_id)

    # Check quota before creating the playlist
    with :ok <- check_resource_quota(organization_id, Playlist, :playlists) do
      %Playlist{}
      |> Playlist.changeset(attrs)
      |> Creator.put(opts)
      |> Repo.insert()
    else
      {:error, :quota_exceeded} -> {:error, :quota_exceeded}
    end
  end

  @doc """
    Gets a playlist
  """
  def get_playlist(id) do
    playlist =
      Playlist
      |> where(id: ^id)
      |> Repo.one()

    if is_nil(playlist) do
      nil
    else
      display_locale =
        Castmill.Widgets.Integrations.display_locale_for_organization(playlist.organization_id)

      items =
        get_playlist_items(id)
        |> Enum.map(&transform_item(&1, playlist.organization_id, display_locale))

      %{playlist | items: items, locale: display_locale}
    end
  end

  defp transform_item(item, organization_id, display_locale) do
    # Resolve widget references (media, playlist refs, etc.) and merge them into options
    # resolve_widget_references only returns the resolved ref fields, so we merge them
    # back into the original options to preserve all other option values
    original_options = item.widget_config.options || %{}

    resolved_refs =
      resolve_widget_references(
        item.widget_config.widget.options_schema || %{},
        original_options,
        organization_id
      )

    merged_options = Map.merge(original_options, resolved_refs)

    # Drop the :widget key from widget_config
    sanitized_widget =
      item.widget_config.widget
      |> Castmill.Widgets.sanitize_widget_assets()
      |> Map.put(:scope, Castmill.Widgets.scope(item.widget_config.widget))

    modified_widget_config = Map.drop(item.widget_config, [:widget])

    # Put the merged options into modified_widget_config
    modified_widget_config_with_resolved_options =
      Map.put(modified_widget_config, :options, merged_options)

    # Apply defaults from data_schema to ensure all fields have values
    # This is important for widgets like Spotify Now Playing that rely on default values
    data_with_defaults =
      apply_data_schema_defaults(
        item.widget_config.widget.data_schema || %{},
        Map.get(modified_widget_config_with_resolved_options, :data, %{}) || %{}
      )

    modified_widget_config_with_defaults =
      Map.put(modified_widget_config_with_resolved_options, :data, data_with_defaults)

    # Fetch integration data if available and merge into config.data
    # This makes integration data available to the player template system
    # which resolves bindings like {key: "data.field_name"}
    #
    # Strategy:
    # 1. First try widget-config-specific data
    # 2. Try discriminator-based data (e.g., widgets with same symbols share data)
    # 3. Fall back to organization-level shared data (e.g., all Spotify widgets
    #    in an org share the same "Now Playing" data)
    # 4. If no data found, trigger on-demand fetch for PULL integrations
    #
    # Extract widget_options here so it can be used both for looking up integration data
    # and for filtering max_items when serving data to each widget instance
    widget_options_for_filtering =
      Castmill.Widgets.Integrations.with_display_locale(
        organization_id,
        modified_widget_config_with_defaults.options || %{},
        display_locale
      )

    feed_data =
      Castmill.Feeds.widget_data(
        item.widget_config.widget,
        organization_id,
        modified_widget_config_with_defaults.options
      )

    integration_data =
      case feed_data do
        :not_a_feed_widget ->
          integration_data_for_item(item, organization_id, widget_options_for_filtering)

        {:ok, nil} ->
          nil

        {:ok, %{data: data}} ->
          {:feed, data}

        {:error, reason} ->
          {:error, reason}
      end

    # Handle integration data result, tracking any errors
    {modified_widget_config_with_integration, integration_error} =
      case integration_data do
        # Feed data is read directly from the feed: no caching or polling.
        {:feed, data} ->
          existing_data = Map.get(modified_widget_config_with_defaults, :data, %{}) || %{}

          {Map.put(modified_widget_config_with_defaults, :data, Map.merge(existing_data, data)),
           nil}

        other ->
          apply_integration_data(
            other,
            item,
            organization_id,
            modified_widget_config_with_defaults,
            widget_options_for_filtering
          )
      end

    # Take required fields from item and merge the modified widget data and other info
    result =
      item
      |> Map.take([:id, :duration, :offset, :transition, :inserted_at, :updated_at])
      |> Map.merge(%{
        config: modified_widget_config_with_integration,
        widget: sanitized_widget
      })

    # Add integration_error field if there was an error fetching data
    if integration_error do
      Map.put(result, :integration_error, integration_error)
    else
      result
    end
  end

  defp integration_data_for_item(item, organization_id, widget_options_for_filtering) do
    case on_demand_integration(item.widget_config.widget.id) do
      %Castmill.Widgets.Integrations.WidgetIntegration{} = integration ->
        existing =
          Castmill.Widgets.Integrations.Refresh.stored(
            integration,
            organization_id,
            widget_options_for_filtering,
            item.widget_config.id
          )

        Castmill.Widgets.Integrations.Refresh.read(
          integration,
          existing,
          organization_id,
          item.widget_config.widget.id,
          widget_options_for_filtering,
          item.widget_config.id
        )

      nil ->
        scheduled_integration_data(item, organization_id, widget_options_for_filtering)
    end
  end

  # The widget's pull integration when it refreshes on demand, otherwise nil.
  defp on_demand_integration(widget_id) do
    case Castmill.Widgets.Integrations.list_integrations(widget_id: widget_id) do
      [%{integration_type: integration_type} = integration | _]
      when integration_type in ["pull", "both"] ->
        if Castmill.Widgets.Integrations.Refresh.on_demand?(integration), do: integration

      _ ->
        nil
    end
  end

  # Integration data for scheduled (polled) integrations.
  defp scheduled_integration_data(item, organization_id, widget_options_for_filtering) do
    case Castmill.Widgets.Integrations.get_integration_data_by_config(item.widget_config.id) do
      %Castmill.Widgets.Integrations.WidgetIntegrationData{} = data ->
        {:ok, data}

      nil ->
        # Try discriminator-based lookup using widget options
        widget_id = item.widget_config.widget.id

        case Castmill.Widgets.Integrations.get_integration_data_for_widget_with_options(
               organization_id,
               widget_id,
               widget_options_for_filtering
             ) do
          %Castmill.Widgets.Integrations.WidgetIntegrationData{} = data ->
            {:ok, data}

          nil ->
            # No cached data - try on-demand fetch for PULL integrations
            try_on_demand_fetch_for_item(
              organization_id,
              item.widget_config.id,
              widget_id,
              widget_options_for_filtering
            )
        end
    end
  end

  defp apply_integration_data(
         integration_data,
         item,
         organization_id,
         widget_config,
         widget_options_for_filtering
       ) do
    case integration_data do
      {:ok, %Castmill.Widgets.Integrations.WidgetIntegrationData{} = data} ->
        # Make sure background polling is scheduled for this discriminator so
        # that pre-existing widget configs (created before polling existed, or
        # whose scheduler was lost) keep receiving fresh data.
        maybe_schedule_refresh(
          data,
          organization_id,
          item.widget_config.widget.id,
          widget_options_for_filtering
        )

        # Merge integration data into the existing data field (overrides defaults)
        existing_data = Map.get(widget_config, :data, %{}) || %{}
        merged_data = Map.merge(existing_data, data.data || %{})

        # Apply max_items filtering if the data has an "items" array
        # This allows each widget instance to have its own max_items setting
        # while sharing the same cached data
        filtered_data = apply_max_items_filter(merged_data, widget_options_for_filtering)
        {Map.put(widget_config, :data, filtered_data), nil}

      {:error, reason} ->
        # Fetch failed - return defaults but track the error
        {widget_config, format_integration_error(reason)}

      nil ->
        {widget_config, nil}
    end
  end

  # Default max_items to use when not explicitly set in widget options
  @default_max_items 10

  # Apply max_items filtering to data containing an "items" array.
  # This allows each widget instance to have its own max_items setting
  # while sharing the same cached data (which may contain more items).
  # Items are assumed to be already sorted by date (newest first) from the fetcher.
  defp apply_max_items_filter(data, widget_options) when is_map(data) do
    # Get max_items from widget options, falling back to default
    max_items =
      Map.get(widget_options, "max_items") ||
        Map.get(widget_options, :max_items) ||
        @default_max_items

    items = Map.get(data, "items")

    cond do
      is_nil(items) ->
        # No items array - return as-is
        data

      is_list(items) and is_integer(max_items) and max_items > 0 ->
        # Filter to max_items
        filtered_items = Enum.take(items, max_items)
        Map.put(data, "items", filtered_items)

      true ->
        data
    end
  end

  defp apply_max_items_filter(data, _widget_options), do: data

  # Format integration error reason into a user-friendly message
  defp format_integration_error(:unknown_feed_format),
    do: "Invalid feed format - URL is not a valid RSS/Atom feed"

  defp format_integration_error(:invalid_url), do: "Invalid URL"
  defp format_integration_error(:not_found), do: "Feed not found (404)"
  defp format_integration_error(:forbidden), do: "Access denied (403)"
  defp format_integration_error(:unauthorized), do: "Authentication required"
  defp format_integration_error(:no_credentials), do: "Credentials not configured"
  defp format_integration_error(:storage_failed), do: "Failed to store fetched data"
  defp format_integration_error(:timeout), do: "Request timed out"
  defp format_integration_error(:missing_feed_url), do: "Feed URL is required"

  defp format_integration_error(:blocked_host),
    do: "Feed URL points to a private or reserved network address"

  defp format_integration_error(:host_not_found), do: "Feed host could not be resolved"
  defp format_integration_error(:connection_refused), do: "Connection to the feed was refused"
  defp format_integration_error(:network_error), do: "Network error while fetching the feed"
  defp format_integration_error(:too_many_redirects), do: "Feed URL redirects too many times"

  defp format_integration_error(:redirect_without_location),
    do: "Feed URL returned an invalid redirect"

  defp format_integration_error(:feed_too_large), do: "Feed is too large"
  defp format_integration_error(:rate_limited), do: "Feed server is rate limiting requests (429)"
  defp format_integration_error(:server_error), do: "Feed server error (5xx)"
  defp format_integration_error(:http_error), do: "Feed server returned an unexpected response"
  defp format_integration_error(:xml_parse_error), do: "Feed contains malformed XML"
  defp format_integration_error(:unsupported_encoding), do: "Feed uses an unsupported encoding"
  defp format_integration_error(:feed_not_found), do: "The selected data feed no longer exists"
  defp format_integration_error(reason) when is_atom(reason), do: "Fetch failed: #{reason}"
  defp format_integration_error(reason) when is_binary(reason), do: reason
  defp format_integration_error(_reason), do: "Unknown error"

  # Apply default values from data_schema to the data map. Shorthand fields
  # (`"count" => "number"`) have no default, and a legacy JSON Schema
  # (`%{"type" => "object", ...}`) has non-map top-level values: skip both.
  defp apply_data_schema_defaults(data_schema, data)
       when is_map(data_schema) and is_map(data) do
    Enum.reduce(data_schema, data, fn
      {key, %{"default" => default}}, acc when not is_nil(default) ->
        if is_nil(Map.get(acc, key)), do: Map.put(acc, key, default), else: acc

      _, acc ->
        acc
    end)
  end

  defp apply_data_schema_defaults(_data_schema, data), do: data

  # Attempts to fetch data on-demand for PULL integrations when no cached data exists
  # This is called from transform_item to ensure widgets show real data on first load
  defp try_on_demand_fetch_for_item(organization_id, _widget_config_id, widget_id, widget_options) do
    alias Castmill.Widgets.Integrations

    # Get the widget's integration
    case Integrations.list_integrations(widget_id: widget_id) do
      [] ->
        nil

      [integration | _] ->
        # Only handle PULL integrations with fetcher modules
        if integration.integration_type == "pull" do
          pull_config = integration.pull_config || %{}
          credential_schema = integration.credential_schema || %{}
          fetcher_module_name = Map.get(pull_config, "fetcher_module")

          if fetcher_module_name do
            # Get credentials or use empty map for optional auth
            # auth_type can be in pull_config or credential_schema
            auth_type =
              Map.get(pull_config, "auth_type") ||
                Map.get(credential_schema, "auth_type") ||
                "required"

            credentials =
              case Integrations.get_fetch_credentials(organization_id, integration) do
                {:ok, creds} -> creds
                {:error, _} when auth_type in ["optional", "none"] -> %{}
                {:error, _} -> nil
              end

            if credentials do
              # Try to fetch data using the fetcher
              # The fetcher needs the integration's pull_config as well; item
              # options may only override the keys the widget declares.
              fetch_options =
                Castmill.Widgets.Integrations.Refresh.fetch_options(integration, widget_options)

              case fetch_with_module(fetcher_module_name, credentials, fetch_options) do
                {:ok, data, _creds} ->
                  # Store the data and return it
                  discriminator_id =
                    build_discriminator_id(integration, widget_options, organization_id)

                  now = DateTime.utc_now()
                  interval = integration.pull_interval_seconds || 300

                  case Integrations.upsert_integration_data(%{
                         widget_integration_id: integration.id,
                         organization_id: organization_id,
                         discriminator_id: discriminator_id,
                         data: data,
                         status: "active",
                         fetched_at: now,
                         refresh_at: DateTime.add(now, interval, :second),
                         version: :os.system_time(:second)
                       }) do
                    {:ok, integration_data} ->
                      # Keep the data fresh from now on
                      schedule_integration_polling(
                        organization_id,
                        widget_id,
                        integration,
                        discriminator_id,
                        widget_options
                      )

                      {:ok, integration_data}

                    {:error, _reason} ->
                      {:error, :storage_failed}
                  end

                {:error, reason, _creds} ->
                  # 3-tuple error format (returned by some fetchers with credentials)
                  {:error, reason}

                {:error, reason} ->
                  # 2-tuple error format
                  {:error, reason}
              end
            else
              {:error, :no_credentials}
            end
          else
            nil
          end
        else
          nil
        end
    end
  end

  # Ensures that background polling exists for cached integration data that is
  # due for a refresh. Widget configs created before polling was introduced (or
  # whose scheduler was removed) would otherwise keep serving the very first
  # fetched payload forever.
  defp maybe_schedule_refresh(
         %Castmill.Widgets.Integrations.WidgetIntegrationData{} = data,
         organization_id,
         widget_id,
         widget_options
       )
       when not is_nil(organization_id) and not is_nil(widget_id) do
    alias Castmill.Widgets.Integrations

    case Integrations.list_integrations(widget_id: widget_id) do
      [%{integration_type: integration_type} = integration | _]
      when integration_type in ["pull", "both"] ->
        if pollable_integration?(integration) and
             not Integrations.Refresh.on_demand?(integration) and
             refresh_due?(data, integration) do
          discriminator_id =
            build_discriminator_id(integration, widget_options || %{}, organization_id)

          schedule_integration_polling(
            organization_id,
            widget_id,
            integration,
            discriminator_id,
            widget_options || %{},
            delay: 0
          )
        end

      _ ->
        :ok
    end
  end

  defp maybe_schedule_refresh(_data, _organization_id, _widget_id, _widget_options), do: :ok

  defp pollable_integration?(integration) do
    is_binary(Map.get(integration.pull_config || %{}, "fetcher_module"))
  end

  defp refresh_due?(data, integration) do
    now = DateTime.utc_now()
    interval = integration.pull_interval_seconds || 300

    cond do
      data.refresh_at -> DateTime.compare(data.refresh_at, now) != :gt
      data.fetched_at -> DateTime.diff(now, data.fetched_at) >= interval
      true -> true
    end
  end

  defp schedule_integration_polling(
         organization_id,
         widget_id,
         integration,
         discriminator_id,
         widget_options,
         opts \\ []
       ) do
    delay = Keyword.get(opts, :delay, integration.pull_interval_seconds || 30)

    schedule_fn = fn ->
      try do
        Castmill.Workers.IntegrationPoller.schedule_poll(
          %{
            organization_id: organization_id,
            widget_id: widget_id,
            integration_id: integration.id,
            discriminator_id: discriminator_id,
            widget_options: widget_options
          },
          delay: delay
        )
      rescue
        _e -> :error
      catch
        :exit, _reason -> :error
      end
    end

    if Application.get_env(:castmill, :async_poll_scheduling, true) do
      # Don't block (or crash) playlist serialization if the queue is unavailable
      Task.start(schedule_fn)
    else
      schedule_fn.()
    end

    :ok
  end

  defp fetch_with_module(module_name, credentials, options) when is_binary(module_name) do
    allowed_prefixes = [
      "Castmill.Widgets.Integrations.Fetchers.",
      "Elixir.Castmill.Widgets.Integrations.Fetchers."
    ]

    if Enum.any?(allowed_prefixes, &String.starts_with?(module_name, &1)) do
      try do
        full_module_name =
          if String.starts_with?(module_name, "Elixir.") do
            module_name
          else
            "Elixir.#{module_name}"
          end

        module = String.to_existing_atom(full_module_name)
        module.fetch(credentials, options)
      rescue
        ArgumentError ->
          {:error, :invalid_fetcher_module}
      end
    else
      {:error, :unauthorized_module}
    end
  end

  defp build_discriminator_id(integration, options, organization_id) do
    Castmill.Widgets.Integrations.build_discriminator_id(
      integration,
      options,
      organization_id
    )
  end

  defp resolve_widget_references(schema, data, organization_id) do
    Enum.reduce(schema, %{}, fn {key, value}, acc ->
      case value do
        %{"type" => "ref", "collection" => collection} ->
          # Take the collection name and ignore the filter
          [collection_name | _] = String.split(collection, "|")
          fetched_data = fetch_widget_reference(data, key, collection_name)
          Map.put(acc, key, fetched_data)

        %{"type" => "layout-ref"} ->
          Map.put(acc, key, resolve_layout_reference(Map.get(data, key), organization_id))

        _ ->
          acc
      end
    end)
  end

  defp resolve_layout_reference(
         %{"zonePlaylistMap" => zone_playlist_map} = layout_ref,
         organization_id
       )
       when is_map(zone_playlist_map) do
    resolved_zone_playlist_map =
      Map.new(zone_playlist_map, fn {zone_id, assignment} ->
        {zone_id, resolve_layout_zone_assignment(assignment, organization_id)}
      end)

    Map.put(layout_ref, "zonePlaylistMap", resolved_zone_playlist_map)
  end

  defp resolve_layout_reference(layout_ref, _organization_id), do: layout_ref

  defp resolve_layout_zone_assignment(
         %{"playlistId" => playlist_id} = assignment,
         organization_id
       ) do
    case get_playlist_for_organization(playlist_id, organization_id) do
      {:ok, _parsed_playlist_id, playlist} ->
        Map.put(assignment, "playlist", playlist)

      :error ->
        Map.delete(assignment, "playlist")
    end
  end

  defp resolve_layout_zone_assignment(playlist_id, organization_id)
       when is_integer(playlist_id) do
    case get_playlist_for_organization(playlist_id, organization_id) do
      {:ok, parsed_playlist_id, playlist} ->
        %{"playlistId" => parsed_playlist_id, "playlist" => playlist}

      :error ->
        %{"playlistId" => playlist_id}
    end
  end

  defp resolve_layout_zone_assignment(playlist_id, organization_id) when is_binary(playlist_id) do
    case get_playlist_for_organization(playlist_id, organization_id) do
      {:ok, parsed_playlist_id, playlist} ->
        %{"playlistId" => parsed_playlist_id, "playlist" => playlist}

      :error ->
        case parse_layout_playlist_id(playlist_id) do
          {:ok, parsed_playlist_id} -> %{"playlistId" => parsed_playlist_id}
          :error -> playlist_id
        end
    end
  end

  defp resolve_layout_zone_assignment(assignment, _organization_id), do: assignment

  defp parse_layout_playlist_id(playlist_id) when is_integer(playlist_id), do: {:ok, playlist_id}

  defp parse_layout_playlist_id(playlist_id) when is_binary(playlist_id) do
    case Integer.parse(playlist_id) do
      {parsed_playlist_id, ""} -> {:ok, parsed_playlist_id}
      _ -> :error
    end
  end

  defp parse_layout_playlist_id(_playlist_id), do: :error

  defp fetch_widget_reference(data, key, "medias") do
    case Map.get(data, key) do
      nil -> nil
      "" -> nil
      media_id -> get_media(media_id)
    end
  end

  defp fetch_widget_reference(data, key, "playlists") do
    case Map.get(data, key) do
      nil -> nil
      "" -> nil
      # Fetch full playlist with items for player
      playlist_id -> get_playlist(playlist_id)
    end
  end

  @doc """
  Get basic playlist info without items (to avoid circular references).
  Used when resolving playlist references in layout widgets.
  """
  def get_playlist_basic(id) do
    Repo.get(Playlist, id)
  end

  def get_playlist_basic(id, organization_id) do
    from(p in Playlist,
      where: p.id == ^id and p.organization_id == ^organization_id
    )
    |> Repo.one()
  end

  @doc """
  Update a resource
  """
  def update(%Playlist{} = playlist, attrs) do
    playlist
    |> Playlist.changeset(attrs)
    |> Repo.update()
  end

  def update(%Media{} = media, attrs) do
    media
    |> Media.changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Checks if a playlist is used in any channels (as default playlist or in channel entries).
  """
  def playlist_has_channels?(%Playlist{id: playlist_id}) do
    playlist_has_channels?(playlist_id)
  end

  def playlist_has_channels?(playlist_id) when is_integer(playlist_id) do
    now = DateTime.utc_now()

    # Check if used as default playlist
    default_playlist_query =
      from(c in Channel,
        where: c.default_playlist_id == ^playlist_id,
        select: count(c.id)
      )

    # Check if used in future/ongoing channel entries
    # Only consider entries that end in the future or have future repeats
    channel_entry_query =
      from(ce in ChannelEntry,
        where:
          ce.playlist_id == ^playlist_id and
            (ce.end > ^now or
               (not is_nil(ce.repeat_weekly_until) and
                  ce.repeat_weekly_until >= ^NaiveDateTime.to_date(now))),
        select: count(ce.id)
      )

    default_count = Repo.one(default_playlist_query)
    entry_count = Repo.one(channel_entry_query)

    default_count + entry_count > 0
  end

  @doc """
  Gets the channels that are using a specific playlist.
  Returns a list of maps with channel id, name, usage type, and entry details if applicable.
  Only considers future or ongoing channel entries (ignores past entries).
  """
  def get_channels_using_playlist(playlist_id) when is_integer(playlist_id) do
    now = DateTime.utc_now()

    # Get channels where playlist is the default playlist
    default_playlist_channels =
      from(c in Channel,
        where: c.default_playlist_id == ^playlist_id,
        select: %{
          id: c.id,
          name: c.name,
          usage_type: "default",
          entry_start: fragment("NULL"),
          entry_end: fragment("NULL"),
          repeat_until: fragment("NULL")
        }
      )
      |> Repo.all()

    # Get channels where playlist is used in future/ongoing channel entries
    # An entry is considered active if:
    # 1. It ends in the future (entry.end > now), OR
    # 2. It has a repeat_weekly_until date in the future
    channel_entry_channels =
      from(ce in ChannelEntry,
        join: c in Channel,
        on: ce.channel_id == c.id,
        where:
          ce.playlist_id == ^playlist_id and
            (ce.end > ^now or
               (not is_nil(ce.repeat_weekly_until) and
                  ce.repeat_weekly_until >= ^NaiveDateTime.to_date(now))),
        distinct: true,
        select: %{
          id: c.id,
          name: c.name,
          usage_type: "scheduled",
          entry_start: ce.start,
          entry_end: ce.end,
          repeat_until: ce.repeat_weekly_until
        }
      )
      |> Repo.all()

    # Combine results (no need to remove duplicates as they have different usage_type)
    default_playlist_channels ++ channel_entry_channels
  end

  @doc """
    Removes a playlist.
    Returns {:error, :playlist_has_channels} if the playlist is used in any channels,
    or {:error, :playlist_has_automations} if an automation rule references it.
  """
  def delete_playlist(%Playlist{} = playlist) do
    case Repo.transaction(fn ->
           locked_playlist =
             Repo.one(
               from(p in Playlist,
                 where: p.id == ^playlist.id,
                 lock: "FOR UPDATE"
               )
             )

           cond do
             is_nil(locked_playlist) ->
               Repo.rollback(:not_found)

             playlist_has_channels?(locked_playlist) ->
               Repo.rollback(:playlist_has_channels)

             Castmill.Automations.playlist_referenced?(
               locked_playlist.organization_id,
               locked_playlist.id
             ) ->
               Repo.rollback(:playlist_has_automations)

             true ->
               case Repo.delete(locked_playlist) do
                 {:ok, deleted} -> deleted
                 {:error, changeset} -> Repo.rollback(changeset)
               end
           end
         end) do
      {:ok, deleted} -> {:ok, deleted}
      {:error, reason} -> {:error, reason}
    end
  end

  @doc """
  Gets all ancestor playlist IDs for a given playlist.
  An ancestor is a playlist that contains the given playlist (directly or indirectly)
  through layout widgets that reference playlists.

  This is used to prevent circular references when configuring layout widgets.
  """
  def get_playlist_ancestors(playlist_id) when is_integer(playlist_id) do
    get_playlist_ancestors_recursive(playlist_id, MapSet.new(), MapSet.new())
    |> MapSet.to_list()
  end

  defp get_playlist_ancestors_recursive(playlist_id, visited, ancestors) do
    if MapSet.member?(visited, playlist_id) do
      # Already processed this playlist, return current ancestors
      ancestors
    else
      # Mark this playlist as visited
      new_visited = MapSet.put(visited, playlist_id)

      # Find all playlists that contain this playlist through their widget configs
      # Layout widgets store playlist references in their options as playlist_1, playlist_2, playlist_3
      parent_playlist_ids = get_direct_parent_playlists(playlist_id)

      # Recursively find ancestors of each parent
      Enum.reduce(parent_playlist_ids, ancestors, fn parent_id, acc ->
        # Add parent to ancestors
        updated_ancestors = MapSet.put(acc, parent_id)
        # Recurse to find parent's ancestors
        get_playlist_ancestors_recursive(parent_id, new_visited, updated_ancestors)
      end)
    end
  end

  defp get_direct_parent_playlists(playlist_id) do
    # Query for playlist items that have widget configs with this playlist_id in their options
    # New Layout Widget stores playlist references in options.layoutRef.zonePlaylistMap
    # Format: {"layoutRef": {"zonePlaylistMap": {"zone-id": {"playlistId": 123}, ...}}}
    # We need to find all playlists that contain items referencing our playlist_id

    # Using JSONB query to check if playlist_id exists in zonePlaylistMap values
    # Each zone value is an object with playlistId field
    query =
      from(pi in PlaylistItem,
        join: wc in assoc(pi, :widget_config),
        join: w in assoc(wc, :widget),
        # Layout widgets that reference playlists via layoutRef.zonePlaylistMap
        where:
          w.slug == "layout-widget" and
            fragment(
              "EXISTS (SELECT 1 FROM jsonb_each(?->'layoutRef'->'zonePlaylistMap') AS kv WHERE COALESCE(kv.value->>'playlistId', trim(both '\"' from kv.value::text)) = ?)",
              wc.options,
              ^Integer.to_string(playlist_id)
            ),
        select: pi.playlist_id,
        distinct: true
      )

    Repo.all(query)
  end

  @doc """
  Validates that selecting a playlist would not create a circular reference.
  Returns :ok if valid, or {:error, :circular_reference} if it would create a cycle.

  A circular reference would occur if:
  1. The current playlist tries to reference itself
  2. The selected playlist is already an ancestor of the current playlist
     (meaning the current playlist is already contained within the selected playlist,
      so adding selected as a child would create: selected -> ... -> current -> selected)

  ## Parameters
    - current_playlist_id: The playlist where the layout widget is being configured
    - selected_playlist_id: The playlist being selected for the layout widget
  """
  def validate_no_circular_reference(current_playlist_id, selected_playlist_id) do
    # Ensure both IDs are integers
    current_id = to_integer(current_playlist_id)
    selected_id = to_integer(selected_playlist_id)

    cond do
      # Can't select the same playlist
      current_id == selected_id ->
        {:error, :circular_reference}

      # Check if selected playlist is an ancestor of current playlist
      # If so, adding selected as child would create: selected -> ... -> current -> selected
      selected_id in get_playlist_ancestors(current_id) ->
        {:error, :circular_reference}

      true ->
        :ok
    end
  end

  @doc """
  Validates that a referenced layout playlist exists in the same organization
  and would not create a circular reference.
  """
  def validate_layout_playlist_reference(current_playlist_id, selected_playlist_id) do
    current_id = to_integer(current_playlist_id)
    selected_id = to_integer(selected_playlist_id)

    with %Playlist{} = current_playlist <- get_playlist_basic(current_id),
         %Playlist{} <- get_playlist_basic(selected_id, current_playlist.organization_id) do
      validate_no_circular_reference(current_id, selected_id)
    else
      _ -> {:error, :invalid_playlist_reference}
    end
  end

  # Helper to convert string or integer to integer
  defp to_integer(id) when is_integer(id), do: id

  defp to_integer(id) when is_binary(id) do
    case Integer.parse(id) do
      {int_id, ""} -> int_id
      _ -> raise ArgumentError, "Invalid playlist ID: #{id}"
    end
  end

  defp get_playlist_for_organization(playlist_id, organization_id) do
    with {:ok, parsed_playlist_id} <- parse_layout_playlist_id(playlist_id),
         %Playlist{} <- get_playlist_basic(parsed_playlist_id, organization_id) do
      {:ok, parsed_playlist_id, get_playlist(parsed_playlist_id)}
    else
      _ -> :error
    end
  end

  # ==========================================================================
  # Layout CRUD Operations
  # ==========================================================================

  @doc """
  Creates a layout.
  """
  def create_layout(attrs \\ %{}, opts \\ []) do
    organization_id = Map.get(attrs, "organization_id") || Map.get(attrs, :organization_id)

    # Check quota before creating the layout
    with :ok <- check_resource_quota(organization_id, Layout, :layouts) do
      %Layout{}
      |> Layout.changeset(attrs)
      |> Creator.put(opts)
      |> Repo.insert()
    else
      {:error, :quota_exceeded} -> {:error, :quota_exceeded}
    end
  end

  @doc """
  Gets a layout by ID.
  """
  def get_layout(id) do
    Repo.get(Layout, id)
  end

  @doc """
  Gets a layout by ID, raises if not found.
  """
  def get_layout!(id) do
    Repo.get!(Layout, id)
  end

  @doc """
  Updates a layout.
  """
  def update_layout(%Layout{} = layout, attrs) do
    layout
    |> Layout.changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Deletes a layout.
  """
  def delete_layout(%Layout{} = layout) do
    Repo.delete(layout)
  end

  @doc """
  Returns a layout in player format (for widget usage).
  """
  def get_layout_for_player(layout_id) do
    case get_layout(layout_id) do
      nil -> nil
      layout -> Layout.to_player_format(layout)
    end
  end

  # ==========================================================================
  # Playlist Item Operations
  # ==========================================================================

  @doc """
    Creates a Playlist item
  """
  def create_playlist_item(attrs \\ %{}) do
    %PlaylistItem{}
    |> PlaylistItem.changeset(attrs)
    |> Repo.insert()
  end

  @doc """
    Update a Playlist item
  """
  def update_playlist_item(%PlaylistItem{} = playlist_item, attrs) do
    attrs = Castmill.Widgets.Messages.protect_timing(playlist_item, attrs)

    playlist_item
    |> PlaylistItem.changeset(attrs)
    |> Repo.update()
  end

  @doc """
   Inserts an item in a given position of a playlist. The item will be placed after the given item or at the
   beginning of the list if nil is passed as the prev_item_id.

   The options passed must conform with the widget's schema, or an error will be returned.

   For layout widgets, validates that the playlist references don't create circular references.
   For widgets with integrations, validates that required credentials are configured.
  """
  def insert_item_into_playlist(
        playlist_id,
        prev_item_id,
        widget_id,
        offset,
        duration,
        options \\ %{}
      ) do
    Repo.transaction(fn ->
      # First, get the playlist to access its organization_id
      playlist = Repo.get(Playlist, playlist_id)

      if is_nil(playlist) do
        Repo.rollback("Playlist not found")
      else
        with :ok <- ensure_widget_available(playlist.organization_id, widget_id, options),
             {:ok, prev_item, next_item_id} <- get_prev_and_next_items(playlist_id, prev_item_id),
             # Validate circular references BEFORE creating the playlist item
             :ok <-
               Castmill.Widgets.validate_playlist_references_for_widget(
                 widget_id,
                 playlist_id,
                 options
               ),
             # Validate that required integration credentials are configured
             :ok <-
               Castmill.Widgets.validate_integration_credentials_for_widget(
                 widget_id,
                 playlist.organization_id
               ),
             {:ok, item} <-
               create_playlist_item(%{
                 playlist_id: playlist_id,
                 offset: offset,
                 duration: duration,
                 prev_item_id: prev_item && prev_item.id,
                 next_item_id: next_item_id
               }),
             {:ok, widget_config} <-
               Castmill.Widgets.new_widget_config(widget_id, item.id, options, nil,
                 organization_id: playlist.organization_id
               ),
             :ok <- link_playlist_items(prev_item, item) do
          # Return both item and widget_config_id for the frontend
          # Use Map.put since PlaylistItem struct doesn't have widget_config_id field
          item =
            if widget_config.derived_duration,
              do: %{item | duration: widget_config.derived_duration, offset: 0},
              else: item

          Map.put(item, :widget_config_id, widget_config.id)
        else
          {:error, reason} -> Repo.rollback(reason)
          error -> Repo.rollback(to_string(error))
        end
      end
    end)
  end

  # Return nil safely without error
  def get_prev_and_next_items(playlist_id, nil) do
    first_item =
      Repo.one(
        from(item in PlaylistItem,
          where: is_nil(item.prev_item_id) and item.playlist_id == ^playlist_id
        )
      )

    {:ok, nil, first_item && first_item.id}
  end

  def get_prev_and_next_items(playlist_id, prev_item_id) do
    case Repo.one(
           from(item in PlaylistItem,
             where: item.id == ^prev_item_id and item.playlist_id == ^playlist_id
           )
         ) do
      nil -> {:error, "No previous item found with the given ID"}
      prev_item -> {:ok, prev_item, prev_item.next_item_id}
    end
  end

  defp link_playlist_items(nil, new_item) do
    next_item_id = new_item.next_item_id
    next_item = if next_item_id, do: Repo.get(PlaylistItem, next_item_id)

    # Update the next_item to point to new_item as the next item
    {:ok, _} = maybe_update_playlist_item(next_item, %{prev_item_id: new_item.id})
    :ok
  end

  defp link_playlist_items(prev_item, new_item) do
    next_item_id = prev_item && prev_item.next_item_id
    next_item = if next_item_id, do: Repo.get(PlaylistItem, next_item_id)

    # Update the prev_item and next_item to point to new_item as the next item
    results = [
      maybe_update_playlist_item(prev_item, %{next_item_id: new_item.id}),
      maybe_update_playlist_item(next_item, %{prev_item_id: new_item.id})
    ]

    # Process results to handle potential errors
    Enum.reduce(results, :ok, fn
      {:ok, _}, acc -> acc
      {:error, reason}, _ -> {:error, reason}
      # Catch-all clause to handle unexpected patterns
      _, acc -> acc
    end)
  end

  defp maybe_update_playlist_item(nil, _changes), do: {:ok, nil}

  defp maybe_update_playlist_item(item, changes) do
    case Repo.update(PlaylistItem.changeset(item, changes)) do
      {:ok, updated_item} -> {:ok, updated_item}
      {:error, reason} -> {:error, reason}
    end
  end

  # Share-locks the widget so its scope cannot change before the item is committed
  # (and the asset locks of what its options reference, `Widgets.share_lock_widget/2`).
  defp ensure_widget_available(organization_id, widget_id, options) do
    if Castmill.Widgets.available?(organization_id, widget_id, lock: true, references: options),
      do: :ok,
      else: {:error, :not_found}
  end

  @doc """
    Remove an item from a playlist.
  """
  def remove_item_from_playlist(playlist_id, item_id) do
    # Use a transaction to remove a playlist item and update the items in the linked list atomically.
    Repo.transaction(fn ->
      item =
        from(item in PlaylistItem,
          where: item.id == ^item_id and item.playlist_id == ^playlist_id,
          select: item
        )
        |> Repo.one()

      prev_item_id = item.prev_item_id
      next_item_id = item.next_item_id

      if prev_item_id do
        from(item in PlaylistItem, where: item.id == ^prev_item_id)
        |> Repo.update_all(set: [next_item_id: next_item_id])
      end

      if next_item_id do
        from(item in PlaylistItem, where: item.id == ^next_item_id)
        |> Repo.update_all(set: [prev_item_id: prev_item_id])
      end

      Repo.delete(item)
    end)
  end

  @doc """
    Move an item from one position to another in a playlist.
    Moving an item requires updating 5 items in the linked list.

    1) the item to be moved
    2) the item that was before the item to be moved
    3) the item that was after the item to be moved
    4) the item that was before the item to be moved's new position
    5) the item that was after the item to be moved's new position
  """
  def move_item_in_playlist(item_id, target_item_id \\ nil) do
    item_id = normalize_item_id(item_id)
    target_item_id = normalize_item_id(target_item_id)

    if item_id == target_item_id do
      {:ok, nil}
    else
      # Use a transaction to move a playlist item and update the items in the linked list atomically.
      Repo.transaction(fn ->
        item = from(item in PlaylistItem, where: item.id == ^item_id, select: item) |> Repo.one()

        cond do
          is_nil(item) ->
            Repo.rollback(:not_found)

          # Already at the requested position. Relinking would make the item
          # point to itself (e.g. moving the head, or the only item, to the
          # head), which removes it from the playlist order.
          item.prev_item_id == target_item_id ->
            nil

          true ->
            relink_playlist_item(item, target_item_id)
        end
      end)
    end
  end

  # Ids come from URL segments (strings) or JSON bodies (integers or strings).
  defp normalize_item_id(nil), do: nil
  defp normalize_item_id(id) when is_integer(id), do: id

  defp normalize_item_id(id) when is_binary(id) do
    case Integer.parse(id) do
      {int, ""} -> int
      _ -> id
    end
  end

  defp normalize_item_id(id), do: id

  defp relink_playlist_item(item, target_item_id) do
    item_id = item.id

    # Move the item out of its current position in the list
    if item.prev_item_id do
      from(prev_item in PlaylistItem, where: prev_item.id == ^item.prev_item_id)
      |> Repo.update_all(set: [next_item_id: item.next_item_id])
    end

    if item.next_item_id do
      from(next_item in PlaylistItem, where: next_item.id == ^item.next_item_id)
      |> Repo.update_all(set: [prev_item_id: item.prev_item_id])
    end

    # Move the item to its new position in the list
    if target_item_id do
      target_item =
        from(item in PlaylistItem, where: item.id == ^target_item_id, select: item)
        |> Repo.one()

      update_playlist_item(target_item, %{next_item_id: item_id})

      update_playlist_item(item, %{
        next_item_id: target_item.next_item_id,
        prev_item_id: target_item_id
      })

      if target_item.next_item_id do
        from(next_target_item in PlaylistItem,
          where: next_target_item.id == ^target_item.next_item_id
        )
        |> Repo.update_all(set: [prev_item_id: item_id])
      end
    else
      # Move the item to the head of the list. The item itself is excluded
      # because its own links have not been updated yet.
      head_item =
        from(head in PlaylistItem,
          where:
            is_nil(head.prev_item_id) and head.playlist_id == ^item.playlist_id and
              head.id != ^item_id,
          select: head
        )
        |> Repo.one()

      update_playlist_item(item, %{next_item_id: head_item.id, prev_item_id: nil})
      update_playlist_item(head_item, %{prev_item_id: item_id})
    end
  end

  @doc """
    Returns all the items belonging to a playlist in the order
    defined by the links of the linked list they are part of.

    Note: this method is not used by the API, it is only used to
    test the linked list implementation.
  """
  def get_playlist_items(playlist_id) do
    items_query =
      from(pi in Castmill.Resources.PlaylistItem,
        where: pi.playlist_id == ^playlist_id,
        join: wd in assoc(pi, :widget_config),
        join: w in assoc(wd, :widget),
        preload: [widget_config: {wd, widget: w}]
      )

    items = Repo.all(items_query)

    LinkedList.sort_nodes(items)
  end

  def get_playlist_item(playlist_id, item_id) do
    items_query =
      from(pi in Castmill.Resources.PlaylistItem,
        where: pi.playlist_id == ^playlist_id and pi.id == ^item_id
      )

    Repo.one(items_query)
  end

  # Helper function to apply sorting to a query based on params
  # Supports key (column name) and direction (ascending/descending)
  defp apply_sorting(query, params) do
    sort_key = Map.get(params, :key)
    sort_direction = Map.get(params, :direction, "ascending")

    # Convert sort direction string to atom
    sort_dir =
      case sort_direction do
        "ascending" -> :asc
        "descending" -> :desc
        _ -> :asc
      end

    # Convert sort key string to atom, with validation
    # Only allow sorting by known safe columns to prevent SQL injection
    sort_field =
      case sort_key do
        "name" -> :name
        "inserted_at" -> :inserted_at
        "updated_at" -> :updated_at
        _ -> :name
      end

    Ecto.Query.order_by(query, [{^sort_dir, ^sort_field}])
  end

  # Helper to get the resource type atom from module for tag filtering
  defp resource_type_for_module(resource) do
    cond do
      resource == Castmill.Resources.Media -> :media
      resource == Castmill.Resources.Playlist -> :playlist
      resource == Castmill.Resources.Channel -> :channel
      resource == Castmill.Devices.Device -> :device
      resource == Castmill.Resources.Layout -> :layout
      true -> nil
    end
  end

  # Parse tag filter mode string to atom safely.
  # Uses explicit pattern matching instead of String.to_atom/1 to prevent
  # atom table exhaustion from user-provided input. Defaults to :any for
  # invalid or non-binary inputs.
  defp parse_tag_filter_mode(mode_str) when is_binary(mode_str) do
    case mode_str do
      "any" -> :any
      "all" -> :all
      _ -> :any
    end
  end

  defp parse_tag_filter_mode(_), do: :any

  # Apply tag filtering to a query if tag_ids are provided
  defp apply_tag_filter(query, _resource, nil, _mode), do: query
  defp apply_tag_filter(query, _resource, [], _mode), do: query

  defp apply_tag_filter(query, resource, tag_ids, mode) when is_list(tag_ids) do
    resource_type = resource_type_for_module(resource)

    if resource_type do
      Tags.filter_by_tags(query, resource_type, tag_ids, mode: mode || :any)
    else
      query
    end
  end

  defp apply_missing_tag_group_filter(query, _resource, nil), do: query

  defp apply_missing_tag_group_filter(query, resource, missing_tag_group_id)
       when is_integer(missing_tag_group_id) do
    resource_type = resource_type_for_module(resource)

    if resource_type do
      Tags.filter_missing_tag_group(query, resource_type, missing_tag_group_id)
    else
      query
    end
  end

  defp apply_missing_tag_group_filter(query, _resource, _missing_tag_group_id), do: query

  @doc """
  Returns the list of a given resource for a given organization.

  ## Examples

      iex> list_resources(Media, params)
      [%Media{}, ...]
  """
  def list_resources(
        resource,
        %{
          organization_id: organization_id,
          page: page,
          page_size: page_size,
          search: search,
          filters: filters,
          team_id: team_id
        } = params
      )
      when not is_nil(team_id) do
    offset = (page_size && max((page - 1) * page_size, 0)) || 0

    # Extract tag filtering params
    tag_ids = Map.get(params, :tag_ids, [])
    tag_filter_mode_str = Map.get(params, :tag_filter_mode, "any") || "any"
    tag_filter_mode = parse_tag_filter_mode(tag_filter_mode_str)
    missing_tag_group_id = Map.get(params, :missing_tag_group_id)

    preloads =
      if function_exported?(resource, :preloads, 0) do
        resource.preloads()
      else
        []
      end

    # Get the join module for this resource type
    {join_module, foreign_key} = get_team_join_info(resource)

    # Build query with team filter
    query =
      resource.base_query()
      |> Organization.where_org_id(organization_id)
      |> join(:inner, [r], t in ^join_module, on: field(t, ^foreign_key) == r.id)
      |> where([_, t], t.team_id == ^team_id)
      |> apply_tag_filter(resource, tag_ids, tag_filter_mode)
      |> apply_missing_tag_group_filter(resource, missing_tag_group_id)
      |> QueryHelpers.apply_combined_filters(filters, resource)
      |> QueryHelpers.where_name_like(search)
      |> apply_sorting(params)
      |> Ecto.Query.limit(^page_size)
      |> Ecto.Query.offset(^offset)
      |> Ecto.Query.preload(^preloads)

    Repo.all(query)
  end

  def list_resources(
        resource,
        %{
          organization_id: organization_id,
          page: page,
          page_size: page_size,
          search: search,
          filters: filters
        } = params
      ) do
    offset = (page_size && max((page - 1) * page_size, 0)) || 0

    # Extract tag filtering params
    tag_ids = Map.get(params, :tag_ids, [])
    tag_filter_mode_str = Map.get(params, :tag_filter_mode, "any") || "any"
    tag_filter_mode = parse_tag_filter_mode(tag_filter_mode_str)
    missing_tag_group_id = Map.get(params, :missing_tag_group_id)

    preloads =
      if function_exported?(resource, :preloads, 0) do
        resource.preloads()
      else
        []
      end

    resource.base_query()
    |> Organization.where_org_id(organization_id)
    |> apply_tag_filter(resource, tag_ids, tag_filter_mode)
    |> apply_missing_tag_group_filter(resource, missing_tag_group_id)
    |> QueryHelpers.apply_combined_filters(filters, resource)
    |> QueryHelpers.where_name_like(search)
    |> Ecto.Query.distinct(true)
    |> apply_sorting(params)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Ecto.Query.preload(^preloads)
    |> Repo.all()
  end

  def list_resources(resource, %{page: page, page_size: page_size, search: search}) do
    list_resources(resource, %{
      organization_id: nil,
      page: page,
      page_size: page_size,
      search: search,
      filters: nil
    })
  end

  def list_resources(resource, %{organization_id: organization_id}) do
    list_resources(resource, %{
      organization_id: organization_id,
      page: 1,
      page_size: nil,
      search: nil,
      filters: nil
    })
  end

  def count_resources(
        resource,
        %{
          organization_id: organization_id,
          search: search,
          filters: filters,
          team_id: team_id
        } = params
      )
      when not is_nil(team_id) do
    # Extract tag filtering params
    tag_ids = Map.get(params, :tag_ids, [])
    tag_filter_mode_str = Map.get(params, :tag_filter_mode, "any") || "any"
    tag_filter_mode = parse_tag_filter_mode(tag_filter_mode_str)
    missing_tag_group_id = Map.get(params, :missing_tag_group_id)

    # Get the join module for this resource type
    {join_module, foreign_key} = get_team_join_info(resource)

    resource.base_query()
    |> Organization.where_org_id(organization_id)
    |> join(:inner, [r], t in ^join_module, on: field(t, ^foreign_key) == r.id)
    |> where([_, t], t.team_id == ^team_id)
    |> apply_tag_filter(resource, tag_ids, tag_filter_mode)
    |> apply_missing_tag_group_filter(resource, missing_tag_group_id)
    |> QueryHelpers.apply_combined_filters(filters, resource)
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  def count_resources(
        resource,
        %{
          organization_id: organization_id,
          search: search,
          filters: filters
        } = params
      ) do
    # Extract tag filtering params
    tag_ids = Map.get(params, :tag_ids, [])
    tag_filter_mode_str = Map.get(params, :tag_filter_mode, "any") || "any"
    tag_filter_mode = parse_tag_filter_mode(tag_filter_mode_str)
    missing_tag_group_id = Map.get(params, :missing_tag_group_id)

    resource.base_query()
    |> Organization.where_org_id(organization_id)
    |> apply_tag_filter(resource, tag_ids, tag_filter_mode)
    |> apply_missing_tag_group_filter(resource, missing_tag_group_id)
    |> QueryHelpers.apply_combined_filters(filters, resource)
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  def count_resources(resource, %{search: search}) do
    count_resources(resource, %{organization_id: nil, search: search, filters: nil})
  end

  def count_resources(resource, %{organization_id: organization_id}) do
    count_resources(resource, %{organization_id: organization_id, search: nil, filters: nil})
  end

  # Helper function to get the team join module and foreign key for a resource type
  defp get_team_join_info(resource) do
    case resource do
      Castmill.Resources.Media ->
        {Castmill.Teams.TeamsMedias, :media_id}

      Castmill.Resources.Playlist ->
        {Castmill.Teams.TeamsPlaylists, :playlist_id}

      Castmill.Resources.Channel ->
        {Castmill.Teams.TeamsChannels, :channel_id}

      Castmill.Resources.Layout ->
        {Castmill.Teams.TeamsLayouts, :layout_id}

      Castmill.Devices.Device ->
        {Castmill.Teams.TeamsDevices, :device_id}

      _ ->
        raise "Unsupported resource type for team filtering: #{inspect(resource)}"
    end
  end

  @doc """
  Creates a media.

  ## Examples

      iex> create_media(%{field: value})
      {:ok, %Media{}}

      iex> create_media(%{field: bad_value})
      {:error, %Ecto.Changeset{}}

  With `reserve_storage: bytes` (an upload about to be transcoded) the media
  reserves that much storage until its files are stored
  (`Castmill.Quotas.reserve_storage/2`), returning
  `{:error, :storage_quota_exceeded}` or `{:error, :network_storage_exceeded}`
  when it does not fit. `upload_uri: uri` records where the upload's input
  was staged, so job recovery can transcode it again.
  """
  def create_media(attrs \\ %{}, opts \\ []) do
    organization_id = Map.get(attrs, "organization_id") || Map.get(attrs, :organization_id)
    bytes = opts[:reserve_storage]

    Repo.transaction(fn ->
      # Check quota before creating the media
      with :ok <- check_resource_quota(organization_id, Media, :medias),
           :ok <- reserve_media_storage(organization_id, bytes),
           {:ok, media} <-
             %Media{}
             |> Media.changeset(attrs)
             |> put_upload_reservation(bytes)
             |> Ecto.Changeset.put_change(:upload_uri, opts[:upload_uri])
             |> Creator.put(opts)
             |> Repo.insert() do
        media
      else
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
  end

  defp reserve_media_storage(_organization_id, nil), do: :ok

  defp reserve_media_storage(organization_id, bytes) do
    organization_id
    |> Castmill.Quotas.reserve_storage(bytes)
    |> media_storage_result()
  end

  defp media_storage_result({:error, :quota_exceeded}), do: {:error, :storage_quota_exceeded}
  defp media_storage_result(result), do: result

  # Only the server sets the reservation: a client-supplied one is dropped.
  defp put_upload_reservation(changeset, bytes) do
    key = Castmill.Quotas.upload_reservation_key()
    meta = Map.delete(Ecto.Changeset.get_field(changeset, :meta) || %{}, key)

    changeset =
      if is_integer(bytes),
        do:
          Ecto.Changeset.put_change(
            changeset,
            :reserved_until,
            Castmill.Quotas.upload_reservation_expiry()
          ),
        else: changeset

    meta = if is_integer(bytes), do: Map.put(meta, key, bytes), else: meta

    if meta == %{} and is_nil(Ecto.Changeset.get_field(changeset, :meta)),
      do: changeset,
      else: Ecto.Changeset.put_change(changeset, :meta, meta)
  end

  @doc """
  Updates a media's transcoding `fields` (a keyword list such as
  `status: :transcoding, status_message: "50"`; `upload_uri: uri` records the
  job's staged input for a media that has none, in the same update) only while its upload still
  reserves storage (`Castmill.Quotas.reserving_uploads/1`), so a job can never
  bring back a media that is already `:ready` or `:failed`, or whose
  reservation has lapsed, without reserving its storage again. Progress
  renews the reservation; setting the media `:ready` or `:failed` ends it.
  Renewals take the storage quota lock (`Castmill.Quotas.lock_storage/1`)
  and check the expiry once they hold it, so a reservation that a concurrent
  storage writer already counted as expired cannot come back. Callers ending
  the reservation hold that lock already.

  Renewals broadcast their `fields` on `"resource:media:<id>"` while still
  holding the lock: the transitions ending the reservation take it too and
  broadcast after committing, so a renewal can never be announced after the
  media's final status.

  Ending the reservation records the deletion of the media's staged input
  (`Castmill.StorageCleanups`) in the same transaction; it runs with the
  daily cleanups (`complete_media_transcode/3` and `fail_media_transcode/4`
  run it right after committing).
  Returns `:ok` or `{:error, :not_transcoding}`.
  """
  def update_media_transcode(media_id, fields) do
    if fields[:status] in [:ready, :failed] do
      Repo.transaction(fn ->
        with {:ok, _cleanups} <- end_media_transcode(media_id, fields), do: :ok
      end)
      |> elem(1)
    else
      Repo.transaction(fn ->
        organization_id =
          Repo.one(from(m in Media, where: m.id == ^media_id, select: m.organization_id))

        if organization_id, do: Castmill.Quotas.lock_storage(organization_id)

        with {:ok, _upload_uri} <-
               set_media_transcode(media_id, fields, Castmill.Quotas.upload_reservation_expiry()) do
          # The staged input is internal: clients only get the status fields.
          Phoenix.PubSub.broadcast(
            Castmill.PubSub,
            "resource:media:#{media_id}",
            fields |> Keyword.delete(:upload_uri) |> Map.new()
          )
        end
      end)
      |> elem(1)
    end
  end

  # The reserving check reads the clock when the query is built, so it must be
  # built after taking the storage lock.
  #
  # `upload_uri: uri` among the `fields` records `uri` as the media's staged
  # input when it has none (an upload queued before media recorded it), in
  # the same update, so the input is released with the media's final status.
  defp set_media_transcode(media_id, fields, reserved_until) do
    now = DateTime.utc_now() |> DateTime.truncate(:second)
    {input_uri, fields} = Keyword.pop(fields, :upload_uri)

    from(m in Castmill.Quotas.reserving_uploads(Media), where: m.id == ^media_id)
    |> put_missing_upload_uri(input_uri)
    |> select([m], m.upload_uri)
    |> Repo.update_all(
      set: Keyword.merge(fields, updated_at: now, reserved_until: reserved_until)
    )
    |> case do
      {1, [upload_uri]} -> {:ok, upload_uri}
      {0, _} -> {:error, :not_transcoding}
    end
  end

  # Sets a media `:ready` or `:failed` (`update_media_transcode/2`), which is
  # never transcoded again, and records the deletion of its staged input in
  # the same transaction, so a deletion of its organization committed right
  # after can't miss it. Returns `{:ok, cleanup_ids}` to run once committed.
  defp end_media_transcode(media_id, fields) do
    with {:ok, upload_uri} <- set_media_transcode(media_id, fields, nil),
         do: {:ok, record_staged_uploads([upload_uri])}
  end

  @doc """
  Ends a media's transcoding successfully: stores its transcoded `files`
  (`%{context => {uri, size, mimetype}}`) and sets it `:ready` in one
  transaction under the storage quota lock (`Castmill.Quotas.lock_storage/1`),
  so its files replace its upload reservation atomically. Only a media still
  reserving storage can complete (`update_media_transcode/2`).

  The files can be larger than the upload they replace, so they must fit in
  the storage limits (`Castmill.Quotas.check_storage/2`, not counting the
  media's own reservation); otherwise the media is set `:failed` instead and
  the files are deleted (`Castmill.StorageCleanups`). The files are also
  deleted when the media can no longer complete (it was deleted or failed, or
  its reservation lapsed, while transcoding), unless a file record uses them.

  Returns `{:ok, %{context => %Castmill.Files.File{}}}` or
  `{:error, reason}` (`:storage_quota_exceeded` or
  `:network_storage_exceeded` when the files do not fit, `:not_transcoding`
  when the media can no longer complete).
  """
  def complete_media_transcode(media_id, organization_id, files) do
    Repo.transaction(fn ->
      Castmill.Quotas.lock_storage(organization_id)

      cleanups =
        case end_media_transcode(media_id, status: :ready, status_message: "100") do
          {:ok, cleanups} -> cleanups
          {:error, reason} -> Repo.rollback(reason)
        end

      total = files |> Map.values() |> Enum.map(&elem(&1, 1)) |> Enum.sum()

      case Castmill.Quotas.check_storage(organization_id, total) do
        :ok -> {store_transcoded_files(media_id, organization_id, files), cleanups}
        error -> Repo.rollback({:exceeded, error})
      end
    end)
    |> case do
      {:error, {:exceeded, error}} ->
        # Failed first, so no other completion of this media can store the
        # same files after the cleanup checks that no file record uses them.
        fail_media_transcode(
          media_id,
          organization_id,
          "Not enough storage for the transcoded files"
        )

        delete_transcoded_files(organization_id, files)
        media_storage_result(error)

      {:error, :not_transcoding} = error ->
        delete_transcoded_files(organization_id, files)
        error

      {:ok, {files, cleanups}} ->
        Castmill.StorageCleanups.run_soon(cleanups)
        {:ok, files}

      result ->
        result
    end
  end

  # Deletes the uploaded files of a rejected completion
  # (`Castmill.StorageCleanups`). Files that a file record still uses, such
  # as the same outputs stored by a concurrent successful completion, are
  # kept.
  defp delete_transcoded_files(organization_id, files) do
    files
    |> Enum.map(fn {_context, {uri, _size, _mimetype}} ->
      {"file", %{"uri" => uri, "organization_id" => organization_id}}
    end)
    |> Castmill.StorageCleanups.record()
    |> Castmill.StorageCleanups.run_soon()
  end

  defp store_transcoded_files(media_id, organization_id, files) do
    Map.new(files, fn {context, {uri, size, mimetype}} ->
      attrs = %{
        media_id: media_id,
        name: "#{media_id}-#{context}",
        uri: uri,
        size: size,
        organization_id: organization_id,
        mimetype: mimetype
      }

      with {:ok, file} <- Castmill.Files.create_file(attrs),
           {:ok, _} <- Castmill.Files.add_file_to_media(file.id, media_id, context) do
        {context, file}
      else
        {:error, _reason} -> Repo.rollback("Failed to persist transcoded #{context} file")
      end
    end)
  end

  @doc """
  Ends a media's transcoding with a failure: sets it `:failed` with `message`
  under the storage quota lock, which releases its upload reservation, and
  broadcasts the failure on `"resource:media:<id>"`. Only a media still
  reserving storage can fail (`update_media_transcode/2`). Returns `:ok` or
  `{:error, :not_transcoding}`.

  The message is cut to the column's 255 codepoints: a longer one (such as a
  decoder's error) must not stop the media from failing.

  `upload_uri: uri` is the failed job's staged input: recorded (and so
  released) for a media that has none, an upload queued before media
  recorded it.
  """
  def fail_media_transcode(media_id, organization_id, message, opts \\ []) do
    message = Castmill.Text.truncate_codepoints(message, 255)
    fields = [status: :failed, status_message: message, upload_uri: opts[:upload_uri]]

    Repo.transaction(fn ->
      Castmill.Quotas.lock_storage(organization_id)

      case end_media_transcode(media_id, fields) do
        {:ok, cleanups} -> cleanups
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, cleanups} ->
        broadcast_media_failed(media_id, message)
        Castmill.StorageCleanups.run_soon(cleanups)
        :ok

      error ->
        error
    end
  end

  @doc """
  Broadcasts on `"resource:media:<id>"` that a media failed with `message`,
  once that is committed. Only its status fields: internal ones, such as the
  staged input, are never sent to clients.
  """
  def broadcast_media_failed(media_id, message) do
    Phoenix.PubSub.broadcast(Castmill.PubSub, "resource:media:#{media_id}", %{
      status: :failed,
      status_message: message,
      files: nil,
      size: nil
    })
  end

  defp put_missing_upload_uri(query, nil), do: query

  defp put_missing_upload_uri(query, uri),
    do: from(m in query, update: [set: [upload_uri: coalesce(m.upload_uri, type(^uri, :string))]])

  @doc """
  Deletes uploads' staged inputs (media `upload_uri`s) once nothing will
  transcode them: their media is `:ready`, `:failed` or deleted, or was never
  created. They are deleted as `"staged_upload"` cleanups
  (`Castmill.StorageCleanups`), so a temporary storage error is retried
  later instead of failing the caller or leaving the input behind.
  """
  def release_staged_uploads(uris) do
    uris |> record_staged_uploads() |> Castmill.StorageCleanups.run_soon()
  end

  @doc """
  Records the deletion of uploads' staged inputs (`release_staged_uploads/1`)
  without running it, so it can be recorded in the transaction that sets
  their media `:failed` or `:ready`. Returns the cleanup ids, to pass to
  `Castmill.StorageCleanups.run_soon/1` once committed.
  """
  def record_staged_uploads(uris) do
    Castmill.StorageCleanups.record(
      for uri <- uris, not is_nil(uri), do: {"staged_upload", %{"uri" => uri}}
    )
  end

  @doc """
  Deletes an upload's staged input (a media's `upload_uri`: a `file://` path
  or an `s3://` object). Use `release_staged_uploads/1`, which retries
  failed deletions.
  """
  def delete_staged_upload("file://" <> path), do: File.rm(path)

  def delete_staged_upload("s3://" <> bucket_and_key) do
    [bucket, key] = String.split(bucket_and_key, "/", parts: 2)
    ExAws.S3.delete_object(bucket, key) |> ExAws.request()
  end

  def delete_staged_upload(_uri), do: :ok

  @doc """
    Updates a media. Note that only the name of a media can be updated, the rest
    of the fields are immutable. If field other than name is passed in, it will
    be ignored.
  """
  def update_media(%Media{} = media, attrs) do
    media
    |> Media.update_changeset(attrs)
    |> Repo.update()
  end

  @doc """
    Gets a media. It returns all the files associated with the media as well.
  """
  def get_media(id) do
    media =
      Media
      |> where(id: ^id)
      |> Repo.one()
      |> Repo.preload(files_medias: [:file])

    if is_nil(media) do
      nil
    else
      transformed_files =
        Enum.reduce(media.files_medias, %{}, fn files_media, acc ->
          Map.put(acc, files_media.context, files_media.file)
        end)

      Map.put(media, :files, transformed_files)
    end
  end

  @doc """
  Removes a media. Note that this will not remove the media from the
  storage system. It will only remove the record from the database, however
  it will trigger a "delete" webhook event if such a webhook is configured.
  """
  def delete_media(%Media{} = media) do
    # Check if the media is being used as an organization logo
    org_using_logo =
      Repo.one(
        from(o in Organization,
          where: o.logo_media_id == ^media.id,
          limit: 1
        )
      )

    if org_using_logo do
      {:error, :media_in_use_as_logo}
    else
      # Get all the files belonging to the media
      media = get_media(media.id)

      # Iterate through all the files and delete them
      Enum.each(media.files, fn {_context, file} ->
        delete_file_from_storage(file)
      end)

      # Create a transaction for deleting the media and all its associated files
      Repo.transaction(fn ->
        # Delete all the file medias and files associated with the media
        from(files_medias in FilesMedias, where: files_medias.media_id == ^media.id)
        |> Repo.delete_all()

        file_ids = Enum.map(media.files, fn {_context, file} -> file.id end)

        from(f in Castmill.Files.File, where: f.id in ^file_ids)
        |> Repo.delete_all()

        # Delete the media itself, recording the deletion of its staged input
        # in the same transaction so a crash after committing can't leave it
        # behind with nothing tracking it.
        case Repo.delete(media) do
          {:ok, struct} -> {struct, record_staged_uploads([struct.upload_uri])}
          {:error, changeset} -> raise "Failed to delete media: #{inspect(changeset)}"
        end
      end)
      |> case do
        {:ok, {deleted, cleanups}} ->
          Castmill.StorageCleanups.run_soon(cleanups)
          {:ok, deleted}

        error ->
          error
      end
    end
  end

  @doc "Deletes a file's stored object (local disk or S3)."
  def delete_stored_file(%Castmill.Files.File{} = file), do: delete_file_from_storage(file)

  defp delete_file_from_storage(%Castmill.Files.File{uri: uri, organization_id: organization_id}) do
    case Application.get_env(:castmill, :file_storage) do
      :local ->
        case get_local_file_path(uri, organization_id) do
          {:ok, file_path} -> File.rm(file_path)
          {:error, _reason} -> {:error, :invalid_path}
        end

      :s3 ->
        {bucket, object_path} = get_s3_file_path(uri, organization_id)

        ExAws.S3.delete_object(bucket, object_path)
        |> ExAws.request()
    end
  end

  defp get_local_file_path(uri, organization_id) do
    base_directory = Path.join([Application.app_dir(:castmill), "priv", "static"])
    path = URI.parse(uri).path || ""

    case String.split(path, "/medias/#{organization_id}/", parts: 2) do
      [_, suffix] when suffix != "" ->
        full_path = Path.expand("medias/#{organization_id}/#{suffix}", base_directory)

        if String.starts_with?(full_path, base_directory <> "/") do
          {:ok, full_path}
        else
          {:error, "Path traversal detected"}
        end

      _ ->
        {:error, "Invalid media path"}
    end
  end

  @doc false
  def get_s3_file_path(uri) do
    parsed = URI.parse(uri)
    path = String.trim_leading(parsed.path, "/")

    case System.get_env("AWS_S3_BUCKET") do
      nil ->
        [bucket, object_path] = String.split(path, "/", parts: 2)
        {bucket, object_path}

      bucket ->
        {bucket, String.replace_prefix(path, "#{bucket}/", "")}
    end
  end

  def get_s3_file_path(uri, organization_id) do
    {bucket, path} = get_s3_file_path(uri)

    case String.split("/#{path}", "/#{organization_id}/", parts: 2) do
      [_, suffix] when suffix != "" -> {bucket, "#{organization_id}/#{suffix}"}
      _ -> {bucket, path}
    end
  end

  @doc """
  Creates a channel.

  ## Examples

      iex> create_channel(%{field: value})
      {:ok, %Channel{}}

      iex> create_channel(%{field: bad_value})
      {:error, %Ecto.Changeset{}}
  """
  def create_channel(attrs \\ %{}, opts \\ []) do
    %Channel{}
    |> Channel.changeset(attrs)
    |> Creator.put(opts)
    |> Repo.insert()
  end

  @doc """
    Gets a channel.
  """
  def get_channel(id) do
    Channel
    |> where(id: ^id)
    |> Repo.one()
    |> Repo.preload(:entries)
  end

  def add_channel_playlist_names(channels, now \\ DateTime.utc_now())
  def add_channel_playlist_names([], _now), do: []

  def add_channel_playlist_names(channels, now) do
    channels = Repo.preload(channels, :playlist)
    channel_ids = Enum.map(channels, & &1.id)
    today = DateTime.to_date(now)

    current_playlists =
      from(entry in ChannelEntry,
        join: playlist in assoc(entry, :playlist),
        where:
          entry.channel_id in ^channel_ids and entry.start <= ^now and
            (entry.end > ^now or
               (not is_nil(entry.repeat_weekly_until) and
                  entry.repeat_weekly_until >= ^today)),
        order_by: [asc: entry.start],
        select: {entry, playlist.name}
      )
      |> Repo.all()
      |> Enum.reduce(%{}, fn {entry, playlist_name}, names ->
        if channel_entry_active_at?(entry, now) do
          Map.put(names, entry.channel_id, {entry.playlist_id, playlist_name})
        else
          names
        end
      end)

    Enum.map(channels, fn channel ->
      default_playlist_name = channel.playlist && channel.playlist.name

      {current_id, current_name, scheduled} =
        case Map.fetch(current_playlists, channel.id) do
          {:ok, {id, name}} -> {id, name, true}
          :error -> {channel.default_playlist_id, default_playlist_name, false}
        end

      channel
      |> Map.put(:default_playlist_name, default_playlist_name)
      |> Map.put(:current_playlist_name, current_name)
      |> Map.put(:current_playlist_id, current_id)
      |> Map.put(:scheduled, scheduled)
    end)
  end

  defp channel_entry_active_at?(entry, now) do
    weekday = fn datetime -> rem(Date.day_of_week(DateTime.to_date(datetime)), 7) end
    minute = fn datetime -> datetime.hour * 60 + datetime.minute end

    weekday.(now) >= weekday.(entry.start) and weekday.(now) <= weekday.(entry.end) and
      minute.(now) >= minute.(entry.start) and minute.(now) <= minute.(entry.end)
  end

  @doc """
    Updates a channel.
  """
  def update_channel(%Channel{} = channel, attrs) do
    channel
    |> Channel.changeset(attrs)
    |> Repo.update()
  end

  @doc """
    Add entry to channel. Will give an error if the entry overlaps
    with an existing entry.
  """
  def add_channel_entry(channel_id, entry_attrs \\ %{}) do
    # Convert timestamps to DateTime structs
    entry_attrs =
      entry_attrs
      |> Map.update("start", nil, &DateTime.from_unix!(&1, :millisecond))
      |> Map.update("end", nil, &DateTime.from_unix!(&1, :millisecond))

    %ChannelEntry{
      channel_id: channel_id
    }
    |> ChannelEntry.changeset(entry_attrs)
    |> Repo.insert()
  end

  @doc """
    Get a channel entry.
  """
  def get_channel_entry(id) do
    ChannelEntry
    |> where(id: ^id)
    |> Repo.one()
  end

  @doc """
    Update entry in channel.
  """
  def update_channel_entry(%ChannelEntry{} = entry, attrs) do
    attrs =
      Map.new(attrs, fn
        {"start", val} -> {"start", DateTime.from_unix!(val, :millisecond)}
        {"end", val} -> {"end", DateTime.from_unix!(val, :millisecond)}
        {key, val} -> {key, val}
      end)

    entry
    |> ChannelEntry.changeset(attrs)
    |> Repo.update()
  end

  @doc """
    Remove entry from channel.
  """
  def delete_channel_entry(%ChannelEntry{} = entry) do
    Repo.delete(entry)
  end

  @doc """
    List channel entries between two dates.
  """
  def list_channel_entries(channel_id, start_ts \\ 0, end_ts \\ 253_402_300_799) do
    start_datetime = DateTime.from_unix!(start_ts, :millisecond)
    end_datetime = DateTime.from_unix!(end_ts, :millisecond)

    query =
      from(entry in ChannelEntry,
        where:
          entry.channel_id == ^channel_id and
            ((is_nil(entry.repeat_weekly_until) and
                entry.start < ^end_datetime and
                entry.end > ^start_datetime) or
               (not is_nil(entry.repeat_weekly_until) and
                  entry.start < ^end_datetime and
                  entry.repeat_weekly_until >= ^DateTime.to_date(start_datetime))),
        select: entry
      )

    Repo.all(query)
  end

  @doc """
  Checks if a channel has any devices assigned to it.
  """
  def channel_has_devices?(%Channel{id: channel_id}) do
    channel_has_devices?(channel_id)
  end

  def channel_has_devices?(channel_id) when is_integer(channel_id) do
    query =
      from(dc in Castmill.Devices.DevicesChannels,
        where: dc.channel_id == ^channel_id,
        select: count(dc.device_id)
      )

    Repo.one(query) > 0
  end

  @doc """
  Gets the devices that are using a specific channel.
  Returns a list of maps with device id and name.
  """
  def get_devices_using_channel(channel_id) when is_integer(channel_id) do
    query =
      from(dc in Castmill.Devices.DevicesChannels,
        join: d in Castmill.Devices.Device,
        on: dc.device_id == d.id,
        where: dc.channel_id == ^channel_id,
        select: %{id: d.id, name: d.name}
      )

    Repo.all(query)
  end

  @doc """
  Removes a channel and all its entries.
  Returns {:error, :channel_has_devices} if the channel is assigned to any devices.
  """
  def delete_channel(%Channel{} = channel) do
    if channel_has_devices?(channel) do
      {:error, :channel_has_devices}
    else
      Repo.delete(channel)
    end
  end

  @doc """
  Returns the list of layouts including both organization-specific and system layouts.
  """
  def list_layouts(
        %{
          organization_id: organization_id,
          page: page,
          page_size: page_size,
          search: search,
          filters: filters
        } = params
      ) do
    offset = (page_size && max((page - 1) * page_size, 0)) || 0

    Layout.base_query()
    |> Layout.where_org_id_or_system(organization_id)
    |> QueryHelpers.apply_combined_filters(filters, Layout)
    |> QueryHelpers.where_name_like(search)
    |> Ecto.Query.distinct(true)
    |> apply_sorting(params)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
  end

  def list_layouts(%{organization_id: organization_id}) do
    list_layouts(%{
      organization_id: organization_id,
      page: 1,
      page_size: nil,
      search: nil,
      filters: nil
    })
  end

  @doc """
  Returns the count of layouts including both organization-specific and system layouts.
  """
  def count_layouts(%{
        organization_id: organization_id,
        search: search,
        filters: filters
      }) do
    Layout.base_query()
    |> Layout.where_org_id_or_system(organization_id)
    |> QueryHelpers.apply_combined_filters(filters, Layout)
    |> QueryHelpers.where_name_like(search)
    |> Ecto.Query.distinct(true)
    |> Repo.aggregate(:count)
  end

  def count_layouts(%{organization_id: organization_id}) do
    count_layouts(%{
      organization_id: organization_id,
      search: nil,
      filters: nil
    })
  end
end

defmodule LinkedList do
  def sort_nodes(nodes) do
    # First build hash with all the nodes so that we can easily access them
    # by id.
    nodes_map = Enum.map(nodes, fn node -> {node.id, node} end) |> Map.new()

    # Next, we need to find the head of the linked list.
    # The head is the node with prev_node = nil.
    head = Enum.find(nodes, fn node -> is_nil(node.prev_item_id) end)

    # We can now traverse the linked list by following the next_node links
    # starting from the head node. We will keep track of the sorted nodes in
    # a list as we traverse the linked list.
    traverse_linked_list(head, nodes_map, [])
  end

  defp traverse_linked_list(nil, _nodes, sorted_nodes), do: sorted_nodes

  defp traverse_linked_list(node, nodes_map, sorted_nodes) do
    if length(sorted_nodes) > map_size(nodes_map) do
      raise "Circular dependency detected in linked list"
    end

    # Recursively traverse the linked list, adding each node to the sorted list.
    [node | traverse_linked_list(nodes_map[node.next_item_id], nodes_map, sorted_nodes)]
  end
end
