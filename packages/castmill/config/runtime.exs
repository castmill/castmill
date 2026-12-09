import Config

require Logger

# config/runtime.exs is executed for all environments, including
# during releases. It is executed after compilation and before the
# system starts, so it is typically used to load production configuration
# and secrets from environment variables or elsewhere. Do not define
# any compile-time configuration in here, as it won't be applied.
# The block below contains prod specific runtime configuration.

# ## Using releases
#
# If you use `mix release`, you need to explicitly enable the server
# by passing the PHX_SERVER=true when you start it:
#
#     PHX_SERVER=true bin/castmill start
#
# Alternatively, you can use `mix phx.gen.release` to generate a `bin/server`
# script that automatically sets the env var above.
if System.get_env("PHX_SERVER") do
  config :castmill, CastmillWeb.Endpoint, server: true
end

IO.puts("Loading runtime configuration for #{config_env()} environment")

# Node mode selection (applies to every environment). Controls whether this
# node runs the web endpoint, the BullMQ workers, or both. Valid values are
# "web+worker" (default), "web" and "worker". See lib/castmill/application.ex.
if node_mode = System.get_env("CASTMILL_NODE_MODE") do
  config :castmill, :node_mode, node_mode
end

case System.get_env("TRUSTED_PROXIES") do
  proxies when proxies in [nil, ""] ->
    :ok

  proxies ->
    config :castmill, :trusted_proxies, Utils.RemoteIp.parse_trusted_proxies!(proxies)
end

# Andromote inter-node bridge (optional; see agents/systems/ANDROMOTE.md).
case System.get_env("ANDROMOTE_BRIDGE_PORT") do
  port when port in [nil, ""] ->
    :ok

  port ->
    config :castmill, Castmill.Andromote.Bridge,
      port: String.to_integer(port),
      host: System.get_env("ANDROMOTE_BRIDGE_HOST"),
      secret: System.get_env("ANDROMOTE_BRIDGE_SECRET")
end

case System.get_env("MEDIA_PUBLIC_BASE_URL") do
  base_url when base_url in [nil, ""] ->
    :ok

  base_url ->
    parsed_url = URI.parse(base_url)

    unless parsed_url.scheme in ["http", "https"] &&
             is_binary(parsed_url.host) &&
             parsed_url.query in [nil, ""] &&
             parsed_url.fragment in [nil, ""] do
      raise "MEDIA_PUBLIC_BASE_URL must be an absolute HTTP(S) URL"
    end

    config :castmill, :media_public_base_url, String.trim_trailing(base_url, "/")
end

# Android and webOS player updates (optional; see Castmill.PlayerUpdates and
# agents/systems/PLAYER-UPDATES.md): the update host, its S3 bucket and
# read-only S3 credentials, e.g. a Cloudflare R2 token.
case System.get_env("PLAYER_UPDATES_URL") do
  url when url in [nil, ""] ->
    :ok

  url ->
    unless String.starts_with?(url, "https://") do
      raise "PLAYER_UPDATES_URL must be an https URL"
    end

    endpoint_url = System.get_env("PLAYER_UPDATES_S3_ENDPOINT") || "https://s3.amazonaws.com"
    endpoint = URI.parse(endpoint_url)

    # R2 signs with the region "auto", AWS S3 needs a real one.
    default_region =
      if String.ends_with?(endpoint.host || "", ".r2.cloudflarestorage.com"),
        do: "auto",
        else: "us-east-1"

    config :castmill, Castmill.PlayerUpdates,
      update_url: String.trim_trailing(url, "/"),
      bucket: System.get_env("PLAYER_UPDATES_BUCKET"),
      s3: [
        scheme: "#{endpoint.scheme}://",
        host: endpoint.host,
        port: endpoint.port,
        region: System.get_env("PLAYER_UPDATES_S3_REGION") || default_region,
        access_key_id: System.get_env("PLAYER_UPDATES_ACCESS_KEY_ID"),
        secret_access_key: System.get_env("PLAYER_UPDATES_SECRET_ACCESS_KEY")
      ]
end

