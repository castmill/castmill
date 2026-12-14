defmodule CastmillWeb.MCPHelpers do
  @moduledoc false
  # JSON-RPC helpers for tests of the MCP endpoint (`POST /mcp`).

  import Plug.Conn
  import Phoenix.ConnTest
  import ExUnit.Assertions

  @endpoint CastmillWeb.Endpoint

  def mcp(secret, payload) do
    build_conn()
    |> put_req_header("content-type", "application/json")
    |> put_req_header("accept", "application/json, text/event-stream")
    |> put_req_header("authorization", "Bearer " <> secret)
    |> post("/mcp", Jason.encode!(payload))
  end

  def rpc(secret, method, params \\ %{}, id \\ 1) do
    mcp(secret, %{"jsonrpc" => "2.0", "id" => id, "method" => method, "params" => params})
  end

  def call_tool(secret, name, arguments) do
    conn = rpc(secret, "tools/call", %{"name" => name, "arguments" => arguments})
    %{"result" => result} = json_response(conn, 200)
    result
  end

  def decode(result) do
    refute Map.has_key?(result, "structuredContent")
    result |> Map.fetch!("content") |> hd() |> Map.fetch!("text") |> Jason.decode!()
  end

  def tool_names(secret) do
    %{"result" => %{"tools" => tools}} = secret |> rpc("tools/list") |> json_response(200)
    Map.new(tools, &{&1["name"], &1})
  end
end
