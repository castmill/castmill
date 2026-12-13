defmodule Castmill.Workers.JobRecoveryTest do
  use Castmill.DataCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import ExUnit.CaptureLog

  alias Castmill.Resources
  alias Castmill.Resources.Media
  alias Castmill.Workers.{Helpers, JobRecovery}

  setup do
    organization = organization_fixture(%{network_id: network_fixture().id})

    on_exit(fn ->
      File.rm_rf(Path.join([Helpers.static_dir(), "medias", organization.id]))
    end)

    %{organization: organization}
  end

  defp uploading_media(organization, opts) do
    {:ok, media} =
      Resources.create_media(
        %{
          name: "image",
          mimetype: "image/png",
          organization_id: organization.id,
          status: :uploading
        },
        [reserve_storage: 1024] ++ opts
      )

    media
  end

  test "transcodes a stuck upload again from its recorded staged input", %{
    organization: organization
  } do
    path = Path.join(System.tmp_dir!(), "job_recovery_#{Ecto.UUID.generate()}.png")
    Image.new!(32, 32, color: :blue) |> Image.write!(path)
    on_exit(fn -> File.rm(path) end)

    media = uploading_media(organization, upload_uri: "file://" <> path)
    assert Repo.get!(Media, media.id).upload_uri == "file://" <> path

    assert %{found: 1, enqueued: 1, errors: 0} = JobRecovery.recover_stuck_media()
    assert Repo.get!(Media, media.id).status == :ready
  end

  test "reports a stuck upload without a recorded input as an error", %{
    organization: organization
  } do
    media = uploading_media(organization, [])

    capture_log(fn ->
      assert %{found: 1, enqueued: 0, errors: 1} = JobRecovery.recover_stuck_media()
    end)

    assert Repo.get!(Media, media.id).status == :uploading
  end
end
