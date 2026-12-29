defmodule Castmill.Accounts do
  @moduledoc """
  The Accounts context.
  """

  @behaviour Castmill.AccountsBehaviour

  import Ecto.Query, warn: false
  alias Castmill.Repo

  alias Castmill.Accounts.AccessToken
  alias Castmill.Accounts.UserToken
  alias Castmill.Accounts.UserNotifier
  alias Castmill.Accounts.User
  alias Castmill.Organizations.Organization
  alias Castmill.Organizations.OrganizationsUsers
  alias Castmill.Accounts.SignUp
  alias Castmill.Accounts.UserCredential
  alias Castmill.QueryHelpers

  @doc """
    List all users.
  """
  def list_users(%{search: search, page: page, page_size: page_size}) do
    offset = max((page - 1) * page_size, 0)

    User.base_query()
    |> QueryHelpers.where_name_like(search)
    |> Ecto.Query.order_by([d], asc: d.name)
    |> Ecto.Query.limit(^page_size)
    |> Ecto.Query.offset(^offset)
    |> Repo.all()
  end

  def list_users do
    Repo.all(User)
  end

  def count_users(%{search: search}) do
    User.base_query()
    |> QueryHelpers.where_name_like(search)
    |> Repo.aggregate(:count, :id)
  end

  def update_user(%User{} = user, attrs) do
    Ecto.Multi.new()
    |> update_user_multi(user.id, attrs)
    |> Repo.transaction()
    |> case do
      {:ok, %{user: user}} -> {:ok, user}
      {:error, :locked, :not_found, _changes} -> {:error, :not_found}
      {:error, :user, changeset, _changes} -> {:error, changeset}
    end
  end

  # Updates the user. An invitation is accepted only by the account with the
  # email it was sent to (`invitation_email?/2`), so a changed email takes the
  # pending organization and team invitations sent to the old one with it:
  # they cannot be accepted after the user's access was taken away by
  # changing the email back. The changeset is built from the user's row
  # locked first (`lock_user/1`), not from a struct read earlier: two email
  # changes run one after the other, and each deletes the invitations of the
  # email it actually replaces. `check` sees the locked user and may refuse
  # the update (`{:error, reason}`) before anything is written.
  defp update_user_multi(multi, user_id, attrs, check \\ fn _user -> :ok end) do
    multi
    |> Ecto.Multi.run(:locked, fn _repo, _changes ->
      with %User{} = user <- lock_user(user_id),
           :ok <- check.(user) do
        {:ok, user}
      else
        nil -> {:error, :not_found}
        {:error, reason} -> {:error, reason}
      end
    end)
    |> Ecto.Multi.update(:user, fn %{locked: user} -> User.changeset(user, attrs) end)
    |> Ecto.Multi.run(:invitations, fn repo, %{locked: %User{email: old_email}, user: user} ->
      if invitation_email?(old_email, user.email) do
        {:ok, 0}
      else
        {org_count, _} =
          repo.delete_all(
            pending_invitations(Castmill.Organizations.OrganizationsInvitation, old_email)
          )

        {team_count, _} =
          repo.delete_all(pending_invitations(Castmill.Teams.Invitation, old_email))

        {:ok, org_count + team_count}
      end
    end)
  end

  defp pending_invitations(schema, email) do
    from(i in schema,
      where: i.status == "invited" and fragment("lower(?)", i.email) == ^String.downcase(email)
    )
  end

  @doc """
  Whether an invitation sent to `invitation_email` is for the account whose
  email is `email` (case-insensitive).
  """
  def invitation_email?(invitation_email, email)
      when is_binary(invitation_email) and is_binary(email),
      do: String.downcase(invitation_email) == String.downcase(email)

  def invitation_email?(_invitation_email, _email), do: false

  @doc """
  The user's email (nil: no such user), with their row locked `FOR SHARE`
  until the transaction commits, so it cannot change meanwhile. Accepting an
  invitation locks it before the invitation row, the order an email change
  (`update_user/2`) takes them in.
  """
  def lock_user_email(user_id) do
    Repo.one(from(u in User, where: u.id == ^user_id, select: u.email, lock: "FOR SHARE"))
  end

  @doc """
  The user (nil: no such user), with their row locked `FOR NO KEY UPDATE`
  until the transaction commits. Blocking and deleting a user take it
  before their networks_users rows, the order invitation acceptance
  (`lock_user_email/1`, then `Networks.lock_network_role/2`) takes them in.
  Foreign keys to the user (`KEY SHARE`) do not wait for it.
  """
  def lock_user(user_id) do
    Repo.one(from(u in User, where: u.id == ^user_id, lock: "FOR NO KEY UPDATE"))
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking user changes.

  ## Examples

      iex> change_user(user)
      %Ecto.Changeset{data: %User{}}

  """
  def change_user(%User{} = user, attrs \\ %{}) do
    User.changeset(user, attrs)
  end

  @doc """
    Returns the user with the access that has the given token.
  """
  def get_user_by_access_token(token, source_ip) do
    if is_nil(token) do
      {:error, "No token provided"}
    else
      secret_hash = :crypto.hash(:sha256, token) |> Base.encode16(case: :lower)

      from(at in AccessToken, where: at.secret_hash == ^secret_hash, select: at)
      |> Repo.update_all(
        set: [accessed_at: DateTime.utc_now(), last_ip: source_ip],
        inc: [accessed: 1]
      )
      |> case do
        {0, _} ->
          {:error, "Invalid token"}

        {1, [access_token]} ->
          case Repo.get_by!(User, id: access_token.user_id) do
            nil -> {:error, "Invalid token"}
            user -> {:ok, Map.merge(user, %{is_root: access_token.is_root})}
          end

        _ ->
          {:error, "Invalid token"}
      end
    end
  end

  @doc """
    Returns the user with the given email.
  """
  def get_user_by_email(email) do
    Repo.get_by(User, email: email)
  end

  def get_user(id) do
    Repo.get(User, id)
  end

  @doc """
  Returns the list of access_tokens.

  ## Examples

      iex> list_access_tokens()
      [%AccessToken{}, ...]

  """
  def list_access_tokens do
    Repo.all(AccessToken)
  end

  @doc """
  Gets a single access_token.

  Raises `Ecto.NoResultsError` if the Access token does not exist.

  ## Examples

      iex> get_access_token!(123)
      %AccessToken{}

      iex> get_access_token!(456)
      ** (Ecto.NoResultsError)

  """
  def get_access_token!(id), do: Repo.get!(AccessToken, id)

  @doc """
  Creates a access_token.

  ## Examples

      iex> create_access_token(%{field: value})
      {:ok, %AccessToken{}}

      iex> create_access_token(%{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def create_access_token(attrs \\ %{}) do
    %AccessToken{}
    |> AccessToken.changeset(attrs)
    |> Repo.insert()
  end

  @doc """
  Updates a access_token.

  ## Examples

      iex> update_access_token(access_token, %{field: new_value})
      {:ok, %AccessToken{}}

      iex> update_access_token(access_token, %{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def update_access_token(%AccessToken{} = access_token, attrs) do
    access_token
    |> AccessToken.changeset(attrs)
    |> Repo.update()
  end

  @doc """
  Deletes a access_token.

  ## Examples

      iex> delete_access_token(access_token)
      {:ok, %AccessToken{}}

      iex> delete_access_token(access_token)
      {:error, %Ecto.Changeset{}}

  """
  def delete_access_token(%AccessToken{} = access_token) do
    Repo.delete(access_token)
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for tracking access_token changes.

  ## Examples

      iex> change_access_token(access_token)
      %Ecto.Changeset{data: %AccessToken{}}

  """
  def change_access_token(%AccessToken{} = access_token, attrs \\ %{}) do
    AccessToken.changeset(access_token, attrs)
  end

  @doc """
  Creates a access_token.

  ## Examples

      iex> create_access_token(%{field: value})
      {:ok, %AccessToken{}}

      iex> create_access_token(%{field: bad_value})
      {:error, %Ecto.Changeset{}}

  """
  def create_user(attrs \\ %{}) do
    %User{}
    |> User.changeset(attrs)
    |> Repo.insert()
  end

  @doc """
    Delete user by id.

    Before deleting:
    - If user is the ONLY user in an organization, that organization is
      deleted with everything in it, as `Organizations.delete_organization/2`
      does (its devices are reset, its files deleted and the
      `:organization_deleted` hook runs once committed). Such an organization
      with child organizations refuses the deletion
      (`{:error, {:has_child_organizations, org_name}}`).
    - If user is the sole admin BUT there are other users, prevent deletion (must transfer admin first)
    - Root admins (`{:error, :root_admin}`) and a network's last admin
      (`{:error, {:last_network_admin, network_name}}`) cannot be deleted
    - Otherwise, allow deletion

    This ensures no dangling organizations are left in the system.
  """
  def delete_user(user_id), do: delete_user(user_id, 3)

  # The name of a network the user is the only (human) admin of, or nil.
  defp last_admin_network(user_id) do
    alias Castmill.Networks.{Network, NetworksUsers}

    from(nu in NetworksUsers,
      as: :admin,
      join: n in Network,
      on: n.id == nu.network_id,
      where: nu.user_id == ^user_id and nu.role == :admin,
      where:
        not exists(
          from(other in NetworksUsers,
            join: u in User,
            on: u.id == other.user_id,
            where:
              other.network_id == parent_as(:admin).network_id and other.role == :admin and
                other.user_id != ^user_id and u.is_agent == false
          )
        ),
      select: n.name,
      limit: 1
    )
    |> Repo.one()
  end

  defp delete_user(user_id, attempts) do
    Repo.transaction(fn ->
      # Root admins come from the server configuration; and a network must
      # keep an admin. Either must be handed over before the account goes.
      if Repo.exists?(from(t in AccessToken, where: t.user_id == ^user_id and t.is_root)),
        do: Repo.rollback(:root_admin)

      # Lock order (see agents/systems/SUPPORT-ACCESS.md): the user row
      # (as invitation acceptance takes it), the user's network memberships,
      # then the organizations' members locks, then the grants. A
      # concurrent demotion or removal from a network holds the membership
      # row while it ends the user's grants.
      lock_user(user_id)
      Castmill.Networks.lock_user_networks(user_id)

      if network_name = last_admin_network(user_id),
        do: Repo.rollback({:last_network_admin, network_name})

      # Lock every organization the user is in, then read the memberships:
      # one that changed while waiting for a lock is seen as it is now.
      # membership-scope: all (locks every organization, expired or not)
      from(ou in OrganizationsUsers,
        where: ou.user_id == ^user_id,
        order_by: ou.organization_id,
        select: ou.organization_id
      )
      |> Repo.all()
      |> Enum.each(&Castmill.Organizations.lock_members/1)

      # A support person's grants end with their account (keeping the
      # grants as the audit record); their support memberships go with them.
      ended_grants = Castmill.SupportAccess.close_user_grants(user_id, :account_deleted)

      # A temporary membership can expire at any moment, so every check
      # below judges all memberships at this one instant.
      now = Repo.db_now()

      # membership-scope: all (active at `now`, the one DB instant above)
      user_orgs =
        from(ou in OrganizationsUsers,
          where: ou.user_id == ^user_id and is_nil(ou.support_grant_id),
          where: is_nil(ou.expires_at) or ou.expires_at > ^now,
          order_by: ou.organization_id,
          select: %{org_id: ou.organization_id, role: ou.role, expires_at: ou.expires_at}
        )
        |> Repo.all()

      # Check each organization and handle accordingly; collect the
      # organizations removed with the user.
      removed =
        Enum.flat_map(user_orgs, fn %{org_id: org_id, role: role, expires_at: expires_at} ->
          # The other people in this organization. AI agent members do not
          # count: an organization left with only agents is deleted together
          # with its last human member, and so is one left with only network
          # support staff.
          # membership-scope: all (active at `now`)
          other_users =
            from(ou in OrganizationsUsers,
              join: u in Castmill.Accounts.User,
              on: u.id == ou.user_id,
              where:
                ou.organization_id == ^org_id and ou.user_id != ^user_id and
                  u.is_agent == false and is_nil(ou.support_grant_id),
              where: is_nil(ou.expires_at) or ou.expires_at > ^now,
              select: count(ou.user_id)
            )
            |> Repo.one()

          cond do
            # Nobody else is left: the organization goes with the user
            other_users == 0 ->
              case Repo.get(Organization, org_id) do
                nil ->
                  []

                org ->
                  if Repo.exists?(from(o in Organization, where: o.organization_id == ^org_id)),
                    do: Repo.rollback({:has_child_organizations, org.name})

                  [{org, Castmill.Organizations.remove_organization(org)}]
              end

            # If user is sole admin but there are other users, prevent deletion
            role == :admin ->
              # membership-scope: all (active at `now`)
              admins =
                from(ou in OrganizationsUsers,
                  join: u in Castmill.Accounts.User,
                  on: u.id == ou.user_id,
                  where:
                    ou.organization_id == ^org_id and ou.role == :admin and
                      u.is_agent == false,
                  where: is_nil(ou.expires_at) or ou.expires_at > ^now,
                  select: count(ou.user_id)
                )

              admins =
                if is_nil(expires_at),
                  do: where(admins, [ou], is_nil(ou.expires_at)),
                  else: admins

              admin_count = Repo.one(admins)

              if admin_count == 1 do
                org_name =
                  from(o in Organization,
                    where: o.id == ^org_id,
                    select: o.name
                  )
                  |> Repo.one()

                Repo.rollback({:sole_administrator, org_name})
              end

              []

            # User is not sole admin, safe to delete
            true ->
              []
          end
        end)

      # Delete the user (network memberships and org_user relationships cascade automatically)
      case Repo.delete_all(
             from(user in Castmill.Accounts.User,
               where: user.id == ^user_id
             )
           ) do
        {1, nil} ->
          {removed, ended_grants}

        _ ->
          Repo.rollback(:not_found)
      end
    end)
    |> case do
      {:ok, {removed, ended_grants}} ->
        Castmill.SupportAccess.after_grants_ended(ended_grants)

        # The deleted user is not told about their own organizations.
        Enum.each(removed, fn {org, removal} ->
          Castmill.Organizations.after_organization_removed(
            org,
            %{removal | members: List.delete(removal.members, user_id)}
          )
        end)

        {:ok, "User successfully deleted."}

      {:error, :contents_changed} when attempts > 1 ->
        delete_user(user_id, attempts - 1)

      {:error, :not_found} ->
        {:error, :not_found}

      {:error, {:has_child_organizations, _org_name} = error} ->
        {:error, error}

      {:error, {:last_network_admin, _network_name} = error} ->
        {:error, error}

      {:error, :root_admin} ->
        {:error, :root_admin}

      {:error, reason} when is_binary(reason) ->
        {:error, reason}

      {:error, {:sole_administrator, org_name}} ->
        {:error,
         "Cannot delete account. You are the sole administrator of '#{org_name}' which has other members"}

      {:error, other} ->
        {:error, "Failed to delete user: #{inspect(other)}"}
    end
  end

  ## Session

  @doc """
  Generates a session token.
  """
  def generate_user_session_token(user_id) do
    {token, user_token} = UserToken.build_session_token(user_id)
    Repo.insert!(user_token)
    token
  end

  @doc """
  Gets the user with the given signed token.
  """
  def get_user_by_session_token(token) do
    {:ok, query} = UserToken.verify_session_token_query(token)
    Repo.one(query)
  end

  @doc "Generates a separate session token after root-admin passkey verification."
  def generate_admin_session_token(user_id) do
    {token, user_token} = UserToken.build_session_token(user_id, "admin_passkey_session")
    Repo.insert!(user_token)
    token
  end

  @doc "Gets the user associated with an admin session token."
  def get_user_by_admin_session_token(token) do
    {:ok, query} = UserToken.verify_session_token_query(token, "admin_passkey_session")
    user = Repo.one(query)
    if Castmill.Accounts.AdminPasskeys.root_user?(user), do: user
  end

  @doc "Revokes an admin session token."
  def delete_admin_session_token(token) do
    Repo.delete_all(UserToken.token_and_context_query(token, "admin_passkey_session"))
    :ok
  end

  @doc "Generates a short-lived first-passkey enrollment token, not an admin session."
  def generate_admin_enrollment_token(user_id) do
    {token, user_token} = UserToken.build_session_token(user_id, "admin_enrollment")
    Repo.insert!(user_token)
    token
  end

  def get_user_by_admin_enrollment_token(token) do
    {:ok, query} = UserToken.verify_session_token_query(token, "admin_enrollment")
    user = Repo.one(query)
    if Castmill.Accounts.AdminPasskeys.root_user?(user), do: user
  end

  @doc """
  Deletes the signed token with the given context.
  """
  def delete_user_session_token(token) do
    Repo.delete_all(UserToken.token_and_context_query(token, "session"))
    :ok
  end

  ## Reset password

  @doc ~S"""
  Delivers the reset password email to the given user.

  ## Examples

      iex> deliver_user_reset_password_instructions(user, &url(~p"/users/reset_password/#{&1}"))
      {:ok, %{to: ..., body: ...}}

  """
  def deliver_user_reset_password_instructions(%User{} = user, reset_password_url_fun)
      when is_function(reset_password_url_fun, 1) do
    {encoded_token, user_token} = UserToken.build_email_token(user, "reset_password")
    Repo.insert!(user_token)
    UserNotifier.deliver_reset_password_instructions(user, reset_password_url_fun.(encoded_token))
  end

  @doc """
  Gets the user by reset password token.

  ## Examples

      iex> get_user_by_reset_password_token("validtoken")
      %User{}

      iex> get_user_by_reset_password_token("invalidtoken")
      nil
  """
  def get_user_by_reset_password_token(token) do
    with {:ok, query} <- UserToken.verify_email_token_query(token, "reset_password"),
         %User{} = user <- Repo.one(query) do
      user
    else
      _ -> nil
    end
  end

  @doc """
  Resets the user password.

  ## Examples

      iex> reset_user_password(user, %{password: "new long password", password_confirmation: "new long password"})
      {:ok, %User{}}

      iex> reset_user_password(user, %{password: "valid", password_confirmation: "not the same"})
      {:error, %Ecto.Changeset{}}

  """
  def reset_user_password(user, attrs) do
    Ecto.Multi.new()
    |> Ecto.Multi.update(:user, User.password_changeset(user, attrs))
    |> Ecto.Multi.delete_all(:tokens, UserToken.user_and_contexts_query(user, :all))
    |> Repo.transaction()
    |> case do
      {:ok, %{user: user}} -> {:ok, user}
      {:error, :user, changeset, _} -> {:error, changeset}
    end
  end

  @doc """
  Returns an `%Ecto.Changeset{}` for changing the user password.

  ## Examples

      iex> change_user_password(user)
      %Ecto.Changeset{data: %User{}}

  """
  def change_user_password(user, attrs \\ %{}) do
    User.password_changeset(user, attrs, hash_password: false)
  end

  ## Recover credentials

  @doc ~S"""
  Delivers the recover credentials email to the given user.

  ## Examples

      iex> deliver_user_recover_credentials_instructions(user, &url(~p"/recover-credentials/#{&1}"))
      {:ok, %{to: ..., body: ...}}

  """
  def deliver_user_recover_credentials_instructions(
        %User{} = user,
        recover_credentials_url_fun,
        brand \\ Castmill.EmailBrand.castmill()
      )
      when is_function(recover_credentials_url_fun, 1) do
    {encoded_token, user_token} = UserToken.build_email_token(user, "recover_credentials")
    Repo.insert!(user_token)

    UserNotifier.deliver_recover_credentials_instructions(
      user,
      recover_credentials_url_fun.(encoded_token),
      brand
    )
  end

  @doc """
  Gets the user by recover credentials token.

  ## Examples

      iex> get_user_by_recover_credentials_token("validtoken")
      %User{}

      iex> get_user_by_recover_credentials_token("invalidtoken")
      nil
  """
  def get_user_by_recover_credentials_token(token) do
    # Network admin setup links use the same passkey setup pages.
    Enum.find_value(["recover_credentials", "network_admin_setup"], fn context ->
      with {:ok, query} <- UserToken.verify_email_token_query(token, context),
           %User{} = user <- Repo.one(query) do
        user
      else
        _ -> nil
      end
    end)
  end

  @doc """
  Creates a link for `user`, an admin of `network`, to create a passkey for the
  network's dashboard domain (passkeys belong to a domain, so admins need one
  for each network's domain). The link is valid for 7 days and works once.
  """
  def network_admin_setup_url(%User{} = user, network) do
    {encoded_token, user_token} = UserToken.build_email_token(user, "network_admin_setup")
    Repo.insert!(user_token)

    Castmill.Networks.dashboard_url(network) <>
      "/setup-passkey?token=#{encoded_token}&email=#{URI.encode_www_form(user.email)}"
  end

  @doc "Emails `user` a link from network_admin_setup_url/2."
  def deliver_network_admin_setup_instructions(%User{} = user, network) do
    url = network_admin_setup_url(user, network)
    UserNotifier.deliver_network_admin_setup_instructions(user, network, url)
  end

  @doc "Deletes a used network admin setup token (see deliver_network_admin_setup_instructions/2)."
  def delete_network_admin_setup_token(token) do
    with {:ok, query} <- UserToken.email_token_query(token, "network_admin_setup") do
      Repo.delete_all(query)
    end

    :ok
  end

  @doc """
    Creates a Signup and sends verification email with instructions.
  """
  def create_signup(attrs) do
    %SignUp{}
    |> SignUp.changeset(attrs)
    |> Repo.insert()
    |> case do
      {:ok, signup} ->
        {:ok, signup}

      {:error, changeset} ->
        {:error, changeset}
    end
  end

  @doc """
    Registers a user based on an existing Signup
    with the given email, credential_id, and public_key_spki.
  """
  def create_user_from_signup(
        signup_id,
        email,
        credential_id,
        public_key_spki,
        device_info \\ %{},
        invitation_token \\ nil
      ) do
    Repo.transaction(fn ->
      with {:ok, signup} <- validate_signup(signup_id, email),
           {:ok, %{id: user_id} = user} <-
             create_user_with_optional_organization(email, signup.network_id, invitation_token),
           :ok <- create_user_credential(user_id, credential_id, public_key_spki, device_info),
           :ok <- update_signup_status(signup, user_id),
           :ok <- handle_invitation_acceptance(invitation_token, user_id) do
        Castmill.Hooks.trigger_hook(:user_signup, %{
          user_id: user_id,
          email: email,
          network_id: signup.network_id
        })

        sanitize_user(user)
      else
        {:error, error} ->
          Repo.rollback(error)
          {:error, error}
      end
    end)
  end

  def get_credential(id) do
    Repo.get(UserCredential, id)
  end

  @doc """
  List all credentials for a user
  """
  def list_user_credentials(user_id) do
    from(uc in UserCredential, where: uc.user_id == ^user_id, order_by: [desc: uc.inserted_at])
    |> Repo.all()
  end

  @doc """
  Delete a specific user credential
  """
  def delete_user_credential(user_id, credential_id) do
    from(uc in UserCredential, where: uc.user_id == ^user_id and uc.id == ^credential_id)
    |> Repo.delete_all()
    |> case do
      {1, nil} -> {:ok, "Credential deleted successfully"}
      {0, nil} -> {:error, :not_found}
    end
  end

  @doc """
  Add a new credential/passkey for an existing user
  """
  def add_user_credential(user_id, credential_id, public_key_spki, device_info \\ %{}) do
    insert_user_credential(user_id, credential_id, public_key_spki, device_info)
  end

  @doc """
  Adds a credential and atomically consumes a network-admin setup token.
  That token remains valid if credential insertion fails.
  """
  def add_recovery_credential(token, user_id, credential_id, public_key_spki, device_info \\ %{}) do
    Repo.transaction(fn ->
      {context, user} =
        Enum.find_value(["network_admin_setup", "recover_credentials"], fn context ->
          with {:ok, user_query} <- UserToken.verify_email_token_query(token, context),
               %User{id: ^user_id} = user <- Repo.one(user_query),
               do: {context, user}
        end) || Repo.rollback(:invalid_token)

      if context == "network_admin_setup" do
        with {:ok, token_query} <- UserToken.email_token_query(token, context),
             {1, _} <- Repo.delete_all(token_query) do
          :ok
        else
          _ -> Repo.rollback(:invalid_token)
        end
      end

      case insert_user_credential(user_id, credential_id, public_key_spki, device_info) do
        {:ok, credential} ->
          {user, credential}

        {:error, changeset} ->
          Repo.rollback({:credential, changeset})
      end
    end)
  end

  defp insert_user_credential(user_id, credential_id, public_key_spki, device_info) do
    %UserCredential{}
    |> UserCredential.changeset(%{
      id: credential_id,
      public_key_spki: public_key_spki,
      user_id: user_id,
      device_name: device_info[:device_name],
      browser: device_info[:browser],
      os: device_info[:os],
      user_agent: device_info[:user_agent]
    })
    |> Repo.insert()
    |> case do
      {:ok, credential} -> {:ok, credential}
      {:error, changeset} -> {:error, changeset}
    end
  end

  # Dashboard UI preferences and their allowed values. `"locale"` is the
  # dashboard language, also used for emails that are localized.
  @preference_values %{
    "theme" => ["light", "dark"],
    "locale" => ~w(en es sv de fr zh ar ko ja he)
  }
  @preference_keys Map.keys(@preference_values)

  @doc "The dashboard languages a user can choose (`\"locale\"` preference)."
  def supported_locales, do: @preference_values["locale"]

  @doc """
  Returns the dashboard UI preferences stored in the user's meta map:
  `"theme"` (`"light"` or `"dark"`) and `"locale"` (one of
  `supported_locales/0`). Missing preferences are omitted so the client can
  fall back to its own defaults.
  """
  def get_user_preferences(%User{} = user) do
    (user.meta || %{})
    |> Map.get("preferences", %{})
    |> Map.take(@preference_keys)
  end

  @doc """
  Updates the dashboard UI preferences stored in the user's meta map.

  Only the given keys change. Unknown keys are ignored. Returns
  `{:error, :invalid_preferences}` when a known key has an invalid value.
  """
  def update_user_preferences(%User{} = user, attrs) when is_map(attrs) do
    changes = Map.take(attrs, @preference_keys)

    cond do
      Enum.any?(changes, fn {key, value} -> value not in @preference_values[key] end) ->
        {:error, :invalid_preferences}

      changes == %{} ->
        {:ok, user}

      true ->
        # Merged in the database, so concurrent updates of other meta keys
        # (such as credential names) are kept.
        query =
          from u in User,
            where: u.id == ^user.id,
            update: [
              set: [
                meta:
                  fragment(
                    "jsonb_set(COALESCE(?, '{}'::jsonb), '{preferences}', COALESCE(?->'preferences', '{}'::jsonb) || ?::jsonb, true)",
                    u.meta,
                    u.meta,
                    type(^changes, :map)
                  )
              ]
            ]

        case Repo.update_all(query, []) do
          {1, _} -> {:ok, Repo.get!(User, user.id)}
          {0, _} -> {:error, :user_not_found}
        end
    end
  end

  def update_user_preferences(%User{}, _attrs), do: {:error, :invalid_preferences}

  @doc """
  Add a friendly name to a credential by storing it in user meta
  """
  def update_credential_name(user_id, credential_id, name) do
    with user when not is_nil(user) <- Repo.get(User, user_id) do
      current_meta = user.meta || %{}
      credential_names = Map.get(current_meta, "credential_names", %{})
      updated_credential_names = Map.put(credential_names, credential_id, name)
      updated_meta = Map.put(current_meta, "credential_names", updated_credential_names)

      user
      |> Ecto.Changeset.change(meta: updated_meta)
      |> Repo.update()
    else
      nil -> {:error, :user_not_found}
    end
  end

  @doc """
  Get credential name from user meta
  """
  def get_credential_name(user, credential_id) do
    credential = Repo.get(UserCredential, credential_id)

    (user.meta || %{})
    |> Map.get("credential_names", %{})
    |> Map.get(credential_id, generate_default_credential_name(credential))
  end

  defp generate_default_credential_name(credential) when is_nil(credential), do: "Passkey"

  defp generate_default_credential_name(credential) do
    # Use device_name if available (e.g., "Chrome on macOS")
    if credential.device_name do
      credential.device_name
    else
      # Fallback to date-based name
      date =
        credential.inserted_at
        |> Calendar.strftime("%b %d, %Y at %H:%M")

      "Passkey created on #{date}"
    end
  end

  @doc """
  Send email verification when email is updated
  """
  def send_email_verification(%User{} = user, new_email) do
    {encoded_token, user_token} = UserToken.build_email_change_token(user, new_email)
    Repo.insert!(user_token)

    UserNotifier.deliver_email_verification_instructions(user, new_email, encoded_token)
  end

  @doc """
  Changes the user's email to the address an email change token
  (`send_email_verification/2`) was sent to. `new_email`, when given, must
  be that address. The token is only valid while the account still has the email it
  was issued for, checked under the user's row lock: of two links used at
  once, the second finds the email already changed and is refused. A change
  ends the user's other pending email change tokens.
  """
  def verify_email_token(token, new_email \\ nil) do
    with {:ok, query} <- UserToken.verify_email_change_token_query(token),
         %UserToken{user_id: user_id, sent_to: sent_to} = user_token <- Repo.one(query),
         true <- is_nil(new_email) or invitation_email?(sent_to, new_email) do
      Ecto.Multi.new()
      |> update_user_multi(user_id, %{email: sent_to}, fn user ->
        if user_token.context == "change:" <> user.email,
          do: :ok,
          else: {:error, :invalid_token}
      end)
      |> Ecto.Multi.delete_all(
        :tokens,
        from(t in UserToken, where: t.user_id == ^user_id and like(t.context, "change:%"))
      )
      |> Repo.transaction()
      |> case do
        {:ok, %{user: user}} -> {:ok, user}
        {:error, :user, changeset, _changes} -> {:error, changeset}
        {:error, _operation, _reason, _changes} -> {:error, :invalid_token}
      end
    else
      _ -> {:error, :invalid_token}
    end
  end

  @doc """
  Resolves a network ID from a request origin (e.g., "https://net-abc.castmill.dev").

  First checks the primary `networks.domain` field. If no match is found, falls
  back to `:additional_domain_resolver` configuration, allowing external addons
  (e.g., custom domains) to provide alternative domain-to-network mappings.

  ## Configuration

      config :castmill, :additional_domain_resolver, {MyModule, :resolve, []}

  The configured module function receives the domain string (without protocol)
  and must return `{:ok, network_id}` or `{:error, reason}`.
  """
  def get_network_id_by_domain(origin) do
    # Strip protocol (http:// or https://) from Origin header to match stored domains
    domain = strip_protocol(origin)

    case from(network in Castmill.Networks.Network,
           where: network.domain == ^domain,
           select: network.id
         )
         |> Repo.one() do
      nil ->
        # Primary domain not found — check additional domain resolver if configured
        resolve_additional_domain(domain)

      network_id ->
        {:ok, network_id}
    end
  end

  defp resolve_additional_domain(domain) do
    result =
      case Application.get_env(:castmill, :additional_domain_resolver) do
        {mod, fun} ->
          try do
            apply(mod, fun, [domain])
          rescue
            e ->
              require Logger
              Logger.warning("[Accounts] additional_domain_resolver failed: #{inspect(e)}")
              {:error, :network_not_found}
          end

        {mod, fun, args} ->
          try do
            apply(mod, fun, [domain | args])
          rescue
            e ->
              require Logger
              Logger.warning("[Accounts] additional_domain_resolver failed: #{inspect(e)}")
              {:error, :network_not_found}
          end

        _ ->
          {:error, :network_not_found}
      end

    # Normalize return value so callers can rely on the stable API:
    # {:ok, binary_id} | {:error, :network_not_found}
    case result do
      {:ok, network_id} when is_binary(network_id) -> {:ok, network_id}
      _ -> {:error, :network_not_found}
    end
  end

  defp strip_protocol(nil), do: ""

  defp strip_protocol(origin) when is_binary(origin) do
    origin
    |> String.replace(~r{^https?://}, "")
    |> then(fn s ->
      # Keep only host and optional port, strip any path/query/fragment
      case String.split(s, "/", parts: 2) do
        [host_port | _] -> host_port
        [] -> s
      end
    end)
  end

  ## Addons
  @doc """
  The add-ons shown to `user` on the dashboard of `network_id` (the network
  of the domain in use): all add-ons except those hiding themselves there.
  """
  def list_addons(%User{} = user, network_id) do
    Castmill.Addons.Supervisor.list_component_infos(%{user: user, network_id: network_id})
  end

  defp validate_signup(signup_id, email) do
    case Repo.get(SignUp, signup_id) do
      nil ->
        {:error, "Invalid signup"}

      %SignUp{} = signup ->
        cond do
          signup.status != :created ->
            {:error, "Signup status is not 'created'."}

          signup.email != email ->
            {:error, "Email does not match."}

          true ->
            {:ok, signup}
        end
    end
  end

  # Creates a user with the given email and network_id with a default organization
  # The organization is created with a temporary name (user's email) and onboarding_completed set to false
  # to trigger the onboarding flow where the user must provide a proper organization name.
  defp create_user_and_organization(email, network_id) do
    alias Castmill.Networks.NetworksUsers

    # Generate a temporary organization name based on timestamp to avoid conflicts
    temp_org_name = "org_#{:os.system_time(:millisecond)}"

    with {:ok, user} <-
           Repo.insert(User.changeset(%User{}, %{name: email, email: email})),
         {:ok, _nu} <-
           Repo.insert(
             NetworksUsers.changeset(%NetworksUsers{}, %{
               role: :member,
               network_id: network_id,
               user_id: user.id
             })
           ),
         {:ok, organization} <-
           Repo.insert(
             Organization.changeset(%Organization{}, %{
               name: temp_org_name,
               network_id: network_id,
               onboarding_completed: false
             })
           ),
         {:ok, _org_user} <-
           Repo.insert(
             OrganizationsUsers.changeset(%OrganizationsUsers{}, %{
               role: :admin,
               organization_id: organization.id,
               user_id: user.id
             })
           ) do
      {:ok, user}
    else
      {:error, %Ecto.Changeset{errors: errors} = changeset} ->
        # Extract readable error message
        error_message =
          case errors do
            [name: {msg, _}] when is_binary(msg) ->
              "Organization #{msg}. This account may have been previously deleted. Please contact support."

            [email: {msg, _}] when is_binary(msg) ->
              "Email #{msg}."

            _ ->
              "Failed to create account: #{inspect(changeset)}"
          end

        {:error, error_message}

      {:error, other} ->
        {:error, "Failed to create account: #{inspect(other)}"}
    end
  end

  # Creates a user, optionally with an organization
  # If invitation_token is provided, skip organization creation (user will be added via invitation acceptance)
  defp create_user_with_optional_organization(email, network_id, nil) do
    # No invitation token - create user with default organization
    create_user_and_organization(email, network_id)
  end

  defp create_user_with_optional_organization(email, network_id, _invitation_token) do
    alias Castmill.Networks.NetworksUsers

    # Has invitation token - just create user + network membership, skip organization
    # Organization will be created/joined when invitation is accepted
    with {:ok, user} <-
           Repo.insert(User.changeset(%User{}, %{name: email, email: email})),
         {:ok, _nu} <-
           Repo.insert(
             NetworksUsers.changeset(%NetworksUsers{}, %{
               role: :member,
               network_id: network_id,
               user_id: user.id
             })
           ) do
      {:ok, user}
    end
  end

  # Handles accepting invitations after user is created
  defp handle_invitation_acceptance(nil, _user_id), do: :ok

  defp handle_invitation_acceptance(invitation_token, user_id) do
    # Try network invitation first
    case Castmill.Networks.get_network_invitation_by_token(invitation_token) do
      nil ->
        # Try organization invitation
        case Castmill.Organizations.get_invitation_by_token(invitation_token) do
          nil ->
            {:error, :invalid_invitation_token}

          _org_invitation ->
            # Accept organization invitation
            case Castmill.Organizations.accept_invitation(invitation_token, user_id) do
              {:ok, _} -> :ok
              {:error, reason} -> {:error, reason}
            end
        end

      _net_invitation ->
        # Accept network invitation
        case Castmill.Networks.accept_network_invitation(invitation_token, user_id) do
          {:ok, _organization} -> :ok
          {:error, reason} -> {:error, reason}
        end
    end
  end

  defp create_user_credential(user_id, credential_id, public_key_spki, device_info) do
    %UserCredential{}
    |> UserCredential.changeset(%{
      id: credential_id,
      public_key_spki: public_key_spki,
      user_id: user_id,
      device_name: device_info[:device_name],
      browser: device_info[:browser],
      os: device_info[:os],
      user_agent: device_info[:user_agent]
    })
    |> Repo.insert()
    |> case do
      {:ok, _credential} -> :ok
      {:error, changeset} -> {:error, inspect(changeset)}
    end
  end

  defp update_signup_status(signup, user_id) do
    signup
    |> SignUp.changeset(%{status: :registered, user_id: user_id})
    |> Repo.update()
    |> case do
      {:ok, _signup} -> :ok
      {:error, _changeset} -> {:error, "Failed to update signup status"}
    end
  end

  defp sanitize_user(user) do
    # Here, selectively choose which fields of the user to expose
    %{
      id: user.id,
      email: user.email,
      name: user.name
      # other fields as needed
    }
  end
end
