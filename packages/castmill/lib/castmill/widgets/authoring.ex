defmodule Castmill.Widgets.Authoring do
  @moduledoc """
  Organization widget authoring (the dashboard designer and MCP tools): a
  server-side draft per widget, edited only through ops, and published as a new
  version of the widget. Players only ever see published versions. See
  `agents/systems/WIDGET-AUTHORING.md`.

    * Only an organization's own widgets have drafts; system and network widgets
      are cloned instead (`clone/4`). Callers authorize the actor (widgets
      `:create`/`:update`); functions here check that the organization owns the
      widget.
    * `apply_ops/5` is the only write path of a draft's document (see
      `Castmill.Widgets.Authoring.Ops`). Each write increments the revision; a
      write based on an older revision is rebased when what it touches is
      disjoint from the writes since, otherwise it fails with
      `{:error, :conflict, current_draft}`.
    * Every write returns the draft's validation report (`report/1`) and is
      broadcast on `widget_designer:<widget_id>`.
    * `publish/4` compiles the draft (strips `$id`s, resolves `{{asset:...}}`
      placeholders), refuses it if it has validation errors or would break saved
      playlist items, saves the widget and a package version, and notifies the
      playlists using it (`Castmill.Widgets.Packages`).
    * New widgets are unpublished, so playlists can't use them before their
      first publish.
  """
  import Ecto.Query, only: [from: 2]

  alias Castmill.Repo
  alias Castmill.Text
  alias Castmill.Widgets

  alias Castmill.Widgets.{
    AssetStorage,
    PackageProcessor,
    Packages,
    Validation,
    Widget,
    WidgetDraft,
    WidgetDraftOp,
    WidgetPackage,
    WidgetStoredAsset
  }

  alias Castmill.Widgets.Authoring.{Ops, Starters}

  # Writes kept to rebase on; a write based on an older revision conflicts.
  @kept_ops 100
  @default_fixture "Default"
  @settings ~w(description aspect_ratio update_interval_seconds)
  @schemas ~w(options_schema data_schema)
  @max_label_length 255
  # Object keys anywhere in a draft: each must fit, with its JSON pointer, in
  # one page of a size-capped (MCP) read, so every entry stays addressable.
  @max_key_bytes 1_000
  # Template node nesting (`Ops.within_depth?/1`).
  @max_depth Castmill.Widgets.TemplateLint.table()["limits"]["templateDepth"]
  # The template of a widget until its first publish (players never get it).
  @unpublished_template %{"type" => "group", "components" => []}

  @doc """
  Creates an unpublished organization widget and its draft. `attrs` (string or
  atom keys): `name` (made unique), optional `description` and `aspect_ratio`,
  and either `starter` (a `Starters` id) or the draft's `template`,
  `options_schema`, `data_schema`, `fonts`, `translations`, `fixtures`,
  `active_fixture` and `settings`.

  The draft is saved even when it has validation errors (it can't be published
  until they are fixed), but must fit the budget of ops (`Ops.check_budget/1`).
  Returns `{:ok, %{widget, draft, report}}` or `{:error, reason}`
  (`:unknown_starter`, `{:invalid_document, message}`, a changeset).
  """
  def create_widget(organization_id, actor_id, attrs) do
    attrs = Map.new(attrs, fn {key, value} -> {to_string(key), value} end)

    with {:ok, document} <- initial_document(attrs),
         :ok <- validate_document(document),
         :ok <- within_budget(document) do
      Repo.transaction(fn ->
        lock_organization(organization_id)

        with {:error, reason} <- hold_assets(referenced_dirs(document)),
             do: Repo.rollback(reason)

        insert = fn name, slug ->
          widget_attrs = %{
            "name" => name,
            "slug" => slug,
            "description" => document["settings"]["description"],
            "aspect_ratio" => document["settings"]["aspect_ratio"],
            "template" => @unpublished_template
          }

          {widget_attrs, nil}
        end

        with {:ok, widget, nil} <- insert_named_widget(organization_id, attrs["name"], insert),
             {:ok, draft} <- insert_draft(widget, document, [], actor_id) do
          {widget, draft}
        else
          {:error, reason} -> Repo.rollback(reason)
        end
      end)
      |> case do
        {:ok, {widget, draft}} -> {:ok, %{widget: widget, draft: draft, report: report(draft)}}
        error -> error
      end
    end
  end

  defp initial_document(%{"starter" => starter_id} = attrs) when is_binary(starter_id) do
    case Starters.get(starter_id) do
      {:ok, starter} ->
        {:ok, put_settings(Starters.document(starter), attrs)}

      :error ->
        {:error, :unknown_starter}
    end
  end

  defp initial_document(attrs) do
    document = %{
      "template" => attrs["template"],
      "options_schema" => attrs["options_schema"] || %{},
      "data_schema" => attrs["data_schema"] || %{},
      "translations" => attrs["translations"] || %{},
      "fonts" => attrs["fonts"] || [],
      "assets" => %{},
      "fixtures" => attrs["fixtures"] || [default_fixture()],
      "active_fixture" => attrs["active_fixture"],
      "settings" => attrs["settings"] || %{}
    }

    {:ok, put_settings(document, attrs)}
  end

  # The name, description and aspect ratio given at creation; the first fixture
  # is active by default. Malformed sections are left for validate_document/1.
  defp put_settings(document, attrs) do
    document
    |> Map.update!("settings", fn
      %{} = settings -> Map.merge(settings, Map.take(attrs, ["description", "aspect_ratio"]))
      settings -> settings
    end)
    |> Map.update!("active_fixture", fn
      nil ->
        case document["fixtures"] do
          [%{"name" => name} | _] -> name
          _ -> nil
        end

      name ->
        name
    end)
  end

  @doc """
  The draft of an organization's own widget, created from its published version
  on first access. Returns `{:ok, draft}` or `{:error, :not_found}`.
  """
  def get_draft(organization_id, widget_id),
    do: with_own_widget(organization_id, widget_id, :share, &ensure_draft/1)

  @doc """
  Applies `ops` (see `Castmill.Widgets.Authoring.Ops`) to the draft of an
  organization's widget, atomically, as `actor_id`. `base_revision` is the
  revision the ops were made on.

  Returns `{:ok, %{draft, report, assigned_ids}}` (`assigned_ids`: the `$id`s
  given to added nodes), `{:error, :conflict, current_draft}` (the ops touch what
  changed since `base_revision`, or it is too old to rebase on),
  `{:error, :not_found}`, `{:error, {:invalid_op, index, message}}` or
  `{:error, {:invalid_document, message}}`.
  """
  def apply_ops(organization_id, actor_id, widget_id, base_revision, ops)
      when is_integer(base_revision) do
    with %Widget{slug: slug} <-
           Widgets.get_organization_widget(organization_id, widget_id) || {:error, :not_found} do
      Repo.transaction(fn ->
        lock_organization(organization_id)

        # Ops may make the draft reference stored assets of any widget by URL or
        # key: the draft is read and the ops applied holding the asset locks of
        # those assets' owners (they come after the organization's lock in the
        # lock order), held until commit, so the assets can't be released before
        # the write commits.
        {result, _dirs} =
          Packages.lock_snapshot(
            &ops_snapshot(organization_id, widget_id, base_revision, ops, &1),
            [slug]
          )

        with {:ok, {draft, document, touched, ids, added_dirs, removed_dirs}} <- result,
             :ok <- assets_present(added_dirs),
             {:ok, draft} <- write(draft, document, ops, touched, actor_id) do
          {draft, ids, removed_dirs}
        else
          {:conflict, draft} -> Repo.rollback({:conflict, draft})
          {:error, reason} -> Repo.rollback(reason)
        end
      end)
    end
    |> case do
      {:ok, {draft, ids, removed_dirs}} ->
        Packages.release_unreferenced(removed_dirs)
        # The ops don't carry the `$id`s given to new nodes: clients refetch.
        broadcast(draft, if(ids == [], do: ops, else: nil), actor_id)
        {:ok, %{draft: draft, report: report(draft), assigned_ids: ids}}

      {:error, {:conflict, draft}} ->
        {:error, :conflict, draft}

      error ->
        error
    end
  end

  def apply_ops(_organization_id, _actor_id, _widget_id, _base_revision, _ops),
    do: {:error, {:invalid_op, nil, "base_revision must be an integer"}}

  # The ops applied to the (share-locked) widget's locked draft, and the stored
  # asset directories they make it reference (`Packages.asset_dirs/1`), as a
  # `Packages.lock_snapshot/3` snapshot (`locked`: the slugs locked).
  defp ops_snapshot(organization_id, widget_id, base_revision, ops, locked) do
    with %Widget{} = widget <-
           Widgets.get_organization_widget(organization_id, widget_id, lock: :share),
         {%WidgetDraft{} = draft, _dirs} <- snapshot_draft(widget, locked) do
      ops_snapshot(lock_draft(draft), base_revision, ops)
    else
      nil -> {{:error, :not_found}, []}
      # Retaken once the owners of the draft's assets are locked.
      {nil, dirs} -> {{:error, :not_found}, dirs}
    end
  end

  defp ops_snapshot(draft, base_revision, ops) do
    with {:ok, since} <- writes_since(draft, base_revision),
         {:ok, %{document: document, touched: touched, reads: reads, assigned_ids: ids}} <-
           apply_to(draft, base_revision, ops),
         :ok <- validate_document(document),
         :ok <- if(Ops.overlap?(touched ++ reads, since), do: :conflict, else: :ok) do
      {added, removed} = changed_dirs(WidgetDraft.document(draft), document)
      {{:ok, {draft, document, touched, ids, added, removed}}, added}
    else
      :conflict -> {{:conflict, draft}, []}
      error -> {error, []}
    end
  end

  # The manifest's keys are the draft's asset keys; other sections may hold URLs.
  defp referenced_dirs(document), do: document |> Map.delete("assets") |> Packages.asset_dirs()

  # The stored asset directories a write makes a document reference, and stops
  # referencing (released once it commits, `Packages.release_unreferenced/1`).
  defp changed_dirs(old, new) do
    {old, new} = {referenced_dirs(old), referenced_dirs(new)}
    {new -- old, old -- new}
  end

  # Holds the asset locks of the owners of `dirs` until commit (a document about
  # to be written references them) and checks the assets still exist.
  defp hold_assets(dirs) do
    Packages.lock_assets(Enum.map(dirs, &Packages.key_owner/1))
    assets_present(dirs)
  end

  defp assets_present(dirs) do
    case Packages.missing_asset_dirs(dirs) do
      [] -> :ok
      _missing -> {:error, {:invalid_document, "references a widget asset that no longer exists"}}
    end
  end

  # Ops based on an older revision that no longer apply were made on what changed.
  defp apply_to(draft, base_revision, ops) do
    case Ops.apply_ops(WidgetDraft.document(draft), ops) do
      {:error, _reason} when draft.revision != base_revision -> :conflict
      result -> result
    end
  end

  # The pointers the writes after `base_revision` touched, or :conflict when some
  # of them are no longer kept (or the revision is in the future).
  defp writes_since(%WidgetDraft{revision: revision}, revision), do: {:ok, []}

  defp writes_since(%WidgetDraft{} = draft, base_revision)
       when base_revision < draft.revision do
    touched =
      Repo.all(
        from(o in WidgetDraftOp,
          where: o.draft_id == ^draft.id and o.revision > ^base_revision,
          select: o.touched
        )
      )

    if length(touched) == draft.revision - base_revision,
      do: {:ok, List.flatten(touched)},
      else: :conflict
  end

  defp writes_since(_draft, _base_revision), do: :conflict

  @doc """
  Updates the name and description of an organization's own widget
  (`Widgets.update_organization_widget/2`). Its draft, if any, keeps the same
  description (`settings.description`, which publishing copies to the widget)
  through a write of its own, broadcast like other writes. Returns
  `{:ok, widget}`, `{:error, :not_found}`, `{:error, changeset}` or
  `{:error, {:invalid_document, message}}` (the description would take the
  draft over the budget of ops).
  """
  def update_details(organization_id, actor_id, widget_id, attrs) do
    # The description may newly reference stored assets.
    locks = [references: fn _widget -> attrs end]

    with {:ok, {widget, written}} <-
           with_own_widget(organization_id, widget_id, :update, locks, fn current ->
             draft = Repo.get_by(WidgetDraft, widget_id: current.id)
             draft = draft && lock_draft(draft)

             with {:ok, updated} <- Widgets.update_organization_widget(current, attrs),
                  {:ok, written} <- sync_description(draft, current, updated, actor_id) do
               {updated, written}
             else
               {:error, reason} -> Repo.rollback(reason)
             end
           end) do
      with {draft, op} <- written, do: broadcast(draft, [op], actor_id)
      {:ok, widget}
    end
  end

  # Writes a changed row description to the draft's settings, so an update
  # that leaves the description alone keeps an unpublished draft edit. Like an
  # op, it can't grow the draft past the budget (`Ops.check_budget/2`).
  # Returns `{:ok, {draft, op} | nil}`.
  defp sync_description(
         %WidgetDraft{settings: settings} = draft,
         %Widget{description: old},
         %Widget{description: description},
         actor_id
       )
       when is_map(settings) do
    if description == old or settings["description"] == description do
      {:ok, nil}
    else
      op = %{"op" => "add", "path" => "/settings/description", "value" => description}
      settings = Map.put(settings, "description", description)
      document = %{WidgetDraft.document(draft) | "settings" => settings}

      with :ok <- op_within_budget(draft, op),
           {:ok, draft} <- write(draft, document, [op], [op["path"]], actor_id),
           do: {:ok, {draft, op}}
    end
  end

  defp sync_description(_draft, _old, _updated, _actor_id), do: {:ok, nil}

  @doc """
  Resets the draft of an organization's published widget to its published
  version (a write that conflicts with every older revision). Returns
  `{:ok, %{draft, report}}`, `{:error, :not_found}` or `{:error, :not_published}`.
  """
  def discard_draft(organization_id, actor_id, widget_id) do
    # publish/4's slug lock, so a concurrent publish is seen whole.
    locks = [assets: :exclusive, references: &Tuple.to_list(published_document(&1))]

    with_own_widget(organization_id, widget_id, :update, locks, fn
      %Widget{published: true} = widget ->
        draft = locked_draft(widget)
        {document, asset_keys} = published_document(widget)

        {_added, removed} = changed_dirs(WidgetDraft.document(draft), document)

        case write(draft, put_ids(document), [], [""], actor_id, asset_keys: asset_keys) do
          {:ok, updated} -> {widget, updated, draft.asset_keys -- asset_keys, removed}
          {:error, reason} -> Repo.rollback(reason)
        end

      %Widget{} ->
        Repo.rollback(:not_published)
    end)
    |> case do
      {:ok, {widget, draft, dropped_keys, removed_dirs}} ->
        Packages.release_assets(widget.slug, dropped_keys)
        Packages.release_unreferenced(removed_dirs)
        broadcast(draft, nil, actor_id)
        {:ok, %{draft: draft, report: report(draft)}}

      error ->
        error
    end
  end

  @doc """
  Publishes revision `base_revision` of the draft of an organization's widget as
  its new version, as `actor_id`: compiles it, validates it (errors block),
  checks the saved playlist items still fit the new options and data schemas,
  saves the widget and a package version (the draft as a `widget.json` with its
  placeholders and asset manifest), then notifies the playlists using it.

  Returns `{:ok, %{widget, version, report}}` or `{:error, reason}`:
  `:not_found`, `{:invalid, report}` (validation errors), `{:incompatible, items}`
  (see `Packages.incompatible_items/2`), a changeset or an asset message; or
  `{:error, :conflict, current_draft}` when the draft is not at `base_revision`.
  """
  def publish(organization_id, actor_id, widget_id, base_revision) do
    # Lock order: slug (assets), widget (playlist items hold a share lock on it
    # while saving their options), draft.
    locks = [assets: :exclusive, references: &draft_references/1]

    with_own_widget(organization_id, widget_id, :update, locks, fn widget ->
      draft = locked_draft(widget)

      with :ok <- if(draft.revision == base_revision, do: :ok, else: :conflict),
           {:ok, attrs} <- compile(WidgetDraft.document(draft)),
           report = report(draft),
           :ok <- if(report.valid, do: :ok, else: {:error, {:invalid, report}}),
           changeset =
             widget
             |> Widget.changeset(attrs)
             |> Ecto.Changeset.put_change(:published, true),
           :ok <- compatible(widget, changeset),
           {:ok, updated} <- Repo.update(changeset),
           {:ok, version, pruned_keys, pruned_dirs} <-
             Packages.record_version(updated, package(updated, draft), actor_id) do
        removed =
          Enum.uniq(
            (Packages.referenced_dirs(widget) -- Packages.referenced_dirs(updated)) ++
              pruned_dirs
          )

        {updated, draft, version, report, pruned_keys, removed}
      else
        :conflict -> Repo.rollback({:conflict, draft})
        {:error, reason} -> Repo.rollback(reason)
      end
    end)
    |> case do
      {:ok, {widget, draft, version, report, pruned_keys, removed_dirs}} ->
        Packages.release_assets(widget.slug, pruned_keys)
        Packages.release_unreferenced(removed_dirs)
        Packages.notify_playlists(widget.id)
        broadcast(draft, nil, actor_id, %{published_version: version})

        {:ok,
         %{
           widget: Widgets.put_access(widget, organization_id),
           version: version,
           report: report
         }}

      {:error, {:conflict, draft}} ->
        {:error, :conflict, draft}

      error ->
        error
    end
  end

  defp compatible(widget, changeset) do
    case Packages.incompatible_items(widget.id, Ecto.Changeset.apply_changes(changeset)) do
      [] -> :ok
      items -> {:error, {:incompatible, items}}
    end
  end

  # The source package of a version: the draft as a widget.json, keeping its
  # asset placeholders and manifest.
  defp package(widget, draft) do
    document = WidgetDraft.document(draft)

    content =
      document
      |> Map.take(~w(options_schema data_schema translations fonts assets))
      |> Map.merge(published_settings(document))
      |> Map.merge(%{
        "name" => widget.name,
        "slug" => widget.slug,
        "template" => Ops.strip_ids(document["template"])
      })
      |> Jason.encode!(pretty: true)

    %{
      filename: "#{widget.slug}.json",
      content_type: "application/json",
      size: byte_size(content),
      sha256: :crypto.hash(:sha256, content) |> Base.encode16(case: :lower),
      content: content,
      asset_keys: draft.asset_keys
    }
  end

  @doc """
  Clones a widget available to the organization (system, network or its own)
  into a new unpublished organization widget with a draft: the organization's
  draft of its own widget, else the published version. The name (default: the
  source's) and slug are made unique. Assets are shared by storage key (they are
  content-addressed and kept while any draft, version or saved item uses them;
  the source is read holding their asset locks). Assets of widgets uploaded as
  ZIPs (`/widget_assets/<slug>/`, deleted with the widget) are copied to the
  clone's own directory, counted in the organization's storage quota. The
  clone does not take over the source's integration (`meta`). The document
  must fit the budget of ops (`Ops.check_budget/1`).

  Returns `{:ok, %{widget, draft, report}}` or `{:error, reason}`: `:not_found`,
  `{:invalid_document, message}`, `:quota_exceeded`, `:network_storage_exceeded`
  or a changeset.
  """
  def clone(organization_id, actor_id, widget_id, name \\ nil) do
    case Widgets.get_available_widget(organization_id, widget_id) do
      nil ->
        {:error, :not_found}

      %Widget{slug: source_slug} ->
        Repo.transaction(fn ->
          lock_organization(organization_id)

          # Under the source's asset lock (publish/4 holds it) and those of the
          # owners of every stored asset the clone's rows will reference, read
          # afresh: the widget row (share-locked, so its access can't change
          # until commit) and the document. Access may have changed while
          # waiting for the locks.
          {source, document, asset_keys} =
            Packages.lock_snapshot(
              fn -> clone_snapshot(organization_id, widget_id) end,
              [source_slug]
            )
            |> case do
              {nil, _dirs} -> Repo.rollback(:not_found)
              {source_document_keys, _dirs} -> source_document_keys
            end

          # The clone has its own name: the source's name translations would
          # show the source's name instead of it.
          document = without_name_translations(document)
          with {:error, reason} <- within_budget(document), do: Repo.rollback(reason)

          rows = %{
            "document" => document,
            "icon" => source.icon,
            "small_icon" => source.small_icon
          }

          local_bytes = local_assets_bytes(rows, source.slug)

          # The copy of the source's local assets counts in the storage quota:
          # reserved under the storage quota lock (before the name lock) and
          # recorded with the copy, both committed together.
          with true <- is_integer(local_bytes),
               {:error, reason} <- Castmill.Quotas.reserve_storage(organization_id, local_bytes),
               do: Repo.rollback(reason)

          insert = fn name, slug ->
            %{"document" => document, "icon" => icon, "small_icon" => small_icon} =
              if local_bytes, do: own_local_assets(rows, source.slug, slug), else: rows

            widget_attrs = %{
              "name" => name,
              "slug" => slug,
              "description" => document["settings"]["description"],
              "aspect_ratio" => document["settings"]["aspect_ratio"],
              "icon" => icon,
              "small_icon" => small_icon,
              "template" => @unpublished_template
            }

            {widget_attrs, document}
          end

          # The clone's local-asset URLs (its slug) may be longer than the
          # source's, so the document it stores is checked again.
          with {:ok, widget, document} <-
                 insert_named_widget(organization_id, name || source.name, insert),
               :ok <- if(local_bytes, do: within_budget(document), else: :ok),
               {:ok, draft} <- insert_draft(widget, document, asset_keys, actor_id),
               :ok <- copy_local_assets(organization_id, source.slug, widget.slug, local_bytes) do
            {widget, draft}
          else
            {:error, reason} -> Repo.rollback(reason)
          end
        end)
        |> case do
          {:ok, {widget, draft}} -> {:ok, %{widget: widget, draft: draft, report: report(draft)}}
          error -> error
        end
    end
  end

  # The source of a clone, if still available to the organization, its
  # document (the organization's draft of its own widget, else the published
  # one) and asset keys. Returns `{{source, document, asset_keys} | nil, dirs}`
  # (`dirs`: the stored asset directories the clone's rows reference, see
  # `Packages.lock_snapshot/3`).
  defp clone_snapshot(organization_id, widget_id) do
    case Widgets.get_available_widget(organization_id, widget_id, lock: true) do
      nil ->
        {nil, []}

      source ->
        {document, asset_keys} =
          case source.can_manage && Repo.get_by(WidgetDraft, widget_id: source.id) do
            %WidgetDraft{} = draft -> {WidgetDraft.document(draft), draft.asset_keys}
            _ -> published_document(source)
          end

        dirs = Packages.asset_dirs([document, asset_keys, source.icon, source.small_icon])
        {{source, document, asset_keys}, dirs}
    end
  end

  # The document without the widget-level name translations (each locale's
  # `"name"`), keeping the other translations (description, option labels).
  defp without_name_translations(%{"translations" => %{} = translations} = document) do
    translations =
      Map.new(translations, fn
        {locale, %{} = entries} -> {locale, Map.delete(entries, "name")}
        entry -> entry
      end)

    Map.put(document, "translations", translations)
  end

  defp without_name_translations(document), do: document

  # Widgets uploaded as ZIPs by organizations keep their assets under
  # /widget_assets/<slug>/, which is deleted with the widget (widgets without
  # a slug have none). When `data` points there, a clone copies the directory:
  # returns its bytes, else nil.
  defp local_assets_bytes(data, slug) do
    dir = AssetStorage.existing_assets_dir(slug)

    if dir && Jason.encode!(data) =~ AssetStorage.widget_assets_url(slug) <> "/" do
      Path.join(dir, "**")
      |> Path.wildcard(match_dot: true)
      |> Enum.filter(&File.regular?/1)
      |> Enum.reduce(0, &(File.stat!(&1).size + &2))
    end
  end

  # `data` with the URLs of `from_slug`'s local assets pointing to `to_slug`'s.
  defp own_local_assets(data, from_slug, to_slug) do
    [from_url, to_url] =
      Enum.map([from_slug, to_slug], &(AssetStorage.widget_assets_url(&1) <> "/"))

    data |> Jason.encode!() |> String.replace(from_url, to_url) |> Jason.decode!()
  end

  # Copies the local assets (`bytes`, reserved) to the clone's directory and
  # records them in the organization's storage (`AssetStorage.stored_key/1`).
  defp copy_local_assets(_organization_id, _from_slug, _to_slug, nil), do: :ok

  # No widget had the clone's slug, so files under it are leftovers of a
  # deleted widget: removed first, so the copy is exactly the source's. A
  # failed copy is removed too; a crash before the clone commits leaves it to
  # `Packages.release_orphaned_local_assets/0`.
  defp copy_local_assets(organization_id, from_slug, to_slug, bytes) do
    record_storage(organization_id, AssetStorage.stored_key(to_slug), bytes)
    target = AssetStorage.widget_assets_dir(to_slug)
    File.rm_rf!(target)

    case File.cp_r(AssetStorage.widget_assets_dir(from_slug), target) do
      {:ok, _files} ->
        :ok

      {:error, reason, _file} ->
        File.rm_rf(target)
        {:error, "Failed to copy assets: #{inspect(reason)}"}
    end
  end

  @doc """
  The validation report of a draft (`Castmill.Widgets.Validation.report/2` of its
  compiled widget, with the active fixture's data and options as sample values). Findings in
  the template also have the `node_id` (`$id`) of the node they are in.
  Unresolvable asset placeholders, also in the fixture's values, are an `asset`
  error.
  """
  def report(%WidgetDraft{} = draft) do
    document = WidgetDraft.document(draft)
    fixture = Enum.find(draft.fixtures, &(&1["name"] == draft.active_fixture))

    {widget, asset_findings} =
      case compile(document) do
        {:ok, attrs} ->
          {attrs, []}

        {:error, _message} ->
          # Each unresolvable placeholder, where it is. The others are resolved
          # and the schema values holding one left out of the checks (they'd
          # also be type errors).
          url = asset_url(document["assets"])
          document = Map.drop(document, ~w(fixtures active_fixture))
          errors = PackageProcessor.asset_reference_errors(document, url)

          widget =
            for {[section | _] = path, _message} <- errors,
                section in @schemas,
                reduce: PackageProcessor.replace_asset_references(document, url),
                do: (widget -> widget |> pop_in(Enum.map(path, &access/1)) |> elem(1))

          {Map.update!(widget, "template", &Ops.strip_ids/1),
           Validation.asset_findings(errors, :error)}
      end

    # The widget's integration (`meta`) is not part of the draft, but its choices
    # providers are validated against it.
    meta = Repo.one(from(w in Widget, where: w.id == ^draft.widget_id, select: w.meta))

    nodes = draft.template |> Ops.nodes() |> Ops.node_index()

    fixture_findings =
      for section <- ~w(options data),
          fixture,
          {:error, message} <- [resolve_values(fixture[section] || %{}, document)],
          do: Validation.finding(:error, "asset", "/" <> section, %{"message" => message})

    Validation.report(Map.put(widget, "meta", meta),
      data: fixture && resolved_values(fixture["data"] || %{}, document),
      options: fixture && resolved_values(fixture["options"] || %{}, document),
      findings: asset_findings ++ fixture_findings,
      annotate: &Map.put(&1, :node_id, Ops.node_id_at(nodes, &1.path))
    )
  end

  # The widget fields a draft publishes: no $ids, asset placeholders replaced
  # with the URLs of the manifest's entries (`{path, url}`), settings.
  defp compile(document) do
    document
    |> Map.take(~w(options_schema data_schema translations fonts assets))
    |> Map.merge(published_settings(document))
    |> Map.put("template", Ops.strip_ids(document["template"]))
    |> resolve_assets(document["assets"])
  end

  # `data` (a map) with its asset placeholders replaced with the URLs of the
  # manifest's entries (`{path, url}`).
  defp resolve_assets(data, assets),
    do:
      PackageProcessor.resolve_asset_references(
        Map.put(data, "assets", assets),
        asset_url(assets)
      )

  # The URL of a manifest entry's `path` (`PackageProcessor`'s `url_for`).
  defp asset_url(assets) do
    urls =
      for {_category, %{} = entries} <- assets,
          {_name, %{"path" => path, "url" => url}} <- entries,
          into: %{},
          do: {path, url}

    &Map.get(urls, &1)
  end

  defp access(index) when is_integer(index), do: Access.at(index)
  defp access(key), do: key

  # A fixture's values as publishing would resolve them (fixtures may hold
  # placeholders, e.g. defaults of URL options), so they validate against the
  # compiled schemas. Kept as they are when some don't resolve (an `asset`
  # error of the report).
  defp resolved_values(values, document) do
    case resolve_values(values, document) do
      {:ok, resolved} -> resolved
      {:error, _message} -> values
    end
  end

  defp resolve_values(values, document) do
    with {:ok, %{"values" => resolved}} <-
           resolve_assets(%{"values" => values}, document["assets"]),
         do: {:ok, resolved}
  end

  # Every setting the widget keeps, so publishing a draft without one (removed)
  # resets it to the widget's default instead of keeping the published value.
  defp published_settings(%{"settings" => settings}) do
    defaults = %Widget{}

    Map.new(@settings, fn key ->
      {key, Map.get(settings, key) || Map.get(defaults, String.to_existing_atom(key))}
    end)
  end

  # --- Fixtures ----------------------------------------------------------------

  @doc """
  Creates or updates the fixture (sample data) `name` of a draft, as ops on the
  current revision. `attrs`: `options` and `data` (each kept when not given;
  validated against the draft's options and data schemas) and `active` (make it
  the active fixture). Returns what `apply_ops/5` returns, or
  `{:error, {:invalid_fixture, message}}`.
  """
  def put_fixture(organization_id, actor_id, widget_id, name, attrs) when is_binary(name) do
    with {:ok, draft} <- get_draft(organization_id, widget_id) do
      index = Enum.find_index(draft.fixtures, &(&1["name"] == name))
      current = (index && Enum.at(draft.fixtures, index)) || default_fixture()

      fixture = %{
        "name" => name,
        "options" => Map.get(attrs, "options", current["options"]) || %{},
        "data" => Map.get(attrs, "data", current["data"]) || %{}
      }

      document = WidgetDraft.document(draft)

      # Unresolvable placeholders would otherwise stay as literal text.
      validate = fn schema, section ->
        case resolve_values(fixture[section], document) do
          {:ok, values} -> validate_fixture(document[schema], values, section)
          {:error, message} -> {:error, {:invalid_fixture, "#{section}: #{message}"}}
        end
      end

      with :ok <- validate.("options_schema", "options"),
           :ok <- validate.("data_schema", "data") do
        # Defaults stay placeholders, following their asset when it is replaced.
        fixture =
          Starters.with_defaults(fixture, draft.options_schema, &resolved_values(&1, document))

        # The fixture was validated against these schemas and the assets its
        # placeholders resolve to: the ops test them, so a concurrent change of
        # any (e.g. the asset's removal) is a conflict instead of a rebase.
        ops =
          schema_guard(draft) ++
            asset_guard(document, fixture) ++
            if index,
              do: fixture_guard(index, name) ++ [replace("/fixtures/#{index}", fixture)],
              else: [%{"op" => "add", "path" => "/fixtures/-", "value" => fixture}]

        ops = if attrs["active"] == true, do: ops ++ [replace("/active_fixture", name)], else: ops
        apply_ops(organization_id, actor_id, widget_id, draft.revision, ops)
      end
    end
  end

  @doc """
  Removes the fixture `name` of a draft (the first remaining one becomes active
  if it was). Returns what `apply_ops/5` returns, or `{:error, :not_found}`.
  """
  def delete_fixture(organization_id, actor_id, widget_id, name) do
    with {:ok, draft} <- get_draft(organization_id, widget_id),
         index when is_integer(index) <-
           Enum.find_index(draft.fixtures, &(&1["name"] == name)) || {:error, :not_found} do
      active =
        if draft.active_fixture == name,
          do: [
            replace(
              "/active_fixture",
              Enum.find_value(draft.fixtures, &(&1["name"] != name && &1["name"]))
            )
          ],
          else: []

      ops = fixture_guard(index, name) ++ [%{"op" => "remove", "path" => "/fixtures/#{index}"}]
      apply_ops(organization_id, actor_id, widget_id, draft.revision, ops ++ active)
    end
  end

  defp fixture_guard(index, name),
    do: [%{"op" => "test", "path" => "/fixtures/#{index}/name", "value" => name}]

  defp schema_guard(draft) do
    document = WidgetDraft.document(draft)

    for section <- ~w(options_schema data_schema),
        do: %{"op" => "test", "path" => "/#{section}", "value" => document[section]}
  end

  defp asset_guard(document, value) do
    for {category, name} <- Enum.uniq(PackageProcessor.asset_references(value)),
        entry = asset_entry(document["assets"], category, name),
        do: %{"op" => "test", "path" => Ops.pointer(["assets", category, name]), "value" => entry}
  end

  defp replace(path, value), do: %{"op" => "replace", "path" => path, "value" => value}

  defp validate_fixture(schema, value, section) when is_map(value) do
    # Sample data may embed images (the starters' samples do).
    case Castmill.Widgets.Schema.validate_data(schema || %{}, value, embedded_images: true) do
      {:ok, _} -> :ok
      {:error, message} -> {:error, {:invalid_fixture, "#{section}: #{message}"}}
    end
  end

  defp validate_fixture(_schema, _value, section),
    do: {:error, {:invalid_fixture, "#{section} must be an object"}}

  # --- Assets ------------------------------------------------------------------

  @doc """
  Uploads an asset to a draft as `{{asset:category.name}}`, replacing one of the
  same name. `filename` gives the extension. The file is checked like package
  assets (`PackageProcessor.validate_asset/3`), counted toward the organization's
  storage quota unless its content-hash key is already stored (checked holding
  the slug's asset lock and the storage quota lock until the manifest commits),
  and stored in public storage under that key. The manifest write is an op on
  `/assets` (broadcast like other writes).

  Replacing an asset with different content is refused while the draft still
  uses the old file by its URL or storage key, outside its placeholder.

  Returns `{:ok, %{draft, report, reference}}` or `{:error, reason}`:
  `:not_found`, `{:invalid_asset, message}`, `:asset_in_use`, `:quota_exceeded`,
  `:network_storage_exceeded`, `{:invalid_document, message}` (the manifest
  entry would take the draft over the budget of ops), `:assets_untracked`
  (cleanups of the widget's assets kept racing it; retry) or a storage error.
  """
  def put_asset(organization_id, actor_id, widget_id, category, name, filename, body) do
    with :ok <- valid_asset_name(category, name, filename) do
      ext = filename |> Path.extname() |> String.downcase()
      # The whole name keeps paths unique ("logo" and "logo.png" are two assets).
      path = "assets/#{category}/#{name}#{ext}"
      # The key is tracked before storing it, so a failure (or a crash) before
      # the manifest commits can't leave the stored file behind. Keys are
      # under the widget's slug: widgets without a valid one can't store any.
      track = fn %{slug: slug} ->
        if AssetStorage.valid_slug?(slug),
          do: {:ok, [Packages.asset_key(slug, path, body)]},
          else: {:error, {:invalid_asset, "the widget has no slug to store assets under"}}
      end

      locks = [assets: :exclusive, quota: organization_id, track: track]

      # The content is checked once the widget is known to be the caller's.
      with_own_widget(organization_id, widget_id, :share, locks, fn %{slug: slug} = widget ->
        draft = locked_draft(widget)
        key = Packages.asset_key(slug, path, body)
        old_entry = asset_entry(draft.assets, category, name)

        with {:ok, content_type} <-
               invalid_asset(PackageProcessor.validate_asset(category, filename, body)),
             :ok <- replaceable(draft, old_entry, key),
             :ok <- check_storage(organization_id, key, byte_size(body)),
             {:ok, url, ^key} <- Packages.store_asset(slug, path, body, content_type) do
          entry = %{"path" => path, "url" => url, "key" => key, "size" => byte_size(body)}
          {op, assets} = put_manifest(draft.assets, category, name, entry)

          case write_assets(draft, assets, op, category, name, old_entry["key"], key, actor_id) do
            {:ok, result} -> Tuple.insert_at(result, 0, slug)
            {:error, reason} -> Repo.rollback({reason, slug, key})
          end
        else
          {:error, reason} -> Repo.rollback(reason)
        end
      end)
      |> case do
        {:ok, {slug, draft, op, dropped}} ->
          Packages.release_assets(slug, dropped)
          broadcast(draft, [op], actor_id)

          {:ok,
           %{draft: draft, report: report(draft), reference: "{{asset:#{category}.#{name}}}"}}

        # The stored file is unused when the write fails.
        {:error, {reason, slug, key}} when is_binary(key) ->
          Packages.release_assets(slug, [key])
          {:error, reason}

        error ->
          error
      end
    end
  end

  @doc """
  Removes the asset `category.name` from a draft, refusing while the draft still
  references it by placeholder, URL or storage key (`{:error, :asset_in_use}`).
  Its file is deleted once no draft, kept version or saved item uses it.
  Returns `{:ok, %{draft, report}}` or `{:error, reason}`.
  """
  def delete_asset(organization_id, actor_id, widget_id, category, name) do
    with_own_widget(organization_id, widget_id, :share, fn widget ->
      draft = locked_draft(widget)
      entry = asset_entry(draft.assets, category, name)

      cond do
        is_nil(entry) ->
          Repo.rollback(:not_found)

        references?(draft, [{category, name} | direct_references(entry)]) ->
          Repo.rollback(:asset_in_use)

        true ->
          assets = Map.update!(draft.assets, category, &Map.delete(&1, name))
          op = %{"op" => "remove", "path" => Ops.pointer(["assets", category, name])}

          case write_assets(draft, assets, op, category, name, entry["key"], nil, actor_id) do
            {:ok, result} -> Tuple.insert_at(result, 0, widget.slug)
            {:error, reason} -> Repo.rollback(reason)
          end
      end
    end)
    |> case do
      {:ok, {slug, draft, op, dropped}} ->
        Packages.release_assets(slug, dropped)
        broadcast(draft, [op], actor_id)
        {:ok, %{draft: draft, report: report(draft)}}

      error ->
        error
    end
  end

  # An asset is replaced by new content under a new key, which leaves the draft:
  # refused while the draft still uses the old file by its URL or key (its
  # placeholder follows the replacement).
  defp replaceable(draft, %{"key" => old_key} = entry, key) when old_key != key do
    if references?(draft, direct_references(entry)), do: {:error, :asset_in_use}, else: :ok
  end

  defp replaceable(_draft, _entry, _key), do: :ok

  defp direct_references(entry), do: [entry["url"], entry["key"]]

  # Whether the draft outside its manifest contains any of `patterns`.
  # A `{category, name}` pattern is the asset's placeholder, found in the raw
  # strings with the publishing resolver's syntax
  # (`PackageProcessor.asset_references/1`).
  defp references?(draft, patterns) do
    document = WidgetDraft.document(draft) |> Map.delete("assets")
    content = Jason.encode!(document)

    Enum.any?(patterns, fn
      {_category, _name} = placeholder ->
        placeholder in PackageProcessor.asset_references(document)

      text when is_binary(text) and text != "" ->
        String.contains?(content, text)

      _ ->
        false
    end)
  end

  # A stored key counts once: storing it again needs no more quota.
  defp check_storage(organization_id, key, size) do
    if Repo.exists?(from(a in WidgetStoredAsset, where: a.key == ^key)) do
      :ok
    else
      with :ok <- Castmill.Quotas.check_storage(organization_id, size),
           do: record_storage(organization_id, key, size)
    end
  end

  # Counts `size` bytes stored under `key` in the organization's storage (and
  # its network's), until the row is deleted with the stored files.
  defp record_storage(organization_id, key, size) do
    Repo.insert_all(
      WidgetStoredAsset,
      from(o in Castmill.Organizations.Organization,
        where: o.id == ^organization_id,
        select: %{
          key: type(^key, :string),
          size: type(^size, :integer),
          organization_id: o.id,
          network_id: o.network_id
        }
      ),
      # A row left by a deleted widget of the same slug whose cleanup is pending.
      on_conflict: {:replace, [:size, :organization_id, :network_id]},
      conflict_target: :key
    )

    :ok
  end

  defp asset_entry(assets, category, name) do
    case assets[category] do
      %{} = entries -> entries[name]
      _ -> nil
    end
  end

  # The category, name and extension end up in the asset's path and storage
  # key, so they are checked before either is built.
  defp valid_asset_name(category, name, filename) when is_binary(category) and is_binary(name) do
    if name =~ ~r/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}$/,
      do: invalid_asset(PackageProcessor.validate_asset_type(category, filename)),
      else: {:error, {:invalid_asset, "name must be letters, digits, _, - or . (64 at most)"}}
  end

  defp valid_asset_name(category, _name, _filename) when not is_binary(category),
    do: {:error, {:invalid_asset, "category is required"}}

  defp valid_asset_name(_category, _name, _filename),
    do: {:error, {:invalid_asset, "name is required"}}

  defp invalid_asset({:error, message}), do: {:error, {:invalid_asset, message}}
  defp invalid_asset(ok), do: ok

  # The manifest with `entry` as `category.name`, and the op that wrote it.
  defp put_manifest(assets, category, name, entry) do
    case assets[category] do
      %{} = entries ->
        op = if Map.has_key?(entries, name), do: "replace", else: "add"

        {%{"op" => op, "path" => Ops.pointer(["assets", category, name]), "value" => entry},
         Map.put(assets, category, Map.put(entries, name, entry))}

      _ ->
        {%{
           "op" => "add",
           "path" => Ops.pointer(["assets", category]),
           "value" => %{name => entry}
         }, Map.put(assets, category, %{name => entry})}
    end
  end

  # Writes the manifest; `old_key` leaves the draft's asset keys when no other
  # entry uses it. Returns `{:ok, {draft, op, dropped_keys}}`. Like an op, it
  # can't grow the draft past the budget (`Ops.check_budget/2`).
  defp write_assets(draft, assets, op, category, name, old_key, new_key, actor_id) do
    used = for {_c, %{} = entries} <- assets, {_n, %{"key" => key}} <- entries, do: key
    dropped = if old_key && old_key not in used, do: [old_key], else: []
    asset_keys = Enum.uniq((draft.asset_keys -- dropped) ++ List.wrap(new_key))
    document = %{WidgetDraft.document(draft) | "assets" => assets}
    touched = [Ops.pointer(["assets", category, name])]

    with :ok <- op_within_budget(draft, op),
         {:ok, draft} <- write(draft, document, [op], touched, actor_id, asset_keys: asset_keys),
         do: {:ok, {draft, op, dropped}}
  end

  @doc """
  Bytes of the widget designer assets the organization stored (counted in its
  storage quota): every key still stored, used by a draft, a kept version or a
  saved item, counts once.
  """
  def storage_used(organization_id),
    do: stored_bytes(from(a in WidgetStoredAsset, where: a.organization_id == ^organization_id))

  @doc """
  Bytes of the widget designer assets a network's organizations stored,
  including those of deleted organizations a widget still uses.
  """
  def network_storage_used(network_id),
    do:
      stored_bytes(
        from(a in WidgetStoredAsset,
          left_join: o in Castmill.Organizations.Organization,
          on: o.id == a.organization_id,
          # A live organization counts in its current network (it may have
          # moved); the network recorded at upload is the deleted ones' fallback.
          where: coalesce(o.network_id, a.network_id) == type(^network_id, Ecto.UUID)
        )
      )

  defp stored_bytes(query),
    do: Repo.one(from(a in query, select: type(coalesce(sum(a.size), 0), :integer)))

  # --- Outline -----------------------------------------------------------------

  @doc """
  A compact tree of a template for agents and the designer's layers panel: per
  node its `id` (`$id`), `type`, `name`, a short `style` summary, the
  `bindings` (`options.*`, `data.*` and `@` keys) it reads, and `children`.
  """
  def outline(%{} = node) do
    own = Map.drop(node, ["components", "component"])

    children =
      case node do
        %{"components" => children} when is_list(children) -> children
        %{"component" => %{} = child} -> [child]
        _ -> []
      end

    %{"id" => node["$id"], "type" => node["type"]}
    |> put_present("name", node["name"])
    |> put_present("style", style_summary(node["style"]))
    |> put_present(
      "bindings",
      own |> bindings([]) |> Enum.reverse() |> Enum.uniq() |> Enum.take(12)
    )
    |> put_present("children", for(%{} = child <- children, do: outline(child)))
  end

  @fmt_key ~r/\{\s*((?:options|data)\.[A-Za-z0-9_.\[\]-]+|@[A-Za-z_]+)/

  defp bindings(%{"key" => key} = map, acc) when is_binary(key),
    do: map |> Map.delete("key") |> bindings([key | acc])

  defp bindings(%{"fmt" => fmt} = map, acc) when is_binary(fmt) do
    keys = for [_, key] <- Regex.scan(@fmt_key, fmt), do: key
    map |> Map.delete("fmt") |> bindings(Enum.reverse(keys) ++ acc)
  end

  defp bindings(%{} = map, acc),
    do: Enum.reduce(map, acc, fn {_k, v}, acc -> bindings(v, acc) end)

  defp bindings(list, acc) when is_list(list), do: Enum.reduce(list, acc, &bindings/2)
  defp bindings(_value, acc), do: acc

  defp style_summary(%{} = style) when map_size(style) > 0 do
    summary =
      Enum.map_join(style, "; ", fn
        {key, value} when is_binary(value) or is_number(value) -> "#{key}:#{value}"
        {key, %{"key" => binding}} when is_binary(binding) -> "#{key}:{#{binding}}"
        {key, _value} -> "#{key}:…"
      end)

    if String.length(summary) > 48, do: String.slice(summary, 0, 47) <> "…", else: summary
  end

  defp style_summary(_style), do: nil

  defp put_present(map, _key, value) when value in [nil, []], do: map
  defp put_present(map, key, value), do: Map.put(map, key, value)

  # --- Drafts ------------------------------------------------------------------

  defp ensure_draft(%Widget{} = widget) do
    case Repo.get_by(WidgetDraft, widget_id: widget.id) do
      %WidgetDraft{} = draft ->
        draft

      nil ->
        {document, asset_keys} = published_document(widget)
        create_draft(widget, document, asset_keys)
    end
  end

  defp create_draft(widget, document, asset_keys) do
    # A concurrent first access may insert it first.
    insert_draft(widget, document, asset_keys, nil, on_conflict: :nothing)
    Repo.get_by!(WidgetDraft, widget_id: widget.id)
  end

  # The widget's draft for a `Packages.lock_snapshot/3` snapshot, created on
  # first access once the asset locks of the owners of every stored asset
  # directory it references are held (`locked`): its insert takes them (the
  # `widget_asset_dir_refs` trigger), which must not wait while the widget's
  # row is locked. Returns `{draft, dirs}`, or `{nil, dirs}` while some of
  # those owners (of `dirs`) are not locked yet.
  defp snapshot_draft(%Widget{} = widget, locked) do
    case Repo.get_by(WidgetDraft, widget_id: widget.id) do
      %WidgetDraft{} = draft ->
        {draft, []}

      nil ->
        {document, asset_keys} = published_document(widget)
        dirs = Packages.asset_dirs([document, asset_keys])

        if Enum.all?(dirs, &MapSet.member?(locked, Packages.key_owner(&1))),
          do: {create_draft(widget, document, asset_keys), dirs},
          else: {nil, dirs}
    end
  end

  # What publishing the widget's draft writes to its row and version (their
  # stored assets' owners are locked before the row).
  defp draft_references(%Widget{} = widget) do
    with %WidgetDraft{} = draft <- Repo.get_by(WidgetDraft, widget_id: widget.id),
         do: [WidgetDraft.document(draft), draft.asset_keys]
  end

  defp insert_draft(widget, document, asset_keys, actor_id, opts \\ []) do
    %WidgetDraft{widget_id: widget.id, asset_keys: asset_keys, updated_by_id: actor_id}
    |> Ecto.Changeset.change(document_changes(put_ids(document)))
    |> Repo.insert(opts)
  end

  # Drafts keep a `$id` on every template node.
  defp put_ids(document) do
    {template, _ids} = Ops.assign_ids(document["template"])
    %{document | "template" => template}
  end

  # The draft document of a widget's published version, and the asset keys its
  # latest package version uses. The package's widget.json is the source when
  # it compiles to the widget's fields: unlike them, it keeps the asset
  # placeholders.
  defp published_document(%Widget{} = widget) do
    {content, asset_keys} =
      Repo.one(
        from(p in WidgetPackage,
          where: p.widget_id == ^widget.id,
          order_by: [desc: p.version],
          limit: 1,
          select: {p.content, p.asset_keys}
        )
      ) || {nil, []}

    inherit = &inherited_assets(&1, widget.slug, asset_keys)

    fields = %{
      "template" => widget.template,
      "options_schema" => widget.options_schema || %{},
      "data_schema" => widget.data_schema || %{},
      "translations" => widget.translations || %{},
      "fonts" => widget.fonts || [],
      "assets" => inherit.(widget.assets || %{}),
      "fixtures" => [default_fixture()],
      "active_fixture" => @default_fixture,
      "settings" => %{
        "description" => widget.description,
        "aspect_ratio" => widget.aspect_ratio,
        "update_interval_seconds" => widget.update_interval_seconds
      }
    }

    {package_source(fields, content, inherit) || fields, asset_keys}
  end

  @compiled ~w(template options_schema data_schema translations fonts)

  defp package_source(fields, content, inherit) when is_binary(content) do
    with {:ok, %{} = package} <- Jason.decode(content),
         package = Map.replace_lazy(package, "assets", inherit),
         source = Map.merge(fields, Map.take(package, @compiled ++ ["assets"])),
         :ok <- validate_document(source),
         {:ok, compiled} <- compile(source),
         true <- Map.take(compiled, @compiled) == Map.take(fields, @compiled) do
      source
    else
      _ -> nil
    end
  end

  defp package_source(_fields, _content, _inherit), do: nil

  # Manifests of installed or uploaded ZIP packages list their assets by `path`
  # only: a draft needs each one's URL (and storage key) to resolve
  # `{{asset:...}}` placeholders, as installed. Package assets are under
  # content-hash keys (`Packages.asset_key/3`); organization uploads under
  # `/widget_assets/<slug>/` (`AssetStorage`).
  defp inherited_assets(%{} = assets, slug, keys) do
    Map.new(assets, fn
      {category, %{} = entries} ->
        {category,
         Map.new(entries, fn {name, entry} -> {name, inherited_entry(entry, slug, keys)} end)}

      other ->
        other
    end)
  end

  defp inherited_assets(assets, _slug, _keys), do: assets

  defp inherited_entry(%{"path" => path} = entry, slug, keys)
       when is_binary(path) and not is_map_key(entry, "url") do
    stored = String.replace_prefix(path, "assets/", "")

    cond do
      key = Enum.find(keys, &match?([_, _, _, ^stored], String.split(&1, "/", parts: 4))) ->
        Map.merge(entry, %{"url" => Castmill.PublicStorage.url(key), "key" => key})

      uploaded_asset?(slug, path) ->
        url = "#{CastmillWeb.Endpoint.url()}#{AssetStorage.widget_assets_url(slug)}/#{path}"
        Map.put(entry, "url", url)

      true ->
        entry
    end
  end

  defp inherited_entry(entry, _slug, _keys), do: entry

  defp uploaded_asset?(slug, path) do
    AssetStorage.valid_slug?(slug) and Path.safe_relative(path) != :error and
      File.regular?(Path.join(AssetStorage.widget_assets_dir(slug), path))
  end

  defp default_fixture, do: %{"name" => @default_fixture, "options" => %{}, "data" => %{}}

  # Runs `fun.(widget)` in a transaction holding a lock on the row of the
  # organization's own widget (`:share`, or `:update` to write the row), taken
  # after the organization's lock (`lock_organization/1`) and the asset locks
  # (`Packages.lock_snapshot/3`, shared unless `assets: :exclusive`; `quota:`
  # also takes the storage quota lock, last) of the owners of the stored assets the
  # transaction may newly reference, those of the draft its first access
  # creates (created here) and of `references.(widget)` (opts), and of its slug
  # (always with `assets: :exclusive` or `quota:`, else only with others, so
  # reading an existing draft takes none). Every writer thus locks slugs
  # before rows. The draft's lock comes last.
  # The ownership is checked again on the locked row (a transfer,
  # `Widgets.set_widget_scope/2`, locks it for update), so it holds until
  # commit. `fun` returns the result or rolls back. Returns `{:ok, result}` or
  # `{:error, reason}` (`:not_found` when not owned). `track:` (opts, with
  # `assets: :exclusive`) gives `{:ok, keys}`, the storage keys the transaction
  # may store, tracked ahead of it (`Packages.with_tracked_assets/4`), or
  # `{:error, reason}` to refuse it.
  defp with_own_widget(organization_id, widget_id, lock, opts \\ [], fun) do
    with %Widget{} = widget <-
           Widgets.get_organization_widget(organization_id, widget_id) || {:error, :not_found},
         {:ok, keys} <- if(track = opts[:track], do: track.(widget), else: {:ok, []}) do
      Packages.with_tracked_assets(widget.slug, keys, fn ->
        own_widget_transaction(organization_id, widget, lock, opts, keys, fun)
      end)
    end
  end

  defp own_widget_transaction(organization_id, widget, lock, opts, keys, fun) do
    references = Keyword.get(opts, :references, fn _widget -> nil end)
    exclusive = opts[:assets] == :exclusive

    Repo.transaction(fn ->
      lock_organization(organization_id)

      Packages.lock_snapshot(
        fn locked ->
          case Widgets.get_organization_widget(organization_id, widget.id, lock: lock) do
            %Widget{} = widget ->
              {_draft, dirs} = snapshot_draft(widget, locked)
              dirs = dirs ++ Packages.asset_dirs(references.(widget))
              # Its own slug too (its holders lock this row), before waiting for any.
              {widget, if(dirs == [], do: [], else: ["widget-assets/#{widget.slug}/" | dirs])}

            nil ->
              {nil, []}
          end
        end,
        if(exclusive or opts[:quota], do: [widget.slug], else: []),
        share: not exclusive,
        exclusive: if(exclusive, do: [widget.slug], else: []),
        quota: opts[:quota]
      )
      |> case do
        {%Widget{} = widget, _dirs} ->
          Packages.assert_tracked(widget.slug, keys)
          fun.(widget)

        {nil, _dirs} ->
          Repo.rollback(:not_found)
      end
    end)
  end

  # Locks the organization (`Organizations.lock_organization/1`) before an
  # authoring transaction locks its widgets and inserts rows referencing it,
  # rolling back with `:not_found` when it does not exist.
  defp lock_organization(organization_id) do
    with {:error, reason} <- Castmill.Organizations.lock_organization(organization_id),
         do: Repo.rollback(reason)
  end

  # The widget's draft (created on first access), locked for update.
  defp locked_draft(%Widget{} = widget), do: widget |> ensure_draft() |> lock_draft()

  defp lock_draft(%WidgetDraft{id: id}),
    do: Repo.one!(from(d in WidgetDraft, where: d.id == ^id, lock: "FOR UPDATE"))

  # Saves a new revision and logs the write, keeping the last @kept_ops. Asset
  # keys the write drops from the draft (`asset_keys:` in `changes`) are
  # deferred with it (`Packages.track_assets/2`), so if the caller's
  # `Packages.release_assets/3` after commit never runs (a crash), the daily
  # `Packages.release_deferred_assets/0` still deletes them and frees their
  # storage.
  defp write(draft, document, ops, touched, actor_id, changes \\ []) do
    revision = draft.revision + 1
    defer_dropped_keys(draft.asset_keys -- Keyword.get(changes, :asset_keys, draft.asset_keys))

    with {:ok, draft} <-
           draft
           |> Ecto.Changeset.change(document_changes(document))
           |> Ecto.Changeset.change([revision: revision, updated_by_id: actor_id] ++ changes)
           |> Repo.update(),
         {:ok, _op} <-
           Repo.insert(%WidgetDraftOp{
             draft_id: draft.id,
             revision: revision,
             ops: ops,
             touched: touched,
             actor_id: actor_id
           }) do
      Repo.delete_all(
        from(o in WidgetDraftOp,
          where: o.draft_id == ^draft.id and o.revision <= ^(revision - @kept_ops)
        )
      )

      {:ok, draft}
    end
  end

  # Deferred under the slugs owning them (`Packages.key_owner/1`): a draft may
  # hold keys inherited from another widget (clones share keys).
  defp defer_dropped_keys(keys) do
    keys
    |> Enum.group_by(&Packages.key_owner/1)
    |> Enum.each(fn {owner, keys} -> if owner, do: Packages.track_assets(owner, keys) end)
  end

  defp document_changes(document),
    do: Map.new(WidgetDraft.sections(), &{String.to_existing_atom(&1), document[&1]})

  # Agents are users, so the actor's name also tells "Edited by <agent>".
  defp broadcast(draft, ops, actor_id, extra \\ %{}) do
    actor_name =
      actor_id &&
        Repo.one(from(u in Castmill.Accounts.User, where: u.id == ^actor_id, select: u.name))

    Phoenix.PubSub.broadcast(
      Castmill.PubSub,
      topic(draft.widget_id),
      {:widget_draft,
       Map.merge(
         %{
           widget_id: draft.widget_id,
           revision: draft.revision,
           ops: ops,
           actor_id: actor_id,
           actor_name: actor_name
         },
         extra
       )}
    )
  end

  @doc "The PubSub topic (and designer channel) of a widget's draft writes."
  def topic(widget_id), do: "widget_designer:#{widget_id}"

  # The shape every draft keeps; what the content means is checked by the report.
  defp validate_document(document) do
    settings = document["settings"]
    fixtures = document["fixtures"]

    cond do
      not (is_map(document["template"]) and is_binary(document["template"]["type"])) ->
        {:error, {:invalid_document, "template must be a component with a type"}}

      # Before anything builds the paths of its nodes (`Ops.nodes/1`).
      not Ops.within_depth?(document["template"]) ->
        {:error,
         {:invalid_document, "template nodes must nest at most #{@max_depth} levels deep"}}

      (section =
         Enum.find(
           ~w(options_schema data_schema translations assets settings),
           &(not is_map(document[&1]))
         )) !=
          nil ->
        {:error, {:invalid_document, "#{section} must be an object"}}

      not (is_list(document["fonts"]) and Enum.all?(document["fonts"], &is_map/1)) ->
        {:error, {:invalid_document, "fonts must be a list of objects"}}

      not (is_list(fixtures) and Enum.all?(fixtures, &(is_map(&1) and short_string?(&1["name"])))) or
          length(Enum.uniq_by(fixtures, & &1["name"])) != length(fixtures) ->
        {:error,
         {:invalid_document,
          "fixtures must be objects with unique names of at most #{@max_label_length} characters"}}

      # A removed section would be saved as null, unlike what the op said.
      (section = Enum.find(WidgetDraft.sections(), &(not Map.has_key?(document, &1)))) != nil ->
        {:error, {:invalid_document, "#{section} can't be removed"}}

      not (is_nil(document["active_fixture"]) or
               Enum.any?(fixtures, &(&1["name"] == document["active_fixture"]))) ->
        {:error, {:invalid_document, "active_fixture must be a fixture name"}}

      long_key?(document) ->
        {:error, {:invalid_document, "object keys must be at most #{@max_key_bytes} bytes"}}

      (key = Enum.find(Map.keys(settings), &(&1 not in @settings))) != nil ->
        {:error, {:invalid_document, "unknown setting #{key}"}}

      not Enum.all?(
        ["description", "aspect_ratio"],
        &(is_nil(settings[&1]) or short_string?(settings[&1]))
      ) ->
        {:error,
         {:invalid_document,
          "description and aspect_ratio must be strings of at most #{@max_label_length} characters"}}

      not (is_nil(settings["update_interval_seconds"]) or
               (is_integer(settings["update_interval_seconds"]) and
                  settings["update_interval_seconds"] in 5..3600)) ->
        {:error, {:invalid_document, "update_interval_seconds must be 5 to 3600"}}

      true ->
        :ok
    end
  end

  # A new draft (created or cloned) fits the budget its ops keep.
  defp within_budget(document) do
    with {:error, message} <- Ops.check_budget(document),
         do: {:error, {:invalid_document, message}}
  end

  # A server-made `op` on the draft keeps the budget its ops keep.
  defp op_within_budget(draft, op) do
    with {:error, message} <- Ops.check_budget(WidgetDraft.document(draft), op),
         do: {:error, {:invalid_document, message}}
  end

  defp long_key?(%{} = map),
    do:
      Enum.any?(map, fn {key, value} ->
        byte_size(to_string(key)) > @max_key_bytes or long_key?(value)
      end)

  defp long_key?(list) when is_list(list), do: Enum.any?(list, &long_key?/1)
  defp long_key?(_value), do: false

  # The active fixture's name and the settings copied to the widget are kept in
  # string columns (and shown whole next to every draft read), so fixture names
  # (any may become active) and those settings share the column limit. Postgres
  # counts codepoints, not graphemes.
  defp short_string?(value),
    do: is_binary(value) and length(String.codepoints(value)) <= @max_label_length

  # --- Names and slugs (both are globally unique) ---------------------------------

  # Inserts an unpublished organization widget under a free name and slug, from
  # the attributes `build.(name, slug)` returns as `{attrs, extra}`; returns
  # `{:ok, widget, extra}` or `{:error, changeset}`. Called in a transaction,
  # after any asset locks. The name lock (`Widget.lock_names/1`), held until
  # commit, serializes the allocation with every other writer of a name
  # (creates, clones, ZIP uploads, renames, which check theirs holding it).
  # Writers that don't take it may still insert the same slug before
  # committing, so the insert runs in a savepoint and is retried with a fresh
  # allocation on a uniqueness conflict.
  defp insert_named_widget(organization_id, name, build, attempts \\ 3) do
    Widget.lock_names()
    free_name = unique_name(name)
    {attrs, extra} = build.(free_name, unique_slug(free_name))

    case Widgets.create_organization_widget(organization_id, attrs,
           published: false,
           mode: :savepoint
         ) do
      {:ok, widget} ->
        {:ok, widget, extra}

      {:error, %Ecto.Changeset{errors: errors}} = error ->
        taken? =
          Enum.any?(errors, fn {field, {_message, opts}} ->
            field in [:name, :slug] and opts[:constraint] == :unique
          end)

        if taken? and attempts > 1,
          do: insert_named_widget(organization_id, name, build, attempts - 1),
          else: error
    end
  end

  # Names differing only in case read as the same widget, so they are taken
  # too. A taken name that is itself a numbered copy (e.g. a clone's clone) is
  # numbered from its base: "Clock (3)", not "Clock (2) (2)". A trailing number
  # that belongs to the name (e.g. "Report (2024)") is kept.
  defp unique_name(name) when is_binary(name) do
    name = String.trim(name)

    if name == "" or not Widget.name_taken?(name) do
      name
    else
      base = copy_base(name) || name
      taken = numbered_names(base)

      2..1_000_000
      |> Stream.map(&numbered(base, &1))
      |> Enum.find(&(not MapSet.member?(taken, String.downcase(&1))))
    end
  end

  defp unique_name(_name), do: nil

  # The suffix must fit the column, so the base name is shortened for it.
  defp numbered(base, n) do
    suffix = " (#{n})"
    Text.truncate_codepoints(base, @max_label_length - String.length(suffix)) <> suffix
  end

  # The names (downcased) of the widgets that may be numbered copies of `base`,
  # in one query: those ending in a " (n)" suffix that start with the part of
  # `base` the longest suffix leaves.
  defp numbered_names(base) do
    prefix = Text.truncate_codepoints(base, @max_label_length - String.length(" (1000000)"))
    pattern = like_prefix(prefix)

    # `lower(name) LIKE` a prefix uses the `widgets_lower_name_index`.
    from(w in Widget,
      where:
        fragment("lower(?) LIKE lower(?)", w.name, ^pattern) and
          fragment("? ~ ?", w.name, ^" \\(\\d+\\)$"),
      select: w.name
    )
    |> Repo.all()
    |> MapSet.new(&String.downcase/1)
  end

  # The name `name` numbers, when it is a numbered copy: it ends in a " (n)"
  # suffix and a widget exists whose name, given that suffix, gives `name`
  # (the base itself, or a longer name shortened to the base to fit it).
  defp copy_base(name) do
    with [_, base, suffix] <- Regex.run(~r/^(.*\S)( \(\d+\))$/us, name),
         true <-
           Repo.exists?(
             from(w in Widget,
               where:
                 fragment("lower(?)", w.name) == ^String.downcase(base) or
                   (fragment("left(lower(?), ?)", w.name, ^length(String.codepoints(base))) ==
                      ^String.downcase(base) and
                      fragment("char_length(?)", w.name) >
                        ^(@max_label_length - String.length(suffix)))
             )
           ) do
      base
    else
      _ -> nil
    end
  end

  defp unique_slug(name) do
    base =
      case Packages.slugify(name) do
        "" -> "widget"
        slug -> String.slice(slug, 0, 60)
      end

    # The slugs taken among `base` and its numbered forms, in one query.
    taken =
      from(w in Widget,
        where:
          w.slug == ^base or
            (like(w.slug, ^like_prefix(base <> "-")) and
               fragment("? ~ ?", w.slug, ^"^#{Regex.escape(base)}-\\d+$")),
        select: w.slug
      )
      |> Repo.all()
      |> MapSet.new()

    Stream.concat([base], Stream.map(2..1_000_000, &"#{base}-#{&1}"))
    |> Enum.find(&(not MapSet.member?(taken, &1)))
  end

  # A LIKE pattern matching the strings starting with `prefix`.
  defp like_prefix(prefix), do: String.replace(prefix, ~r/[\\%_]/, "\\\\\\0") <> "%"
end
