defmodule Castmill.Workers.ImageTranscoderTest do
  use Castmill.DataCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import ExUnit.CaptureLog

  alias Castmill.{Quotas, Resources}
  alias Castmill.Resources.Media
  alias Castmill.Workers.{Helpers, ImageTranscoder, MultipartS3Fake}

  @reserved 5 * 1024 * 1024

  setup do
    organization = organization_fixture(%{network_id: network_fixture().id})

    {:ok, media} =
      Resources.create_media(
        %{
          name: "image.png",
          mimetype: "image/png",
          organization_id: organization.id,
          status: :uploading
        },
        reserve_storage: @reserved
      )

    on_exit(fn ->
      File.rm_rf(Path.join([Helpers.static_dir(), "medias", organization.id]))
    end)

    %{organization: organization, media: media}
  end

  defp job(media, filepath, opts \\ []) do
    BullMQ.Job.new(
      "image_transcoder",
      "image_transcode",
      %{
        "media" => %{"id" => media.id, "organization_id" => media.organization_id},
        "filepath" => filepath,
        "mime_type" => "image/png"
      },
      opts
    )
  end

  test "stores the files and sets the media ready, replacing its reservation", %{
    organization: organization,
    media: media
  } do
    path = Path.join(System.tmp_dir!(), "image_transcoder_#{media.id}.png")
    Image.new!(64, 64, color: :red) |> Image.write!(path)
    on_exit(fn -> File.rm(path) end)

    assert {:ok, %{"status" => "ready", "size" => size}} =
             ImageTranscoder.process(job(media, "file://" <> path))

    assert Repo.get!(Media, media.id).status == :ready
    assert length(Castmill.Files.get_media_files(media.id)) == 3
    assert Quotas.get_quota_used_for_organization(organization.id, :storage) == size
  end

  describe "S3 output" do
    setup do
      MultipartS3Fake.install()
      :ok
    end

    for {extension, content_type, signature} <- [
          {"png", "image/png", <<137, 80, 78, 71, 13, 10, 26, 10>>},
          {"jpg", "image/jpeg", <<255, 216, 255>>}
        ] do
      test "uploads #{extension} bytes with the matching content type", %{
        media: media
      } do
        extension = unquote(extension)
        content_type = unquote(content_type)
        signature = unquote(signature)
        signature_size = byte_size(signature)
        path = Path.join(System.tmp_dir!(), "s3_image_#{media.id}.#{extension}")
        on_exit(fn -> File.rm(path) end)
        Image.new!(64, 64, color: :red) |> Image.write!(path)

        job = job(media, "file://" <> path)
        job = %{job | data: Map.put(job.data, "mime_type", content_type)}

        assert {:ok, %{"status" => "ready"}} = ImageTranscoder.process(job)

        for context <- ["thumbnail", "preview", "poster"] do
          key = "#{media.organization_id}/#{media.id}/#{context}.#{extension}"
          assert_received {:s3_upload_started, ^key, ^content_type}

          assert_received {:s3_upload_part, ^key,
                           <<^signature::binary-size(^signature_size), _::binary>>}
        end
      end
    end
  end

  test "a failed job marks the media failed and releases its reservation", %{
    organization: organization,
    media: media
  } do
    Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")
    missing = "file://" <> Path.join(System.tmp_dir!(), "missing_#{media.id}.png")

    capture_log(fn -> assert {:error, _reason} = ImageTranscoder.process(job(media, missing)) end)

    assert %Media{status: :failed, status_message: message} = Repo.get!(Media, media.id)
    assert is_binary(message)
    assert_received %{status: :failed}
    assert Quotas.get_quota_used_for_organization(organization.id, :storage) == 0
  end

  test "an attempt BullMQ will retry keeps the media transcoding and reserving", %{
    organization: organization,
    media: media
  } do
    missing = "file://" <> Path.join(System.tmp_dir!(), "missing_#{media.id}.png")

    capture_log(fn ->
      assert {:error, _reason} = ImageTranscoder.process(job(media, missing, attempts: 3))
    end)

    assert Repo.get!(Media, media.id).status == :transcoding
    assert Quotas.get_quota_used_for_organization(organization.id, :storage) == @reserved
  end

  test "outputs of an attempt that fails midway are kept for a retry, then deleted", %{
    organization: organization,
    media: media
  } do
    path = Path.join(System.tmp_dir!(), "image_transcoder_#{media.id}.png")
    Image.new!(64, 64, color: :red) |> Image.write!(path)
    on_exit(fn -> File.rm(path) end)
    dir = Path.join([Helpers.static_dir(), "medias", organization.id, "#{media.id}"])
    thumbnail = Path.join(dir, "thumbnail.png")
    # The preview can't be written: the attempt fails after storing the thumbnail.
    File.mkdir_p!(Path.join(dir, "preview.png"))

    capture_log(fn ->
      assert {:error, _} = ImageTranscoder.process(job(media, "file://" <> path, attempts: 3))
    end)

    Castmill.StorageCleanups.run()
    assert File.exists?(thumbnail)

    capture_log(fn ->
      assert {:error, _} = ImageTranscoder.process(job(media, "file://" <> path))
    end)

    assert Repo.get!(Media, media.id).status == :failed
    Castmill.StorageCleanups.run()
    refute File.exists?(thumbnail)
  end

  test "an output is tracked before it is written, so a failed write leaves none behind", %{
    organization: organization,
    media: media
  } do
    path = Path.join(System.tmp_dir!(), "image_transcoder_#{media.id}.png")
    Image.new!(64, 64, color: :red) |> Image.write!(path)
    on_exit(fn -> File.rm(path) end)
    dir = Path.join([Helpers.static_dir(), "medias", organization.id, "#{media.id}"])
    # Writing the preview fails, as a stored S3 upload whose size can't be
    # read back would.
    File.mkdir_p!(Path.join(dir, "preview.png"))

    capture_log(fn ->
      assert {:error, _} = ImageTranscoder.process(job(media, "file://" <> path, attempts: 3))
    end)

    tracked =
      for %{kind: "file", data: %{"media_id" => id, "uri" => uri}} <-
            Repo.all(Castmill.StorageCleanups.StorageCleanup),
          id == media.id,
          do: uri

    assert tracked |> Enum.uniq() |> Enum.sort() ==
             Enum.sort(
               for name <- ["thumbnail.png", "preview.png"],
                   do: Helpers.output_uri(organization.id, media.id, name)
             )
  end

  test "an output stays tracked when a cleanup runs while it is being written", %{
    organization: organization,
    media: media
  } do
    # The media stopped transcoding (here: failed), so its outputs are deleted.
    Repo.update_all(from(m in Media, where: m.id == ^media.id), set: [status: :failed])
    dir = Path.join([Helpers.static_dir(), "medias", organization.id, "#{media.id}"])
    file = Path.join(dir, "late.png")

    {uri, 3} =
      Helpers.store_output(media.id, organization.id, "late.png", fn ->
        # A cleanup runs before the object exists, finds nothing to delete,
        # and drops the row recorded before the write.
        Castmill.StorageCleanups.run()
        File.mkdir_p!(dir)
        File.write!(file, "png")
        3
      end)

    assert uri == Helpers.output_uri(organization.id, media.id, "late.png")
    Castmill.StorageCleanups.run()
    refute File.exists?(file)
  end

  test "a job for a media that is no longer transcoding leaves it alone", %{
    organization: organization,
    media: media
  } do
    path = Path.join(System.tmp_dir!(), "image_transcoder_#{media.id}.png")
    Image.new!(64, 64, color: :red) |> Image.write!(path)
    on_exit(fn -> File.rm(path) end)

    # Failed (for example by JobRecovery) while its job was still queued.
    :ok = Resources.fail_media_transcode(media.id, organization.id, "lost")

    capture_log(fn ->
      assert {:ok, %{"skipped" => _}} = ImageTranscoder.process(job(media, "file://" <> path))
    end)

    assert %Media{status: :failed, status_message: "lost"} = Repo.get!(Media, media.id)
    assert Castmill.Files.get_media_files(media.id) == []
    assert Quotas.get_quota_used_for_organization(organization.id, :storage) == 0
  end

  test "a job BullMQ fails for good without returning fails its media", %{
    organization: organization,
    media: media
  } do
    Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")
    :ok = Helpers.start_transcode(media.id)

    # BullMQ applies on_failed, e.g. for a job that stalled too often.
    ImageTranscoder.on_failed(
      job(media, "file:///stalled.png"),
      "job stalled more than allowable limit"
    )

    assert %Media{status: :failed, status_message: "job stalled more than allowable limit"} =
             Repo.get!(Media, media.id)

    assert_received %{status: :failed}
    assert Quotas.get_quota_used_for_organization(organization.id, :storage) == 0

    # A failure reported again (by process/1 and on_failed) changes nothing.
    ImageTranscoder.on_failed(job(media, "file:///stalled.png"), %RuntimeError{message: "again"})
    assert Repo.get!(Media, media.id).status_message == "job stalled more than allowable limit"
    refute_received %{status: :failed}
  end

  describe "the input staged by the upload" do
    setup %{media: media} do
      path = Path.join(System.tmp_dir!(), "staged_#{media.id}.png")
      Image.new!(64, 64, color: :red) |> Image.write!(path)
      on_exit(fn -> File.rm(path) end)

      media = media |> Ecto.Changeset.change(upload_uri: "file://" <> path) |> Repo.update!()
      %{media: media, path: path}
    end

    test "is deleted once the media is ready", %{media: media, path: path} do
      assert {:ok, %{"status" => "ready"}} =
               ImageTranscoder.process(job(media, "file://" <> path))

      refute File.exists?(path)
    end

    test "is kept for a retry and deleted once the job fails for good", %{
      media: media,
      path: path
    } do
      File.write!(path, "not an image")
      job = &Map.put(job(media, "file://" <> path, attempts: 2), :attempts_made, &1)

      capture_log(fn -> assert {:error, _} = ImageTranscoder.process(job.(0)) end)
      assert File.exists?(path)

      capture_log(fn -> assert {:error, _} = ImageTranscoder.process(job.(1)) end)
      assert Repo.get!(Media, media.id).status == :failed
      refute File.exists?(path)
    end

    test "is deleted when BullMQ fails the job without returning", %{media: media, path: path} do
      ImageTranscoder.on_failed(job(media, "file://" <> path), "job stalled")
      refute File.exists?(path)
    end

    test "is deleted once ready when the upload did not record it", %{media: media, path: path} do
      media = media |> Ecto.Changeset.change(upload_uri: nil) |> Repo.update!()

      assert {:ok, %{"status" => "ready"}} =
               ImageTranscoder.process(job(media, "file://" <> path))

      refute File.exists?(path)
    end

    test "is deleted when the job is skipped and the upload did not record it", %{
      media: media,
      path: path
    } do
      # Its reservation lapsed before the job ran, failing the media.
      media =
        media |> Ecto.Changeset.change(upload_uri: nil, status: :failed) |> Repo.update!()

      capture_log(fn ->
        assert {:ok, %{"skipped" => _}} = ImageTranscoder.process(job(media, "file://" <> path))
      end)

      refute File.exists?(path)
    end

    test "is recorded with the start transition when the upload did not record it", %{
      media: media,
      path: path
    } do
      media = media |> Ecto.Changeset.change(upload_uri: nil) |> Repo.update!()
      uri = "file://" <> path
      Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")

      assert Resources.update_media_transcode(media.id,
               status: :transcoding,
               status_message: "0",
               upload_uri: uri
             ) == :ok

      assert Repo.get!(Media, media.id).upload_uri == uri
      # The staged input is never broadcast to clients.
      assert_received payload
      assert payload == %{status: :transcoding, status_message: "0"}

      # An input the media already recorded is kept.
      assert Resources.update_media_transcode(media.id,
               status: :transcoding,
               status_message: "1",
               upload_uri: "file:///other.png"
             ) == :ok

      assert Repo.get!(Media, media.id).upload_uri == uri
    end

    test "is not recorded for a media that is no longer transcoding", %{media: media} do
      media =
        media |> Ecto.Changeset.change(upload_uri: nil, status: :failed) |> Repo.update!()

      assert Resources.update_media_transcode(media.id,
               status: :transcoding,
               status_message: "0",
               upload_uri: "file:///late.png"
             ) == {:error, :not_transcoding}

      assert Repo.get!(Media, media.id).upload_uri == nil
    end

    test "is deleted when BullMQ fails the job without returning and the upload did not record it",
         %{media: media, path: path} do
      # Fails before its processor ever started transcoding.
      media = media |> Ecto.Changeset.change(upload_uri: nil) |> Repo.update!()

      ImageTranscoder.on_failed(job(media, "file://" <> path), "job stalled")

      assert Repo.get!(Media, media.id).status == :failed
      refute File.exists?(path)
    end

    test "is deleted when a job fails for good for a media no longer transcoding", %{
      media: media,
      path: path
    } do
      media =
        media |> Ecto.Changeset.change(upload_uri: nil, status: :failed) |> Repo.update!()

      ImageTranscoder.on_failed(job(media, "file://" <> path), "job stalled")

      refute File.exists?(path)
    end

    test "is deleted with its media", %{media: media, path: path} do
      assert {:ok, _} = Resources.delete_media(media)
      refute File.exists?(path)
    end
  end
end
