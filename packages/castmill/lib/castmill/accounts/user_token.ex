defmodule Castmill.Accounts.UserToken do
  use Castmill.Schema
  import Ecto.Query
  alias Castmill.Accounts.UserToken

  @hash_algorithm :sha256
  @rand_size 32

  # It is very important to keep the reset password token expiry short,
  # since someone with access to the email may take over the account.
  @reset_password_validity_in_days 1
  @confirm_validity_in_days 7
  @change_email_validity_in_days 7
  @session_validity_in_days 60
  @admin_enrollment_validity_in_minutes 5
  @recover_credentials_validity_in_minutes 5
  @network_admin_setup_validity_in_days 7

  schema "users_tokens" do
    field :token, :binary
    field :context, :string
    field :sent_to, :string
    belongs_to :user, Castmill.Accounts.User, type: Ecto.UUID

    timestamps(updated_at: false)
  end

  @doc """
  Generates a token that will be stored in a signed place,
  such as session or cookie. As they are signed, those
  tokens do not need to be hashed.

  The reason why we store session tokens in the database, even
  though Phoenix already provides a session cookie, is because
  Phoenix' default session cookies are not persisted, they are
  simply signed and potentially encrypted. This means they are
  valid indefinitely, unless you change the signing/encryption
  salt.

  Therefore, storing them allows individual user
  sessions to be expired. The token system can also be extended
  to store additional data, such as the device used for logging in.
  You could then use this information to display all valid sessions
  and devices in the UI and allow users to explicitly expire any
  session they deem invalid.
  """
  def build_session_token(user_id, context \\ "session")
      when context in ["session", "admin_passkey_session", "admin_enrollment"] do
    token = :crypto.strong_rand_bytes(@rand_size)
    {token, %UserToken{token: token, context: context, user_id: user_id}}
  end

  @doc """
  Checks if the token is valid and returns its underlying lookup query.

  The query returns the user found by the token, if any.

  The token is valid if it matches the value in the database and it has
  not expired (after @session_validity_in_days).
  """
  def verify_session_token_query(token, context \\ "session")
      when context in ["session", "admin_passkey_session", "admin_enrollment"] do
    {time_value, time_unit} = session_validity(context)

    query =
      from(token in token_and_context_query(token, context),
        join: user in assoc(token, :user),
        where: token.inserted_at > ago(^time_value, ^time_unit),
        select: user
      )

    {:ok, query}
  end

  @doc """
  Returns a query matching a non-expired session or enrollment token owned by `user_id`.
  """
  def valid_session_token_query(user_id, token, context)
      when context in ["session", "admin_passkey_session", "admin_enrollment"] do
    {time_value, time_unit} = session_validity(context)

    from(t in token_and_context_query(token, context),
      where: t.user_id == ^user_id and t.inserted_at > ago(^time_value, ^time_unit)
    )
  end

  defp session_validity("admin_enrollment"), do: {@admin_enrollment_validity_in_minutes, "minute"}

  defp session_validity(context) when context in ["session", "admin_passkey_session"],
    do: {@session_validity_in_days, "day"}

  @doc """
  Builds a token and its hash to be delivered to the user's email.

  The non-hashed token is sent to the user email while the
  hashed part is stored in the database. The original token cannot be reconstructed,
  which means anyone with read-only access to the database cannot directly use
  the token in the application to gain access. Furthermore, if the user changes
  their email in the system, the tokens sent to the previous email are no longer
  valid.

  Users can easily adapt the existing code to provide other types of delivery methods,
  for example, by phone numbers.
  """
  def build_email_token(user, context) do
    build_hashed_token(user, context, user.email)
  end

  @doc """
  Builds a token to change the user's email to `new_email`. It is sent to
  `new_email`, records it as `sent_to`, and its context names the current
  email (`"change:" <> email`), so it is only valid while the account still
  has that email (`verify_email_change_token_query/1`).
  """
  def build_email_change_token(user, new_email) do
    build_hashed_token(user, "change:" <> user.email, new_email)
  end

  @doc """
  The query for an unexpired email change token (`build_email_change_token/2`),
  whatever email it was issued for.
  """
  def verify_email_change_token_query(token) do
    case Base.url_decode64(token, padding: false) do
      {:ok, decoded_token} ->
        hashed_token = :crypto.hash(@hash_algorithm, decoded_token)

        {:ok,
         from(t in UserToken,
           where:
             t.token == ^hashed_token and like(t.context, "change:%") and
               t.inserted_at > ago(@change_email_validity_in_days, "day")
         )}

      :error ->
        :error
    end
  end

  defp build_hashed_token(user, context, sent_to) do
    token = :crypto.strong_rand_bytes(@rand_size)
    hashed_token = :crypto.hash(@hash_algorithm, token)

    {Base.url_encode64(token, padding: false),
     %UserToken{
       token: hashed_token,
       context: context,
       sent_to: sent_to,
       user_id: user.id
     }}
  end

  @doc """
  The query for the email token `token` (as sent in the email) of `context`,
  e.g. to delete it once used.
  """
  def email_token_query(token, context) do
    case Base.url_decode64(token, padding: false) do
      {:ok, decoded_token} ->
        {:ok, token_and_context_query(:crypto.hash(@hash_algorithm, decoded_token), context)}

      :error ->
        :error
    end
  end

  @doc """
  Checks if the token is valid and returns its underlying lookup query.

  The query returns the user found by the token, if any.

  The given token is valid if it matches its hashed counterpart in the
  database and the user email has not changed. This function also checks
  if the token is being used within a certain period, depending on the
  context. The default contexts supported by this function are either
  "confirm", for account confirmation emails, and "reset_password",
  for resetting the password. For verifying requests to change the email,
  see `verify_change_email_token_query/2`.
  """
  def verify_email_token_query(token, context) do
    case Base.url_decode64(token, padding: false) do
      {:ok, decoded_token} ->
        hashed_token = :crypto.hash(@hash_algorithm, decoded_token)
        {time_value, time_unit} = time_for_context(context)

        query =
          from(token in token_and_context_query(hashed_token, context),
            join: user in assoc(token, :user),
            where:
              token.inserted_at > ago(^time_value, ^time_unit) and token.sent_to == user.email,
            select: user
          )

        {:ok, query}

      :error ->
        :error
    end
  end

  defp time_for_context("confirm"), do: {@confirm_validity_in_days, "day"}
  defp time_for_context("reset_password"), do: {@reset_password_validity_in_days, "day"}

  defp time_for_context("recover_credentials"),
    do: {@recover_credentials_validity_in_minutes, "minute"}

  defp time_for_context("network_admin_setup"),
    do: {@network_admin_setup_validity_in_days, "day"}

  @doc """
  Checks if the token is valid and returns its underlying lookup query.

  The query returns the user found by the token, if any.

  This is used to validate requests to change the user
  email. It is different from `verify_email_token_query/2` precisely because
  `verify_email_token_query/2` validates the email has not changed, which is
  the starting point by this function.

  The given token is valid if it matches its hashed counterpart in the
  database and if it has not expired (after @change_email_validity_in_days).
  The context must always start with "change:".
  """
  def verify_change_email_token_query(token, "change:" <> _ = context) do
    case Base.url_decode64(token, padding: false) do
      {:ok, decoded_token} ->
        hashed_token = :crypto.hash(@hash_algorithm, decoded_token)

        query =
          from(token in token_and_context_query(hashed_token, context),
            where: token.inserted_at > ago(@change_email_validity_in_days, "day")
          )

        {:ok, query}

      :error ->
        :error
    end
  end

  @doc """
  Returns the token struct for the given token value and context.
  """
  def token_and_context_query(token, context) do
    from(UserToken, where: [token: ^token, context: ^context])
  end

  @doc """
  Gets all tokens for the given user for the given contexts.
  """
  def user_and_contexts_query(user, :all) do
    from(t in UserToken, where: t.user_id == ^user.id)
  end

  def user_and_contexts_query(user, [_ | _] = contexts) do
    from(t in UserToken, where: t.user_id == ^user.id and t.context in ^contexts)
  end
end
