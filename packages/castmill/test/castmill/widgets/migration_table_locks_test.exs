defmodule Castmill.Widgets.MigrationTableLocksTest do
  # Not async: the migrations change shared tables and a second session waits
  # on their locks.
  use Castmill.DataCase, async: false

  alias Castmill.Repo
  alias Castmill.Repo.Migrations.{IndexWidgetAssetDirReferences, UnboundWidgetAssetKeys}

  for {module, file} <- [
        {IndexWidgetAssetDirReferences, "20261213160000_index_widget_asset_dir_references.exs"},
        {UnboundWidgetAssetKeys, "20261214150000_unbound_widget_asset_keys.exs"}
      ] do
    unless Code.ensure_loaded?(module) do
      Code.require_file("../../../priv/repo/migrations/#{file}", __DIR__)
    end
  end

  # A transaction holding the first table and then taking the others, as the
  # app does in different orders: a publish (widget, draft, then packages),
  # an install (checks deferred assets, then locks the widget) and an asset
  # release (deferred assets, then packages and drafts). A migration holding
  # any of the others while waiting for the first would deadlock with it.
  @publish ~w(widgets widget_drafts widget_packages)
  @install ~w(widget_deferred_assets widgets)
  @release ~w(widget_deferred_assets widget_packages widget_drafts)
  @dir_lookup ~w(widget_asset_dir_refs widgets widget_drafts)

  describe "lock_tables_sql/3" do
    test "names each table once in the given mode, without waiting" do
      sql = Repo.lock_tables_sql([:widgets, "widget_drafts", "widgets"], "SHARE")
      assert sql =~ ~s(LOCK TABLE "widgets", "widget_drafts" IN SHARE MODE NOWAIT)
    end

    test "raises once the tables stay taken past the timeout" do
      conn = start_session!()
      Postgrex.query!(conn, "BEGIN", [])
      Postgrex.query!(conn, "LOCK TABLE widgets IN ROW EXCLUSIVE MODE", [])

      assert_raise Postgrex.Error, ~r/lock_not_available/, fn ->
        Repo.query!(Repo.lock_tables_sql(["widget_drafts", "widgets"], "SHARE", "200 ms"))
      end

      GenServer.stop(conn)
    end
  end

  describe "IndexWidgetAssetDirReferences" do
    for {name, order} <- [publish: @publish, dir_lookup: @dir_lookup] do
      test "waits for a #{name} instead of deadlocking" do
        assert_no_deadlock(unquote(order), fn ->
          run(IndexWidgetAssetDirReferences, 20_261_213_160_000, :down)
          run(IndexWidgetAssetDirReferences, 20_261_213_160_000, :up)
        end)
      end
    end
  end

  describe "UnboundWidgetAssetKeys" do
    for {name, order} <- [publish: @publish, install: @install, release: @release] do
      test "waits for a #{name} instead of deadlocking" do
        assert_no_deadlock(unquote(order), fn ->
          run(UnboundWidgetAssetKeys, 20_261_214_150_000, :down)
          run(UnboundWidgetAssetKeys, 20_261_214_150_000, :up)
        end)
      end
    end
  end

  defp run(module, version, direction) do
    Ecto.Migration.Runner.run(
      Repo,
      Repo.config(),
      version,
      module,
      :forward,
      direction,
      direction,
      log: false
    )
  end

  defp start_session! do
    {:ok, conn} =
      Repo.config()
      |> Keyword.take([:hostname, :port, :username, :password, :database])
      |> Postgrex.start_link()

    conn
  end

  defp assert_no_deadlock([first | rest], migrate) do
    conn = start_session!()
    Postgrex.query!(conn, "BEGIN", [])
    Postgrex.query!(conn, "SET LOCAL lock_timeout = '10s'", [])
    Postgrex.query!(conn, ~s(LOCK TABLE "#{first}" IN ROW EXCLUSIVE MODE), [])

    # The migration runs on the test's (shared) sandbox session.
    migration_pid = Castmill.LockingHelpers.backend_pid()
    migration = Task.async(migrate)
    wait_for_lock_attempt(conn, migration_pid, 100)

    # Granted only if the migration holds none of these while it waits for
    # `first`; otherwise Postgres aborts one of the two as a deadlock.
    for table <- rest,
        do: Postgrex.query!(conn, ~s(LOCK TABLE "#{table}" IN ROW EXCLUSIVE MODE), [])

    Postgrex.query!(conn, "COMMIT", [])

    Task.await(migration, 30_000)
    GenServer.stop(conn)
  end

  defp wait_for_lock_attempt(_conn, _pid, 0), do: flunk("the migration never tried to lock")

  # Waits until the migration's own session has failed to take its tables
  # (`lock_tables_sql/3` tries NOWAIT, then sleeps before retrying).
  defp wait_for_lock_attempt(conn, pid, attempts) do
    # The activity a transaction reads is otherwise its first snapshot.
    Postgrex.query!(conn, "SELECT pg_stat_clear_snapshot()", [])

    %{rows: [[retrying]]} =
      Postgrex.query!(
        conn,
        """
        SELECT count(*) > 0 FROM pg_stat_activity
        WHERE pid = $1 AND state = 'active' AND wait_event = 'PgSleep'
        """,
        [pid]
      )

    if not retrying do
      Process.sleep(50)
      wait_for_lock_attempt(conn, pid, attempts - 1)
    end
  end
end
