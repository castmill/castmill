defmodule Castmill.Workers.BullMQCallbacksTest do
  use ExUnit.Case, async: true

  import ExUnit.CaptureLog

  alias Castmill.Workers.BullMQCallbacks

  defp job(attempts_made, attempts \\ 4) do
    %{
      BullMQ.Job.new("feed_media", "download", %{}, attempts: attempts)
      | id: "7",
        attempts_made: attempts_made
    }
  end

  test "on_failed has the arity BullMQ validates and applies" do
    assert is_function(BullMQCallbacks.on_failed(:feed_media), 2)

    log =
      capture_log(fn ->
        apply(BullMQCallbacks.on_failed(:email), [job(3), {:error, :smtp}])
      end)

    assert log =~ "[error]"
    assert log =~ "failed queue=email job=download id=7 attempts=4: {:error, :smtp}"

    log = capture_log(fn -> apply(BullMQCallbacks.on_failed(:email), [%{}, "boom"]) end)
    assert log =~ "job=? id=? attempts=?: boom"
  end

  test "on_failed hands the failed job to its handler and logs handler errors" do
    on_failed =
      BullMQCallbacks.on_failed(:email, fn job, reason -> send(self(), {job.id, reason}) end)

    capture_log(fn -> on_failed.(job(3), "stalled") end)
    assert_received {"7", "stalled"}

    log =
      capture_log(fn ->
        BullMQCallbacks.on_failed(:email, fn _job, _reason -> raise "db down" end).(job(3), "x")
      end)

    assert log =~ "on_failed handler failed queue=email id=7: db down"
  end

  test "the processor passes results through and logs retried attempts" do
    processor = BullMQCallbacks.processor(:feed_media, fn job -> job.data[:result] end)

    log =
      capture_log(fn ->
        assert processor.(%{job(0) | data: %{result: {:error, :timeout}}}) == {:error, :timeout}
      end)

    assert log =~ "[warning]"
    assert log =~ "retrying queue=feed_media job=download id=7 attempt=1: :timeout"

    # The last attempt is reported by on_failed instead. capture_log also
    # catches other async tests' logs, so look only for this worker's lines.
    log =
      capture_log(fn ->
        assert processor.(%{job(3) | data: %{result: {:error, :timeout}}}) ==
                 {:error, :timeout}
      end)

    refute log =~ "queue=feed_media"

    log = capture_log(fn -> assert processor.(%{job(0) | data: %{result: :ok}}) == :ok end)
    refute log =~ "queue=feed_media"
  end

  test "the processor logs and re-raises exceptions" do
    processor = BullMQCallbacks.processor(:email, fn _job -> raise "smtp down" end)

    log =
      capture_log(fn ->
        assert_raise RuntimeError, "smtp down", fn -> processor.(job(1)) end
      end)

    assert log =~ "attempt=2: smtp down"
    # Only this worker's lines: capture_log also catches other async tests' logs.
    refute capture_log(fn -> catch_error(processor.(%{})) end) =~ "queue=email"
  end
end
