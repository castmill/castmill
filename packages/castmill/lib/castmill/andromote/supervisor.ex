defmodule Castmill.Andromote.Supervisor do
  @moduledoc """
  Andromote processes: the relay registry and supervisor, the cross-node
  notification listener, the session reaper and (optionally) the bridge.
  """
  use Supervisor

  def start_link(opts \\ []), do: Supervisor.start_link(__MODULE__, opts, name: __MODULE__)

  @impl true
  def init(_opts) do
    config = Application.get_env(:castmill, Castmill.Andromote, [])
    bridge = Castmill.Andromote.Bridge.config()

    children =
      [
        {Registry, keys: :unique, name: Castmill.Andromote.Registry},
        {DynamicSupervisor, name: Castmill.Andromote.RelaySupervisor, strategy: :one_for_one}
      ] ++
        if(Keyword.get(config, :listener, true), do: [Castmill.Andromote.Notifier], else: []) ++
        if(Keyword.get(config, :reaper, true), do: [Castmill.Andromote.Reaper], else: []) ++
        if(is_integer(bridge[:port]),
          do: [{Castmill.Andromote.Bridge.Listener, port: bridge[:port]}],
          else: []
        )

    Supervisor.init(children, strategy: :rest_for_one)
  end
end
