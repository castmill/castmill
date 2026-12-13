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
    media |> Ecto.Changeset.change(status: :ready) |> Repo.update!()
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
    stale = Quotas.upload_reservation_ttl_hours() * 3600 + 60

    lapsed
    |> Ecto.Changeset.change(
      updated_at: DateTime.add(DateTime.utc_now(), -stale) |> DateTime.truncate(:second)
    )
    |> Repo.update!()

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

  test "reservations of uploads stuck past their lifetime stop counting", %{
    network: network,
    org_a: org_a
  } do
    assert {:ok, media} = upload(org_a, reserve_storage: 6 * @mb)
    stale = Quotas.upload_reservation_ttl_hours() * 3600 + 60

    media
    |> Ecto.Changeset.change(
      status: :transcoding,
      status_message: "50",
      updated_at: DateTime.add(DateTime.utc_now(), -stale) |> DateTime.truncate(:second)
    )
    |> Repo.update!()

    assert Quotas.get_quota_used_for_organization(org_a.id, :storage) == 0
    assert Quotas.get_network_storage_used(network.id) == 0
  end

  test "clients cannot set a storage reservation", %{network: network, org_a: org_a} do
    assert {:ok, media} = upload(org_a, meta: %{"upload_size" => -100 * @mb, "kept" => 1})
    assert media.meta == %{"kept" => 1}
    assert Quotas.get_network_storage_used(network.id) == 0
  end

  test "storage writers take the network's storage quota lock", %{network: network, org_a: org_a} do
    Repo.transaction(fn ->
      assert Quotas.reserve_storage(org_a.id, 1) == :ok

      assert %{rows: [[true]]} =
               Repo.query!(
                 """
                 SELECT count(*) > 0 FROM pg_locks
                 WHERE locktype = 'advisory' AND pid = pg_backend_pid()
                   AND objid = (hashtext($1)::bigint & 4294967295)::oid
                 """,
                 ["storage-quota:#{network.id}"]
               )
    end)
  end

  test "is not part of the network settings and rejects negative limits", %{network: network} do
    changeset = Castmill.Networks.Network.changeset(network, %{"max_storage_mb" => 1})
    refute Map.has_key?(changeset.changes, :max_storage_mb)
    assert {:error, _} = Networks.set_storage_limit(network, -1)
    assert {:ok, %{max_storage_mb: nil}} = Networks.set_storage_limit(network, nil)
  end
end
