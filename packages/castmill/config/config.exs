# This file is responsible for configuring your application
# and its dependencies with the aid of the Config module.
#
# This configuration file is loaded before any dependency and
# is restricted to this project.

# General application configuration
import Config

config :castmill, :env, Mix.env()

config :elixir, :time_zone_database, Tzdata.TimeZoneDatabase

config :castmill,
  ecto_repos: [Castmill.Repo]

# Configures the endpoint
config :castmill, CastmillWeb.Endpoint,
  url: [scheme: "http", host: "localhost", port: 4000],
  render_errors: [
    formats: [html: CastmillWeb.ErrorHTML, json: CastmillWeb.ErrorJSON],
    layout: false
  ],
  pubsub_server: Castmill.PubSub,
  live_view: [signing_salt: "Km2MOAJ1"]

# Configures the mailer
#
# By default it uses the "Local" adapter which stores the emails
# locally. You can see the emails in your browser, at "/dev/mailbox".
#
# For production it's recommended to configure a different adapter
# at the `config/runtime.exs`.
config :castmill, Castmill.Mailer, adapter: Swoosh.Adapters.Local

# Default sender address for outgoing emails
config :castmill, :mailer_from, {"Castmill", "no-reply@castmill.com"}

# Configure esbuild (the version is required)
# VITE_DEBUG_OVERLAY=true enables the player's playback debug overlay at
# startup in the browser player (js/device.js), like in the Vite-built players.
debug_overlay =
  if System.get_env("VITE_DEBUG_OVERLAY") in ["true", "1"], do: "true", else: ""

# The short git commit the browser player shows after its version. Builds
# without a git checkout can pass it in CASTMILL_GIT_COMMIT.
git_commit =
  case System.get_env("CASTMILL_GIT_COMMIT") || System.get_env("GITHUB_SHA") do
    commit when is_binary(commit) and commit != "" ->
      String.slice(commit, 0, 8)

    _ ->
      try do
        case System.cmd("git", ["rev-parse", "--short=8", "HEAD"], stderr_to_stdout: true) do
          {commit, 0} -> String.trim(commit)
          _ -> ""
        end
      rescue
        _ -> ""
      end
  end

config :esbuild,
  version: "0.17.11",
  default: [
    args:
      ~w(js/app.js js/device.js js/sw.js --bundle --target=es2017 --outdir=../priv/static/assets --external:/fonts/* --external:/images/*) ++
        [
          ~s(--define:import.meta.env.VITE_DEBUG_OVERLAY="#{debug_overlay}"),
          ~s(--define:__CASTMILL_GIT_COMMIT__="#{git_commit}")
        ],
    cd: Path.expand("../assets", __DIR__),
    env: %{"NODE_PATH" => Path.expand("../deps", __DIR__)}
  ]

# Configure tailwind (the version is required)
config :tailwind,
  version: "3.2.7",
  default: [
    args: ~w(
      --config=tailwind.config.js
      --input=css/app.css
      --output=../priv/static/assets/app.css
    ),
    cd: Path.expand("../assets", __DIR__)
  ]

# Configures Elixir's Logger
config :logger, :console,
  format: "$time $metadata[$level] $message\n",
  metadata: [:request_id]

# Use Jason for JSON parsing in Phoenix
config :phoenix, :json_library, Jason

config :phoenix, :filter_parameters, [
  "password",
  # Substring match: also covers device_token and enrollment_secret.
  "token",
  # Also registration_secret.
  "secret",
  # Device registrations: a pincode claims a screen, and hardware ids are
  # guessable on some platforms.
  "pincode",
  "hardware_id",
  "signature",
  "client_data",
  "attestation_object",
  "authenticator_data"
]

config :castmill, :trusted_proxies, []

# Ensure we use the Accounts impl.
config :castmill, accounts: Castmill.Accounts

# Configure the AddOns
config :castmill, :addons, [
  Castmill.Addons.Onboarding,
  Castmill.Addons.Content,
  Castmill.Addons.Playlists,
  Castmill.Addons.Layouts,
  Castmill.Addons.Medias,
  Castmill.Addons.Widgets,
  Castmill.Addons.Devices
]

# Configure File Uploads
config :castmill, :upload_settings,
  local: "medias/",
  s3: [bucket: System.get_env("AWS_S3_BUCKET") || "castmill-medias"]

config :castmill, :file_storage, :local

config :ex_aws, :hackney_opts, recv_timeout: 30_000

config :ex_aws, :s3,
  scheme: "http://",
  host: "localhost",
  # MinIO default port
  port: 9000,
  access_key_id: System.get_env("AWS_ACCESS_KEY_ID"),
  secret_access_key: System.get_env("AWS_SECRET_ACCESS_KEY")

# Configure BullMQ
config :bullmq, :backend, BullMQ.Backends.Postgres

config :castmill, :bullmq,
  connection: :castmill_bullmq,
  queues: [
    {:image_transcoder, concurrency: 10},
    {:video_transcoder, concurrency: 10},
    {:integration_polling, concurrency: 5},
    {:integrations, concurrency: 5},
    {:maintenance, concurrency: 2},
    {:email, concurrency: 5},
    {:feed_media, concurrency: 5}
  ],
  # Queues whose completion/failure events a web-capable node listens to (via
  # BullMQ.QueueEvents) when it does not process the queue locally. This lets a
  # web+worker node run light queues while re-broadcasting dashboard updates from
  # heavy queues on a separate fleet. Entries may be a bare queue atom (which uses
  # the default transcoder handler) or a `{queue, handler_module}` tuple.
  completion_event_queues: [:video_transcoder, :image_transcoder]

config :castmill, :bullmq_postgres,
  schema: "bullmq",
  pool_size: 10

# Configure Spotify OAuth (widget integration)
# In production, set SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET, and SPOTIFY_REDIRECT_URI
config :castmill, :spotify_oauth,
  client_id: System.get_env("SPOTIFY_CLIENT_ID"),
  client_secret: System.get_env("SPOTIFY_CLIENT_SECRET"),
  redirect_uri:
    System.get_env("SPOTIFY_REDIRECT_URI") || "http://localhost:4000/auth/spotify/callback",
  scopes: ["user-read-currently-playing", "user-read-playback-state"]

# Configure gettext
config :castmill, CastmillWeb.Gettext, default_locale: "en"

# Configure Ecto
config :castmill, Castmill.Repo, migration_timestamps: [type: :utc_datetime]

# Import environment specific config. This must remain at the bottom
# of this file so it overrides the configuration defined above.
import_config "#{config_env()}.exs"
