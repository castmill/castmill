defmodule CastmillWeb.SupportAccessController do
  @moduledoc """
  The time-limited access of network staff to an organization
  (`Castmill.SupportAccess`), seen from the organization:

    * `GET /dashboard/organizations/:organization_id/support-access`: the
      active grants, the history, the network's limits and what the caller
      may do. Members of the organization and admins of its network.
    * `PATCH .../support-access/grants/:id` with `{"days": n}` extends a
      grant; with `{"convert": role}` makes the support member a permanent
      member with that role.
    * `DELETE .../support-access/grants/:id` ends a grant: the grantee
      leaves, permanent admins and network admins revoke it.

  Who may extend, end or convert is decided by `SupportAccess.authorize/3`:
  checked before the write and again inside its transaction, under its locks
  (`authorize: true`), so a role change committed meanwhile is respected.
  """
  use CastmillWeb, :controller
  use CastmillWeb.AccessActorBehaviour

  alias Castmill.Agents
  alias Castmill.Networks
  alias Castmill.Organizations
  alias Castmill.Plug.AuthorizeDash
  alias Castmill.SupportAccess

  action_fallback(CastmillWeb.FallbackController)

  # The writes check the caller's right again under their locks.
  @recheck [authorize: true]

  @impl CastmillWeb.AccessActorBehaviour
  def check_access(actor_id, _action, %{"organization_id" => organization_id}) do
    cond do
      Agents.agent_user?(actor_id) ->
        {:ok, false}

      Organizations.get_user_role(organization_id, actor_id) ->
        {:ok, true}

      true ->
        {:ok, network_admin?(organization_id, actor_id)}
    end
  end

  def check_access(_actor_id, _action, _params), do: {:ok, false}

  plug(AuthorizeDash)

  def index(conn, %{"organization_id" => organization_id}) do
    actor_id = CastmillWeb.CurrentUser.id(conn)
    organization = Organizations.get_organization!(organization_id)
    %{active: active, history: history} = SupportAccess.list_for_org(organization_id)
    permanent_admin? = Organizations.permanent_admin?(organization_id, actor_id)
    network_admin? = Networks.is_network_admin?(actor_id, organization.network_id)

    json(conn, %{
      active: active,
      history: history,
      limits: SupportAccess.limits(organization.network_id),
      permissions: %{
        extend:
          permanent_admin? or
            (network_admin? and not Organizations.has_permanent_admin?(organization_id)),
        end: permanent_admin? or network_admin?,
        convert: permanent_admin?
      }
    })
  end

  def update(conn, %{"organization_id" => organization_id, "id" => id} = params) do
    actor_id = CastmillWeb.CurrentUser.id(conn)

    {action, run} =
      case params do
        %{"convert" => role} -> {:convert, &SupportAccess.convert(&1, role, actor_id, @recheck)}
        %{"days" => days} -> {:extend, &SupportAccess.extend(&1, days, actor_id, @recheck)}
        _ -> {:invalid, nil}
      end

    with :ok <- if(action == :invalid, do: {:error, :invalid_params}, else: :ok),
         {:ok, grant} <- fetch_grant(organization_id, id),
         :ok <- SupportAccess.authorize(grant, actor_id, action),
         {:ok, grant} <- run.(grant) do
      json(conn, %{data: grant})
    else
      error -> render_error(conn, error)
    end
  end

  def delete(conn, %{"organization_id" => organization_id, "id" => id}) do
    actor_id = CastmillWeb.CurrentUser.id(conn)

    with {:ok, grant} <- fetch_grant(organization_id, id),
         {:ok, reason} <- SupportAccess.authorize(grant, actor_id, :end),
         {:ok, grant} <- SupportAccess.end_grant(grant, reason, actor_id, @recheck) do
      json(conn, %{data: grant})
    else
      error -> render_error(conn, error)
    end
  end

  defp fetch_grant(organization_id, id) do
    case SupportAccess.get_grant(organization_id, id) do
      nil -> {:error, :not_found}
      grant -> {:ok, grant}
    end
  end

  defp network_admin?(organization_id, actor_id) do
    case Organizations.get_organization(organization_id) do
      %{network_id: network_id} -> Networks.is_network_admin?(actor_id, network_id)
      nil -> false
    end
  end

  defp render_error(conn, {:error, reason}) do
    {status, error} =
      case reason do
        :not_found -> {:not_found, "not_found"}
        :forbidden -> {:forbidden, "forbidden"}
        :not_active -> {:conflict, "not_active"}
        :limit_reached -> {:conflict, "limit_reached"}
        :quota_exceeded -> {:forbidden, "quota_exceeded"}
        :invalid_role -> {:unprocessable_entity, "invalid_role"}
        :invalid_params -> {:unprocessable_entity, "days_or_convert_required"}
        _ -> {:unprocessable_entity, "failed"}
      end

    conn
    |> put_status(status)
    |> json(%{error: error})
  end
end
