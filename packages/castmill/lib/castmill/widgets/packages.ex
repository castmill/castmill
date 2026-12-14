defmodule Castmill.Widgets.Packages do
  @moduledoc """
  Installs the widget packages network admins upload (`widget.json`, or a ZIP with
  `widget.json` and `assets/`, see `Castmill.Widgets.PackageProcessor`) as widgets
  of their network, without a deploy.

    * The server decides the scope; scope fields in the package are ignored. A new
      widget starts hidden in Widget Access until the admin chooses who can use it.
    * Uploading a package with the slug of one of the network's widgets updates it
      and keeps its access. Widgets of other networks and organizations, system
      widgets and widgets the platform manages (`meta.managed_by`, e.g. installed
      at deploy) cannot be replaced.
    * A declared integration (`integration`, or `meta.integration`) must use an
      installed fetcher (packages never bring code) and can't set the fetcher
      module or an endpoint in its config. It is created or updated with the
      widget, so the organization settings it declares can be configured before
      the widget is used. A new version can't rename or remove it; after it
      commits, the integration's polling schedulers follow its refresh mode and
      interval.
    * An update that would make saved playlist items invalid (e.g. a new required
      option without a default, or a shorter editable text) is refused. It is
      checked under the widget's row lock, which playlist insertions and config
      edits share. The upload endpoint then notifies the playlists using it.
    * Assets are stored in public storage under content-hash keys, and
      `{{asset:category.name}}` placeholders are replaced with their URLs. Assets
      that neither a kept version nor a saved playlist item (e.g. an option's
      copied default) uses are deleted (refused uploads, old versions, deleted
      widgets). Deferred cleanup keys outlive pruned package rows until no saved
      item references them. Storing, installing and deleting assets of a slug
      take a lock on the slug, so they never race.
    * Every upload is kept as a version (the last 10), to download or reinstall.
  """
  import Ecto.Query, only: [from: 2]

  require Logger

  alias Castmill.Repo
  alias Castmill.Widgets
  alias Castmill.Widgets.{AssetStorage, NetworkAccess, PackageProcessor, Schema}

  alias Castmill.Widgets.{
    TextOverrides,
    Widget,
    WidgetConfig,
    WidgetDeferredAsset,
    WidgetPackage,
    WidgetStoredAsset
  }

  alias Castmill.Widgets.Integrations
  alias Castmill.Widgets.Integrations.WidgetIntegration
  alias Castmill.Workers.IntegrationPoller

  @kept_versions 10
  @snapshot_attempts 5
  @max_package_size 10 * 1024 * 1024
  @scope_fields ["is_system", "network_id", "organization_id", "restricted"]

  # Package fields a new version replaces; missing ones are reset.
  @package_fields %{
    "description" => nil,
    "options_schema" => %{},
    "data_schema" => %{},
    "meta" => nil,
    "icon" => nil,
    "small_icon" => nil,
    "aspect_ratio" => nil,
    "webhook_url" => nil,
    "update_interval_seconds" => 60,
    "fonts" => [],
    "assets" => %{},
    "translations" => %{}
  }

  @doc """
  Installs an uploaded package in `network_id`. Options: `:uploaded_by` (user ID),
  `:store` (`fn key, body, content_type -> {:ok, url} | {:error, reason} end`,
  default `Castmill.PublicStorage.put/3`) and `:delete` (`fn key -> :ok | {:error, reason} end`,
  default `Castmill.PublicStorage.delete/1`).

  Returns `{:ok, %{widget: widget, created: boolean, version: integer, warnings: [String.t()]}}`
  or `{:error, reason}`, where reason is a message, a changeset, `:slug_taken`,
  `:invalid_slug`, `:managed_widget`, `{:unknown_fetcher, name}` or
  `{:incompatible, items}` (the saved items the new version would break).
  """
  def install(network_id, %Plug.Upload{} = upload, opts \\ []) do
    with {:ok, content} <- read_package(upload),
         {:ok, widget_data, assets} <- PackageProcessor.process_upload(upload) do
      try do
        do_install(network_id, widget_data, assets, package_attrs(upload, content), opts)
      after
        PackageProcessor.cleanup_assets(assets)
      end
    end
  end

  defp read_package(%Plug.Upload{path: path}) do
    case File.read(path) do
      {:ok, content} when byte_size(content) <= @max_package_size -> {:ok, content}
      {:ok, _content} -> {:error, "Package too large (max: 10.0 MB)"}
      {:error, _reason} -> {:error, "Failed to read uploaded file"}
    end
  end

  defp package_attrs(upload, content) do
    %{
      filename: Path.basename(upload.filename || "widget"),
      content_type: upload.content_type || "application/octet-stream",
      size: byte_size(content),
      sha256: :crypto.hash(:sha256, content) |> Base.encode16(case: :lower),
      content: content
    }
  end

  # Storing a slug's assets, committing its package and deleting its unused assets
  # hold the slug's lock: cleanup can't delete an asset (same content, same key)
  # that a concurrent upload stored and is about to commit. The keys are tracked
  # first (`with_tracked_assets/4`), so a failure or crash can't leave them.
  defp do_install(network_id, widget_data, assets, package, opts) do
    store = Keyword.get(opts, :store, &Castmill.PublicStorage.put/3)
    slug = widget_data["slug"] || slugify(widget_data["name"])
    integration = integration(widget_data)

    with :ok <- valid_slug(slug),
         :ok <- Integrations.validate_integration_meta(integration) do
      widget_data = Map.put(widget_data, "integration", integration)
      keys_to_store = asset_keys_to_store(slug, assets)

      with_tracked_assets(slug, keys_to_store, fn ->
        Repo.transaction(fn ->
          # The network's organizations and the network first, in the global lock
          # order (organizations, network, asset locks, rows) that network
          # deletion and authoring writes follow: before the widget row (locked
          # or inserted, referencing the network), the access policy written for
          # a new widget and the asset locks.
          :ok = NetworkAccess.lock_network(network_id)
          # Its own slug exclusively and, shared, the owners of the other widgets'
          # asset directories it references, which the `widget_asset_dir_refs`
          # trigger takes when the widget row references them: all in slug order
          # up front, so two installs referencing each other's assets don't
          # deadlock.
          widget_data |> asset_dirs() |> key_owners() |> lock_assets(share: true, exclusive: slug)
          assert_tracked(slug, keys_to_store)

          with {:ok, existing} <- replaceable(network_id, slug),
               {:ok, urls, keys} <- store_assets(slug, assets, store) do
            package = Map.put(package, :asset_keys, keys)

            case install_widget(network_id, existing, widget_data, slug, urls, package, opts) do
              {:ok, result, pruned} -> {result, pruned}
              {:error, reason} -> Repo.rollback({reason, keys})
            end
          else
            {:error, reason, keys} -> Repo.rollback({reason, keys})
            {:error, reason} -> Repo.rollback({reason, []})
          end
        end)
      end)
      |> case do
        {:ok, {result, {pruned_keys, pruned_dirs}}} ->
          release_assets(slug, pruned_keys, opts)
          release_unreferenced(pruned_dirs)
          reconcile_polling(result)
          {:ok, result}

        {:error, {reason, keys}} ->
          release_assets(slug, keys, opts)
          {:error, reason}

        {:error, :assets_untracked} ->
          {:error, "The widget's assets are being cleaned up, please try again"}
      end
    end
  end

  # Polling schedulers keep the settings they were created with: after a new
  # version, move them to its refresh mode and interval.
  defp reconcile_polling(%{created: true}), do: :ok

  defp reconcile_polling(%{widget: widget}) do
    integrations = Integrations.list_integrations(widget_id: widget.id)

    reconcile = fn ->
      for integration <- integrations do
        try do
          IntegrationPoller.reconcile_schedulers(integration)
        rescue
          error ->
            Logger.warning(
              "[Widgets.Packages] Could not reconcile polling of integration " <>
                "#{integration.id}: #{inspect(error)}"
            )
        catch
          :exit, reason ->
            Logger.warning(
              "[Widgets.Packages] Could not reconcile polling of integration " <>
                "#{integration.id}: #{inspect(reason)}"
            )
        end
      end
    end

    # Never block (or fail) the upload if the queue is unavailable.
    if Application.get_env(:castmill, :async_poll_scheduling, true),
      do: Task.start(reconcile),
      else: reconcile.()

    :ok
  end

  # The integration the widget will have: the package's `integration`, or the one
  # in its `meta`.
  defp integration(widget_data) do
    case widget_data do
      %{"integration" => integration} -> integration
      %{"meta" => %{"integration" => integration}} -> integration
      _ -> nil
    end
  end

  # Runs in the install transaction, which holds the widget's row lock: playlist
  # items and config edits (which hold a share lock on it) can't save options
  # against the old version while the new one is checked and saved.
  defp install_widget(network_id, existing, widget_data, slug, urls, package, opts) do
    created? = is_nil(existing)

    with {:ok, attrs} <- widget_attrs(widget_data, slug, urls),
         {:ok, changeset} <- changeset(existing, attrs, network_id),
         :ok <- compatible(existing, changeset),
         :ok <- keeps_integrations(existing, changeset),
         {:ok, widget} <- Repo.insert_or_update(changeset),
         {:ok, _} <-
           if(created?,
             do: NetworkAccess.set_access(network_id, widget.id, "hidden"),
             else: {:ok, nil}
           ),
         {:ok, _} <- Integrations.sync_integration_from_meta(widget),
         {:ok, version, pruned_keys, pruned_dirs} <-
           record_version(widget, package, opts[:uploaded_by]) do
      {:ok, %{widget: widget, created: created?, version: version, warnings: warnings(widget)},
       {pruned_keys, pruned_dirs}}
    end
  end

  defp valid_slug(slug) do
    if AssetStorage.valid_slug?(slug), do: :ok, else: {:error, :invalid_slug}
  end

  # Locks the widget with the slug, if any, and returns its current version.
  defp replaceable(network_id, slug) do
    case Repo.one(from(w in Widget, where: w.slug == ^slug, lock: "FOR UPDATE")) do
      nil ->
        {:ok, nil}

      %Widget{network_id: ^network_id} = widget ->
        if managed?(widget), do: {:error, :managed_widget}, else: {:ok, widget}

      _widget ->
        {:error, :slug_taken}
    end
  end

  @doc """
  Takes a transaction lock on a widget slug's assets: storing, committing and
  releasing them hold it, so cleanup never deletes an asset that a concurrent
  write stored but has not committed yet. Pass `:share` to take it shared, as
  writers of rows that reference the slug's assets do (see `lock_assets/2`).
  """
  def lock_slug(slug, mode \\ :exclusive)

  def lock_slug(slug, :exclusive),
    do: Repo.query!("SELECT pg_advisory_xact_lock(hashtext($1))", ["widget-package:#{slug}"])

  def lock_slug(slug, :share),
    do:
      Repo.query!("SELECT pg_advisory_xact_lock_shared(hashtext($1))", ["widget-package:#{slug}"])

  @doc """
  Takes the asset locks (`lock_slug/1`) of `slugs` in a deterministic order, so
  holders of several never deadlock. With `share: true` they are taken shared:
  a writer of rows that will reference the slugs' assets takes them before the
  rows it locks (the order every holder follows: slug, then widget row), since
  the `widget_asset_dir_refs` trigger takes them anyway for newly referenced
  directories. With `quota: organization_id` it then also takes the storage
  quota lock (`Castmill.Quotas.lock_storage/1`) shared by every storage writer,
  so a storage check and the write it allows are serialized. With
  `exclusive: slugs` those slugs are taken exclusively even with `share: true`.
  """
  def lock_assets(slugs, opts \\ []) do
    exclusive = List.wrap(opts[:exclusive])

    (slugs ++ exclusive)
    |> Enum.reject(&is_nil/1)
    |> Enum.uniq()
    |> Enum.sort()
    |> Enum.each(fn slug ->
      lock_slug(slug, if(opts[:share] && slug not in exclusive, do: :share, else: :exclusive))
    end)

    with organization_id when is_binary(organization_id) <- opts[:quota],
         do: Castmill.Quotas.lock_storage(organization_id)

    :ok
  end

  @doc """
  Deletes an organization's own widget (as read before, maybe stale) with its
  playlist items, holding its asset lock so no upload commits a key after its
  keys are collected. The widget is locked and its owner checked again first:
  a concurrent scope change may have moved it to another owner. Returns
  `{:ok, asset_keys}` (release them with `release_assets/3` after commit; they
  are deferred with the deletion, so the daily sweep releases them if that
  doesn't happen), `{:error, :not_found}` or `{:error, reason}`.
  """
  def delete_organization_widget(organization_id, %Widget{} = widget) do
    Repo.transaction(fn ->
      lock_assets([widget.slug])

      with %Widget{} = widget <-
             Widgets.get_organization_widget(organization_id, widget.id, lock: :update),
           asset_keys = asset_keys(widget.id),
           dirs = widget_rows_dirs(widget),
           :ok <- defer_assets(widget.slug, asset_keys),
           {:ok, _} <- Widgets.delete_widget_with_cascade(widget) do
        {asset_keys, dirs}
      else
        nil -> Repo.rollback(:not_found)
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, {asset_keys, dirs}} ->
        # Other widgets' assets its rows referenced (its own are the caller's).
        dirs |> Enum.reject(&(key_owner(&1) == widget.slug)) |> release_unreferenced()
        {:ok, asset_keys}

      error ->
        error
    end
  end

  # The directories a widget's row, drafts, saved playlist items and kept
  # versions reference.
  defp widget_rows_dirs(widget) do
    drafts = Repo.all(from(d in Castmill.Widgets.WidgetDraft, where: d.widget_id == ^widget.id))

    versions =
      Repo.all(from(p in WidgetPackage, where: p.widget_id == ^widget.id, select: p.asset_dirs))

    configs =
      Repo.all(
        from(c in WidgetConfig,
          where: c.widget_id == ^widget.id,
          select: %WidgetConfig{options: c.options, data: c.data}
        )
      )

    Enum.flat_map([widget | drafts ++ configs], &referenced_dirs/1)
    |> Enum.concat(List.flatten(versions))
    |> Enum.uniq()
  end

  @doc """
  Calls `snapshot` (returning `{value, asset_keys}`) holding the asset locks of
  `slugs` and of the slugs owning its keys, so the keys can't be released before
  the caller's transaction commits its use. Locks are only ever taken in slug
  order (`lock_assets/2`) and before any row the snapshot locks: when the
  snapshot reveals an owner not locked yet, the locks taken here (asset and
  row locks) are released (rolled back to a savepoint) and it starts over with
  all the owners known so far. The last of `@snapshot_attempts` attempts takes
  the missing locks anyway (PostgreSQL detects a resulting deadlock).

  The snapshot may lock rows (released with the savepoint too) and, as a
  1-arity function, gets the set of slugs whose locks are held: a write in it
  that references stored assets (taking their owners' locks, see the
  `widget_asset_dir_refs` triggers) should wait until their owners are among
  them, returning the keys meanwhile. `opts` are those of `lock_assets/2`
  (`share`, `exclusive`, `quota`), applied to `slugs`; discovered owners are
  locked like the other `slugs`. The storage quota lock (`quota:`) is taken
  last, once the slug set is settled: holding it while waiting for a
  discovered owner could deadlock with that owner's storage writers.
  """
  def lock_snapshot(snapshot, slugs \\ [], opts \\ []) do
    snapshot = if is_function(snapshot, 1), do: snapshot, else: fn _locked -> snapshot.() end
    slugs = owner_set(slugs ++ List.wrap(opts[:exclusive]))
    {quota, opts} = Keyword.pop(opts, :quota)

    Repo.query!("SAVEPOINT widget_lock_snapshot")
    result = do_lock_snapshot(snapshot, slugs, opts, @snapshot_attempts)
    Repo.query!("RELEASE SAVEPOINT widget_lock_snapshot")
    if is_binary(quota), do: Castmill.Quotas.lock_storage(quota)
    result
  end

  defp do_lock_snapshot(snapshot, slugs, opts, attempts) do
    lock_assets(MapSet.to_list(slugs), opts)
    take_snapshot(snapshot, slugs, opts, attempts)
  end

  defp take_snapshot(snapshot, locked, opts, attempts) do
    {_value, keys} = result = snapshot.(locked)
    missing = MapSet.difference(owner_set(key_owners(keys)), locked)

    cond do
      MapSet.size(missing) == 0 ->
        result

      # Out of attempts: take them after the held ones (and the snapshot's rows).
      attempts <= 1 ->
        lock_assets(MapSet.to_list(missing), share: opts[:share])
        take_snapshot(snapshot, MapSet.union(locked, missing), opts, attempts)

      true ->
        Repo.query!("ROLLBACK TO SAVEPOINT widget_lock_snapshot")
        do_lock_snapshot(snapshot, MapSet.union(locked, missing), opts, attempts - 1)
    end
  end

  defp owner_set(slugs), do: slugs |> Enum.reject(&is_nil/1) |> MapSet.new()

  defp key_owners(keys), do: keys |> Enum.map(&key_owner/1) |> Enum.reject(&is_nil/1)

  @doc "The slug whose asset lock guards a storage key (the slug it was stored for)."
  def key_owner("widget-assets/" <> rest) do
    case String.split(rest, "/", parts: 2) do
      [slug, _path] when slug != "" -> slug
      _ -> nil
    end
  end

  def key_owner(_key), do: nil

  @doc "Whether the platform manages the widget (e.g. installs it at deploy)."
  def managed?(%Widget{meta: %{"managed_by" => by}}) when is_binary(by) and by != "", do: true
  def managed?(_widget), do: false

  defp store_assets(slug, %{files: files}, store) when map_size(files) > 0 do
    Enum.reduce_while(files, {:ok, %{}, []}, fn {path, info}, {:ok, urls, keys} ->
      case store_asset(slug, path, File.read!(info.path), info.type, store) do
        {:ok, url, key} ->
          {:cont, {:ok, Map.put(urls, path, url), [key | keys]}}

        {:error, reason} ->
          {:halt, {:error, "Failed to store asset #{path}: #{inspect(reason)}", keys}}
      end
    end)
  end

  defp store_assets(_slug, _assets, _store), do: {:ok, %{}, []}

  # The keys `store_assets/3` stores the package's assets under.
  defp asset_keys_to_store(slug, %{files: files}),
    do: for({path, info} <- files, do: asset_key(slug, path, File.read!(info.path)))

  defp asset_keys_to_store(_slug, _assets), do: []

  @doc """
  Stores one asset of a widget (`path` as in its package, e.g.
  `assets/images/logo.png`) in public storage under a content-hash key: same
  content, same key, so unchanged assets are stored once and a key's content
  never changes. Call it holding `lock_slug/1`. Returns `{:ok, url, key}` or
  `{:error, reason}`.
  """
  def store_asset(slug, path, body, content_type, store \\ &Castmill.PublicStorage.put/3) do
    key = asset_key(slug, path, body)

    with {:ok, url} <- store.(key, body, content_type), do: {:ok, url, key}
  end

  @doc """
  The content-hash storage key `store_asset/5` stores an asset under. Raises
  `ArgumentError` when `slug` or `path` would make a key outside the slug's
  directory (callers validate both first).
  """
  def asset_key(slug, path, body) do
    hash = :crypto.hash(:sha256, body) |> Base.encode16(case: :lower) |> binary_part(0, 16)
    key = "widget-assets/#{slug}/#{hash}/#{String.replace_prefix(path, "assets/", "")}"

    if Castmill.PublicStorage.valid_key?(key) and key_owner(key) == slug,
      do: key,
      else: raise(ArgumentError, "invalid widget asset #{inspect(slug)} #{inspect(path)}")
  end

  @doc """
  Deletes a deleted widget's local assets directory
  (`AssetStorage.delete_assets/1`) and the storage it counted in, when it is a
  clone's copy (`AssetStorage.stored_key/1`), unless a widget has the slug
  (again). Checked holding the name lock (`Widget.lock_names/1`), which writers
  of the directory (clones, ZIP uploads) take when inserting their widget and
  hold until it commits, so a directory being written for a new widget of the
  slug is never deleted. (Taking the slug's asset lock instead would make those
  writers take an asset lock after the name lock, against the lock order.)
  """
  def delete_local_assets(slug) do
    if AssetStorage.valid_slug?(slug), do: do_delete_local_assets(slug)
    :ok
  end

  # Slugs that cannot be directory names (`AssetStorage.valid_slug?/1`, e.g.
  # nil) never have a local assets directory.
  defp do_delete_local_assets(slug) do
    {:ok, :ok} =
      Repo.transaction(fn ->
        Widget.lock_names()

        unless Repo.exists?(from(w in Widget, where: w.slug == ^slug)) do
          AssetStorage.delete_assets(slug)
          key = AssetStorage.stored_key(slug)
          Repo.delete_all(from(a in WidgetStoredAsset, where: a.key == ^key))
        end

        :ok
      end)

    :ok
  end

  @doc """
  Deletes the local assets directories (`delete_local_assets/1`) that no
  widget has and that were not modified for `max_age_hours`: left by a write
  that failed or died before its widget committed. Run daily.
  """
  def release_orphaned_local_assets(max_age_hours \\ 24) do
    base = AssetStorage.assets_base_dir()
    cutoff = System.os_time(:second) - max_age_hours * 3600

    slugs =
      case File.ls(base) do
        {:ok, names} -> Enum.filter(names, &AssetStorage.valid_slug?/1)
        {:error, _reason} -> []
      end

    used = MapSet.new(Repo.all(from(w in Widget, where: w.slug in ^slugs, select: w.slug)))

    slugs
    |> Enum.reject(&MapSet.member?(used, &1))
    |> Enum.filter(fn slug ->
      case File.stat(Path.join(base, slug), time: :posix) do
        {:ok, %File.Stat{type: :directory, mtime: mtime}} -> mtime < cutoff
        _ -> false
      end
    end)
    |> Enum.each(&delete_local_assets/1)
  end

  @doc """
  Deletes the assets among `keys` that no kept version, widget draft or saved
  playlist item of any widget uses (clones share keys; call it after the
  transaction that stopped using them commits), holding the asset locks of the
  slugs owning them. Takes the `:delete` option of `install/3`.

  Returns `:ok`, or `{:error, {:not_deleted, keys}}` when deleting some unused
  keys failed. Those are recorded as a `Castmill.StorageCleanups` row
  (`"widget_asset_keys"`), retried until deleted, unless `retry: false` (the
  caller retries them itself).
  """
  def release_assets(slug, keys, opts \\ []) do
    delete = Keyword.get(opts, :delete, &Castmill.PublicStorage.delete/1)

    Repo.transaction(fn ->
      # Deferred keys may be owned by other slugs: lock their owners too.
      owners = [slug | key_owners(keys)]

      {keys, _keys} =
        lock_snapshot(
          fn ->
            keys = Enum.uniq(keys ++ deferred_asset_keys(owners))
            {keys, keys}
          end,
          owners
        )

      defer_assets(slug, keys)

      used = used_keys(keys)

      unused = Enum.reject(keys, &MapSet.member?(used, &1))
      saved = kept_keys(unused)

      Enum.reject(keys, fn key ->
        cond do
          MapSet.member?(used, key) ->
            forget_deferred_assets([key])
            true

          MapSet.member?(saved, key) ->
            true

          true ->
            case delete.(key) do
              :ok ->
                forget_deferred_assets([key])
                Repo.delete_all(from(a in WidgetStoredAsset, where: a.key == ^key))
                true

              other ->
                Logger.warning(
                  "[Widgets.Packages] Could not delete asset #{key}: #{inspect(other)}"
                )

                false
            end
        end
      end)
    end)
    |> case do
      {:ok, []} ->
        :ok

      {:ok, failed} ->
        if Keyword.get(opts, :retry, true),
          do:
            Castmill.StorageCleanups.record([
              {"widget_asset_keys", %{"slug" => slug, "keys" => failed}}
            ])

        {:error, {:not_deleted, failed}}

      {:error, reason} ->
        {:error, reason}
    end
  end

  # The keys among `keys` a kept version or draft uses (both `asset_keys`
  # columns have GIN indexes for the overlap test).
  defp used_keys([]), do: MapSet.new()

  defp used_keys(keys) do
    from(p in WidgetPackage,
      where: fragment("? && ?", p.asset_keys, type(^keys, {:array, :string})),
      select: p.asset_keys
    )
    |> Repo.all()
    |> Kernel.++(
      Repo.all(
        from(d in Castmill.Widgets.WidgetDraft,
          where: fragment("? && ?", d.asset_keys, type(^keys, {:array, :string})),
          select: d.asset_keys
        )
      )
    )
    |> List.flatten()
    |> MapSet.new()
  end

  @doc """
  Retries the deferred keys of the owners of `dirs` (`asset_dirs/1`) with
  `release_assets/3`: call it after a write that stopped referencing them
  commits, since keys kept only because something referenced them are released
  only when their owner's deferred keys are retried.
  """
  def release_unreferenced(dirs) do
    dirs |> key_owners() |> Enum.uniq() |> Enum.each(&release_assets(&1, []))
  end

  @doc """
  Retries every slug's deferred keys (`release_assets/3`). Run daily: it
  releases keys kept only because a reference that is gone now held them,
  whatever write removed it (e.g. a saved playlist item's options).
  """
  def release_deferred_assets do
    from(a in WidgetDeferredAsset, distinct: true, select: a.slug)
    |> Repo.all()
    |> Enum.each(&release_assets(&1, []))
  end

  @doc """
  The public storage keys a widget's kept versions and draft use (release them
  with `release_assets/3` after deleting the widget).
  """
  def asset_keys(widget_id) do
    from(p in WidgetPackage, where: p.widget_id == ^widget_id, select: p.asset_keys)
    |> Repo.all()
    |> Kernel.++(
      Repo.all(
        from(d in Castmill.Widgets.WidgetDraft,
          where: d.widget_id == ^widget_id,
          select: d.asset_keys
        )
      )
    )
    |> List.flatten()
    |> Enum.uniq()
  end

  @doc """
  Tracks `keys` about to be stored for `slug` as deferred, so a write that
  stores them and then fails or dies before committing its use can't leave
  them behind: the next release of the slug, or the daily
  `release_deferred_assets/0`, deletes them unless something uses them. Call
  it before (outside) the transaction that stores the keys, so it commits
  whatever that transaction does. That transaction holds the slug's asset
  lock while storing and committing, so a release waits for it.
  """
  def track_assets(slug, keys), do: defer_assets(slug, keys)

  @doc """
  Runs `transaction` (a function running the transaction that stores `keys`
  for `slug` holding the slug's asset lock) with the keys tracked first
  (`track_assets/2`). `transaction` must call `assert_tracked/2` once it holds
  the lock: a release that ran between tracking and locking found the keys
  unused and forgot them, so they are tracked again and `transaction` retried
  (up to `attempts` times, then `{:error, :assets_untracked}`). A stored key
  thus keeps its tracker until the write using it commits.
  """
  def with_tracked_assets(slug, keys, transaction, attempts \\ 3)

  def with_tracked_assets(_slug, [], transaction, _attempts), do: transaction.()

  def with_tracked_assets(slug, keys, transaction, attempts) do
    track_assets(slug, keys)

    case transaction.() do
      {:error, :assets_untracked} when attempts > 1 ->
        with_tracked_assets(slug, keys, transaction, attempts - 1)

      result ->
        result
    end
  end

  @doc """
  Rolls back with `:assets_untracked` unless every key in `keys` is still
  tracked for `slug` (see `with_tracked_assets/4`). Call it holding the slug's
  asset lock, which releases hold while forgetting trackers.
  """
  def assert_tracked(_slug, []), do: :ok

  def assert_tracked(slug, keys) do
    keys = Enum.uniq(keys)

    tracked =
      Repo.aggregate(
        from(a in WidgetDeferredAsset, where: a.slug == ^slug and a.key in ^keys),
        :count
      )

    if tracked == length(keys), do: :ok, else: Repo.rollback(:assets_untracked)
  end

  # Deferred keys are kept under the releasing slug and the slug owning them, so
  # either one's next release retries them.
  defp defer_assets(_slug, []), do: :ok

  defp defer_assets(slug, keys) do
    entries =
      for key <- Enum.uniq(keys),
          owner <- Enum.uniq(Enum.reject([slug, key_owner(key)], &is_nil/1)),
          do: %{slug: owner, key: key}

    Repo.insert_all(WidgetDeferredAsset, entries,
      on_conflict: :nothing,
      conflict_target: [:slug, :key]
    )

    :ok
  end

  defp deferred_asset_keys(slugs) do
    from(a in WidgetDeferredAsset, where: a.slug in ^List.wrap(slugs), select: a.key)
    |> Repo.all()
  end

  defp forget_deferred_assets(keys) do
    Repo.delete_all(from(a in WidgetDeferredAsset, where: a.key in ^keys))

    :ok
  end

  # The keys among `keys` whose content-hash directory is still present
  # (`missing_asset_dirs/1`): another key in it is used (files with the same
  # content are kept together), or saved playlist items, widget rows or draft
  # documents of any widget reference it (clones share keys), e.g. an asset URL
  # the playlist editor copied from an option's default, a clone's icon copied
  # from its source, or a URL an op wrote into another draft. Kept deferred, so
  # a later release retries them. The same unit ops check before referencing.
  defp kept_keys([]), do: MapSet.new()

  defp kept_keys(keys) do
    missing =
      keys |> Enum.map(&asset_dir/1) |> Enum.uniq() |> missing_asset_dirs() |> MapSet.new()

    keys |> Enum.reject(&MapSet.member?(missing, asset_dir(&1))) |> MapSet.new()
  end

  defp asset_dir(key),
    do: key |> String.split("/") |> Enum.take(3) |> Enum.join("/") |> Kernel.<>("/")

  # A stored key's content-hash directory, inside a URL or a key (`asset_key/3`).
  @asset_dir ~r"widget-assets/[^/\"\\\s?#]+/[0-9a-f]{16}/"
  # The `widget_asset_dir_refs` triggers (`missing_asset_dirs/1`) match the
  # same pattern in PostgreSQL.

  @doc """
  The content-hash directories (`widget-assets/<slug>/<hash>/`) of the stored
  assets `term` (any JSON value) references by URL or key: the unit
  `release_assets/3` keeps while anything references it. Their owners
  (`key_owner/1`) guard them, so `lock_snapshot/2` takes their locks.
  """
  def asset_dirs(term) do
    Regex.scan(@asset_dir, Jason.encode!(term)) |> List.flatten() |> Enum.uniq()
  end

  # Where a directory is in use: a key of a kept version or draft, a directory
  # a kept version's widget row referenced, or text of saved playlist items,
  # widget rows or draft documents.
  @dir_sources [
    {WidgetPackage, [:asset_keys, :asset_dirs]},
    {Castmill.Widgets.WidgetDraft,
     [
       :asset_keys,
       :template,
       :options_schema,
       :data_schema,
       :fonts,
       :fixtures,
       :translations,
       :settings
     ]},
    {WidgetConfig, [:options, :data]},
    {Widget,
     [
       :icon,
       :small_icon,
       :fonts,
       :template,
       :options_schema,
       :data_schema,
       :assets,
       :translations
     ]}
  ]

  @doc """
  The directories (`asset_dirs/1`) a widget row, draft or saved playlist item
  references: deleting or rewriting it may release them
  (`release_unreferenced/1`).
  """
  def referenced_dirs(%schema{} = row) do
    for({^schema, fields} <- @dir_sources, field <- fields, field != :asset_keys, do: field)
    |> then(&Map.take(row, &1))
    |> asset_dirs()
  end

  @doc """
  The directories among `dirs` (`asset_dirs/1`) whose assets were released:
  no kept version or draft uses a key in them and nothing references them.
  Call it holding their owners' locks.
  """
  def missing_asset_dirs(dirs) do
    dirs = Enum.uniq(dirs)

    # `widget_asset_dir_refs` indexes the directories each row of the
    # `@dir_sources` references, kept by triggers in the writing transaction.
    # A write adding a reference share-locks its owner (`lock_slug/1`) until
    # commit, so holders of the owners' locks see it once committed.
    kept =
      Repo.query!(
        "SELECT DISTINCT dir FROM widget_asset_dir_refs WHERE dir = ANY($1)",
        [dirs]
      ).rows
      |> List.flatten()
      |> MapSet.new()

    Enum.reject(dirs, &MapSet.member?(kept, &1))
  end

  @doc false
  # The tables and columns whose writes maintain `widget_asset_dir_refs`.
  def dir_sources, do: @dir_sources

  defp widget_attrs(widget_data, slug, urls) do
    integration = widget_data["integration"]
    meta = Map.drop(widget_data["meta"] || %{}, ["managed_by", "integration"])
    meta = if is_map(integration), do: Map.put(meta, "integration", integration), else: meta

    data =
      widget_data
      |> Map.drop(["integration" | @scope_fields])
      |> Map.put("slug", slug)
      |> Map.put("meta", if(meta == %{}, do: nil, else: meta))

    with {:ok, data} <- PackageProcessor.resolve_asset_references(data, &Map.get(urls, &1)),
         {:ok, fonts} <- fonts(data, urls) do
      data =
        data
        |> put_asset_url("icon", urls)
        |> put_asset_url("small_icon", urls)
        |> then(&if(fonts == [], do: &1, else: Map.put(&1, "fonts", fonts)))

      {:ok, Map.merge(@package_fields, data)}
    end
  end

  # An icon given as a path in the package (e.g. "assets/icons/icon.svg").
  defp put_asset_url(data, field, urls) do
    case Map.fetch(urls, data[field] || "") do
      {:ok, url} -> Map.put(data, field, url)
      :error -> data
    end
  end

  defp fonts(data, urls) do
    data
    |> AssetStorage.font_entries(&Map.get(urls, &1))
    |> Enum.reduce_while({:ok, []}, fn
      %{"url" => nil, "path" => path}, _acc -> {:halt, {:error, "Unknown font asset #{path}"}}
      font, {:ok, fonts} -> {:cont, {:ok, [Map.delete(font, "path") | fonts]}}
    end)
    |> case do
      {:ok, fonts} -> {:ok, Enum.reverse(fonts)}
      error -> error
    end
  end

  defp changeset(nil, attrs, network_id) do
    %Widget{}
    |> Widget.changeset(attrs)
    |> Widget.scope_changeset(%{is_system: false, network_id: network_id})
    |> valid_changeset()
  end

  defp changeset(%Widget{} = widget, attrs, _network_id) do
    widget |> Widget.changeset(attrs) |> valid_changeset()
  end

  defp valid_changeset(%Ecto.Changeset{valid?: true} = changeset), do: {:ok, changeset}
  defp valid_changeset(changeset), do: {:error, changeset}

  defp compatible(nil, _changeset), do: :ok

  defp compatible(%Widget{} = widget, changeset) do
    updated = Ecto.Changeset.apply_changes(changeset)

    case incompatible_items(widget.id, updated) do
      [] -> :ok
      items -> {:error, {:incompatible, items}}
    end
  end

  # A new version can't rename or remove the integration the widget has: its
  # organizations' credentials, cached data and polling belong to it.
  defp keeps_integrations(nil, _changeset), do: :ok

  defp keeps_integrations(%Widget{id: widget_id}, changeset) do
    name =
      case get_in(Ecto.Changeset.get_field(changeset, :meta) || %{}, ["integration"]) do
        %{} = integration -> Map.get(integration, "name") || "default"
        _ -> nil
      end

    existing =
      Repo.all(from(i in WidgetIntegration, where: i.widget_id == ^widget_id, select: i.name))

    case existing -- [name] do
      [] ->
        :ok

      names ->
        {:error,
         "This version can't rename or remove the widget's integration " <>
           Enum.map_join(names, ", ", &~s("#{&1}"))}
    end
  end

  @doc """
  The saved playlist items of `widget_id` that would be invalid with `widget`'s
  options and data schemas and editable texts.
  """
  def incompatible_items(widget_id, %Widget{} = widget) do
    reserved? = TextOverrides.reserved?(widget)

    from(wc in WidgetConfig,
      join: pi in assoc(wc, :playlist_item),
      join: p in assoc(pi, :playlist),
      where: wc.widget_id == ^widget_id,
      order_by: [asc: p.name, asc: pi.id],
      select: %{
        options: wc.options,
        data: wc.data,
        playlist_id: p.id,
        playlist_name: p.name,
        organization_id: p.organization_id
      }
    )
    |> Repo.all()
    |> Enum.flat_map(fn item ->
      options = item.options || %{}

      error =
        with {:ok, _} <- Schema.validate_data(widget.options_schema || %{}, options),
             {:ok, _} <- validate_saved_data(widget.data_schema || %{}, item.data),
             :ok <-
               if(reserved?, do: TextOverrides.validate(options["overrides"], widget), else: :ok) do
          nil
        else
          {:error, message} -> to_string(message)
        end

      if error,
        do: [item |> Map.drop([:options, :data]) |> Map.put(:error, error)],
        else: []
    end)
  end

  # Like WidgetConfig.changeset/2, which doesn't validate absent data.
  defp validate_saved_data(_schema, nil), do: {:ok, nil}
  defp validate_saved_data(schema, data), do: Schema.validate_data(schema, data)

  @doc """
  Records `package` (`filename`, `content_type`, `size`, `sha256`, `content`,
  `asset_keys`) as the next version of `widget` (the saved row) and drops the
  versions it no longer keeps. The version also keeps the directories of the
  stored assets the row references (`referenced_dirs/1`), such as another
  widget's assets used by URL, so they stay while it is kept. Run it in the transaction that saves the version, holding the
  slug's lock. Returns `{:ok, version, pruned_keys, pruned_dirs}`: after commit,
  release the asset keys of the dropped versions with `release_assets/3` and
  the directories they referenced with `release_unreferenced/1`.
  """
  def record_version(widget, package, uploaded_by) do
    version =
      (Repo.one(
         from(p in WidgetPackage, where: p.widget_id == ^widget.id, select: max(p.version))
       ) ||
         0) + 1

    %WidgetPackage{widget_id: widget.id, version: version, uploaded_by_id: uploaded_by}
    |> Ecto.Changeset.change(Map.put(package, :asset_dirs, referenced_dirs(widget)))
    |> Repo.insert()
    |> case do
      {:ok, _package} ->
        {_count, pruned} =
          Repo.delete_all(
            from(p in WidgetPackage,
              where: p.widget_id == ^widget.id and p.version <= ^(version - @kept_versions),
              select: {p.asset_keys, p.asset_dirs}
            )
          )

        {keys, dirs} = Enum.unzip(pruned)
        pruned_keys = List.flatten(keys)
        defer_assets(widget.slug, pruned_keys)
        {:ok, version, pruned_keys, dirs |> List.flatten() |> Enum.uniq()}

      error ->
        error
    end
  end

  defp warnings(widget), do: Widgets.Validation.template_warnings(widget)

  @doc "The kept versions of a widget's package, newest first, without their content."
  def list_versions(widget_id) do
    from(p in WidgetPackage,
      where: p.widget_id == ^widget_id,
      order_by: [desc: p.version],
      select: %{
        version: p.version,
        filename: p.filename,
        size: p.size,
        sha256: p.sha256,
        uploaded_by_id: p.uploaded_by_id,
        inserted_at: p.inserted_at
      }
    )
    |> Repo.all()
  end

  @doc "The latest package version of each of `widget_ids`: `%{widget_id => %{version, inserted_at}}`."
  def latest_versions([]), do: %{}

  def latest_versions(widget_ids) do
    latest =
      from(p in WidgetPackage,
        where: p.widget_id in ^widget_ids,
        group_by: p.widget_id,
        select: %{widget_id: p.widget_id, version: max(p.version)}
      )

    from(p in WidgetPackage,
      join: l in subquery(latest),
      on: l.widget_id == p.widget_id and l.version == p.version,
      select: {p.widget_id, %{version: p.version, inserted_at: p.inserted_at}}
    )
    |> Repo.all()
    |> Map.new()
  end

  @doc "A kept package version, with its content, or nil."
  def get_version(widget_id, version) do
    Repo.get_by(WidgetPackage, widget_id: widget_id, version: version)
  end

  @doc """
  Deletes an uploaded network widget of `network_id` that no playlist uses, and the
  assets of its packages. Returns `{:ok, widget}`, `{:error, :not_found}`,
  `{:error, :managed_widget}` or `{:error, {:in_use, organization_ids}}`. Takes the
  `:delete` option of `install/3`.
  """
  def delete_network_widget(network_id, widget_id, opts \\ []) do
    case get_widget(widget_id) do
      %Widget{network_id: ^network_id, slug: slug} = widget ->
        # The widget's row lock, held until it is deleted, makes playlist insertions
        # (which hold a share lock on it) wait, so the usage check stays true.
        Repo.transaction(fn ->
          lock_slug(slug)

          with %Widget{network_id: ^network_id} = widget <- lock_widget(widget.id),
               false <- managed?(widget),
               [] <- using_organizations(widget.id) do
            keys = Enum.uniq(asset_keys(widget.id) ++ deferred_asset_keys(slug))

            defer_assets(slug, keys)

            case Widgets.delete_widget_with_cascade(widget) do
              {:ok, deleted} -> {deleted, keys}
              {:error, reason} -> Repo.rollback(reason)
            end
          else
            true -> Repo.rollback(:managed_widget)
            [_ | _] = organization_ids -> Repo.rollback({:in_use, organization_ids})
            _ -> Repo.rollback(:not_found)
          end
        end)
        |> case do
          {:ok, {deleted, keys}} ->
            release_assets(slug, keys, opts)
            {:ok, deleted}

          error ->
            error
        end

      _ ->
        {:error, :not_found}
    end
  end

  defp lock_widget(widget_id) do
    Repo.one(from(w in Widget, where: w.id == ^widget_id, lock: "FOR UPDATE"))
  end

  @doc """
  Notifies the playlists using `widget_id` (their devices and automations) that
  the widget changed, after a new version commits.
  """
  def notify_playlists(widget_id) do
    widget_id
    |> using_playlists()
    |> Enum.each(&CastmillWeb.PlaylistController.notify_devices_of_playlist_update/1)
  end

  @doc "The IDs of the playlists with items of `widget_id`."
  def using_playlists(widget_id) do
    from(wc in WidgetConfig,
      join: pi in assoc(wc, :playlist_item),
      where: wc.widget_id == ^widget_id,
      distinct: true,
      select: pi.playlist_id
    )
    |> Repo.all()
  end

  defp get_widget(widget_id) do
    case Integer.parse(to_string(widget_id)) do
      {id, ""} -> Repo.get(Widget, id)
      _ -> nil
    end
  end

  defp using_organizations(widget_id) do
    from(wc in WidgetConfig,
      join: pi in assoc(wc, :playlist_item),
      join: p in assoc(pi, :playlist),
      where: wc.widget_id == ^widget_id,
      distinct: true,
      select: p.organization_id
    )
    |> Repo.all()
  end

  @doc "A slug for a widget name (lowercase letters, digits and dashes; may be empty)."
  def slugify(name) when is_binary(name) do
    name
    |> String.downcase()
    |> String.replace(~r/[^a-z0-9\s-]/, "")
    |> String.replace(~r/\s+/, "-")
    |> String.trim("-")
  end

  def slugify(_name), do: ""
end
