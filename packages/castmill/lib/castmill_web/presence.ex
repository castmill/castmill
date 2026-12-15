defmodule CastmillWeb.Presence do
  @moduledoc """
  Who has a dashboard view open, per channel topic (Phoenix.Presence, so it
  works across nodes). Used by `CastmillWeb.WidgetDesignerChannel` for the
  designer's open sessions and their view state.
  """
  use Phoenix.Presence, otp_app: :castmill, pubsub_server: Castmill.PubSub
end
