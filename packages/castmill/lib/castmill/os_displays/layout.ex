defmodule Castmill.OsDisplays.Layout do
  @moduledoc """
  The video walls of one Castmill OS PC (castmill-os ADR-0013). `host` is the
  machine ID the PC's devices registered with; `revision` grows with every
  change, and the PC ignores a revision that isn't newer than the last one
  it accepted.
  """
  use Castmill.Schema

  @primary_key {:id, Ecto.UUID, autogenerate: true}

  schema "os_display_layouts" do
    field(:host, :string)
    field(:revision, :integer, default: 0)
    field(:walls, {:array, :map}, default: [])

    timestamps()
  end
end
