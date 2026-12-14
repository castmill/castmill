defmodule Castmill.LockingHelpers do
  @moduledoc """
  Helpers for tests racing database sessions outside the SQL sandbox.

  Those sessions see every session of the database, including other tests' and
  other test runs' (sharing the database), so a test waits for its own
  sessions' locks (by backend pid), never for "some session waiting".
  """
  import ExUnit.Assertions
  import ExUnit.Callbacks, only: [on_exit: 1]

  alias Castmill.Repo
  alias Ecto.Adapters.SQL.Sandbox

  @attempts 250
  @interval 20

  @doc """
  Runs `fun` in a task with its own session outside the sandbox (its result is
  `Task.await/2`'s). Pass the task to `await_waiting/1`.

  The task is not linked to the test: a test failing first lets it finish (on
  exit, before the test's own `on_exit` cleanups run) instead of killing it
  between a commit and the work that follows it (such as running the storage
  cleanups it recorded), which would leak committed rows into other tests.
  """
  def session_async(fun) do
    caller = self()

    task =
      Task.async(fn ->
        :ok = Sandbox.checkout(Repo, sandbox: false)
        send(caller, {__MODULE__, self(), backend_pid()})
        fun.()
      end)

    Process.unlink(task.pid)
    on_exit(fn -> await_exit(task.pid) end)
    task
  end

  @doc "The backend pid of the calling process's session, or of a Postgrex connection."
  def backend_pid(conn \\ Repo) do
    query = "SELECT pg_backend_pid()"

    %{rows: [[pid]]} =
      if conn == Repo, do: Repo.query!(query), else: Postgrex.query!(conn, query, [])

    pid
  end

  @doc """
  Waits until each of `sessions` (tasks from `session_async/1`, or backend
  pids) waits for a lock.
  """
  def await_waiting(sessions, attempts \\ @attempts) do
    cond do
      waiting?(sessions) ->
        :ok

      attempts == 0 ->
        flunk("Expected #{length(List.wrap(sessions))} sessions waiting for a lock")

      true ->
        Process.sleep(@interval)
        await_waiting(sessions, attempts - 1)
    end
  end

  @doc "Whether each of `sessions` (as in `await_waiting/1`) waits for a lock."
  def waiting?(sessions) do
    pids = sessions |> List.wrap() |> Enum.map(&session_pid/1)

    %{rows: [[waiting]]} =
      Repo.query!(
        "SELECT count(DISTINCT pid) FROM pg_locks WHERE NOT granted AND pid = ANY($1)",
        [pids]
      )

    waiting == length(pids)
  end

  @doc """
  Whether `session` (as in `await_waiting/1`) holds the advisory lock taken
  with `pg_advisory_xact_lock(hashtext(name))`.
  """
  def holds_advisory_lock?(session, name) do
    %{rows: [[held]]} =
      Repo.query!(
        """
        SELECT count(*) > 0 FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND pid = $1 AND objsubid = 1
          AND classid = ((hashtext($2)::bigint >> 32) & 4294967295)::oid
          AND objid = (hashtext($2)::bigint & 4294967295)::oid
        """,
        [session_pid(session), name]
      )

    held
  end

  defp session_pid(pid) when is_integer(pid), do: pid

  defp session_pid(%Task{pid: task}) do
    key = {__MODULE__, task}

    with nil <- Process.get(key) do
      receive do
        {__MODULE__, ^task, pid} ->
          Process.put(key, pid)
          pid
      after
        @attempts * @interval -> flunk("The session task did not start")
      end
    end
  end

  # Gives a task the test left running time to finish, then kills it (rolling
  # back an open transaction). Sessions it waits for are released only when
  # their holders exit: Postgrex holders linked to the test exit with it, but
  # session tasks blocked in `receive` (held open for the test) never do, so a
  # failed test kills each task behind such a holder, then the holder, after
  # 10s each.
  defp await_exit(pid) do
    ref = Process.monitor(pid)

    receive do
      {:DOWN, ^ref, _, _, _} -> :ok
    after
      10_000 -> Process.exit(pid, :kill)
    end
  end
end
