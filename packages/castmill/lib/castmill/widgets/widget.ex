defmodule Castmill.Widgets.Widget do
  use Castmill.Schema
  import Ecto.Changeset
  import Ecto.Query, warn: false

  @derive {Jason.Encoder,
           only: [
             :id,
             :name,
             :description,
             :slug,
             :template,
             :options_schema,
             :data_schema,
             :meta,
             :icon,
             :small_icon,
             :aspect_ratio,
             :update_interval_seconds,
             :fonts,
             :assets,
             :translations,
             :scope,
             :can_manage,
             :published
           ]}
  schema "widgets" do
    field(:name, :string)
    field(:slug, :string)
    field(:description, :string)

    field(:template, :map)
    field(:options_schema, :map, default: %{})
    field(:data_schema, :map, default: %{})

    field(:meta, :map)

    field(:icon, :string)
    field(:small_icon, :string)

    # Preferred aspect ratio for the widget (e.g., "16:9", "9:16", "4:3", "1:1", or "liquid" for any)
    field(:aspect_ratio, :string)

    # Scope: system widgets (is_system, no owner) are available everywhere, network
    # widgets to the organizations of `network`, organization widgets only to
    # `organization`. A restricted system/network widget is only available to the
    # organizations it is enabled for (widgets_organizations). Non-system widgets
    # without an owner are unassigned and available to no organization.
    field(:is_system, :boolean, default: false)
    belongs_to(:network, Castmill.Networks.Network, type: Ecto.UUID)
    belongs_to(:organization, Castmill.Organizations.Organization, type: Ecto.UUID)
    field(:restricted, :boolean, default: false)

    # Widgets authored in the designer stay unpublished (hidden from playlists)
    # until their draft is first published (see Castmill.Widgets.Authoring).
    field(:published, :boolean, default: true)

    many_to_many(:enabled_organizations, Castmill.Organizations.Organization,
      join_through: Castmill.Widgets.WidgetOrganization,
      join_keys: [widget_id: :id, organization_id: :id]
    )

    # Per-request projection for the requesting organization (see Castmill.Widgets.put_access/2).
    field(:scope, :string, virtual: true)
    field(:can_manage, :boolean, virtual: true)

    # The endpoint in which the widget should ask the server for data updates.
    field(:webhook_url, :string)

    # Granularity in seconds for how often the widget should ask the server for updates.
    field(:update_interval_seconds, :integer, default: 60)

    # Custom fonts included with the widget (list of %{"url" => string, "name" => string})
    field(:fonts, {:array, :map}, default: [])

    # Original assets definition from widget.json (icons, images, fonts metadata)
    field(:assets, :map, default: %{})

    # Widget-provided translations keyed by locale code
    # e.g. %{"en" => %{"name" => "QR Code", ...}, "es" => %{"name" => "Código QR", ...}}
    field(:translations, :map, default: %{})

    timestamps()
  end

  @fields [
    :name,
    :slug,
    :description,
    :template,
    :options_schema,
    :data_schema,
    :meta,
    :aspect_ratio,
    :update_interval_seconds,
    :icon,
    :small_icon,
    :is_system,
    :webhook_url,
    :fonts,
    :assets,
    :translations
  ]

  @doc false
  def changeset(widget, attrs) do
    widget
    |> cast(attrs, @fields)
    |> validate_required([:name, :template])
    |> validate_column_lengths()
    |> unique_name()
    |> unique_constraint(:slug)
    |> validate_template_bindings()
    |> validate_template_lint()
    |> validate_schema(:options_schema, choices: true, visible_when: true)
    |> validate_schema(:data_schema)
    |> validate_choices_provider()
  end

  @doc """
  The fields of `attrs` that `changeset/2` cannot cast (a value of the wrong type), as
  `{field, type}`.
  """
  def cast_errors(attrs) do
    for {field, {_message, [{:type, type} | _]}} <- cast(%__MODULE__{}, attrs, @fields).errors,
        do: {field, type}
  end

  @doc """
  Sets the widget's scope. Only for trusted callers (Castmill.Widgets scope functions).
  """
  def scope_changeset(widget, attrs) do
    widget
    |> cast(attrs, [:is_system, :network_id, :organization_id, :restricted])
    |> check_constraint(:network_id, name: :widgets_single_owner)
    |> check_constraint(:is_system, name: :widgets_system_has_no_owner)
    |> check_constraint(:restricted, name: :widgets_organization_not_restricted)
    |> foreign_key_constraint(:network_id)
    |> foreign_key_constraint(:organization_id)
  end

  @doc """
  The fields an organization may change on a widget it owns.
  """
  def organization_update_changeset(widget, attrs) do
    widget
    |> cast(attrs, [:name, :description])
    |> validate_required([:name])
    |> validate_column_lengths()
    |> unique_name()
  end

  @doc """
  Takes the widget name lock, held until commit: every write that sets an
  organization widget's name checks it is free holding it (`changeset/2`,
  `organization_update_changeset/2`), as does the allocation of a free name
  (`Castmill.Widgets.Authoring`). It comes after every other lock the writer
  takes, the organization's (`Castmill.Organizations.lock_organization/1`)
  and asset locks included: a writer first takes, shared, the asset locks
  of the owners whose directories the row will newly reference
  (`Castmill.Widgets.Packages.lock_assets/2`), which the
  `widget_asset_dir_refs` trigger takes again at no cost.
  """
  def lock_names(repo \\ Castmill.Repo),
    do: repo.query!("SELECT pg_advisory_xact_lock(hashtext($1))", ["widget-names"])

  @doc "Whether a widget other than `except_id` has `name`, ignoring case."
  def name_taken?(repo \\ Castmill.Repo, name, except_id \\ nil) do
    query =
      from(w in __MODULE__, where: fragment("lower(?)", w.name) == fragment("lower(?)", ^name))

    query = if except_id, do: from(w in query, where: w.id != ^except_id), else: query
    repo.exists?(query)
  end

  # Organization widget names are globally unique, ignoring case, which no
  # index enforces: every write that sets one checks it under the name lock
  # (`lock_names/1`), in the write's transaction, so concurrent writers never
  # both take a name. A taken name fails like a unique constraint. Platform
  # writers (system widget loader, network installs) don't check theirs, so no
  # organization's widget can block them.
  defp unique_name(changeset) do
    prepare_changes(changeset, fn changeset ->
      case fetch_change(changeset, :name) do
        {:ok, name} when is_binary(name) ->
          if get_field(changeset, :organization_id),
            do: check_name(changeset, name),
            else: changeset

        _ ->
          changeset
      end
    end)
  end

  defp check_name(changeset, name) do
    # The global lock order: the organization's row lock (its deletion locks it
    # and then its rows), then the asset locks the row's insert or update takes
    # (its newly referenced directories' owners), then the name lock. Writers
    # holding them already (`Castmill.Widgets.Authoring`) take them again at no cost.
    case Castmill.Organizations.lock_organization(get_field(changeset, :organization_id)) do
      {:ok, _network_id} -> lock_and_check_name(changeset, name)
      {:error, :not_found} -> add_error(changeset, :organization_id, "does not exist")
    end
  end

  defp lock_and_check_name(changeset, name) do
    %__MODULE__{}
    |> struct(changeset.changes)
    |> Castmill.Widgets.Packages.referenced_dirs()
    |> Enum.map(&Castmill.Widgets.Packages.key_owner/1)
    |> Castmill.Widgets.Packages.lock_assets(share: true)

    lock_names(changeset.repo)

    if name_taken?(changeset.repo, name, changeset.data.id),
      do: add_error(changeset, :name, "has already been taken", constraint: :unique),
      else: changeset
  end

  # These are string (varchar 255) columns; Postgres counts codepoints.
  defp validate_column_lengths(changeset) do
    Enum.reduce(
      [:name, :description, :aspect_ratio],
      changeset,
      &validate_length(&2, &1, max: 255, count: :codepoints)
    )
  end

  # Rejects malformed fmt/list/first bindings (see Castmill.Widgets.TemplateBindings).
  defp validate_template_bindings(changeset) do
    validate_change(changeset, :template, fn :template, template ->
      case Castmill.Widgets.TemplateBindings.validate(template) do
        :ok -> []
        {:error, messages} -> Enum.map(messages, &{:template, &1})
      end
    end)
  end

  # Rejects templates players cannot render as written (the error tier of
  # Castmill.Widgets.TemplateLint; warnings are reported on upload instead).
  defp validate_template_lint(changeset) do
    validate_change(changeset, :template, fn :template, template ->
      %{template: template}
      |> Castmill.Widgets.TemplateLint.errors()
      |> Enum.map(&{:template, Castmill.Widgets.TemplateLint.describe(&1)})
    end)
  end

  def base_query() do
    from(widget in Castmill.Widgets.Widget, as: :widget)
  end

  def validate_schema(changeset, field, opts \\ []) when is_atom(field) do
    validate_change(changeset, field, fn
      # A widget without options or data (e.g. a publish that removes the last field).
      _field, schema when schema == %{} ->
        []

      field, schema ->
        case Castmill.Widgets.Schema.validate_schema(schema, opts) do
          {:ok, nil} ->
            []

          {:error, message} ->
            [{field, message}]
        end
    end)
  end

  defp validate_choices_provider(changeset) do
    case choices_provider_error(
           get_field(changeset, :options_schema),
           get_field(changeset, :meta)
         ) do
      nil -> changeset
      message -> add_error(changeset, :options_schema, message)
    end
  end

  @doc """
  Widgets whose options take values from integration choices need a fetcher that
  provides them. Returns `nil` or the error message.
  """
  def choices_provider_error(options_schema, meta) do
    needs_provider? =
      is_map(options_schema) and
        Enum.any?(options_schema, fn
          {_key, %{"choices" => %{"list" => list}}} ->
            not Castmill.Widgets.Integrations.Choices.builtin_list?(list)

          _ ->
            false
        end)

    if needs_provider? and not Castmill.Widgets.Integrations.Choices.provider_for_meta?(meta),
      do: "uses choices but the widget's integration fetcher does not implement choices/3"
  end
end
