defmodule CastmillWeb.Router do
  use CastmillWeb, :router

  import CastmillWeb.Admin.UserAuth

  pipeline :browser do
    plug(:accepts, ["html"])
    plug(Utils.RemoteIp)
    plug(:fetch_session)
    plug(:fetch_live_flash)
    plug(:put_root_layout, {CastmillWeb.Layouts, :root})
    plug(:put_layout, {CastmillWeb.Layouts, :app})
    plug(:protect_from_forgery)
    plug(:put_secure_browser_headers)
    plug(:fetch_current_user)
  end

  pipeline :device do
    plug(:accepts, ["html", "json"])
    plug(:fetch_session)
    plug(:put_root_layout, {CastmillWeb.Layouts, :device})
    plug(:protect_from_forgery)
    plug(:put_secure_browser_headers)
  end

  pipeline :device_api do
    plug(:accepts, ["json"])
    plug(:put_secure_browser_headers)
  end

  pipeline :api do
    plug(:accepts, ["json"])
    plug(:authenticate_with_token)
  end

  # Data feeds authenticate in their controller (feed, member or agent tokens).
  pipeline :feeds_api do
    plug(:accepts, ["json"])
  end

  scope "/", CastmillWeb do
    pipe_through([:browser, :redirect_if_user_is_authenticated])

    live_session :redirect_if_user_is_authenticated,
      layout: {CastmillWeb.Layouts, :login},
      on_mount: [{CastmillWeb.Admin.UserAuth, :redirect_if_user_is_authenticated}] do
      live("/admin/login", Live.Admin.Login, :new)
      live("/admin/reset_password", Live.Admin.ForgotPassword, :new)
      live("/admin/reset_password/:token", UserResetPasswordLive, :edit)

      # TODO: Implement password reset.
      # live "/admin/reset_password/:token", UserResetPasswordLive, :edit
    end

    post("/admin/login", AdminSessionController, :create)
  end

  scope "/admin", CastmillWeb do
    pipe_through(:browser)

    post("/passkeys/login/options", AdminPasskeyController, :login_options)
    post("/passkeys/login", AdminPasskeyController, :login)
    post("/passkeys/register/options", AdminPasskeyController, :registration_options)
    post("/passkeys/register", AdminPasskeyController, :register)

    live_session :admin_enrollment,
      layout: {CastmillWeb.Layouts, :login} do
      live("/passkeys/enroll", Live.Admin.Passkeys, :enroll)
    end

    scope "/" do
      pipe_through(:require_authenticated_user)
      delete("/passkeys/:id", AdminPasskeyController, :delete)
    end
  end

  scope "/", CastmillWeb do
    pipe_through(:browser)

    # Routes for the Admin Tool
    scope "/admin", Live do
      pipe_through([:require_authenticated_user])

      live_session :admin,
        layout: {CastmillWeb.Layouts, :admin},
        on_mount: [{CastmillWeb.Admin.UserAuth, :ensure_authenticated}] do
        live("/", Admin, :index)
        live("/passkeys", Admin.Passkeys, :index)

        # Networks
        live("/:resource", Admin.Resources, :index)

        # Note: Only networks can be created at the root level.
        live("/:resource/new", Admin.Resources, :new)

        # Generic edit for all resources
        live("/:resource/:id/edit", Admin.Resources, :edit)

        # Networks
        live("/networks/:id", Admin.NetworkShow, :show)
        live("/networks/:id/:resource", Admin.NetworkShow, :show)
        live("/networks/:id/show/edit", Admin.NetworkShow, :edit)
        live("/networks/:id/:resource/new", Admin.NetworkShow, :new)

        live(
          "/networks/:id/integrations/:integration_id/configure",
          Admin.NetworkShow,
          :configure_integration
        )

        # Organizations
        live("/organizations/:id/", Admin.OrganizationShow, :show)
        live("/organizations/:id/:resource", Admin.OrganizationShow, :show)
        live("/organizations/:id/show/edit", Admin.OrganizationShow, :edit)
        live("/organizations/:id/:resource/new", Admin.OrganizationShow, :new)

        # Fallback route for all other resources
        live("/:resource/:id", Admin.Resources, :show)
        live("/:resource/:id/:tab/new", Admin.Resources, :new)
      end
    end

    delete("/admin/logout", AdminSessionController, :delete)
  end

  scope "/", CastmillWeb do
    pipe_through(:device)

    # Route for starting the Device
    get("/", DeviceController, :home)
  end

  # WebAuthn Related Origin Requests: which origins may use a network's
  # passkeys (Castmill.Networks.PasskeyDomains). Public, fetched by browsers.
  scope "/", CastmillWeb do
    get("/.well-known/webauthn", WebauthnController, :related_origins)
  end

  pipeline :legacy_device do
    plug(:accepts, ["html", "json"])
    plug(:put_secure_browser_headers)
    plug(:allow_legacy_embedding)
  end

  # The legacy adapter player is a standalone public application. Its Android
  # wrapper posts logs without a browser session or CSRF token.
  scope "/", CastmillWeb do
    pipe_through(:legacy_device)

    get("/legacy", LegacyPlayerController, :index)
    post("/legacy/log", LegacyPlayerController, :log)
  end

  defp allow_legacy_embedding(conn, _opts) do
    delete_resp_header(conn, "x-frame-options")
  end

  pipeline :register do
    plug(:accepts, ["json"])
  end

  # Public route for serving widget assets (icons, fonts, images, etc.)
  scope "/widget_assets", CastmillWeb do
    get("/:slug/*path", WidgetAssetsController, :show)
  end

  # This is most likely not used anymore as registrations go through the dashboard.
  scope "/registrations", CastmillWeb do
    pipe_through(:register)

    post("/", DeviceController, :start_registration)
  end

  # Public webhook endpoints for third-party integrations
  pipeline :webhooks do
    plug(:accepts, ["json"])
  end

  # Model Context Protocol (MCP) server for AI agents.
  # Authenticated with agent credentials (see CastmillWeb.MCPController).
  pipeline :mcp do
    plug(:put_secure_browser_headers)
  end

  scope "/mcp", CastmillWeb do
    pipe_through(:mcp)

    post("/", MCPController, :message)
    get("/", MCPController, :method_not_allowed)
    delete("/", MCPController, :method_not_allowed)
  end

  # Public API endpoints (no auth, no pipeline): /api/health for load balancer probes and /api/version for version/diagnostic info
  scope "/api", CastmillWeb do
    get("/health", HealthController, :check)
    get("/version", HealthController, :version)
  end

  scope "/webhooks/widgets", CastmillWeb do
    pipe_through(:webhooks)

    post("/:integration_id/:widget_config_id", WidgetIntegrationController, :receive_webhook)
  end

  # Webhook endpoints for addons
  # Addons define their webhook handlers via the webhook_handlers/0 callback
  scope "/webhooks/addons", CastmillWeb do
    pipe_through(:webhooks)

    # Catch-all route for addon webhooks: /webhooks/addons/:addon_id/*path
    post("/:addon_id/*path", AddonWebhookController, :handle_webhook)
  end

  # OAuth routes for third-party widget integrations
  # These routes use session for authentication (authorize endpoint)
  # The callback endpoint validates signed state parameter instead
  pipeline :oauth do
    plug(:accepts, ["html", "json"])
    plug(:fetch_session)
    plug(:put_secure_browser_headers)
    plug(:fetch_oauth_user)
  end

  # Generic OAuth routes for widget integrations
  # These routes work with any OAuth provider based on credential_schema configuration
  scope "/auth/widget-integrations", CastmillWeb do
    pipe_through(:oauth)

    # Initiate OAuth flow - reads config from integration's credential_schema
    get("/:integration_id/authorize", WidgetOAuthController, :authorize)

    # Fixed callback URL for all integrations - integration_id is in state parameter
    # Use this URL when registering with OAuth providers (e.g., Spotify)
    get("/callback", WidgetOAuthController, :callback_unified)
  end

  scope "/devices", CastmillWeb do
    pipe_through([:device_api, :authenticate_device])

    get("/:device_id", DeviceController, :show)
    get("/:device_id/channels", DeviceController, :get_channels)
    get("/:device_id/playlists/:playlist_id", DeviceController, :get_playlist)
    get("/:device_id/schedule", DeviceController, :get_schedule)
    get("/:device_id/automations", DeviceController, :get_automations)

    put("/:device_id/channels/:channel_id", DeviceController, :add_channel)
    delete("/:device_id/channels/:channel_id", DeviceController, :remove_channel)

    # This route can be used by a device in order to post
    # its current status to the server. It can be called in
    # regular intervals or triggered by a user.
    post("/:device_id/info", DeviceController, :info)
  end

  # Andromote app on Android devices: enrollment and the heartbeat/long poll.
  scope "/andromote", CastmillWeb do
    pipe_through(:device_api)

    post("/enroll", AndromoteDeviceController, :enroll)
    post("/poll", AndromoteDeviceController, :poll)
    get("/ping", AndromoteDeviceController, :ping)
  end

  # Allows starting a signup process for Passkeys
  pipeline :dashboard do
    plug(:put_secure_browser_headers)
    plug(:fetch_session)
    plug(:fetch_dashboard_user)
    plug(CastmillWeb.Plugs.ResolveNetwork)
    plug(:accepts, ["json"])
    # Add multipart parsing for standard dashboard routes with 10MB limit
    plug(Plug.Parsers,
      parsers: [:multipart],
      pass: ["*/*"],
      length: 10_000_000
    )
  end

  # Addon API routes: like :dashboard, but public addon routes may also serve
  # pages to browsers and mail clients (e.g. an unsubscribe page), so HTML
  # requests are accepted too.
  pipeline :addon_api do
    plug(:put_secure_browser_headers)
    plug(:fetch_session)
    plug(:fetch_dashboard_user)
    plug(CastmillWeb.Plugs.ResolveNetwork)
    plug(:accepts, ["json", "html"])

    plug(Plug.Parsers,
      parsers: [:multipart],
      pass: ["*/*"],
      length: 10_000_000
    )
  end

  # Pipeline for large file uploads with 5GB limit
  # Authenticates before parsing to prevent unauthenticated large requests
  pipeline :large_upload do
    plug(:put_secure_browser_headers)
    plug(:fetch_session)
    plug(:fetch_dashboard_user)
    # Check auth before parsing large bodies
    plug(:authenticate_user)
    plug(:accepts, ["json"])

    # Use custom parser plug that returns JSON on RequestTooLargeError
    plug(CastmillWeb.Plugs.LargeUploadParser,
      parsers: [:multipart],
      pass: ["*/*"],
      length: 5_368_709_120
    )
  end

  scope "/signups", CastmillWeb do
    pipe_through(:dashboard)

    post("/", SignUpController, :create)
    post("/challenges", SignUpController, :create_challenge)
    post("/:id/users", SignUpController, :create_user)
  end

  scope "/sessions", CastmillWeb do
    pipe_through(:dashboard)

    get("/", SessionController, :get)
    post("/", SessionController, :login_user)
    delete("/", SessionController, :logout_user)
    get("/challenges", SessionController, :create_challenge)
  end

  scope "/credentials", CastmillWeb do
    pipe_through(:dashboard)

    post("/recover", CredentialRecoveryController, :request_recovery)
    get("/recover/verify", CredentialRecoveryController, :verify_token)
    get("/recover/challenge", CredentialRecoveryController, :create_recovery_challenge)
    post("/recover/credential", CredentialRecoveryController, :add_recovery_credential)
  end

  # Public invitation routes (no authentication required)
  scope "/dashboard", CastmillWeb do
    pipe_through(:dashboard)

    get("/organizations_invitations/:token/preview", OrganizationController, :preview_invitation)
    get("/network_invitations/:token/preview", NetworkInvitationController, :preview_invitation)
    get("/network/public-settings", NetworkSettingsController, :show)
  end

  # Addon API routes - supports both public and authenticated endpoints
  # Public routes (defined via public_api_routes/0) don't require authentication
  # Routes are mounted under /api/addons/:addon_id/*path
  scope "/api/v1/feeds", CastmillWeb do
    pipe_through(:feeds_api)

    post("/entries", FeedApiController, :append_many)
    get("/:id", FeedApiController, :show)
    post("/:id/entries", FeedApiController, :append)
    put("/:id/data", FeedApiController, :replace)
    delete("/:id/entries", FeedApiController, :clear)
    delete("/:id/entries/:entry_id", FeedApiController, :delete_entry)
  end

  scope "/api/addons", CastmillWeb do
    pipe_through(:addon_api)

    get("/:addon_id/*path", AddonApiController, :dispatch_get)
    post("/:addon_id/*path", AddonApiController, :dispatch_post)
    put("/:addon_id/*path", AddonApiController, :dispatch_put)
    delete("/:addon_id/*path", AddonApiController, :dispatch_delete)
  end

  # Large file upload routes - uses separate pipeline with 5GB limit
  # MUST be defined before the main dashboard scope to prevent the catch-all
  # "/:resources" route from matching POST /organizations/:id/medias with
  # the dashboard pipeline's 8MB multipart limit.
  scope "/dashboard", CastmillWeb do
    pipe_through(:large_upload)

    # Media upload endpoint - requires large body size support
    post("/organizations/:organization_id/medias", UploadController, :create)
  end

  scope "/dashboard", CastmillWeb do
    pipe_through([:dashboard, :authenticate_user])

    get("/addons", AddonsController, :index)
    get("/users/:user_id/organizations", OrganizationController, :list_users_organizations)

    # Network admin endpoints
    get("/network/admin-status", NetworkDashboardController, :check_admin_status)
    get("/network/settings", NetworkDashboardController, :show_settings)
    put("/network/settings", NetworkDashboardController, :update_settings)
    get("/network/stats", NetworkDashboardController, :show_stats)
    get("/network/widgets", NetworkDashboardController, :list_widgets)
    post("/network/widgets", NetworkDashboardController, :upload_widget)
    delete("/network/widgets/:widget_id", NetworkDashboardController, :delete_widget)

    get(
      "/network/widgets/:widget_id/packages",
      NetworkDashboardController,
      :list_widget_packages
    )

    get(
      "/network/widgets/:widget_id/packages/:version",
      NetworkDashboardController,
      :download_widget_package
    )

    get(
      "/network/widgets/:widget_id/organizations",
      NetworkDashboardController,
      :list_widget_organizations
    )

    put("/network/widgets/:widget_id/access", NetworkDashboardController, :update_widget_access)

    patch(
      "/network/widgets/:widget_id/organizations",
      NetworkDashboardController,
      :update_widget_organizations
    )

    get("/network/organizations", NetworkDashboardController, :list_organizations)
    post("/network/organizations", NetworkDashboardController, :create_organization)

    post(
      "/network/organizations/:organization_id/join",
      NetworkDashboardController,
      :join_organization
    )

    delete("/network/organizations/:id", NetworkDashboardController, :delete_organization)

    get(
      "/network/organizations/:organization_id/integration-settings",
      NetworkDashboardController,
      :list_organization_integration_settings
    )

    put(
      "/network/organizations/:organization_id/integration-settings/:key",
      NetworkDashboardController,
      :update_organization_integration_settings
    )

    delete(
      "/network/organizations/:organization_id/integration-settings/:key",
      NetworkDashboardController,
      :delete_organization_integration_settings
    )

    get("/network/users", NetworkDashboardController, :list_users)
    get("/network/roles", NetworkDashboardController, :list_roles)
    get("/network/invitations", NetworkDashboardController, :list_invitations)
    delete("/network/invitations/:id", NetworkDashboardController, :delete_invitation)

    post(
      "/network/organizations/:organization_id/invitations",
      NetworkDashboardController,
      :invite_user_to_organization
    )

    # Network admin user management
    post("/network/users/:user_id/block", NetworkDashboardController, :block_user)
    delete("/network/users/:user_id/block", NetworkDashboardController, :unblock_user)
    post("/network/users/:user_id/admin", NetworkDashboardController, :promote_user)
    delete("/network/users/:user_id/admin", NetworkDashboardController, :demote_user)
    put("/network/users/:user_id/role", NetworkDashboardController, :set_user_role)
    delete("/network/users/:user_id", NetworkDashboardController, :delete_user)

    # Network admin organization management
    post(
      "/network/organizations/:organization_id/block",
      NetworkDashboardController,
      :block_organization
    )

    delete(
      "/network/organizations/:organization_id/block",
      NetworkDashboardController,
      :unblock_organization
    )

    # Search endpoint
    get("/organizations/:organization_id/search", SearchController, :search)

    # User profile management
    get("/users/:id", UserController, :show)
    put("/users/:id", UserController, :update)
    delete("/users/:id", UserController, :delete)

    # Dashboard UI preferences (e.g. light/dark theme)
    get("/users/:user_id/preferences", UserPreferencesController, :show)
    put("/users/:user_id/preferences", UserPreferencesController, :update)

    # Onboarding progress
    get("/users/:user_id/onboarding-progress", OnboardingProgressController, :show)
    put("/users/:user_id/onboarding-progress", OnboardingProgressController, :update)

    post(
      "/users/:user_id/onboarding-progress/complete-step",
      OnboardingProgressController,
      :complete_step
    )

    post("/users/:user_id/onboarding-progress/dismiss", OnboardingProgressController, :dismiss)
    post("/users/:user_id/onboarding-progress/reset", OnboardingProgressController, :reset)

    # List all the widgets available for the organization
    get("/organizations/:organization_id/widgets", OrganizationController, :list_widgets)
    post("/organizations/:organization_id/widgets", OrganizationController, :create_widget)

    post(
      "/organizations/:organization_id/widgets/validate",
      OrganizationController,
      :validate_widget
    )

    # Widget authoring: starters, drafts, publish, clone, fixtures, assets and
    # designer state (see agents/systems/WIDGET-AUTHORING.md). POST /widgets
    # without a package file creates a widget with a draft.
    scope "/organizations/:organization_id/widgets" do
      get("/starters", WidgetAuthoringController, :starters)
      get("/:widget_id/draft", WidgetAuthoringController, :show_draft)
      patch("/:widget_id/draft", WidgetAuthoringController, :patch_draft)
      post("/:widget_id/publish", WidgetAuthoringController, :publish)
      post("/:widget_id/discard", WidgetAuthoringController, :discard)
      post("/:widget_id/clone", WidgetAuthoringController, :clone)
      put("/:widget_id/fixtures/:name", WidgetAuthoringController, :put_fixture)
      delete("/:widget_id/fixtures/:name", WidgetAuthoringController, :delete_fixture)
      post("/:widget_id/assets", WidgetAuthoringController, :upload_asset)
      delete("/:widget_id/assets/:category/:name", WidgetAuthoringController, :delete_asset)
      get("/:widget_id/designer", WidgetAuthoringController, :designer_state)
    end

    # Get a widget by ID
    get(
      "/organizations/:organization_id/widgets/:widget_id",
      OrganizationController,
      :get_widget
    )

    # Data feeds (see agents/systems/DATA-FEEDS.md)
    get("/organizations/:organization_id/feeds", FeedController, :index)
    post("/organizations/:organization_id/feeds", FeedController, :create)
    get("/organizations/:organization_id/feeds/:id", FeedController, :show)
    patch("/organizations/:organization_id/feeds/:id", FeedController, :update)
    delete("/organizations/:organization_id/feeds/:id", FeedController, :delete)
    get("/organizations/:organization_id/feeds/:id/entries", FeedController, :entries)
    post("/organizations/:organization_id/feeds/:id/test-entry", FeedController, :test_entry)
    delete("/organizations/:organization_id/feeds/:id/entries", FeedController, :clear)

    delete(
      "/organizations/:organization_id/feeds/:id/entries/:entry_id",
      FeedController,
      :delete_entry
    )

    get("/organizations/:organization_id/feeds/:id/tokens", FeedController, :tokens)
    post("/organizations/:organization_id/feeds/:id/tokens", FeedController, :create_token)
    get("/organizations/:organization_id/feeds/:id/media", FeedController, :media)

    post(
      "/organizations/:organization_id/feeds/:id/media/:media_id/retry",
      FeedController,
      :retry_media
    )

    delete(
      "/organizations/:organization_id/feeds/:id/tokens/:token_id",
      FeedController,
      :revoke_token
    )

    # List integration-provided choices for a widget option field
    post(
      "/organizations/:organization_id/widgets/:widget_id/choices/:field",
      WidgetChoicesController,
      :list_choices
    )

    # Check if a widget's integration credentials are configured
    get(
      "/organizations/:organization_id/widgets/:widget_id/credentials-status",
      WidgetIntegrationController,
      :check_widget_credentials
    )

    # Widget Integration Management
    get(
      "/organizations/:organization_id/widgets/:widget_id/integrations",
      WidgetIntegrationController,
      :list_integrations
    )

    get(
      "/organizations/:organization_id/widget-integrations/:integration_id",
      WidgetIntegrationController,
      :get_integration
    )

    # Organization-scoped credentials
    post(
      "/organizations/:organization_id/widget-integrations/:integration_id/credentials",
      WidgetIntegrationController,
      :upsert_organization_credentials
    )

    put(
      "/organizations/:organization_id/widget-integrations/:integration_id/credentials",
      WidgetIntegrationController,
      :upsert_organization_credentials
    )

    delete(
      "/organizations/:organization_id/widget-integrations/:integration_id/credentials",
      WidgetIntegrationController,
      :delete_organization_credentials
    )

    # Test integration
    post(
      "/organizations/:organization_id/widget-integrations/:integration_id/test",
      WidgetIntegrationController,
      :test_integration
    )

    # Get permissions matrix for current user in organization
    get("/organizations/:organization_id/permissions", PermissionsController, :show)

    # Get widget usage before deletion
    get(
      "/organizations/:organization_id/widgets/:widget_id/usage",
      OrganizationController,
      :get_widget_usage
    )

    # Prefetch integration data for a widget (before widget_config exists)
    # This allows the UI to warm up the cache while showing the widget details modal
    post(
      "/organizations/:organization_id/widgets/:widget_id/prefetch-data",
      WidgetIntegrationController,
      :prefetch_widget_data
    )

    delete(
      "/organizations/:organization_id/widgets/:widget_id",
      OrganizationController,
      :delete_widget
    )

    patch(
      "/organizations/:organization_id/widgets/:widget_id",
      OrganizationController,
      :update_widget
    )

    # Automations of the organization (event-driven actions on displays).
    # Must be declared before the generic organization resources routes.
    get("/organizations/:organization_id/automations", AutomationController, :index)
    post("/organizations/:organization_id/automations", AutomationController, :create)

    get(
      "/organizations/:organization_id/automations/registry",
      AutomationController,
      :registry
    )

    post(
      "/organizations/:organization_id/automations/preview",
      AutomationController,
      :preview
    )

    get("/organizations/:organization_id/automations/:id", AutomationController, :show)
    patch("/organizations/:organization_id/automations/:id", AutomationController, :update)
    put("/organizations/:organization_id/automations/:id", AutomationController, :update)
    delete("/organizations/:organization_id/automations/:id", AutomationController, :delete)

    put(
      "/organizations/:organization_id/automations/:automation_id/assignments",
      AutomationController,
      :assign
    )

    post(
      "/organizations/:organization_id/automations/:automation_id/rules/:rule_id/run",
      AutomationController,
      :run_rule
    )

    get(
      "/organizations/:organization_id/channels/:channel_id/automations",
      AutomationController,
      :channel_automations
    )

    # AI agents of the organization (MCP access) and their activity log.
    # Must be declared before the generic organization resources routes.
    get("/organizations/:organization_id/agents", AgentController, :index)
    post("/organizations/:organization_id/agents", AgentController, :create)
    get("/organizations/:organization_id/agents/:id", AgentController, :show)
    patch("/organizations/:organization_id/agents/:id", AgentController, :update)
    put("/organizations/:organization_id/agents/:id", AgentController, :update)
    delete("/organizations/:organization_id/agents/:id", AgentController, :delete)

    post(
      "/organizations/:organization_id/agents/:agent_id/credentials",
      AgentController,
      :rotate_credentials
    )

    delete(
      "/organizations/:organization_id/agents/:agent_id/credentials",
      AgentController,
      :revoke_credentials
    )

    get("/organizations/:organization_id/agent-actions", AgentController, :list_actions)

    # Time-limited access of network staff (Castmill.SupportAccess)
    get("/organizations/:organization_id/support-access", SupportAccessController, :index)

    patch(
      "/organizations/:organization_id/support-access/grants/:id",
      SupportAccessController,
      :update
    )

    delete(
      "/organizations/:organization_id/support-access/grants/:id",
      SupportAccessController,
      :delete
    )

    # List all the users in the organization
    get("/organizations/:organization_id/members", OrganizationController, :list_members)

    delete(
      "/organizations/:organization_id/members/:user_id",
      OrganizationController,
      :remove_member
    )

    # Invite User to an organization
    post("/organizations/:organization_id/invitations", OrganizationController, :invite_member)
    get("/organizations/:organization_id/invitations", OrganizationController, :list_invitations)

    delete(
      "/organizations/:organization_id/invitations/:invitation_id",
      OrganizationController,
      :remove_invitation
    )

    post(
      "/organizations/:organization_id/invitations/:invitation_id/resend",
      OrganizationController,
      :resend_invitation
    )

    get("/organizations_invitations/:token", OrganizationController, :show_invitation)
    post("/organizations_invitations/:token/accept", OrganizationController, :accept_invitation)
    post("/organizations_invitations/:token/reject", OrganizationController, :reject_invitation)

    # Network invitations
    get("/network_invitations/:token", NetworkInvitationController, :show_invitation)
    post("/network_invitations/:token/accept", NetworkInvitationController, :accept_invitation)
    post("/network_invitations/:token/reject", NetworkInvitationController, :reject_invitation)

    # Return Usage information for the organization
    get("/organizations/:organization_id/usage", OrganizationUsageController, :index)

    # Castmill OS update policy (before the generic /:resources routes)
    get("/organizations/:organization_id/os-updates", OsUpdateController, :show_policy)
    put("/organizations/:organization_id/os-updates", OsUpdateController, :set_policy)

    # View and accept invitations
    get("/invitations/:token", TeamController, :show_invitation, as: :team_invitation)
    post("/invitations/:token/accept", TeamController, :accept_invitation, as: :team_invitation)
    post("/invitations/:token/reject", TeamController, :reject_invitation, as: :team_invitation)

    resources "/organizations", OrganizationController, only: [:update, :delete] do
      post("/complete-onboarding", OrganizationController, :complete_onboarding)
      post("/devices", OrganizationController, :register_device)

      # Playlist specific routes
      post("/playlists/:playlist_id/items", PlaylistController, :add_item)
      patch("/playlists/:playlist_id/items/:item_id", PlaylistController, :update_item)

      patch(
        "/playlists/:playlist_id/items/:item_id/config",
        PlaylistController,
        :update_widget_config
      )

      put("/playlists/:playlist_id/items/:item_id", PlaylistController, :move_item)
      delete("/playlists/:playlist_id/items/:item_id", PlaylistController, :delete_item)

      # Get ancestor playlist IDs (for circular reference prevention in layout widgets)
      get("/playlists/:playlist_id/ancestors", PlaylistController, :get_ancestors)

      # Channel Entries
      get("/channels/:channel_id/entries", ResourceController, :list_channel_entries)
      post("/channels/:channel_id/entries", ResourceController, :add_channel_entry)
      patch("/channels/:channel_id/entries/:id", ResourceController, :update_channel_entry)
      delete("/channels/:channel_id/entries/:id", ResourceController, :delete_channel_entry)

      # Teams Specific routes
      put("/teams/:team_id", TeamController, :update_team)
      get("/teams/:team_id/members", TeamController, :list_members)
      delete("/teams/:team_id/members/:user_id", TeamController, :remove_member)

      # Invitations
      post("/teams/:team_id/invitations", TeamController, :invite_user)
      get("/teams/:team_id/invitations", TeamController, :list_invitations)
      delete("/teams/:team_id/invitations/:invitation_id", TeamController, :remove_invitation)

      # Team Resources
      get("/teams/:team_id/:resource_type", TeamController, :list_resources)
      put("/teams/:team_id/:resource_type/:resource_id", TeamController, :add_resource)
      delete("/teams/:team_id/:resource_type/:resource_id", TeamController, :remove_resource)
      # Routes for organization quotas. Read-only: quotas limit what an
      # organization may use, so they are only changed server-side (root
      # tools, network tooling, licence subscriptions).
      resources "/quotas", OrganizationQuotaController, only: [:index, :show]
      # Retired writes: answered explicitly instead of by the generic routes.
      post("/quotas", OrganizationQuotaController, :read_only)
      put("/quotas/:id", OrganizationQuotaController, :read_only)
      patch("/quotas/:id", OrganizationQuotaController, :read_only)

      # Tags - flexible resource organization
      get("/tags", TagController, :list_tags)
      post("/tags", TagController, :create_tag)
      get("/tags/colors", TagController, :color_palette)
      get("/tags/stats", TagController, :stats)
      get("/tags/:id", TagController, :show_tag)
      put("/tags/:id", TagController, :update_tag)
      delete("/tags/:id", TagController, :delete_tag)

      # Tag Groups
      get("/tag-groups", TagController, :list_tag_groups)
      post("/tag-groups", TagController, :create_tag_group)
      get("/tag-groups/:id", TagController, :show_tag_group)
      put("/tag-groups/:id", TagController, :update_tag_group)
      delete("/tag-groups/:id", TagController, :delete_tag_group)

      # Bulk tag operations
      post("/tags/:tag_id/bulk", TagController, :bulk_tag)
      delete("/tags/:tag_id/bulk", TagController, :bulk_untag)

      # Resource tags (get/set tags for specific resources)
      get("/:resource_type/:resource_id/tags", TagController, :get_resource_tags)
      post("/:resource_type/:resource_id/tags", TagController, :tag_resource)
      put("/:resource_type/:resource_id/tags", TagController, :set_resource_tags)
      delete("/:resource_type/:resource_id/tags/:tag_id", TagController, :untag_resource)

      # Andromote on removed devices (organization admins and device managers only)
      get("/andromote/unregistered", AndromoteUnregisteredController, :index)

      post(
        "/andromote/unregistered/:installation_id/sessions",
        AndromoteUnregisteredController,
        :create_session
      )

      post(
        "/andromote/unregistered/:installation_id/sessions/:id/token",
        AndromoteUnregisteredController,
        :session_token
      )

      delete(
        "/andromote/unregistered/:installation_id/sessions/:id",
        AndromoteUnregisteredController,
        :end_session
      )

      # Fall back route for all other resources
      resources "/:resources", ResourceController, except: [:new, :edit] do
      end
    end

    # Widget-scoped credentials (for widgets that require per-instance credentials)
    post(
      "/widget-configs/:widget_config_id/credentials",
      WidgetIntegrationController,
      :upsert_widget_credentials
    )

    put(
      "/widget-configs/:widget_config_id/credentials",
      WidgetIntegrationController,
      :upsert_widget_credentials
    )

    # Widget data access (for players)
    get("/widget-configs/:widget_config_id/data", WidgetIntegrationController, :get_widget_data)

    post(
      "/widget-configs/:widget_config_id/refresh",
      WidgetIntegrationController,
      :refresh_widget_data
    )

    post("/devices/:device_id/commands", DeviceController, :send_command)

    # Andromote remote management (see agents/systems/ANDROMOTE.md)
    get("/devices/:device_id/andromote", AndromoteController, :show)
    delete("/devices/:device_id/andromote", AndromoteController, :revoke)
    post("/devices/:device_id/andromote/approve", AndromoteController, :approve)
    post("/devices/:device_id/andromote/update", AndromoteController, :update)
    get("/devices/:device_id/andromote/events", AndromoteController, :events)
    get("/devices/:device_id/andromote/connections", AndromoteController, :connections)
    post("/devices/:device_id/andromote/sessions", AndromoteController, :create_session)

    post(
      "/devices/:device_id/andromote/sessions/:id/token",
      AndromoteController,
      :session_token
    )

    delete("/devices/:device_id/andromote/sessions/:id", AndromoteController, :end_session)

    get("/devices/:device_id/events", DeviceController, :list_events)
    delete("/devices/:device_id/events", DeviceController, :delete_events)
    get("/devices/:device_id/cache", DeviceController, :get_cache)
    get("/devices/:device_id/telemetry", DeviceController, :get_telemetry)
    get("/devices/:device_id/timers", DeviceController, :get_timers)
    post("/devices/:device_id/timers", DeviceController, :set_timers)
    get("/devices/:device_id/schedule", DeviceController, :get_schedule)
    put("/devices/:device_id/schedule", DeviceController, :set_schedule)
    put("/devices/:device_id/os-update", OsUpdateController, :set_device_override)
    # Recovery windows (admins and device managers; at most 24 hours)
    put("/devices/:device_id/recovery", DeviceRecoveryController, :open)
    delete("/devices/:device_id/recovery", DeviceRecoveryController, :close)
    get("/devices/:device_id/updates", PlayerUpdatesController, :show)
    get("/devices/:device_id/displays", OsDisplaysController, :show)
    put("/devices/:device_id/displays", OsDisplaysController, :update)
    post("/devices/:device_id/displays/identify", OsDisplaysController, :identify)
    delete("/devices/:device_id/cache", DeviceController, :delete_cache)

    # Endpoint to get all channels of a device in the dashboard scope, with
    # the playlists they play
    get("/devices/:device_id/channels", DeviceController, :get_channels,
      assigns: %{with_playback: true}
    )

    # Endpoint to add a channel to a device in the dashboard scope
    post("/devices/:device_id/channels", DeviceController, :add_channel)

    # Endpoint to remove a channel from a device in the dashboard scope
    delete("/devices/:device_id/channels/:channel_id", DeviceController, :remove_channel)

    # Endpoint to get a playlist for device preview in the dashboard scope
    get("/devices/:device_id/playlists/:playlist_id", DeviceController, :get_playlist)

    # Effective automations of a device (same payload the device receives)
    get("/devices/:device_id/automations", DeviceController, :get_automations)

    # Notification routes
    get("/notifications", NotificationController, :index)
    get("/notifications/unread_count", NotificationController, :unread_count)
    patch("/notifications/:id/read", NotificationController, :mark_read)
    post("/notifications/mark_all_read", NotificationController, :mark_all_read)

    # User credential and email management routes (session-authenticated)
    get("/users/:id/credentials", UserController, :list_credentials)
    post("/users/:id/credentials/challenge", UserController, :create_credential_challenge)
    post("/users/:id/credentials", UserController, :add_credential)
    delete("/users/:id/credentials/:credential_id", UserController, :delete_credential)
    put("/users/:id/credentials/:credential_id", UserController, :update_credential)
    post("/users/:id/send-email-verification", UserController, :send_email_verification)
    post("/verify-email", UserController, :verify_email)
  end

  # Other scopes may use custom stacks.
  scope "/api", CastmillWeb do
    pipe_through([:api])

    resources "/networks", NetworkController, except: [:new, :edit] do
      pipe_through(:load_network)

      resources("/organizations", OrganizationController, except: [:new, :edit])
      resources("/users", UserController, except: [:new, :edit])
    end

    resources "/organizations", OrganizationController, except: [:new, :edit] do
      pipe_through(:load_organization)

      resources "/users", UserController, except: [:new, :edit] do
      end

      resources "/teams", UserController, except: [:new, :edit] do
      end

      post("/devices/", DeviceController, :create)

      resources "/:resources", ResourceController, except: [:new, :edit] do
      end

      resources "/medias/:media_id/files", FileController, except: [:new, :edit] do
      end

      get("/channels/:channel_id/entries", ResourceController, :list_channel_entries)
      post("/channels/:channel_id/entries", ResourceController, :add_channel_entry)
      patch("/channels/:channel_id/entries/:id", ResourceController, :update_channel_entry)
      delete("/channels/:channel_id/entries/:id", ResourceController, :delete_channel_entry)

      post("/playlists/:playlist_id/items", PlaylistController, :add_item)
      delete("/playlists/:playlist_id/items/:id", PlaylistController, :delete_item)

      # Get ancestor playlist IDs (for circular reference prevention in layout widgets)
      get("/playlists/:playlist_id/ancestors", PlaylistController, :get_ancestors)
    end

    resources("/users", UserController, except: [:new, :edit, :index])

    resources("/access_tokens", AccessTokenController, except: [:new, :edit])

    # Notification routes
    get("/notifications", NotificationController, :index)
    get("/notifications/unread_count", NotificationController, :unread_count)
    patch("/notifications/:id/read", NotificationController, :mark_as_read)
    post("/notifications/mark_all_read", NotificationController, :mark_all_read)

    # These routes are here to avoid some warnings, but not sure they are needed.
    get("/medias/:media_id/files/:id", FileController, :show)
    get("/playlists/:playlist_id/items/:id", PlaylistController, :show_item)
  end

  # The operator's privacy policy and terms (see LegalController).
  scope "/", CastmillWeb do
    get("/privacy", LegalController, :privacy)
    get("/terms", LegalController, :terms)
  end

  # Proxy routes for development medias
  scope "/", CastmillWeb do
    pipe_through(:browser)

    # Other routes
    get("/proxy", ProxyController, :index)
  end

  # Enable LiveDashboard and Swoosh mailbox preview in development
  if Application.compile_env(:castmill, :dev_routes) do
    # If you want to use the LiveDashboard in production, you should put
    # it behind authentication and allow only admins to access it.
    # If your application does not have an admins-only section yet,
    # you can use Plug.BasicAuth to set up some basic authentication
    # as long as you are also using SSL (which you should anyway).
    import Phoenix.LiveDashboard.Router

    scope "/dev" do
      pipe_through(:browser)

      live_dashboard("/dashboard", metrics: CastmillWeb.Telemetry)
      forward("/mailbox", Plug.Swoosh.MailboxPreview)
    end
  end

  defp authenticate_user(conn, opts) do
    # First, check if user was loaded by fetch_dashboard_user plug
    case conn.assigns[:current_user] do
      nil ->
        # If there's no user in assigns, try token authentication
        authenticate_with_token(conn, opts)

      user ->
        # If there is a user in assigns, use it
        assign_user(conn, user)
    end
  end

  defp authenticate_with_token(conn, _opts) do
    conn
    |> get_bearer_token()
    |> case do
      {:ok, token} ->
        Castmill.Accounts.get_user_by_access_token(token, Utils.RemoteIp.get(conn))
        |> case do
          {:ok, user} -> assign_user(conn, user)
          {:error, message} -> respond_with_error(conn, message)
        end

      {:error, message} ->
        respond_with_error(conn, message)
    end
  end

  defp authenticate_device(conn, _opts) do
    device_id = conn.params["device_id"]

    conn
    |> get_bearer_token()
    |> case do
      {:ok, token} ->
        Castmill.Devices.verify_device_token(device_id, token)
        |> case do
          {:ok, device} -> assign(conn, :current_actor, device)
          {:error, message} -> respond_with_error(conn, message)
        end

      {:error, message} ->
        respond_with_error(conn, message)
    end
  end

  defp get_bearer_token(conn) do
    auth_header = List.first(get_req_header(conn, "authorization"))
    auth_param = conn.params["auth"]

    raw =
      Enum.find([auth_header, auth_param], fn value ->
        is_binary(value) and String.trim(value) != ""
      end)

    case extract_bearer_token(raw) do
      token when is_binary(token) -> {:ok, token}
      nil when is_nil(raw) -> {:error, "No token provided"}
      nil -> {:error, "Invalid token format"}
    end
  end

  # Extracts the token from an `Authorization` header containing a `Bearer`
  # value (or the equivalent `auth` query param). Tolerant of the formatting so that
  # otherwise-valid tokens are not rejected: the scheme match is
  # case-insensitive and surrounding/duplicate whitespace is ignored.
  # Returns the token string, or nil when the value is not a bearer token.
  defp extract_bearer_token(nil), do: nil

  defp extract_bearer_token(value) when is_binary(value) do
    case String.split(value, " ", parts: 2, trim: true) do
      [scheme, token] ->
        trimmed = String.trim(token)

        if String.downcase(scheme) == "bearer" and trimmed != "" do
          trimmed
        else
          nil
        end

      _ ->
        nil
    end
  end

  defp assign_user(conn, user) do
    conn
    |> assign(:current_user, user)
  end

  defp respond_with_error(conn, message) do
    conn
    |> put_status(:unauthorized)
    |> Phoenix.Controller.json(%{error: message})
    |> halt()
  end

  defp load_network(conn, _params) do
    case Castmill.Networks.get_network(conn.params["network_id"]) do
      nil ->
        conn
        |> put_status(:not_found)
        |> Phoenix.Controller.json(%{message: "Network not found"})
        |> halt

      network ->
        conn
        |> assign(:network, network)
    end
  end

  defp fetch_oauth_user(conn, _opts) do
    user =
      Enum.find_value([:user_session_token, :user_token], fn key ->
        case get_session(conn, key) do
          token when is_binary(token) -> Castmill.Accounts.get_user_by_session_token(token)
          _ -> nil
        end
      end)

    case user do
      nil -> assign(conn, :current_user, nil)
      user -> verify_user_status(conn, user)
    end
  end

  defp load_organization(conn, _params) do
    case Castmill.Organizations.get_organization(conn.params["organization_id"]) do
      nil ->
        conn
        |> put_status(:not_found)
        |> Phoenix.Controller.json(%{message: "Organization not found"})
        |> halt

      network ->
        conn
        |> assign(:network, network)
    end
  end

  # Fetches the user from the dashboard API request via Bearer token.
  # The client sends `Authorization: Bearer <Phoenix.Token>` — the same
  # token returned by POST /sessions/ and used for WebSocket auth.
  # Cookies are NOT used for dashboard auth (they are blocked cross-origin
  # by Safari ITP and future browser privacy defaults).
  defp fetch_dashboard_user(conn, _opts) do
    with token when is_binary(token) <-
           extract_bearer_token(List.first(get_req_header(conn, "authorization"))),
         {:ok, user_id} <-
           Phoenix.Token.verify(
             CastmillWeb.Endpoint,
             CastmillWeb.Secrets.get_dashboard_user_token_salt(),
             token,
             max_age: 86_400
           ),
         %{} = user <- Castmill.Accounts.get_user(user_id) do
      verify_user_status(conn, user)
    else
      _ -> conn
    end
  end

  # Verifies user/org blocked status and assigns current_user or halts.
  defp verify_user_status(conn, user) do
    case CastmillWeb.SessionUtils.check_user_blocked_status(user) do
      {:ok, _user} ->
        assign(conn, :current_user, user)

      {:error, {:user_blocked, reason}} ->
        conn
        |> delete_session(:user)
        |> delete_session(:user_session_token)
        |> put_status(:forbidden)
        |> Phoenix.Controller.json(%{error: reason, code: "user_blocked"})
        |> halt()

      {:error, {:organization_blocked, reason}} ->
        conn
        |> delete_session(:user)
        |> delete_session(:user_session_token)
        |> put_status(:forbidden)
        |> Phoenix.Controller.json(%{error: reason, code: "organization_blocked"})
        |> halt()

      {:error, _} ->
        conn
    end
  end
end