if config_env() == :prod do
  IO.puts("Loading production configuration...")

  database_url =
    CastmillWeb.Secrets.get_database_url() ||
      raise """
      environment variable DATABASE_URL is missing.
      For example: ecto://USER:PASS@HOST/DATABASE
      """

  # Configures the mailer — choose between generic SMTP or Mailgun based on env vars.
  # If SMTP_HOST is set, generic SMTP is used; otherwise Mailgun is configured.
  if smtp_host = System.get_env("SMTP_HOST") do
    smtp_port =
      case Integer.parse(System.get_env("SMTP_PORT") || "587") do
        {port, ""} -> port
        _ -> raise "SMTP_PORT must be a valid integer, e.g. 587 or 465"
      end

    config :castmill, Castmill.Mailer,
      adapter: Swoosh.Adapters.SMTP,
      relay: smtp_host,
      port: smtp_port,
      username: System.get_env("SMTP_USERNAME"),
      password: System.get_env("SMTP_PASSWORD"),
      ssl: System.get_env("SMTP_SSL") == "true",
      tls: :if_available,
      auth: :if_available
  else
    config :castmill, Castmill.Mailer,
      adapter: Swoosh.Adapters.Mailgun,
      api_key: CastmillWeb.Secrets.get_mailgun_api_key(),
      domain: System.get_env("MAILGUN_DOMAIN"),
      base_url: System.get_env("MAILGUN_BASE_URL")
  end

  # Choose S3 or Local as file upload destination
  # config :castmill, :file_storage, :s3
  config :ex_aws, :s3,
    scheme: "http://",
    host: "localhost",
    # MinIO default port
    port: 9000,
    access_key_id: CastmillWeb.Secrets.get_aws_access_key_id(),
    secret_access_key: CastmillWeb.Secrets.get_aws_secret_access_key(),
    region: System.get_env("AWS_REGION") || "eu-central-1"

  maybe_ipv6 = if System.get_env("ECTO_IPV6") in ~w(true 1), do: [:inet6], else: []

  config :castmill, Castmill.Repo,
    # ssl: true,
    url: database_url,
    pool_size: String.to_integer(System.get_env("POOL_SIZE") || "10"),
    socket_options: maybe_ipv6

  # The secret key base is used to sign/encrypt cookies and other secrets.
  # A default value is used in config/dev.exs and config/test.exs but you
  # want to use a different value for prod and you most likely don't want
  # to check this value into version control, so we use an environment
  # variable instead.
  secret_key_base =
    CastmillWeb.Secrets.get_secret_key_base() ||
      raise """
      environment variable SECRET_KEY_BASE is missing.
      You can generate one by calling: mix phx.gen.secret
      """

  host =
    if System.get_env("CASTMILL_HOST") in [nil, "", false],
      do: "localhost",
      else: System.get_env("CASTMILL_HOST")

  port = String.to_integer(System.get_env("PORT") || "4000")

  config :castmill, CastmillWeb.Endpoint,
    url: [host: host, port: 443, scheme: "https"],
    http: [
      # Enable IPv6 and bind on all interfaces.
      # Set it to  {0, 0, 0, 0, 0, 0, 0, 1} for local network only access.
      # See the documentation on https://hexdocs.pm/plug_cowboy/Plug.Cowboy.html
      # for details about using IPv6 vs IPv4 and loopback vs public addresses.
      ip: {0, 0, 0, 0, 0, 0, 0, 0},
      port: port
    ],
    secret_key_base: secret_key_base

  # Configure encryption for sensitive data (OAuth credentials, API keys, etc.)
  # ENCRYPTION_MASTER_KEY is required in production.
  # For key rotation, add ENCRYPTION_MASTER_KEY_V2, V3, etc. and set ENCRYPTION_CURRENT_VERSION
  encryption_keys =
    1..10
    |> Enum.reduce(%{}, fn version, acc ->
      env_var =
        if version == 1,
          do: "ENCRYPTION_MASTER_KEY",
          else: "ENCRYPTION_MASTER_KEY_V#{version}"

      case CastmillWeb.Secrets.get_encryption_key(env_var) do
        {:ok, key} -> Map.put(acc, version, key)
        :not_set -> acc
      end
    end)

  if map_size(encryption_keys) == 0 do
    raise """
    ENCRYPTION_MASTER_KEY environment variable is required in production.
    Generate one with: openssl rand -base64 32
    """
  end

  current_version =
    case System.get_env("ENCRYPTION_CURRENT_VERSION") do
      nil -> Enum.max(Map.keys(encryption_keys))
      v -> String.to_integer(v)
    end

  config :castmill, :encryption, %{
    keys: encryption_keys,
    current_version: current_version
  }

  # Configure PostgreSQL backend for BullMQ in production.
  # Use a dedicated database via BULLMQ_DATABASE_URL when available.
  bullmq_database_url = CastmillWeb.Secrets.get_bullmq_database_url() || database_url

  # SSL for the BullMQ connection. Required when the database enforces SSL
  # (e.g. AWS RDS with rds.force_ssl=1). Disabled by default for backward
  # compatibility. Set BULLMQ_DB_SSL=true to enable; BULLMQ_DB_SSL_VERIFY controls
  # peer verification ("verify_none" — the default — or "verify_peer").
  bullmq_db_ssl =
    if System.get_env("BULLMQ_DB_SSL", "false") in ["true", "1", "TRUE"] do
      case String.downcase(System.get_env("BULLMQ_DB_SSL_VERIFY") || "verify_none") do
        "verify_none" -> [verify: :verify_none]
        "verify_peer" -> true
        value -> raise "invalid BULLMQ_DB_SSL_VERIFY value: #{inspect(value)}"
      end
    else
      false
    end

  config :castmill, :bullmq_postgres,
    url: bullmq_database_url,
    ssl: bullmq_db_ssl,
    schema: System.get_env("BULLMQ_DB_SCHEMA") || "bullmq",
    pool_size: String.to_integer(System.get_env("BULLMQ_DB_POOL_SIZE") || "10")

  # Mailer "from" address — override via MAILER_FROM env var
  if mailer_from = System.get_env("MAILER_FROM") do
    config :castmill, :mailer_from, {"Castmill", mailer_from}
  end
end
