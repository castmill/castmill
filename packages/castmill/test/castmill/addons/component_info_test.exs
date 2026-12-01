defmodule Castmill.Addons.ComponentInfoTest do
  use ExUnit.Case, async: true

  alias Castmill.Addons.ComponentInfo

  test "sends the organization roles that may see the component" do
    info = %ComponentInfo{id: "billing", organization_roles: ["admin", "billing_manager"]}

    assert %{"organization_roles" => ["admin", "billing_manager"]} =
             info |> Jason.encode!() |> Jason.decode!()
  end

  test "shows the component to every role by default" do
    assert %{"organization_roles" => nil} =
             %ComponentInfo{id: "x"} |> Jason.encode!() |> Jason.decode!()
  end
end
