defmodule CastmillWeb.SignUpController do
  use CastmillWeb, :controller
  require Logger

  alias Castmill.Accounts
  alias Castmill.Accounts.UserNotifier
  alias CastmillWeb.SessionUtils

  action_fallback(CastmillWeb.FallbackController)

  @doc """
    Create a challenge for signup (used for invitation flow - no email sent).
  """
  def create_challenge(conn, %{"email" => email, "invitation_token" => invitation_token}) do
    origin = List.first(Plug.Conn.get_req_header(conn, "origin"))

    if is_nil(origin) do
      conn
      |> put_status(:unprocessable_entity)
      |> json(%{status: :error, msg: "Missing origin"})
    else
      case Accounts.get_network_id_by_domain(origin) do
        {:ok, network_id} ->
          network = Castmill.Networks.get_network(network_id)

          # Validate invitation token
          case validate_invitation_token(invitation_token, email, network.invitation_only) do
            :valid ->
              challenge = SessionUtils.new_challenge()

              params = %{
                "email" => email,
                "challenge" => challenge,
                "network_id" => network_id
              }

              case Accounts.create_signup(params) do
                {:ok, signup} ->
                  conn
                  |> put_status(:created)
                  |> json(%{signup_id: signup.id, challenge: challenge})

                {:error, _changeset} ->
                  conn
                  |> put_status(:unprocessable_entity)
                  |> json(%{status: :error})
              end

            {:error, message} ->
              conn
              |> put_status(:forbidden)
              |> json(%{status: :error, msg: message})
          end

        {:error, :network_not_found} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{status: :error, msg: "Network not found"})
      end
    end
  end

  # Validates that an invitation token is valid for the given email
  # Returns :valid if invitation is valid, or {:error, message} otherwise
  defp validate_invitation_token(token, email, invitation_only_mode) do
    valid_invitation = check_invitation_validity(token, email)

    if invitation_only_mode && !valid_invitation do
      {:error, "Valid invitation required for this network"}
    else
      :valid
    end
  end

  # Checks if a given invitation token is valid for the email
  defp check_invitation_validity(token, email) do
    case Castmill.Networks.get_network_invitation_by_token(token) do
      nil ->
        # Try organization invitation as fallback
        case Castmill.Organizations.get_invitation_by_token(token) do
          nil ->
            false

          org_invitation ->
            org_invitation.email == email &&
              !Castmill.Organizations.OrganizationsInvitation.expired?(org_invitation)
        end

      net_invitation ->
        net_invitation.email == email &&
          !Castmill.Networks.NetworkInvitation.expired?(net_invitation)
    end
  end

  @doc """
    Create a new signup. The Signup starts the signup process for a new user.
  """
  def create(conn, %{"email" => nil}) do
    conn
    |> put_status(:unprocessable_entity)
    |> json(%{status: :error, msg: "Missing email"})
  end

  def create(conn, %{"email" => email}) do
    origin = List.first(Plug.Conn.get_req_header(conn, "origin"))

    if is_nil(origin) do
      conn
      |> put_status(:unprocessable_entity)
      |> json(%{status: :error, msg: "Missing origin"})
    else
      case Accounts.get_network_id_by_domain(origin) do
        {:ok, network_id} ->
          # Check if network requires invitation-only signup
          network = Castmill.Networks.get_network(network_id)

          if network.invitation_only do
            conn
            |> put_status(:forbidden)
            |> json(%{status: :error, msg: "This network requires an invitation to sign up"})
          else
            # Check if a user with this email already exists
            case Accounts.get_user_by_email(email) do
              %Castmill.Accounts.User{} ->
                # User already exists — send a different email explaining this,
                # but return the same response to prevent email enumeration.
                UserNotifier.deliver_already_registered_notice(email, origin)
                signup_success_response(conn, email)

              nil ->
                # New user — proceed with normal signup flow
                create_signup_and_send_email(conn, email, network_id, origin)
            end
          end

        {:error, :network_not_found} ->
          conn
          |> put_status(:unprocessable_entity)
          |> json(%{status: :error, msg: "Network not found"})
      end
    end
  end

  defp create_signup_and_send_email(conn, email, network_id, origin) do
    challenge = SessionUtils.new_challenge()

    params = %{
      "email" => email,
      "challenge" => challenge,
      "network_id" => network_id
    }

    case Accounts.create_signup(params) do
      {:ok, signup} ->
        case UserNotifier.deliver_signup_instructions(signup, origin) do
          {:ok, _email} ->
            signup_success_response(conn, signup.email)

          {:error, reason} ->
            Logger.error("Failed to send signup email for #{email}: #{inspect(reason)}")

            conn
            |> put_status(:unprocessable_entity)
            |> json(%{
              status: :error,
              msg: "Failed to send email"
            })
        end

      {:error, _changeset} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{status: :error})
    end
  end

  # Returns a uniform success response for signup requests.
  # Both the new-user and existing-user paths use this so the
  # response body cannot be used for email enumeration.
  defp signup_success_response(conn, email) do
    conn
    |> put_status(:created)
    |> json(%{status: :ok, signup: %{email: email}})
  end

  @doc """
    Create a new user from a signup and passkey authentication.
    Optionally accepts invitation_token to skip default organization creation.
  """
  def create_user(conn, params) do
    %{
      "id" => signup_id,
      "email" => email,
      "credential_id" => credential_id,
      "public_key_spki" => public_key_spki
    } = params

    invitation_token = Map.get(params, "invitation_token")
    public_key_spki = Base.decode64!(public_key_spki)

    # Extract and parse User-Agent for device information
    user_agent = get_req_header(conn, "user-agent") |> List.first()

    device_info =
      Castmill.UserAgentParser.parse(user_agent)
      |> Map.put(:user_agent, user_agent)

    case Accounts.create_user_from_signup(
           signup_id,
           email,
           credential_id,
           public_key_spki,
           device_info,
           invitation_token
         ) do
      {:ok, %{id: user_id} = user} ->
        token =
          Phoenix.Token.sign(
            CastmillWeb.Endpoint,
            CastmillWeb.Secrets.get_dashboard_user_token_salt(),
            user_id
          )

        conn
        |> put_session(:user, user)
        |> SessionUtils.log_in_user(user_id)
        |> put_status(:created)
        |> json(%{status: :ok, user: user, token: token})

      {:error, message} when is_binary(message) ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{
          status: :error,
          message: message
        })

      {:error, _other} ->
        conn
        |> put_status(:unprocessable_entity)
        |> json(%{
          status: :error,
          message: "Something went wrong during signup. Please contact support."
        })
    end
  end
end
