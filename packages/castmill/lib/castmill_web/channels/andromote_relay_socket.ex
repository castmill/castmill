defmodule CastmillWeb.AndromoteRelaySocket do
  @moduledoc """
  Raw binary WebSocket for Andromote sessions at
  `/andromote/relay/websocket?token=<relay token>`.

  Each connection is one peer (the device or the viewer) of one session. The
  frames are forwarded to the session's `Castmill.Andromote.Relay`, directly
  or through `Castmill.Andromote.Bridge` when the relay runs on another node.
  """
  @behaviour Phoenix.Socket.Transport

  alias Castmill.Andromote
  alias Castmill.Andromote.{Bridge, Relay}

  require Logger

  @impl true
  def child_spec(_opts), do: :ignore

  @impl true
  def connect(%{params: params, connect_info: connect_info}) do
    case Andromote.verify_relay_token_with_root(params["token"]) do
      {:ok, session, role, user_id, is_root} ->
        case authorized_deadline(session, role, user_id, is_root) do
          {:ok, expires_at, deadline} ->
            {:ok,
             %{
               session: session,
               role: role,
               user_id: user_id,
               is_root: is_root,
               membership_expires_at: expires_at,
               membership_deadline: deadline,
               ip: peer_ip(connect_info),
               handle: nil,
               early: []
             }}

          :expired ->
            :error
        end

      {:error, _} ->
        :error
    end
  end

  @impl true
  def init(state) do
    schedule_expiry(state.membership_expires_at, state.membership_deadline)

    # A viewer's access ends with a membership or support grant before its
    # expiry too (removal, revocation), or changes with its role or expiry,
    # or with a membership that starts:
    # `Organizations.broadcast_membership_ended/2`,
    # `broadcast_membership_changed/2` and `broadcast_membership_started/2`
    # tell this process, which checks the access again. The check is repeated
    # once here, so a membership that ended since `connect/1` is not missed.
    if watch_memberships?(state) do
      Phoenix.PubSub.subscribe(Castmill.PubSub, "users:#{state.user_id}")
      send(self(), :reauthorize)
    end

    send(self(), :attach)
    {:ok, state}
  end

  @impl true
  def handle_in({frame, opts}, %{handle: handle} = state) when is_pid(handle) do
    if expired?(state) do
      {:stop, :normal, state}
    else
      if opts[:opcode] == :binary and byte_size(frame) > 0 do
        send(handle, {:peer_in, state.role, self(), frame})
      end

      {:ok, state}
    end
  end

  # Frames received before the relay is attached are kept (bounded) and sent after.
  def handle_in({frame, opts}, %{handle: nil, early: early} = state)
      when length(early) < 32 do
    cond do
      expired?(state) ->
        {:stop, :normal, state}

      opts[:opcode] == :binary and byte_size(frame) > 0 ->
        {:ok, %{state | early: [frame | early]}}

      true ->
        {:ok, state}
    end
  end

  def handle_in(_message, state), do: {:ok, state}

  @impl true
  def handle_info(:attach, state) do
    if expired?(state) do
      {:stop, :normal, state}
    else
      attach(state)
    end
  end

  def handle_info({:andromote_relay, :frame, frame}, state) do
    if expired?(state),
      do: {:stop, :normal, state},
      else: {:push, {:binary, frame}, state}
  end

  # Reauthorization can move the deadline (later, or none), so a timer set
  # for an earlier deadline is stale and is ignored.
  def handle_info(
        {:membership_expired, expires_at},
        %{membership_expires_at: expires_at} = state
      ),
      do: {:stop, :normal, state}

  def handle_info({:membership_expired, _stale}, state), do: {:ok, state}

  # A membership started (support access granted, an invitation accepted),
  # ended, or its role or expiry changed (support access extended or
  # converted, role updated): the access and deadline are checked again. A
  # viewer authorized without an expiry (e.g. an explicit grant) who then
  # gets a temporary membership is limited by it from then on, as
  # `Organizations.has_access/4` is.
  def handle_info({event, _organization_id}, state)
      when event in [:membership_started, :membership_ended, :membership_changed],
      do: reauthorize(state)

  def handle_info(:reauthorize, state), do: reauthorize(state)

  # The viewer's account was blocked (`SessionUtils.disconnect_user/1`).
  def handle_info(:access_revoked, state), do: reauthorize(state)

  def handle_info({:andromote_relay, :close, frame}, state), do: close(frame, state)

  def handle_info({:DOWN, _, :process, pid, _}, %{handle: pid} = state) do
    close(Relay.system_frame(%{t: "ended", reason: "error"}), %{state | handle: nil})
  end

  def handle_info(:stop, state), do: {:stop, :normal, state}
  def handle_info(_message, state), do: {:ok, state}

  @impl true
  def terminate(_reason, _state), do: :ok

  defp attach(state) do
    meta = %{user_id: state.user_id, ip: state.ip}

    case Bridge.attach(state.session, state.role, self(), meta) do
      {:ok, handle} ->
        Process.monitor(handle)

        for frame <- Enum.reverse(state.early),
            do: send(handle, {:peer_in, state.role, self(), frame})

        {:ok, %{state | handle: handle, early: []}}

      {:error, reason} ->
        Logger.info(
          "Andromote relay attach failed for session #{state.session.id}: #{inspect(reason)}"
        )

        reason = if reason == :ended, do: state.session.end_reason || "stopped", else: "error"
        close(Relay.system_frame(%{t: "ended", reason: reason}), state)
    end
  end

  defp close(frame, state) do
    send(self(), :stop)
    {:push, {:binary, frame}, %{state | handle: nil}}
  end

  defp schedule_expiry(nil, _deadline), do: :ok

  defp schedule_expiry(expires_at, deadline) do
    delay = max(deadline - System.monotonic_time(:millisecond), 0)
    Process.send_after(self(), {:membership_expired, expires_at}, delay)
  end

  defp watch_memberships?(state), do: state.role == "viewer" and not state.is_root

  # Access may come from a membership in another organization of the line
  # (see `organization_deadline/3`), so any ended membership is checked.
  defp reauthorize(state) do
    case authorized_deadline(state.session, state.role, state.user_id, state.is_root) do
      {:ok, expires_at, _deadline} when expires_at == state.membership_expires_at ->
        {:ok, state}

      {:ok, expires_at, deadline} ->
        schedule_expiry(expires_at, deadline)
        {:ok, %{state | membership_expires_at: expires_at, membership_deadline: deadline}}

      :expired ->
        close(Relay.system_frame(%{t: "ended", reason: "revoked"}), state)
    end
  end

  # `{:ok, expires_at, deadline}`: the database-clock expiry (nil: none) and
  # the same instant on this node's monotonic clock (milliseconds), measured
  # from the database clock, so the node's wall clock never decides expiry.
  defp authorized_deadline(_session, "device", _user_id, _is_root), do: {:ok, nil, nil}

  defp authorized_deadline(%{user_id: user_id}, "viewer", user_id, true)
       when not is_nil(user_id),
       do: {:ok, nil, nil}

  defp authorized_deadline(
         %{user_id: user_id, organization_id: org_id} = session,
         "viewer",
         user_id,
         _is_root
       )
       when not is_nil(user_id) and not is_nil(org_id) do
    # Taken before the access check and on the database's clock, as the check
    # is: a membership that ends between the check and the deadline lookup
    # still counts, and gives a deadline already past (the relay closes at
    # once) instead of none.
    checked_at = Castmill.Repo.db_now()

    authorized =
      case session.device_id do
        nil ->
          Andromote.can_access_unregistered?(org_id, user_id)

        device_id ->
          case Castmill.Devices.get_device(device_id) do
            %{organization_id: ^org_id} ->
              Castmill.Organizations.has_access(org_id, user_id, "devices", :remote_access)

            _ ->
              false
          end
      end

    if authorized and not blocked?(user_id),
      do: organization_deadline(org_id, user_id, checked_at),
      else: :expired
  end

  defp authorized_deadline(_session, _role, _user_id, _is_root), do: :expired

  # A blocked viewer (or a member of a blocked organization) loses remote
  # access as they lose the dashboard (`SessionUtils.check_user_blocked_status/1`).
  defp blocked?(user_id) do
    not match?(
      {:ok, _},
      CastmillWeb.SessionUtils.check_user_blocked_status(Castmill.Accounts.get_user(user_id))
    )
  end

  # Access can come from a membership or a grant in the session's
  # organization, in an organization above it, or in a child of either
  # (`Organizations.has_access/4`). Which one authorized the viewer is not
  # known here, so the relay closes when the first temporary membership among
  # them ends; a viewer who still has access connects again. Memberships that
  # had ended before the access check authorized nothing and are left out.
  defp organization_deadline(org_id, user_id, checked_at) do
    import Ecto.Query

    org_ids = organization_line(org_id, [])

    # Sampled before the query, as `statement_timestamp()` is taken when it
    # starts: a slow query or reply then moves the deadline earlier, never
    # later.
    sampled_at = System.monotonic_time(:millisecond)

    # membership-scope: all (judged at the access check's DB instant)
    {expires_at, db_now} =
      from(ou in Castmill.Organizations.OrganizationsUsers,
        join: o in Castmill.Organizations.Organization,
        on: o.id == ou.organization_id,
        where: ou.user_id == ^user_id and ou.expires_at > ^checked_at,
        where: o.id in ^org_ids or o.organization_id in ^org_ids,
        select: {min(ou.expires_at), fragment("statement_timestamp()")}
      )
      |> Castmill.Repo.one()

    case expires_at do
      nil ->
        {:ok, nil, nil}

      expires_at ->
        remaining = DateTime.diff(expires_at, db_now, :millisecond)
        {:ok, expires_at, sampled_at + remaining}
    end
  end

  # The organization and those above it.
  defp organization_line(nil, ids), do: ids

  defp organization_line(org_id, ids) do
    if org_id in ids do
      ids
    else
      case Castmill.Organizations.get_organization(org_id) do
        nil -> [org_id | ids]
        organization -> organization_line(organization.organization_id, [org_id | ids])
      end
    end
  end

  defp expired?(%{membership_deadline: nil}), do: false

  defp expired?(%{membership_deadline: deadline}),
    do: System.monotonic_time(:millisecond) >= deadline

  defp peer_ip(connect_info) do
    case connect_info do
      %{peer_data: %{address: address}} ->
        conn = %Plug.Conn{remote_ip: address, req_headers: Map.get(connect_info, :x_headers, [])}
        Andromote.client_ip(conn)

      _ ->
        nil
    end
  end
end
