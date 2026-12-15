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
  import Castmill.LockingHelpers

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

  # Runs `fun` in its own database session (`session_async/1`). A raised
  # error (e.g. a deadlock) is returned as `{:raised, exception}`.
  defp in_own_session(fun) do
    session_async(fn ->
      try do
        fun.()
      rescue
        error -> {:raised, error}
      end
    end)
  end

  # Waits until `task` waits for a lock or has finished.
  defp await_blocked_or_done(task, attempts \\ 250) do
    cond do
      waiting?(task) or not Process.alive?(task.pid) ->
        :ok

      attempts == 0 ->
        flunk("The session never waited for a lock")

      true ->
        Process.sleep(20)
        await_blocked_or_done(task, attempts - 1)
    end
  end

  # Another session holds the user row `FOR SHARE` (as an acceptance does)
  # while `writer` starts and waits for it; then the acceptance starts. It
  # also takes the row `FOR SHARE`, which the waiting writer does not stop.
  # Once the holder commits, the writer must not wait for the acceptance
  # while the acceptance waits for the writer.
  defp race_with_acceptance(user, token, writer) do
    parent = self()

    holder =
      in_own_session(fn ->
        Repo.transaction(fn ->
          Accounts.lock_user_email(user.id)
          send(parent, :held)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :held, 5_000

    writing = in_own_session(writer)
    await_waiting(writing)

    # Without a common lock order the acceptance gets the row and waits for
    # the writer's networks_users row; with it, it waits for the writer or
    # completes.
    accepting = in_own_session(fn -> Organizations.accept_invitation(token, user.id) end)
    await_blocked_or_done(accepting)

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

  # Two email change links used at once: the user row is locked before the
  # token is checked, so the second finds the email already changed and is
  # refused, and the change deletes the invitations of the replaced email.
  test "concurrent email change links change the email once", %{
    organization: organization,
    user: user
  } do
    original = user.email
    suffix = System.unique_integer([:positive])
    emails = ["second-#{suffix}@example.com", "third-#{suffix}@example.com"]

    for email <- emails do
      {:ok, _} = Organizations.invite_user(organization.id, email, :member)
    end

    tokens =
      for email <- emails do
        {encoded, user_token} = Castmill.Accounts.UserToken.build_email_change_token(user, email)
        Repo.insert!(user_token)
        encoded
      end

    parent = self()

    holder =
      in_own_session(fn ->
        Repo.transaction(fn ->
          Accounts.lock_user_email(user.id)
          send(parent, :held)
          receive do: (:commit -> :ok)
        end)
      end)

    assert_receive :held, 5_000

    changes =
      for {token, email} <- Enum.zip(tokens, emails) do
        in_own_session(fn -> Accounts.verify_email_token(token, email) end)
      end

    await_waiting(changes)
    send(holder.pid, :commit)
    assert {:ok, :ok} = Task.await(holder, 5_000)

    results = Task.await_many(changes, 10_000)
    assert [{:ok, %User{email: final}}] = Enum.filter(results, &match?({:ok, _}, &1))
    assert [{:error, :invalid_token}] = Enum.filter(results, &match?({:error, _}, &1))
    assert Repo.get!(User, user.id).email == final

    pending =
      Repo.all(
        from(i in OrganizationsInvitation,
          where: i.organization_id == ^organization.id and i.status == "invited",
          select: i.email
        )
      )

    refute original in pending
    assert Enum.sort(pending) == Enum.sort(emails)
  end

  test "an email change replaces the stored email, not a stale one", %{
    organization: organization,
    user: user
  } do
    suffix = System.unique_integer([:positive])
    second = "second-#{suffix}@example.com"
    {:ok, _} = Organizations.invite_user(organization.id, second, :member)

    {:ok, _} = Accounts.update_user(user, %{email: second})
    # `user` still has the original email.
    {:ok, _} = Accounts.update_user(user, %{email: "third-#{suffix}@example.com"})

    refute Repo.exists?(
             from(i in OrganizationsInvitation,
               where: i.email == ^second and i.status == "invited"
             )
           )
  end

  test "an email change link only sets the address it was sent to", %{user: user} do
    suffix = System.unique_integer([:positive])
    sent_to = "new-#{suffix}@example.com"
    {encoded, user_token} = Castmill.Accounts.UserToken.build_email_change_token(user, sent_to)
    Repo.insert!(user_token)

    assert {:error, :invalid_token} =
             Accounts.verify_email_token(encoded, "other-#{suffix}@example.com")

    assert {:ok, %User{email: ^sent_to}} = Accounts.verify_email_token(encoded)
    assert {:error, :invalid_token} = Accounts.verify_email_token(encoded, sent_to)
  end
end
