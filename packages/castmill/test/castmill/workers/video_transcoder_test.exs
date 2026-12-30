defmodule Castmill.Workers.VideoTranscoderTest do
  use Castmill.DataCase, async: false

  alias Castmill.Repo
  alias Castmill.Resources.Media
  alias Castmill.Workers.VideoTranscoder
  alias Castmill.Workers.SystemCmdMock

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import ExUnit.CaptureLog
  import Mox

  # Tell ExUnit to verify mocks on exit
  setup :verify_on_exit!

  describe "ffmpeg_args/2" do
    test "makes every output from a single input" do
      args =
        VideoTranscoder.ffmpeg_args("input.mov", [{"preview.mp4", 640}, {"poster.mp4", 1920}])

      assert Enum.count(args, &(&1 == "-i")) == 1

      # ffmpeg applies the options before each output path to that output only.
      {["-y", "-i", "input.mov" | preview], ["preview.mp4" | poster]} =
        Enum.split_while(args, &(&1 != "preview.mp4"))

      assert List.last(poster) == "poster.mp4"

      for {options, max_dimension} <- [{preview, 640}, {poster, 1920}] do
        # Legacy-compatible H.264 within the level 4.0 frame size.
        assert option(options, "-c:v") == "libx264"
        assert option(options, "-profile:v") == "main"
        assert option(options, "-level:v") == "4.0"
        assert option(options, "-pix_fmt") == "yuv420p"

        scale =
          "min(1\\,min(min(#{max_dimension}/iw\\,#{max_dimension}/ih)\\,sqrt(2097152/(iw*ih))))"

        assert option(options, "-vf") ==
                 "scale=trunc(iw*#{scale}/16)*16:trunc(ih*#{scale}/16)*16"
      end
    end

    defp option(args, name), do: Enum.at(args, Enum.find_index(args, &(&1 == name)) + 1)
  end

  describe "notify_media_progress/2" do
    test "keeps the media transcoding even at 100% until its files are stored" do
      organization = organization_fixture(%{network_id: network_fixture().id})

      # An upload, which reserves storage until it is transcoded.
      {:ok, media} =
        Castmill.Resources.create_media(
          %{
            name: "video.mp4",
            mimetype: "video/mp4",
            organization_id: organization.id,
            status: :uploading
          },
          reserve_storage: 0
        )

      VideoTranscoder.notify_media_progress(media.id, 100.0)

      assert Repo.get!(Media, media.id).status == :transcoding
    end

    test "does not announce progress of a media that is no longer transcoding" do
      organization = organization_fixture(%{network_id: network_fixture().id})

      {:ok, media} =
        Castmill.Resources.create_media(
          %{
            name: "video.mp4",
            mimetype: "video/mp4",
            organization_id: organization.id,
            status: :uploading
          },
          reserve_storage: 0
        )

      assert Castmill.Resources.fail_media_transcode(media.id, organization.id, "lost") == :ok
      Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")

      assert VideoTranscoder.notify_media_progress(media.id, 50.0) == {:error, :not_transcoding}

      assert Castmill.Workers.Helpers.report_progress(media.id, 60.0) ==
               {:error, :not_transcoding}

      refute_received %{status: :transcoding}
      refute_received %{status_message: _}
      assert %{status: :failed, status_message: "lost"} = Repo.get!(Media, media.id)
    end
  end

  describe "extract_thumbnail/2" do
    setup do
      # Create a temporary directory for test outputs
      # Use unique integer to avoid collisions in concurrent test runs
      test_dir =
        Path.join(
          System.tmp_dir!(),
          "video_transcoder_test_#{System.unique_integer([:positive])}"
        )

      File.mkdir_p!(test_dir)

      on_exit(fn ->
        File.rm_rf(test_dir)
      end)

      %{test_dir: test_dir}
    end

    test "successfully extracts thumbnail at 5 seconds for normal video", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "input_5s.mp4")
      output_path = Path.join(test_dir, "thumbnail_5s.jpg")

      # Mock FFmpeg to succeed on first attempt (5 seconds)
      expect(SystemCmdMock, :cmd, fn "ffmpeg", args, _opts ->
        # Verify it's trying timestamp 5 first
        assert "-ss" in args
        timestamp_index = Enum.find_index(args, &(&1 == "-ss"))
        assert Enum.at(args, timestamp_index + 1) == "5"

        # Create the output file to simulate successful extraction
        File.write!(output_path, "fake thumbnail data")
        {"", 0}
      end)

      result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)

      assert result == :ok
      assert File.exists?(output_path)
      assert {:ok, %{size: size}} = File.stat(output_path)
      assert size > 0
    end

    test "falls back to 1 second when 5 seconds fails for short video", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "input_short.mp4")
      output_path = Path.join(test_dir, "thumbnail_short.jpg")

      # Mock FFmpeg to fail at 5s, succeed at 1s
      expect(SystemCmdMock, :cmd, 2, fn "ffmpeg", args, _opts ->
        timestamp_index = Enum.find_index(args, &(&1 == "-ss"))
        timestamp = Enum.at(args, timestamp_index + 1)

        case timestamp do
          "5" ->
            # Fail at 5 seconds
            {"Error: Invalid timestamp", 1}

          "1" ->
            # Succeed at 1 second
            File.write!(output_path, "fake thumbnail data")
            {"", 0}
        end
      end)

      log =
        capture_log(fn ->
          result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)
          assert result == :ok
        end)

      # Should see a warning about the 5-second attempt failing
      assert log =~ "FFmpeg thumbnail extraction at 5s failed"
      assert File.exists?(output_path)
    end

    test "falls back to 0 seconds for very short videos", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "input_very_short.mp4")
      output_path = Path.join(test_dir, "thumbnail_very_short.jpg")

      # Mock FFmpeg to fail at 5s and 1s, succeed at 0s
      expect(SystemCmdMock, :cmd, 3, fn "ffmpeg", args, _opts ->
        timestamp_index = Enum.find_index(args, &(&1 == "-ss"))
        timestamp = Enum.at(args, timestamp_index + 1)

        case timestamp do
          "5" ->
            {"Error: Invalid timestamp", 1}

          "1" ->
            {"Error: Invalid timestamp", 1}

          "0" ->
            File.write!(output_path, "fake thumbnail data")
            {"", 0}
        end
      end)

      log =
        capture_log(fn ->
          result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)
          assert result == :ok
        end)

      # Should see warnings about failed attempts
      assert log =~ "FFmpeg thumbnail extraction at 5s failed"
      assert log =~ "FFmpeg thumbnail extraction at 1s failed"
      assert File.exists?(output_path)
    end

    test "returns error when all timestamps fail", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "nonexistent.mp4")
      output_path = Path.join(test_dir, "thumbnail_error.jpg")

      # Mock FFmpeg to fail for all timestamps
      expect(SystemCmdMock, :cmd, 3, fn "ffmpeg", _args, _opts ->
        {"Error: File not found", 1}
      end)

      log =
        capture_log(fn ->
          result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)
          assert result == {:error, :ffmpeg_failed}
        end)

      # Should see warnings for all attempts
      assert log =~ "FFmpeg thumbnail extraction at 5s failed"
      assert log =~ "FFmpeg thumbnail extraction at 1s failed"
      assert log =~ "FFmpeg thumbnail extraction at 0s failed"

      # Output file should not exist
      refute File.exists?(output_path)
    end

    test "returns error when ffmpeg succeeds but file is not created", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "input.mp4")
      output_path = Path.join(test_dir, "nonexistent_dir/subdir/thumbnail.jpg")

      # Mock FFmpeg to return success but don't create the file
      expect(SystemCmdMock, :cmd, 3, fn "ffmpeg", _args, _opts ->
        # Return success code but don't create file
        {"", 0}
      end)

      _log =
        capture_log(fn ->
          result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)
          # This should fail because file check will fail for all timestamps
          assert result == {:error, :ffmpeg_failed}
        end)

      refute File.exists?(output_path)
    end

    test "tries all timestamps in order: 5, 1, 0", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "input_ordering.mp4")
      output_path = Path.join(test_dir, "thumbnail_ordering.jpg")

      # Mock FFmpeg to track the order of timestamps tried
      expect(SystemCmdMock, :cmd, 2, fn "ffmpeg", args, _opts ->
        timestamp_index = Enum.find_index(args, &(&1 == "-ss"))
        timestamp = Enum.at(args, timestamp_index + 1)

        # Send timestamp to test process
        send(self(), {:timestamp_tried, timestamp})

        case timestamp do
          "5" ->
            # Fail at 5 seconds
            {"Error: Invalid timestamp", 1}

          "1" ->
            # Succeed at 1 second
            File.write!(output_path, "fake thumbnail data")
            {"", 0}
        end
      end)

      _log =
        capture_log(fn ->
          result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)
          assert result == :ok
        end)

      # Collect timestamps tried from messages
      timestamps_tried =
        receive_all_messages([])
        |> Enum.filter(fn
          {:timestamp_tried, _} -> true
          _ -> false
        end)
        |> Enum.map(fn {:timestamp_tried, ts} -> ts end)

      # Verify timestamps were tried in order: 5 then 1
      assert timestamps_tried == ["5", "1"]
      assert File.exists?(output_path)
    end

    # Helper to receive all pending messages from the process mailbox.
    # Used in tests to collect messages sent during mock execution for verification.
    # Recursively receives messages until the mailbox is empty (0ms timeout).
    defp receive_all_messages(acc) do
      receive do
        msg -> receive_all_messages([msg | acc])
      after
        0 -> Enum.reverse(acc)
      end
    end

    test "handles special characters in file paths", %{test_dir: test_dir} do
      input_file = Path.join(test_dir, "input with spaces.mp4")
      output_path = Path.join(test_dir, "thumbnail with spaces.jpg")

      # Mock FFmpeg to succeed
      expect(SystemCmdMock, :cmd, fn "ffmpeg", args, _opts ->
        # Verify the paths with spaces are passed correctly
        assert input_file in args
        assert output_path in args

        File.write!(output_path, "fake thumbnail data")
        {"", 0}
      end)

      result = VideoTranscoder.extract_thumbnail(input_file, output_path, SystemCmdMock)

      assert result == :ok
      assert File.exists?(output_path)
    end
  end

  describe "process/1 failure handling" do
    setup do
      Application.put_env(:castmill, :system_cmd, SystemCmdMock)

      on_exit(fn ->
        Application.delete_env(:castmill, :system_cmd)
      end)

      network = network_fixture()
      organization = organization_fixture(%{network_id: network.id})

      # An upload, which reserves storage until it is transcoded.
      {:ok, media} =
        Castmill.Resources.create_media(
          %{
            name: "broken-video.mp4",
            mimetype: "video/mp4",
            organization_id: organization.id,
            status: :uploading
          },
          reserve_storage: 0
        )

      Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")

      %{media: media}
    end

    test "marks media as failed and broadcasts when ffprobe returns an error", %{media: media} do
      expect(SystemCmdMock, :cmd, fn "ffprobe", _args, _opts ->
        {"invalid data", 1}
      end)

      job =
        BullMQ.Job.new("video_transcoder", "video_transcode", %{
          "media" => %{
            "id" => media.id,
            "organization_id" => media.organization_id,
            "name" => media.name,
            "mimetype" => media.mimetype,
            "status" => media.status
          },
          "filepath" => "/tmp/nonexistent-input.mp4"
        })

      assert {:error, "Could not determine video duration"} = VideoTranscoder.process(job)

      failed_media = Repo.get!(Media, media.id)
      assert failed_media.status == :failed
      assert failed_media.status_message == "Could not determine video duration"

      assert_received %{
        status: :failed,
        status_message: "Could not determine video duration"
      }
    end

    test "stores the probed video duration in media meta", %{media: media} do
      stub(SystemCmdMock, :cmd, fn
        "ffprobe", _args, _opts -> {"12.3456\n", 0}
        _command, _args, _opts -> {"thumbnail failed", 1}
      end)

      job =
        BullMQ.Job.new("video_transcoder", "video_transcode", %{
          "media" => %{
            "id" => media.id,
            "organization_id" => media.organization_id,
            "name" => media.name,
            "mimetype" => media.mimetype,
            "status" => media.status
          },
          "filepath" => "/tmp/nonexistent-input.mp4"
        })

      assert {:error, _reason} = VideoTranscoder.process(job)

      assert Repo.get!(Media, media.id).meta["duration"] == 12_346
    end

    test "keeps a locally staged input for a retry and deletes it once the job fails for good",
         %{media: media} do
      stub(SystemCmdMock, :cmd, fn "ffprobe", _args, _opts -> {"invalid data", 1} end)

      path = Path.join(System.tmp_dir!(), "staged_#{media.id}.mp4")
      File.write!(path, "video")
      on_exit(fn -> File.rm(path) end)
      media |> Ecto.Changeset.change(upload_uri: "file://" <> path) |> Repo.update!()

      job = fn attempts_made ->
        "video_transcoder"
        |> BullMQ.Job.new(
          "video_transcode",
          %{
            "media" => %{"id" => media.id, "organization_id" => media.organization_id},
            "filepath" => "file://" <> path
          },
          attempts: 2
        )
        |> Map.put(:attempts_made, attempts_made)
      end

      assert {:error, _} = VideoTranscoder.process(job.(0))
      assert File.exists?(path)
      assert Repo.get!(Media, media.id).status == :transcoding

      assert {:error, _} = VideoTranscoder.process(job.(1))
      refute File.exists?(path)
      assert Repo.get!(Media, media.id).status == :failed
    end

    test "deletes the staged input of an upload queued without a recorded one",
         %{media: media} do
      stub(SystemCmdMock, :cmd, fn "ffprobe", _args, _opts -> {"invalid data", 1} end)

      # Queued before media recorded their staged input (`upload_uri`).
      assert Repo.get!(Media, media.id).upload_uri == nil
      path = Path.join(System.tmp_dir!(), "legacy_staged_#{media.id}.mp4")
      File.write!(path, "video")
      on_exit(fn -> File.rm(path) end)

      job =
        BullMQ.Job.new("video_transcoder", "video_transcode", %{
          "media" => %{"id" => media.id, "organization_id" => media.organization_id},
          "filepath" => "file://" <> path
        })

      assert {:error, _} = VideoTranscoder.process(job)
      assert Repo.get!(Media, media.id).status == :failed
      refute File.exists?(path)
    end

    test "deletes the unrecorded staged input of a job whose media was deleted",
         %{media: media} do
      # Queued before media recorded their staged input (`upload_uri`).
      path = Path.join(System.tmp_dir!(), "deleted_staged_#{media.id}.mp4")
      File.write!(path, "video")
      on_exit(fn -> File.rm(path) end)
      assert {:ok, _} = Castmill.Resources.delete_media(media)

      job =
        BullMQ.Job.new("video_transcoder", "video_transcode", %{
          "media" => %{"id" => media.id, "organization_id" => media.organization_id},
          "filepath" => "file://" <> path
        })

      capture_log(fn -> assert {:ok, %{"skipped" => _}} = VideoTranscoder.process(job) end)
      refute File.exists?(path)
    end

    test "marks media as failed when ffprobe command crashes", %{media: media} do
      expect(SystemCmdMock, :cmd, fn "ffprobe", _args, _opts ->
        raise RuntimeError, "ffprobe executable is not available"
      end)

      job =
        BullMQ.Job.new("video_transcoder", "video_transcode", %{
          "media" => %{
            "id" => media.id,
            "organization_id" => media.organization_id,
            "name" => media.name,
            "mimetype" => media.mimetype,
            "status" => media.status
          },
          "filepath" => "/tmp/nonexistent-input.mp4"
        })

      assert {:error, "ffprobe executable is not available"} = VideoTranscoder.process(job)

      failed_media = Repo.get!(Media, media.id)
      assert failed_media.status == :failed
      assert failed_media.status_message == "ffprobe executable is not available"

      assert_received %{
        status: :failed,
        status_message: "ffprobe executable is not available"
      }
    end
  end
end
