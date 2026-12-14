defmodule Castmill.NetworkStorageLimitTest do
  use Castmill.DataCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.MediasFixtures
  import Castmill.FilesFixtures

  alias Castmill.{Networks, Quotas}

  @mb 1024 * 1024

  defp store(organization, bytes) do
    media =
      media_fixture(%{name: "Media", organization_id: organization.id, mimetype: "image/png"})

    {:ok, file} =
      file_fixture(%{
        name: "file.png",
        organization_id: organization.id,
        size: bytes,
        mimetype: "image/png",
        uri: "s3://bucket/#{System.unique_integer([:positive])}.png"
      })

    Repo.insert!(%Castmill.Files.FilesMedias{
      file_id: file.id,
      media_id: media.id,
      context: "default"
    })
  end

  defp storage_lock_held?(network_id) do
    %{rows: [[held]]} =
      Repo.query!(
        """
        SELECT count(*) > 0 FROM pg_locks
        WHERE locktype = 'advisory' AND pid = pg_backend_pid()
          AND objid = (hashtext($1)::bigint & 4294967295)::oid
        """,
        ["storage-quota:#{network_id}"]
      )

    held
  end

  setup do
    network = network_fixture()
    org_a = organization_fixture(%{network_id: network.id, name: "Organization A"})
    org_b = organization_fixture(%{network_id: network.id, name: "Organization B"})
    %{network: network, org_a: org_a, org_b: org_b}
  end

  test "the network's organizations share its storage limit", %{
    network: network,
    org_a: org_a,
    org_b: org_b
  } do
    {:ok, _} = Networks.set_storage_limit(network, 10)
    store(org_a, 6 * @mb)

    assert Quotas.get_network_storage_used(network.id) == 6 * @mb
    assert Quotas.check_storage(org_b.id, 4 * @mb) == :ok
    assert Quotas.check_storage(org_b.id, 5 * @mb) == {:error, :network_storage_exceeded}
  end

  test "networks without a limit only apply the organization quota", %{org_a: org_a} do
    store(org_a, 6 * @mb)

    assert Quotas.check_storage(org_a.id, 100 * @mb) == :ok
    assert Quotas.check_storage(org_a.id, 2_000 * @mb) == {:error, :quota_exceeded}
  end

  test "the organization quota still applies under a larger network limit", %{
    network: network,
    org_a: org_a
  } do
    {:ok, _} = Networks.set_storage_limit(network, 100_000)
    Quotas.add_quota_to_organization(org_a.id, :storage, 5)

    assert Quotas.check_storage(org_a.id, 6 * @mb) == {:error, :quota_exceeded}
  end

  test "other networks' storage does not count", %{network: network, org_a: org_a} do
    {:ok, _} = Networks.set_storage_limit(network, 10)
    other = organization_fixture(%{network_id: network_fixture().id})
    store(other, 50 * @mb)

    assert Quotas.check_storage(org_a.id, 10 * @mb) == :ok
  end

  defp upload(organization, opts) do
    Castmill.Resources.create_media(
      %{
        name: "Upload",
        organization_id: organization.id,
        mimetype: "image/png",
        status: :uploading,
        meta: opts[:meta]
      },
      Keyword.take(opts, [:reserve_storage])
    )
  end

  test "uploads reserve their size until their files are stored", %{
    network: network,
    org_a: org_a,
    org_b: org_b
  } do
    {:ok, _} = Networks.set_storage_limit(network, 10)
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)

    assert Quotas.get_quota_used_for_organization(org_a.id, :storage) == 6 * @mb
    assert Quotas.get_network_storage_used(network.id) == 6 * @mb
    assert upload(org_b, reserve_storage: 5 * @mb) == {:error, :network_storage_exceeded}

    Quotas.add_quota_to_organization(org_b.id, :storage, 3)
    assert upload(org_b, reserve_storage: 4 * @mb) == {:error, :storage_quota_exceeded}

    # Once transcoded, its files count instead.
    assert {:ok, %{}} = Castmill.Resources.complete_media_transcode(media.id, org_a.id, %{})
    assert Quotas.get_network_storage_used(network.id) == 0
  end

  test "a transcoded upload swaps its reservation for its files in one step", %{
    network: network,
    org_a: org_a
  } do
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)

    files = %{
      "thumbnail" => {"s3://bucket/#{media.id}-t.png", 1 * @mb, "image/png"},
      "poster" => {"s3://bucket/#{media.id}-p.png", 2 * @mb, "image/png"}
    }

    assert {:ok, %{"thumbnail" => _, "poster" => _}} =
             Castmill.Resources.complete_media_transcode(media.id, org_a.id, files)

    assert Repo.get!(Castmill.Resources.Media, media.id).status == :ready
    assert Quotas.get_network_storage_used(network.id) == 3 * @mb
  end

  test "a failed transcode releases its reservation", %{network: network, org_a: org_a} do
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)

    assert Castmill.Resources.fail_media_transcode(media.id, org_a.id, "boom") == :ok
    assert Repo.get!(Castmill.Resources.Media, media.id).status == :failed
    assert Quotas.get_network_storage_used(network.id) == 0
  end

  test "a failed transcode keeps whole characters of a message too long for the column", %{
    org_a: org_a
  } do
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)
    # Decomposed (NFD) text, as in a macOS filename: 2 codepoints a character.
    message = String.duplicate("e\u0301", 300)

    assert Castmill.Resources.fail_media_transcode(media.id, org_a.id, message) == :ok

    media = Repo.get!(Castmill.Resources.Media, media.id)
    assert media.status == :failed
    assert media.status_message == String.duplicate("e\u0301", 127)
  end

  test "media no longer reserving storage cannot be completed, failed or restarted", %{
    network: network,
    org_a: org_a
  } do
    alias Castmill.Resources
    alias Castmill.Resources.Media

    {:ok, _} = Networks.set_storage_limit(network, 10)
    assert {:ok, failed} = upload(org_a, reserve_storage: 6 * @mb)
    assert Resources.fail_media_transcode(failed.id, org_a.id, "lost") == :ok

    assert {:ok, lapsed} = upload(org_a, reserve_storage: 6 * @mb)
    expire_reservation(lapsed)

    # Another upload takes the allowance they released.
    assert {:ok, _other} = upload(org_a, reserve_storage: 9 * @mb)

    files = %{"poster" => {"s3://bucket/late.png", 2 * @mb, "image/png"}}

    for media <- [failed, lapsed] do
      assert Resources.update_media_transcode(media.id, status: :transcoding, status_message: "0") ==
               {:error, :not_transcoding}

      assert Resources.complete_media_transcode(media.id, org_a.id, files) ==
               {:error, :not_transcoding}

      assert Resources.fail_media_transcode(media.id, org_a.id, "late") ==
               {:error, :not_transcoding}

      assert Castmill.Files.get_media_files(media.id) == []
    end

    assert Repo.get!(Media, failed.id).status_message == "lost"
    assert Repo.get!(Media, lapsed.id).status == :uploading
    assert Quotas.get_network_storage_used(network.id) == 9 * @mb
  end

  # Writes a transcoded output to local storage, as a transcoder uploads it.
  defp stored_output(organization, media, name) do
    path =
      Path.join([
        Application.app_dir(:castmill, "priv/static/medias"),
        organization.id,
        "#{media.id}",
        name
      ])

    File.mkdir_p!(Path.dirname(path))
    File.write!(path, "output")
    on_exit(fn -> File.rm_rf!(Path.dirname(path)) end)

    {"http://localhost/medias/#{organization.id}/#{media.id}/#{name}", path}
  end

  test "rejected completions delete their uploaded files unless a file record uses them", %{
    org_a: org_a
  } do
    alias Castmill.Resources

    # A media failed (or deleted) while its transcoder ran.
    assert {:ok, failed} = upload(org_a, reserve_storage: 1 * @mb)
    assert Resources.fail_media_transcode(failed.id, org_a.id, "lost") == :ok
    {uri, path} = stored_output(org_a, failed, "poster.png")

    assert Resources.complete_media_transcode(failed.id, org_a.id, %{
             "poster" => {uri, 6, "image/png"}
           }) == {:error, :not_transcoding}

    refute File.exists?(path)

    # A late duplicate completion of a media already completed with the
    # same outputs keeps them.
    assert {:ok, done} = upload(org_a, reserve_storage: 1 * @mb)
    {uri, path} = stored_output(org_a, done, "poster.png")
    files = %{"poster" => {uri, 6, "image/png"}}
    assert {:ok, _} = Resources.complete_media_transcode(done.id, org_a.id, files)

    assert Resources.complete_media_transcode(done.id, org_a.id, files) ==
             {:error, :not_transcoding}

    assert File.exists?(path)
    assert [_] = Castmill.Files.get_media_files(done.id)
    assert Repo.all(Castmill.StorageCleanups.StorageCleanup) == []
  end

  test "a completion rejected for storage fails its media before deleting its files", %{
    network: network,
    org_a: org_a
  } do
    alias Castmill.Resources

    {:ok, _} = Networks.set_storage_limit(network, 1)
    assert {:ok, media} = upload(org_a, reserve_storage: 1)
    files = %{"poster" => {"s3://bucket/#{media.id}-p.png", 2 * @mb, "image/png"}}

    Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")
    me = self()
    handler = "rejected-completion-#{media.id}"

    :telemetry.attach(
      handler,
      [:castmill, :repo, :query],
      fn _, _, %{query: query}, _ ->
        if self() == me and query =~ ~r/INSERT INTO "storage_cleanups"/,
          do: send(me, :cleanup_recorded)
      end,
      nil
    )

    try do
      assert Resources.complete_media_transcode(media.id, org_a.id, files) ==
               {:error, :network_storage_exceeded}
    after
      :telemetry.detach(handler)
    end

    # Once failed, no other completion of the media can store the same files
    # after the cleanup checks that no file record uses them.
    {:messages, messages} = Process.info(self(), :messages)
    failed = Enum.find_index(messages, &match?(%{status: :failed}, &1))
    cleanup = Enum.find_index(messages, &(&1 == :cleanup_recorded))
    assert failed && cleanup && failed < cleanup
  end

  test "staged inputs that cannot be deleted yet are retried later", %{org_a: org_a} do
    alias Castmill.Resources
    alias Castmill.StorageCleanups

    # A directory cannot be removed as a file, which stands in for a
    # temporary storage error.
    staged = fn ->
      path = Path.join(System.tmp_dir!(), "staged-#{System.unique_integer([:positive])}")
      File.mkdir_p!(path)
      on_exit(fn -> File.rm_rf(path) end)

      {:ok, media} =
        Resources.create_media(
          %{name: "Upload", organization_id: org_a.id, mimetype: "image/png", status: :uploading},
          upload_uri: "file://" <> path,
          reserve_storage: 1
        )

      {media, path}
    end

    {completed, completed_path} = staged.()
    {failed, failed_path} = staged.()
    {deleted, deleted_path} = staged.()

    ExUnit.CaptureLog.capture_log(fn ->
      assert {:ok, %{}} = Resources.complete_media_transcode(completed.id, org_a.id, %{})
      assert Resources.fail_media_transcode(failed.id, org_a.id, "boom") == :ok
      assert {:ok, _} = Resources.delete_media(deleted)
    end)

    paths = [completed_path, failed_path, deleted_path]

    assert Repo.all(StorageCleanups.StorageCleanup)
           |> Enum.map(&{&1.kind, &1.data["uri"], &1.attempts})
           |> Enum.sort() ==
             Enum.sort(Enum.map(paths, &{"staged_upload", "file://" <> &1, 1}))

    for path <- paths do
      File.rm_rf!(path)
      File.write!(path, "staged")
    end

    assert %{done: 3, failed: 0} = StorageCleanups.run()
    refute Enum.any?(paths, &File.exists?/1)
    assert Repo.all(StorageCleanups.StorageCleanup) == []
  end

  # A deletion of the media's organization committed between the terminal
  # transition and a later lookup of its staged input would leave it behind.
  # Every path that ends a transcode, job recovery and media deletion included,
  # must record it.
  test "ending a transcode or deleting the media records its staged input's deletion before committing",
       %{
         org_a: org_a
       } do
    alias Castmill.Resources

    me = self()
    handler = "staged-cleanup-#{System.unique_integer([:positive])}"

    :telemetry.attach(
      handler,
      [:castmill, :repo, :query],
      fn _, _, %{query: query}, _ -> if self() == me, do: send(me, {:query, query}) end,
      nil
    )

    try do
      for {prepare, finish} <- [
            {& &1, &Resources.complete_media_transcode(&1, org_a.id, %{})},
            {& &1, &Resources.fail_media_transcode(&1, org_a.id, "boom")},
            {& &1, &Resources.update_media_transcode(&1, status: :failed, status_message: "x")},
            {&expire_reservation/1,
             fn _ -> Castmill.Workers.JobRecovery.recover_stuck_media() end},
            {& &1, &Resources.delete_media(Resources.get_media(&1))}
          ] do
        {:ok, media} =
          Resources.create_media(
            %{
              name: "Upload",
              organization_id: org_a.id,
              mimetype: "image/png",
              status: :uploading
            },
            upload_uri: "file:///nonexistent/#{System.unique_integer([:positive])}",
            reserve_storage: 1
          )

        prepare.(media)
        flush_queries()
        finish.(media.id)
        queries = flush_queries()

        recorded = Enum.find_index(queries, &(&1 =~ ~r/INSERT INTO "storage_cleanups"/))
        committed = Enum.find_index(queries, &(&1 == "commit"))
        assert recorded && committed && recorded < committed, inspect(queries, pretty: true)
      end
    after
      :telemetry.detach(handler)
    end
  end

  defp flush_queries(acc \\ []) do
    receive do
      {:query, query} -> flush_queries([query | acc])
    after
      0 -> Enum.reverse(acc)
    end
  end

  test "reservations of uploads stuck past their lifetime stop counting", %{
    network: network,
    org_a: org_a
  } do
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)
    media |> Ecto.Changeset.change(status: :transcoding, status_message: "50") |> Repo.update!()
    expire_reservation(media)

    assert Quotas.get_quota_used_for_organization(org_a.id, :storage) == 0
    assert Quotas.get_network_storage_used(network.id) == 0
  end

  # Moves a media's reservation expiry into the past, as if its transcoder made
  # no progress for longer than the reservation lifetime.
  defp expire_reservation(media) do
    past = DateTime.utc_now() |> DateTime.add(-60, :second) |> DateTime.truncate(:second)
    media |> Ecto.Changeset.change(reserved_until: past) |> Repo.update!()
  end

  test "editing a media whose reservation expired does not bring it back", %{
    network: network,
    org_a: org_a
  } do
    alias Castmill.Resources

    {:ok, _} = Networks.set_storage_limit(network, 10)
    assert {:ok, lapsed} = upload(org_a, reserve_storage: 6 * @mb)
    expire_reservation(lapsed)
    assert {:ok, other} = upload(org_a, reserve_storage: 9 * @mb)

    # A rename bumps updated_at but not the reservation (status is ignored).
    assert {:ok, _} = Resources.update_media(lapsed, %{name: "Renamed", status: :uploading})

    assert Quotas.get_network_storage_used(network.id) == 9 * @mb

    assert Resources.update_media_transcode(lapsed.id, status: :transcoding, status_message: "0") ==
             {:error, :not_transcoding}

    # Job recovery fails it instead of retrying it.
    assert {:ok, _} = Resources.complete_media_transcode(other.id, org_a.id, %{})
    assert %{found: 0, expired: 1} = Castmill.Workers.JobRecovery.recover_stuck_media()
    assert Repo.get!(Resources.Media, lapsed.id).status == :failed
  end

  test "media in a terminal status stops reserving storage, however it got there", %{
    network: network,
    org_a: org_a
  } do
    alias Castmill.Resources

    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)
    assert Quotas.get_network_storage_used(network.id) == 6 * @mb

    # Set :failed outside the transcoder helpers, leaving reserved_until set.
    media
    |> Ecto.Changeset.change(status: :failed, status_message: "failed")
    |> Repo.update!()

    assert Quotas.get_quota_used_for_organization(org_a.id, :storage) == 0
    assert Quotas.get_network_storage_used(network.id) == 0
    assert Castmill.Workers.Helpers.start_transcode(media.id) == :skip
    assert Repo.get!(Resources.Media, media.id).status == :failed
  end

  test "transcoder progress renews the reservation", %{org_a: org_a} do
    alias Castmill.Resources

    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)
    soon = DateTime.utc_now() |> DateTime.add(60, :second) |> DateTime.truncate(:second)
    media |> Ecto.Changeset.change(reserved_until: soon) |> Repo.update!()

    assert Resources.update_media_transcode(media.id, status: :transcoding, status_message: "5") ==
             :ok

    reserved_until = Repo.get!(Resources.Media, media.id).reserved_until
    assert DateTime.compare(reserved_until, soon) == :gt
  end

  test "reservation renewals take the network's storage quota lock", %{
    network: network,
    org_a: org_a
  } do
    alias Castmill.Resources

    # Set up the reservation directly: taking it would already hold the lock
    # for the rest of the test's transaction.
    media =
      %{name: "Media", organization_id: org_a.id, mimetype: "video/mp4"}
      |> media_fixture()
      |> Ecto.Changeset.change(
        status: :transcoding,
        meta: %{Quotas.upload_reservation_key() => 1 * @mb},
        reserved_until: Quotas.upload_reservation_expiry()
      )
      |> Repo.update!()

    Repo.transaction(fn ->
      refute storage_lock_held?(network.id)

      assert Resources.update_media_transcode(media.id, status: :transcoding, status_message: "5") ==
               :ok

      assert storage_lock_held?(network.id)
    end)
  end

  test "transcoder progress is announced before the storage lock is released", %{
    org_a: org_a
  } do
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)

    Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")
    me = self()
    handler = "progress-commit-#{media.id}"

    :telemetry.attach(
      handler,
      [:castmill, :repo, :query],
      fn _, _, %{query: query}, _ -> if self() == me, do: send(me, {:query, query}) end,
      nil
    )

    try do
      assert Castmill.Workers.Helpers.report_progress(media.id, 40.0) == :ok
    after
      :telemetry.detach(handler)
    end

    # Terminal transitions take the same lock and broadcast once committed,
    # so progress announced before the commit can never follow them.
    {:messages, messages} = Process.info(self(), :messages)
    progress = Enum.find_index(messages, &match?(%{status: :transcoding}, &1))
    commit = Enum.find_index(messages, &(&1 == {:query, "commit"}))
    assert progress && commit && progress < commit
  end

  test "transcoded files larger than the limits fail the media instead", %{
    network: network,
    org_a: org_a
  } do
    alias Castmill.Resources

    {:ok, _} = Networks.set_storage_limit(network, 10)
    assert {:ok, media} = upload(org_a, reserve_storage: 4 * @mb)
    assert {:ok, _other} = upload(org_a, reserve_storage: 5 * @mb)

    # Files that fit in what is left are stored...
    assert {:ok, ok} = upload(org_a, reserve_storage: 1 * @mb)
    files = %{"poster" => {"s3://bucket/#{ok.id}-p.png", 1 * @mb, "image/png"}}
    assert {:ok, _} = Resources.complete_media_transcode(ok.id, org_a.id, files)

    # ...but not when they are larger than what is left.
    files = %{
      "poster" => {"s3://bucket/#{media.id}-p.png", 3 * @mb, "image/png"},
      "preview" => {"s3://bucket/#{media.id}-v.png", 3 * @mb, "image/png"}
    }

    Phoenix.PubSub.subscribe(Castmill.PubSub, "resource:media:#{media.id}")

    assert Resources.complete_media_transcode(media.id, org_a.id, files) ==
             {:error, :network_storage_exceeded}

    assert_received %{status: :failed, status_message: "Not enough storage" <> _}
    assert %{status: :failed, reserved_until: nil} = Repo.get!(Resources.Media, media.id)
    assert Castmill.Files.get_media_files(media.id) == []
    assert Quotas.get_network_storage_used(network.id) == 6 * @mb

    Quotas.add_quota_to_organization(org_a.id, :storage, 7)
    assert {:ok, small} = upload(org_a, reserve_storage: 1 * @mb)
    files = %{"poster" => {"s3://bucket/#{small.id}-p.png", 2 * @mb, "image/png"}}

    assert Resources.complete_media_transcode(small.id, org_a.id, files) ==
             {:error, :storage_quota_exceeded}
  end

  test "clients cannot set a storage reservation", %{network: network, org_a: org_a} do
    assert {:ok, media} = upload(org_a, meta: %{"upload_size" => -100 * @mb, "kept" => 1})
    assert media.meta == %{"kept" => 1}
    assert Quotas.get_network_storage_used(network.id) == 0
  end

  test "storage writers take the network's storage quota lock", %{network: network, org_a: org_a} do
    Repo.transaction(fn ->
      assert Quotas.reserve_storage(org_a.id, 1) == :ok
      assert storage_lock_held?(network.id)
    end)
  end

  test "is not part of the network settings and rejects negative limits", %{network: network} do
    changeset = Castmill.Networks.Network.changeset(network, %{"max_storage_mb" => 1})
    refute Map.has_key?(changeset.changes, :max_storage_mb)
    assert {:error, _} = Networks.set_storage_limit(network, -1)
    assert {:ok, %{max_storage_mb: nil}} = Networks.set_storage_limit(network, nil)
  end
end
