defmodule Castmill.InvitationUserLockingTest do
  @moduledoc """
  Accepting an invitation that excludes network staff locks the user row,
  then their networks_users row. Blocking and deleting the user take them in
  the same order (see agents/systems/SUPPORT-ACCESS.md), so either waits for
  the other instead of deadlocking. These tests run outside the SQL sandbox,
  in separate database sessions; they delete what they create.
  """
  use ExUnit.Case, async: false

  import Ecto.Query
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  alias Castmill.Accounts
  alias Castmill.Accounts.User
  alias Castmill.Networks
  alias Castmill.Organizations
  alias Castmill.Organizations.OrganizationsInvitation
  alias Castmill.Repo
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)

    network = network_fixture()

    organization =
      organization_fixture(%{
        network: network,
        name: "User locking #{System.unique_integer([:positive])}"
      })

    user = user_fixture(%{network_id: network.id})

    on_exit(fn ->
      :ok = Sandbox.checkout(Repo, sandbox: false)
      Repo.delete_all(from(u in User, where: u.id == ^user.id))

      Repo.delete_all(
        from(o in Castmill.Organizations.Organization, where: o.network_id == ^network.id)
      )

      Repo.delete_all(from(n in Castmill.Networks.Network, where: n.id == ^network.id))
    end)

    {:ok, token} = Organizations.invite_user(organization.id, user.email, :member)

    from(i in OrganizationsInvitation, where: i.token == ^token)
    |> Repo.update_all(set: [excludes_staff: true])

    %{network: network, organization: organization, user: user, token: token}
  end

  # Runs `fun` in a task with its own database session, and returns the task
  # with that session's backend pid. A raised error (e.g. a deadlock) is
  # returned as `{:raised, exception}`; the task tells the test when done.
  defp in_own_session(fun) do
    parent = self()

    task =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        %{rows: [[pid]]} = Repo.query!("SELECT pg_backend_pid()")
        send(parent, {:backend_pid, self(), pid})

        result =
          try do
            fun.()
          rescue
            error -> {:raised, error}
          end

        send(parent, {:done, self()})
        result
      end)

    task_pid = task.pid
    assert_receive {:backend_pid, ^task_pid, backend_pid}, 5_000
    {task, backend_pid}
  end

  # Waits until that session (by its own backend pid) waits for a lock, or,
  # with `or_done`, until its task has finished.
  defp await_blocked({task, backend_pid}, or_done \\ false, attempts \\ 250) do
    task_pid = task.pid

    %{rows: [[blocked]]} =
      Repo.query!("SELECT cardinality(pg_blocking_pids($1)) > 0", [backend_pid])

    done =
      or_done and
        receive do
          {:done, ^task_pid} -> true
        after
          0 -> false
        end

    cond do
      blocked or done ->
        :ok

      attempts == 0 ->
        flunk("Session #{backend_pid} never waited for a lock")

      true ->
        Process.sleep(20)
        await_blocked({task, backend_pid}, or_done, attempts - 1)
    end
  end

  # Another session holds the user row `FOR SHARE` (as an acceptance does)
  # while `writer` starts and waits for it; then the acceptance starts. It
  # also takes the row `FOR SHARE`, which the waiting writer does not stop.
  # Once the holder commits, the writer must not wait for the acceptance
  # while the acceptance waits for the writer.
  defp race_with_acceptance(user, token, writer) do
    parent = self()

    {holder, _holder_pid} =
      in_own_session(fn ->
        Repo.transaction(fn ->
          Accounts.lock_user_email(user.id)
          send(parent, :held)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :held, 5_000

    {writing, _} = writer_session = in_own_session(writer)
    await_blocked(writer_session)

    # Without a common lock order the acceptance gets the row and waits for
    # the writer's networks_users row; with it, it waits for the writer or
    # completes.
    {accepting, _} =
      accepting_session =
      in_own_session(fn -> Organizations.accept_invitation(token, user.id) end)

    await_blocked(accepting_session, true)

    send(holder.pid, :commit)
    assert {:ok, :ok} = Task.await(holder, 5_000)

    {Task.await(writing, 10_000), Task.await(accepting, 10_000)}
  end

  test "blocking the invitee while they accept does not deadlock", %{
    network: network,
    organization: organization,
    user: user,
    token: token
  } do
    {blocking, accepting} =
      race_with_acceptance(user, token, fn ->
        Networks.block_user(user.id, network.id, nil, "test")
      end)

    assert {:ok, %User{blocked_at: %DateTime{}}} = blocking
    refute match?({:raised, _}, accepting), inspect(accepting)
    assert {:ok, _} = accepting
    assert Organizations.get_organizations_user(organization.id, user.id)
  end

  test "deleting the invitee while they accept does not deadlock", %{
    organization: organization,
    user: user,
    token: token
  } do
    {deleting, accepting} =
      race_with_acceptance(user, token, fn -> Accounts.delete_user(user.id) end)

    assert {:ok, _} = deleting
    refute match?({:raised, _}, accepting), inspect(accepting)
    refute Repo.get(User, user.id)
    refute Organizations.get_organizations_user(organization.id, user.id)
  end
end
