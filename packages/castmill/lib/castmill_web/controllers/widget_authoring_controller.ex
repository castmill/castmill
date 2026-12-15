defmodule CastmillWeb.WidgetAuthoringController do
  @moduledoc """
  Dashboard API of widget authoring (the designer and, through the MCP
  Dispatcher, agents): `/dashboard/organizations/:organization_id/widgets/...`.
  Thin over `Castmill.Widgets.Authoring`; see `agents/systems/WIDGET-AUTHORING.md`.

  Authors are the roles with widgets `:create`/`:update` in the permission matrix
  (admins and managers). Drafts exist only for the organization's own widgets:
  system and network widgets are `404` here and are cloned instead.

  Error bodies are `%{code, error}`, plus `revision` on `409 conflict`.
  """
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  require Logger

  alias Castmill.{Organizations, SafeHttp, Widgets}
  alias Castmill.Plug.AuthorizeDash
  alias Castmill.Widgets.{Authoring, PackageProcessor, Widget, WidgetDraft}
  alias Castmill.Widgets.Authoring.{Ops, Starters}

  plug(AuthorizeDash)

  @permissions %{
    starters: :create,
    create: :create,
    clone: :create,
    show_draft: :update,
    patch_draft: :update,
    publish: :update,
    discard: :update,
    put_fixture: :update,
    delete_fixture: :update,
    upload_asset: :update,
    delete_asset: :update,
    designer_state: :update
  }

  @sections ~w(outline template options_schema data_schema translations fonts assets fixtures settings report)

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, action, %{"organization_id" => organization_id}) do
    case Map.fetch(@permissions, action) do
      {:ok, permission} ->
        {:ok, Organizations.has_access(organization_id, actor_id, "widgets", permission)}

      :error ->
        {:ok, false}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  # `preview=true` adds what the "New widget" dialog's live thumbnails render.
  def starters(conn, params),
    do: json(conn, %{data: Starters.list(preview: params["preview"] in ["true", true])})

  # Also reached from `POST /widgets` without a package file (see
  # `CastmillWeb.OrganizationController.create_widget/2`).
  def create(conn, %{"organization_id" => organization_id} = params) do
    attrs = Map.drop(params, ["organization_id"])

    organization_id
    |> Authoring.create_widget(actor_id(conn), attrs)
    |> created(conn, organization_id)
  end

  def clone(conn, %{"organization_id" => organization_id, "widget_id" => widget_id} = params) do
    organization_id
    |> Authoring.clone(actor_id(conn), widget_id, params["name"])
    |> created(conn, organization_id)
  end

  # `sections`: a comma-separated list (or array) of @sections, and "schemas" for
  # both schemas; default "outline" (compact). `node_id`: also return that node's
  # subtree (with `$id`s) and its JSON pointer.
  def show_draft(conn, %{"organization_id" => organization_id, "widget_id" => widget_id} = params) do
    with {:ok, draft} <- Authoring.get_draft(organization_id, widget_id),
         {:ok, sections} <- sections(params["sections"]),
         {:ok, node} <- node(draft, params["node_id"]) do
      json(conn, %{data: draft |> draft_view(sections) |> Map.merge(node)})
    else
      error -> error(conn, error)
    end
  end

  def patch_draft(
        conn,
        %{"organization_id" => organization_id, "widget_id" => widget_id} = params
      ) do
    organization_id
    |> Authoring.apply_ops(actor_id(conn), widget_id, params["base_revision"], params["ops"])
    |> written(conn)
  end

  def publish(conn, %{"organization_id" => organization_id, "widget_id" => widget_id} = params) do
    case Authoring.publish(organization_id, actor_id(conn), widget_id, params["base_revision"]) do
      {:ok, %{widget: widget, version: version, report: report}} ->
        json(conn, %{data: %{widget: summary(widget), version: version, report: report}})

      error ->
        error(conn, error)
    end
  end

  def discard(conn, %{"organization_id" => organization_id, "widget_id" => widget_id}) do
    organization_id |> Authoring.discard_draft(actor_id(conn), widget_id) |> written(conn)
  end

  def put_fixture(
        conn,
        %{"organization_id" => org, "widget_id" => widget_id, "name" => name} = params
      ) do
    attrs = Map.take(params, ["options", "data", "active"])
    org |> Authoring.put_fixture(actor_id(conn), widget_id, name, attrs) |> written(conn)
  end

  def delete_fixture(conn, %{"organization_id" => org, "widget_id" => widget_id, "name" => name}) do
    org |> Authoring.delete_fixture(actor_id(conn), widget_id, name) |> written(conn)
  end

  # JSON `{category, name, filename, content_base64}` or `{category, name,
  # filename?, url}` (agents, through the MCP Dispatcher), or multipart
  # `{category, name, file}`. A `url` is downloaded with `SafeHttp` (no private
  # hosts) and capped at the category's size. `name` defaults to the file name
  # without its extension; `filename` to the URL's last path segment. The widget
  # must be the organization's own before anything is read or downloaded;
  # `put_asset/7` checks it again under the write lock.
  def upload_asset(conn, %{"organization_id" => org, "widget_id" => widget_id} = params) do
    with %Widget{} <- Widgets.get_organization_widget(org, widget_id) || {:error, :not_found},
         {:ok, filename, body} <- asset_content(params) do
      name = params["name"] || Path.rootname(Path.basename(filename))

      org
      |> Authoring.put_asset(actor_id(conn), widget_id, params["category"], name, filename, body)
      |> written(conn)
    else
      error -> error(conn, error)
    end
  end

  def delete_asset(conn, %{"organization_id" => org, "widget_id" => id} = params) do
    org
    |> Authoring.delete_asset(actor_id(conn), id, params["category"], params["name"])
    |> written(conn)
  end

  # The open designer sessions and their view state (what "this" is for an agent).
  def designer_state(conn, %{"organization_id" => organization_id, "widget_id" => widget_id}) do
    case Authoring.get_draft(organization_id, widget_id) do
      {:ok, draft} ->
        json(conn, %{
          data: %{
            revision: draft.revision,
            sessions:
              CastmillWeb.WidgetDesignerChannel.designer_state(draft.widget_id, organization_id)
          }
        })

      error ->
        error(conn, error)
    end
  end

  # --- Responses ---------------------------------------------------------------

  defp created({:ok, %{widget: widget, draft: draft, report: report}}, conn, organization_id) do
    conn
    |> put_status(:created)
    |> json(%{
      data: %{
        widget: summary(Castmill.Widgets.put_access(widget, organization_id)),
        draft: draft_view(draft, ["outline"]),
        report: report
      }
    })
  end

  defp created(error, conn, _organization_id), do: error(conn, error)

  # Every write returns the new revision and the draft's validation report.
  defp written({:ok, %{draft: draft, report: report} = result}, conn) do
    json(conn, %{
      data:
        result
        |> Map.take([:assigned_ids, :reference])
        |> Map.merge(%{revision: draft.revision, report: report})
    })
  end

  defp written(error, conn), do: error(conn, error)

  defp summary(widget),
    do:
      Map.take(widget, [
        :id,
        :name,
        :slug,
        :description,
        :aspect_ratio,
        :published,
        :scope,
        :can_manage
      ])

  defp draft_view(%WidgetDraft{} = draft, sections) do
    document = WidgetDraft.document(draft)

    base = %{
      widget_id: draft.widget_id,
      revision: draft.revision,
      active_fixture: draft.active_fixture,
      updated_by_id: draft.updated_by_id,
      updated_at: draft.updated_at
    }

    Enum.reduce(sections, base, fn
      "outline", acc -> Map.put(acc, :outline, Authoring.outline(draft.template))
      "report", acc -> Map.put(acc, :report, Authoring.report(draft))
      section, acc -> Map.put(acc, String.to_existing_atom(section), document[section])
    end)
  end

  defp sections(nil), do: {:ok, ["outline"]}
  defp sections(value) when is_binary(value), do: sections(String.split(value, ",", trim: true))

  defp sections(list) when is_list(list) do
    if Enum.all?(list, &is_binary/1),
      do: known_sections(list),
      else: {:error, {:bad_request, "sections must be a list of strings"}}
  end

  defp sections(_value), do: {:error, {:bad_request, "sections must be a list"}}

  defp known_sections(list) do
    list =
      list
      |> Enum.map(&String.trim/1)
      |> Enum.flat_map(&if(&1 == "schemas", do: ["options_schema", "data_schema"], else: [&1]))

    case Enum.reject(list, &(&1 in @sections)) do
      [] -> {:ok, Enum.uniq(list)}
      unknown -> {:error, {:bad_request, "Unknown sections: #{Enum.join(unknown, ", ")}"}}
    end
  end

  defp node(_draft, nil), do: {:ok, %{}}

  defp node(draft, node_id) when is_binary(node_id) do
    document = WidgetDraft.document(draft)

    with {:ok, segs} <- Ops.resolve(document, "node:" <> node_id),
         {:ok, node} <- Ops.fetch(document, segs) do
      {:ok, %{node: node, node_path: Ops.pointer(segs)}}
    else
      _ -> {:error, :node_not_found}
    end
  end

  defp node(_draft, _node_id), do: {:error, :node_not_found}

  defp asset_content(%{"file" => %Plug.Upload{path: path, filename: filename}}) do
    case File.read(path) do
      {:ok, body} -> {:ok, filename, body}
      _ -> {:error, {:invalid_asset, "Failed to read the uploaded file"}}
    end
  end

  defp asset_content(%{"content_base64" => content, "filename" => filename})
       when is_binary(content) and is_binary(filename) do
    case Base.decode64(content, ignore: :whitespace) do
      {:ok, body} -> {:ok, filename, body}
      :error -> {:error, {:invalid_asset, "content_base64 is not valid base64"}}
    end
  end

  defp asset_content(%{"url" => url} = params) when is_binary(url) do
    max = PackageProcessor.max_asset_size(params["category"])
    filename = params["filename"] || url_filename(url)

    cond do
      is_nil(max) ->
        {:error, {:invalid_asset, "Unknown asset category"}}

      not is_binary(filename) or filename == "" ->
        {:error, {:invalid_asset, "Pass a filename: the URL has no file name"}}

      true ->
        case SafeHttp.get(url, max_body_bytes: max, accept: "*/*") do
          {:ok, %{body: body}} -> {:ok, filename, body}
          {:error, :feed_too_large} -> {:error, {:invalid_asset, "Asset exceeds the size cap"}}
          {:error, reason} -> {:error, {:invalid_asset, "Could not download the URL: #{reason}"}}
        end
    end
  end

  defp asset_content(_params),
    do: {:error, {:invalid_asset, "Pass a file, a url, or filename and content_base64"}}

  # The percent-decoded last path segment of `url`, or nil when the URL or its
  # encoding is malformed.
  defp url_filename(url) do
    with %URI{path: path} when is_binary(path) <- URI.parse(url),
         name = path |> Path.basename() |> URI.decode() |> Path.basename(),
         true <- String.valid?(name) do
      name
    else
      _ -> nil
    end
  rescue
    ArgumentError -> nil
  end

  defp error(conn, {:error, :conflict, draft}) do
    conn
    |> put_status(:conflict)
    |> json(%{
      code: "conflict",
      error: "The draft changed; re-apply your ops on the current revision",
      revision: draft.revision
    })
  end

  defp error(conn, {:error, %Ecto.Changeset{} = changeset}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{
      code: "invalid_widget",
      errors: CastmillWeb.ChangesetJSON.error(%{changeset: changeset}).errors
    })
  end

  defp error(conn, {:error, {:incompatible, items}}) do
    conn
    |> put_status(:conflict)
    |> json(%{
      code: "incompatible",
      error: "This version would make saved playlist items invalid",
      total: length(items),
      items: Enum.take(items, 20)
    })
  end

  defp error(conn, {:error, {:invalid, report}}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{code: "invalid", error: "Fix the draft's errors before publishing", report: report})
  end

  defp error(conn, {:error, {:invalid_op, index, message}}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{code: "invalid_op", error: message, index: index})
  end

  defp error(conn, {:error, {code, message}})
       when code in [:invalid_document, :invalid_fixture, :invalid_asset, :bad_request] do
    status = if code == :bad_request, do: :bad_request, else: :unprocessable_entity
    conn |> put_status(status) |> json(%{code: to_string(code), error: message})
  end

  defp error(conn, {:error, reason}) when is_atom(reason) do
    {status, message} =
      case reason do
        :not_found -> {:not_found, "Widget not found"}
        :node_not_found -> {:not_found, "Node not found"}
        :unknown_starter -> {:unprocessable_entity, "Unknown starter"}
        :not_published -> {:unprocessable_entity, "The widget has no published version"}
        :asset_in_use -> {:conflict, "The draft still references this asset"}
        :quota_exceeded -> {:unprocessable_entity, "Storage quota exceeded"}
        :network_storage_exceeded -> {:unprocessable_entity, "Network storage limit exceeded"}
        _ -> {:unprocessable_entity, "The request failed"}
      end

    conn |> put_status(status) |> json(%{code: to_string(reason), error: message})
  end

  defp error(conn, {:error, message}) when is_binary(message) do
    conn |> put_status(:unprocessable_entity) |> json(%{code: "error", error: message})
  end

  # Unexpected failures (e.g. storage) are logged, not exposed.
  defp error(conn, {:error, reason}) do
    Logger.warning("[WidgetAuthoring] #{conn.method} #{conn.request_path}: #{inspect(reason)}")

    conn
    |> put_status(:unprocessable_entity)
    |> json(%{code: "error", error: "The request failed"})
  end

  defp actor_id(conn), do: (conn.assigns[:current_actor] || conn.assigns[:current_user]).id
end
