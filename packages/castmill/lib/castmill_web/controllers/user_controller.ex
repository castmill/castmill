defmodule CastmillWeb.UserController do
  use CastmillWeb, :controller

  alias Castmill.Accounts
  alias Castmill.Organizations
  alias Castmill.Networks
  alias Castmill.Accounts.User
  alias Castmill.Plug.Authorize

  action_fallback(CastmillWeb.FallbackController)
  # plug :authorize_network when action in [:index, :create, :show, :update, :delete]
  # plug Authorize, action: :index, resource: :network
  plug(Authorize, %{parent: :network, resource: :user, action: :index} when action in [:index])
  plug(Authorize, %{parent: :network, resource: :user, action: :create} when action in [:create])

  # Dashboard actions on a user (`/dashboard/users/:id...`) are only for that
  # user: profile, account deletion, passkeys and email changes. Changing a
  # member's role needs an admin of the organization.
  plug(
    :authorize_dashboard_user
    when action in [
           :show,
           :update,
           :delete,
           :list_credentials,
           :create_credential_challenge,
           :add_credential,
           :delete_credential,
           :update_credential,
           :send_email_verification
         ]
  )

  def index(conn, %{"organization_id" => organization_id}) do
    users_access = Organizations.list_users(organization_id)
    render(conn, :index, users_access: users_access)
  end

  def index(conn, %{"network_id" => network_id}) do
    users = Networks.list_users(network_id)
    render(conn, :index, users: users)
  end

  def create(conn, %{"user" => user_params, "network_id" => network_id}) do
    # Create user without network_id, then add to network via networks_users
    with {:ok, %User{} = user} <- Castmill.Accounts.create_user(user_params),
         {:ok, _nu} <- Castmill.Networks.add_user_to_network(user.id, network_id) do
      conn
      |> put_status(:created)
      |> put_resp_header("location", ~p"/api/networks/#{network_id}/users/#{user}")
      |> render(:show, user: user)
    end
  end

  @doc """
    Creates a user and adds it to an organization with a given access list.
  """
  def create(conn, %{"user" => user, "access" => access, "organization_id" => organization_id}) do
    # First create a user on the same network as the organization is in.
    # Then add the user to the organization with the given access list.

    # Get the network_id from the organization_id
    organization = Organizations.get_organization!(organization_id)
    network_id = organization.network_id

    with {:ok, user} <- Castmill.Accounts.create_user(user),
         {:ok, _nu} <- Castmill.Networks.add_user_to_network(user.id, network_id) do
      update(conn, %{"id" => user.id, "access" => access, "organization_id" => organization_id})
    end
  end

  @spec show(Plug.Conn.t(), map) :: Plug.Conn.t()
  def show(conn, %{"id" => id}) do
    user = Accounts.get_user(id)
    render(conn, :show, user: user)
  end

  @doc """
  Updates a user:
  - With "user" params: Updates user profile (name, etc.)
  - With "access" and "organization_id" params: Updates user role in an organization
  """
  def update(conn, params)

  def update(conn, %{"id" => user_id, "user" => user_params}) do
    user = Accounts.get_user(user_id)

    # Dashboard users change their email only by verifying the new address
    # (`send_email_verification/2`, `verify_email/2`).
    user_params =
      if is_map(user_params) and not api_request?(conn),
        do: Map.delete(user_params, "email"),
        else: user_params

    with {:ok, updated_user} <- Accounts.update_user(user, user_params) do
      render(conn, :show, user: updated_user)
    end
  end

  def update(conn, %{"access" => access, "id" => user_id, "organization_id" => organization_id}) do
    # A dashboard admin changes an existing member's role, checked again
    # under the lock; the API (and `create/2`) may add the user.
    opts = if api_request?(conn), do: [], else: [actor_id: CastmillWeb.CurrentUser.id(conn)]

    with {:ok, _} <- Organizations.update_role(organization_id, user_id, access, opts) do
      send_resp(conn, :no_content, "")
    else
      {:error, :not_found} ->
        conn
        |> put_status(:not_found)
        |> json(%{error: "not_found"})

      {:error, :forbidden} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "forbidden"})

      {:error, :last_admin} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "cannot_remove_last_organization_admin"})

      {:error, :support_member} ->
        conn
        |> put_status(:conflict)
        |> json(%{error: "support_member_role_is_fixed"})
    end
  end

  def delete(conn, %{"organization_id" => organization_id, "id" => id}) do
    with {:ok, _} <-
           Organizations.remove_user(organization_id, id,
             actor_id: CastmillWeb.CurrentUser.id(conn)
           ) do
      send_resp(conn, :no_content, "")
    else
      {:error, :not_found} ->
        send_resp(conn, :not_found, "")

      {:error, :last_admin} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "cannot_remove_last_organization_admin"})

      {:error, :forbidden} ->
        conn
        |> put_status(:forbidden)
        |> json(%{error: "forbidden"})

      {:error, _} ->
        conn
        |> put_status(:bad_request)
        |> json(%{error: "failed_to_remove_user"})
    end
  end

  def delete(conn, %{"id" => id}) do
    with {:ok, _} <- Castmill.Accounts.delete_user(id) do
      send_resp(conn, :no_content, "")
    else
      {:error, :not_found} ->
        send_resp(conn, :not_found, "")

      {:error, {:sole_administrator, org_name}} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{
          error: "sole_administrator",
          organization_name: org_name
        })

      {:error, {:has_child_organizations, org_name}} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "has_child_organizations", organization_name: org_name})

      {:error, {:last_network_admin, network_name}} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "last_network_admin", network_name: network_name})

      {:error, :root_admin} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "root_admin"})

      {:error, message} when is_binary(message) ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: message})

      {:error, _other} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{error: "failed_to_delete_account"})
    end
  end

  @doc """
  List user's credentials/passkeys
  """
  def list_credentials(conn, %{"id" => user_id}) do
    credentials = Accounts.list_user_credentials(user_id)
    user = Accounts.get_user(user_id)

    # Add friendly names to credentials
    credentials_with_names =
      Enum.map(credentials, fn credential ->
        name =
          if user, do: Accounts.get_credential_name(user, credential.id), else: "Unnamed Device"

        %{
          id: credential.id,
          name: name,
          inserted_at: credential.inserted_at,
          updated_at: credential.updated_at
        }
      end)

    json(conn, %{credentials: credentials_with_names})
  end

  @doc """
  Delete a user's credential/passkey
  """
  def delete_credential(conn, %{"id" => user_id, "credential_id" => credential_id}) do
    with {:ok, _} <- Accounts.delete_user_credential(user_id, credential_id) do
      send_resp(conn, :no_content, "")
    else
      {:error, :not_found} -> send_resp(conn, :not_found, "")
    end
  end

  @doc """
  Update credential name
  """
  def update_credential(conn, %{"id" => user_id, "credential_id" => credential_id, "name" => name}) do
    with {:ok, _} <- Accounts.update_credential_name(user_id, credential_id, name) do
      json(conn, %{status: "ok", message: "Credential name updated"})
    else
      {:error, :user_not_found} -> send_resp(conn, :not_found, "User not found")
    end
  end

  @doc """
  Create a challenge for adding a new credential/passkey.
  Returns a signed challenge_token (Phoenix.Token) so the challenge can be
  verified in the follow-up add_credential request without relying on sessions.
  """
  def create_credential_challenge(conn, %{"id" => user_id}) do
    challenge = CastmillWeb.SessionUtils.new_challenge()

    challenge_token =
      Phoenix.Token.sign(
        CastmillWeb.Endpoint,
        "credential_challenge",
        %{challenge: challenge, user_id: user_id}
      )

    conn
    |> json(%{challenge: challenge, user_id: user_id, challenge_token: challenge_token})
  end

  @doc """
  Add a new credential/passkey for the user.
  Verifies the challenge via the signed challenge_token (stateless).
  """
  def add_credential(conn, %{
        "id" => user_id,
        "credential_id" => credential_id,
        "public_key_spki" => public_key_spki_base64,
        "client_data_json" => client_data_json,
        "challenge_token" => challenge_token
      }) do
    with {:ok, challenge} <- CastmillWeb.SessionUtils.check_client_data_json(client_data_json),
         {:ok, %{challenge: expected_challenge, user_id: expected_user_id}} <-
           Phoenix.Token.verify(CastmillWeb.Endpoint, "credential_challenge", challenge_token,
             max_age: 300
           ),
         true <- Plug.Crypto.secure_compare(challenge, expected_challenge),
         true <- user_id == expected_user_id do
      # Extract and parse User-Agent for device information
      user_agent = get_req_header(conn, "user-agent") |> List.first()

      device_info =
        Castmill.UserAgentParser.parse(user_agent)
        |> Map.put(:user_agent, user_agent)

      public_key_spki = Base.decode64!(public_key_spki_base64)

      case Accounts.add_user_credential(user_id, credential_id, public_key_spki, device_info) do
        {:ok, credential} ->
          conn
          |> put_status(:created)
          |> json(%{
            status: "ok",
            message: "Credential added successfully",
            credential: %{
              id: credential.id,
              name: credential.device_name || "New Passkey",
              inserted_at: credential.inserted_at
            }
          })

        {:error, _changeset} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{status: "error", message: "Failed to add credential"})
      end
    else
      false ->
        conn
        |> put_status(:unauthorized)
        |> json(%{status: "error", message: "Invalid challenge or user ID"})

      {:error, message} ->
        conn
        |> put_status(:bad_request)
        |> json(%{status: "error", message: message})
    end
  end

  @doc """
  Send email verification for new email address
  """
  def send_email_verification(conn, %{"id" => user_id, "email" => new_email}) do
    with user when not is_nil(user) <- Accounts.get_user(user_id),
         {:ok, _} <- Accounts.send_email_verification(user, new_email) do
      json(conn, %{status: "ok", message: "Verification email sent"})
    else
      nil -> send_resp(conn, :not_found, "User not found")
      {:error, _} -> send_resp(conn, :unprocessable_entity, "Failed to send verification email")
    end
  end

  @doc """
  Verify email with token
  """
  def verify_email(conn, %{"token" => token, "email" => new_email}) do
    with {:ok, user} <- Accounts.verify_email_token(token, new_email) do
      json(conn, %{status: "ok", user: user})
    else
      {:error, :invalid_token} ->
        send_resp(conn, :unprocessable_entity, "Invalid or expired token")

      {:error, _} ->
        send_resp(conn, :unprocessable_entity, "Failed to verify email")
    end
  end

  # Applies to every route except the token-authenticated `/api` scope. The
  # router matches percent-decoded segments, so the scope is read from the
  # decoded path (an encoded `/%64ashboard/...` still gets these checks).
  defp authorize_dashboard_user(conn, _opts) do
    if not api_request?(conn) do
      actor_id = CastmillWeb.CurrentUser.id(conn)

      # Same order as the `update/2` clauses: a request with `user` updates
      # the profile (even if it also has `access`), so only its owner may.
      allowed? =
        case {action_name(conn), conn.params} do
          {:update, %{"id" => user_id, "user" => _}} ->
            is_binary(actor_id) and actor_id == user_id

          {:update, %{"access" => _, "organization_id" => organization_id}} ->
            is_binary(actor_id) and Organizations.is_admin?(organization_id, actor_id)

          {_action, %{"id" => user_id}} ->
            is_binary(actor_id) and actor_id == user_id

          _ ->
            false
        end

      if allowed? do
        conn
      else
        conn
        |> put_status(:forbidden)
        |> json(%{error: "forbidden"})
        |> halt()
      end
    else
      conn
    end
  end

  defp api_request?(%Plug.Conn{path_info: [first | _]}), do: URI.decode(first) == "api"
  defp api_request?(_conn), do: false
end
