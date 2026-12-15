defmodule Castmill.Addons.ComponentInfoTest do
  use ExUnit.Case, async: true

  alias Castmill.Addons.ComponentInfo

  test "sends the organization roles that may see the component" do
    info = %ComponentInfo{id: "reports", organization_roles: ["admin", "reviewer"]}

    assert %{"organization_roles" => ["admin", "reviewer"]} =
             info |> Jason.encode!() |> Jason.decode!()
  end

  test "shows the component to every role by default" do
    assert %{"organization_roles" => nil} =
             %ComponentInfo{id: "x"} |> Jason.encode!() |> Jason.decode!()
  end
end
