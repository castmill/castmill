defmodule Castmill.Workers.MultipartS3Fake do
  @moduledoc false
  @behaviour ExAws.Request.HttpClient

  def install do
    settings = [
      {:castmill, :file_storage, :s3},
      {:ex_aws, :s3,
       Keyword.merge(Application.fetch_env!(:ex_aws, :s3),
         access_key_id: "test",
         secret_access_key: "test",
         http_client: __MODULE__,
         http_opts: [owner: self()]
       )}
    ]

    for {app, key, value} <- settings do
      previous = Application.fetch_env(app, key)

      ExUnit.Callbacks.on_exit(fn ->
        case previous do
          {:ok, old_value} -> Application.put_env(app, key, old_value)
          :error -> Application.delete_env(app, key)
        end
      end)

      Application.put_env(app, key, value)
    end

    previous_bucket = System.get_env("AWS_S3_BUCKET")

    ExUnit.Callbacks.on_exit(fn ->
      if previous_bucket,
        do: System.put_env("AWS_S3_BUCKET", previous_bucket),
        else: System.delete_env("AWS_S3_BUCKET")
    end)

    System.put_env("AWS_S3_BUCKET", "media-bucket")
  end

  @impl true
  def request(method, url, body, headers, opts) do
    %URI{path: "/media-bucket/" <> key, query: query} = URI.parse(url)

    case {method, query} do
      {:post, "uploads" <> _} ->
        content_type =
          Enum.find_value(headers, fn {name, value} ->
            if String.downcase(name) == "content-type", do: value
          end)

        send(opts[:owner], {:s3_upload_started, key, content_type})

        ok(
          "<InitiateMultipartUploadResult><UploadId>test</UploadId></InitiateMultipartUploadResult>"
        )

      {:put, "partNumber=" <> _} ->
        send(opts[:owner], {:s3_upload_part, key, IO.iodata_to_binary(body)})
        ok("", [{"ETag", "\"test\""}])

      {:post, "uploadId=test"} ->
        ok("<CompleteMultipartUploadResult/>")

      {:head, nil} ->
        ok("", [{"Content-Length", "1024"}])
    end
  end

  defp ok(body, headers \\ []), do: {:ok, %{status_code: 200, headers: headers, body: body}}
end
