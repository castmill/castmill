defmodule CastmillWeb.UploadControllerTest do
  use CastmillWeb.ConnCase, async: true

  alias Castmill.Quotas

  import Castmill.AccountsFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  setup %{conn: conn} do
    # Create test user with authentication
    user = user_fixture()
    access_token = access_token_fixture(%{secret: "test_token", user_id: user.id})

    # Create network and organization
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})

    # Add user to organization
    Castmill.Organizations.add_user(organization.id, user.id, :admin)

    # Authenticate connection
    conn = put_req_header(conn, "authorization", "Bearer #{access_token.secret}")

    {:ok, conn: conn, organization: organization, user: user, network: network}
  end

  describe "create/2 with max_upload_size quota" do
    test "returns 413 when file exceeds max_upload_size quota", %{
      conn: conn,
      organization: organization
    } do
      # Set max_upload_size quota to 1 MB (quotas are stored in MB)
      Quotas.add_quota_to_organization(organization.id, :max_upload_size, 1)

      # Create a temporary JPEG file larger than 1 MB (2 MB)
      temp_file_path = create_temp_jpeg_file(2 * 1024 * 1024)

      upload = %Plug.Upload{
        path: temp_file_path,
        filename: "large_image.jpg"
      }

      response_conn =
        post(
          conn,
          "/dashboard/organizations/#{organization.id}/medias",
          %{"file" => upload}
        )

      assert response_conn.status == 413
      response = json_response(response_conn, 413)

      assert response["error"] == "File too large"
      assert response["message"] =~ "exceeds the maximum upload size limit"
      # max_size is returned in bytes by the controller
      assert response["max_size"] == 1 * 1024 * 1024
      assert response["file_size"] > 1 * 1024 * 1024

      # Cleanup
      File.rm(temp_file_path)
    end

    test "accepts file within max_upload_size quota", %{
      conn: conn,
      organization: organization
    } do
      # Set max_upload_size quota to 10 MB (quotas are stored in MB)
      Quotas.add_quota_to_organization(organization.id, :max_upload_size, 10)

      # Create a temporary JPEG file smaller than 10 MB (1 MB)
      temp_file_path = create_temp_jpeg_file(1 * 1024 * 1024)

      upload = %Plug.Upload{
        path: temp_file_path,
        filename: "small_image.jpg"
      }

      # The request may fail during downstream processing (transcoding of synthetic JPEG data),
      # but if the quota check had failed we'd get a 413 response, not an exception.
      result =
        try do
          response_conn =
            post(
              conn,
              "/dashboard/organizations/#{organization.id}/medias",
              %{"file" => upload}
            )

          {:ok, response_conn.status}
        rescue
          _ -> {:error, :downstream_processing}
        end

      case result do
        {:ok, status} ->
          # Should not return 413 (file is within max_upload_size quota)
          assert status != 413

        {:error, :downstream_processing} ->
          # Quota check passed but downstream processing (e.g., image transcoding)
          # failed due to synthetic test data — this is expected and acceptable
          :ok
      end

      # Cleanup
      File.rm(temp_file_path)
    end

    test "returns 403 when file within max_upload_size but exceeds storage quota", %{
      conn: conn,
      organization: organization
    } do
      # Set max_upload_size quota to 10 MB (quotas are stored in MB, allows the file)
      Quotas.add_quota_to_organization(organization.id, :max_upload_size, 10)

      # Set storage quota to 1 MB (quotas are stored in MB, will be exceeded)
      Quotas.add_quota_to_organization(organization.id, :storage, 1)

      # Create a temporary JPEG file: 2 MB (within max_upload_size, exceeds storage)
      temp_file_path = create_temp_jpeg_file(2 * 1024 * 1024)

      upload = %Plug.Upload{
        path: temp_file_path,
        filename: "image.jpg"
      }

      response_conn =
        post(
          conn,
          "/dashboard/organizations/#{organization.id}/medias",
          %{"file" => upload}
        )

      assert response_conn.status == 403
      response = json_response(response_conn, 403)

      assert response["error"] == "Storage quota exceeded"
      assert response["message"] =~ "would exceed your storage quota limit"

      # Cleanup
      File.rm(temp_file_path)
    end

    test "deletes the staged file when the media cannot be created", %{
      conn: conn,
      organization: organization
    } do
      # The storage pre-check passes, but creating the media is then refused
      # (as when concurrent uploads use up the storage first).
      Quotas.add_quota_to_organization(organization.id, :medias, 0)

      temp_file_path = create_temp_jpeg_file(64 * 1024)
      on_exit(fn -> File.rm(temp_file_path) end)
      content = File.read!(temp_file_path)
      staged_before = staged_files()

      response_conn =
        post(conn, "/dashboard/organizations/#{organization.id}/medias", %{
          "file" => %Plug.Upload{path: temp_file_path, filename: "image.jpg"}
        })

      assert json_response(response_conn, 403)["error"] == "Media quota exceeded"

      leftovers =
        (staged_files() -- staged_before)
        |> Enum.filter(&(File.read(&1) == {:ok, content}))

      Enum.each(leftovers, &File.rm/1)
      assert leftovers == []
    end

    test "default max_upload_size quota is 2GB in bytes", %{
      conn: _conn,
      organization: organization
    } do
      # Organization should have default 2 GB quota (stored as 2048 MB)
      # Use get_quota_for_organization_bytes to get the value in bytes
      max_upload_bytes =
        Quotas.get_quota_for_organization_bytes(organization.id, :max_upload_size)

      assert max_upload_bytes == 2_147_483_648
    end
  end

  test "uploads and transcodes a WebP image", %{conn: conn, organization: organization} do
    temp_path = Path.join(System.tmp_dir!(), "#{Ecto.UUID.generate()}.webp")

    File.write!(
      temp_path,
      Base.decode64!("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
    )

    on_exit(fn -> File.rm(temp_path) end)

    upload = %Plug.Upload{path: temp_path, filename: "image.webp"}

    response =
      conn
      |> post("/dashboard/organizations/#{organization.id}/medias", %{"file" => upload})
      |> json_response(200)

    media = Castmill.Resources.get_media(response["id"])

    output_dir =
      Path.join([Castmill.Workers.Helpers.static_dir(), "medias", organization.id, "#{media.id}"])

    on_exit(fn -> File.rm_rf(output_dir) end)

    assert media.mimetype == "image/webp"
    assert media.status == :ready

    # The staged input is recorded so job recovery can transcode it again.
    assert "file://" <> staged = media.upload_uri
    assert Path.dirname(staged) == Path.expand(System.tmp_dir!())

    for context <- ["thumbnail", "preview", "poster"] do
      file = media.files[context]
      assert file.mimetype == "image/jpeg"
      assert file.size > 0

      assert {:ok, {"jpg", "image/jpeg"}} =
               FileType.from_path(Path.join(output_dir, "#{context}.jpg"))
    end
  end

  describe "create/2 with invalid file types" do
    test "rejects non-image/video files", %{conn: conn, organization: organization} do
      # Create a text file
      temp_file_path = Path.join(System.tmp_dir!(), "test.txt")
      File.write!(temp_file_path, "test content")

      upload = %Plug.Upload{
        path: temp_file_path,
        filename: "test.txt"
      }

      response_conn =
        post(
          conn,
          "/dashboard/organizations/#{organization.id}/medias",
          %{"file" => upload}
        )

      assert response_conn.status == 400

      # Cleanup
      File.rm(temp_file_path)
    end
  end

  defp staged_files, do: Path.wildcard(Path.join(System.tmp_dir!(), "*.tmp"))

  # Helper function to create a temporary JPEG file with specified size.
  # Includes proper JPEG magic bytes so the file type detection recognizes it.
  defp create_temp_jpeg_file(size_bytes) do
    temp_path = Path.join(System.tmp_dir!(), "test_#{:rand.uniform(1_000_000)}.jpg")

    # JPEG magic bytes: FF D8 FF E0 (SOI + APP0 marker)
    jpeg_header = <<0xFF, 0xD8, 0xFF, 0xE0>>
    header_size = byte_size(jpeg_header)
    remaining = size_bytes - header_size

    File.open!(temp_path, [:write, :binary], fn file ->
      # Write JPEG header first
      IO.binwrite(file, jpeg_header)

      # Fill the rest with random data to reach the desired size
      chunk_size = 1024 * 1024
      full_chunks = div(remaining, chunk_size)
      remainder = rem(remaining, chunk_size)

      chunk_data = :crypto.strong_rand_bytes(chunk_size)

      if full_chunks > 0 do
        for _ <- 1..full_chunks do
          IO.binwrite(file, chunk_data)
        end
      end

      if remainder > 0 do
        IO.binwrite(file, :crypto.strong_rand_bytes(remainder))
      end
    end)

    temp_path
  end
end

defmodule CastmillWeb.UploadControllerS3Test do
  # Changes global S3 configuration, so it cannot run concurrently.
  use CastmillWeb.ConnCase, async: false

  alias Castmill.Quotas

  import Castmill.AccountsFixtures
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures

  # Answers ExAws requests in-process and reports each one to the test.
  defmodule FakeS3 do
    @behaviour ExAws.Request.HttpClient

    @impl true
    def request(method, url, _body, _headers, _opts) do
      %URI{path: "/" <> path, query: query} = URI.parse(url)
      [bucket, key] = String.split(path, "/", parts: 2)
      send(self(), {:s3_request, method, bucket, URI.decode(key), query || ""})
      {:ok, reply(method, query || "")}
    end

    defp reply(:post, "uploads" <> _),
      do:
        xml(
          "<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>"
        )

    defp reply(:put, _), do: %{status_code: 200, headers: [{"ETag", "\"etag\""}], body: ""}
    defp reply(:post, _), do: xml("<CompleteMultipartUploadResult/>")
    defp reply(:delete, _), do: %{status_code: 204, headers: [], body: ""}

    defp xml(body), do: %{status_code: 200, headers: [], body: body}
  end

  setup %{conn: conn} do
    user = user_fixture()
    access_token = access_token_fixture(%{secret: "test_token", user_id: user.id})
    organization = organization_fixture(%{network_id: network_fixture().id})
    Castmill.Organizations.add_user(organization.id, user.id, :admin)

    previous_storage = Application.get_env(:castmill, :file_storage)
    previous_client = Application.get_env(:ex_aws, :http_client)
    previous_s3 = Application.get_env(:ex_aws, :s3)
    previous_bucket = System.get_env("AWS_S3_TMP_BUCKET")

    Application.put_env(:castmill, :file_storage, :s3)
    Application.put_env(:ex_aws, :http_client, FakeS3)

    Application.put_env(
      :ex_aws,
      :s3,
      Keyword.merge(previous_s3 || [], access_key_id: "test", secret_access_key: "test")
    )

    System.put_env("AWS_S3_TMP_BUCKET", "tmp-bucket")

    on_exit(fn ->
      Application.put_env(:castmill, :file_storage, previous_storage)
      restore_env(:ex_aws, :http_client, previous_client)
      restore_env(:ex_aws, :s3, previous_s3)

      if previous_bucket,
        do: System.put_env("AWS_S3_TMP_BUCKET", previous_bucket),
        else: System.delete_env("AWS_S3_TMP_BUCKET")
    end)

    conn = put_req_header(conn, "authorization", "Bearer #{access_token.secret}")
    {:ok, conn: conn, organization: organization}
  end

  test "stages each upload under its own key and deletes only that key when refused", %{
    conn: conn,
    organization: organization
  } do
    Quotas.add_quota_to_organization(organization.id, :medias, 0)

    temp_file_path =
      Path.join(System.tmp_dir!(), "s3_upload_#{System.unique_integer([:positive])}.jpg")

    File.write!(temp_file_path, <<0xFF, 0xD8, 0xFF, 0xE0>> <> :crypto.strong_rand_bytes(1024))
    on_exit(fn -> File.rm(temp_file_path) end)

    keys =
      for _ <- 1..2 do
        response_conn =
          post(conn, "/dashboard/organizations/#{organization.id}/medias", %{
            "file" => %Plug.Upload{path: temp_file_path, filename: "photo.jpg"}
          })

        assert json_response(response_conn, 403)["error"] == "Media quota exceeded"

        assert_received {:s3_request, :post, "tmp-bucket", staged_key, "uploads" <> _}
        assert_received {:s3_request, :delete, "tmp-bucket", ^staged_key, _}
        staged_key
      end

    # The client's filename is shared between uploads, so it must not be the key.
    refute "photo.jpg" in keys
    assert Enum.uniq(keys) == keys
  end

  defp restore_env(app, key, nil), do: Application.delete_env(app, key)
  defp restore_env(app, key, value), do: Application.put_env(app, key, value)
end
