defmodule Castmill.LockingHelpersTest do
  @moduledoc """
  `Castmill.LockingHelpers` waits for the given sessions only: another
  session waiting for a lock does not satisfy it.
  """
  use ExUnit.Case, async: false

  import Castmill.LockingHelpers

  alias Castmill.Repo
  alias Ecto.Adapters.SQL.Sandbox

  setup do
    :ok = Sandbox.checkout(Repo, sandbox: false)
  end

  test "an unrelated waiting session does not count as the awaited one" do
    key = System.unique_integer([:positive])

    {:ok, holder} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    Postgrex.query!(holder, "SELECT pg_advisory_lock($1)", [key])

    unrelated =
      session_async(fn ->
        Repo.query!("SELECT pg_advisory_lock($1)", [key])
        Repo.query!("SELECT pg_advisory_unlock($1)", [key])
      end)

    idle = session_async(fn -> receive(do: (:done -> :ok)) end)

    await_waiting(unrelated)
    refute waiting?(idle)
    refute waiting?([unrelated, idle])
    assert_raise ExUnit.AssertionError, fn -> await_waiting(idle, 5) end

    send(idle.pid, :done)
    Postgrex.query!(holder, "SELECT pg_advisory_unlock($1)", [key])
    Task.await_many([unrelated, idle])
    GenServer.stop(holder)
  end
end
