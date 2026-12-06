defmodule Castmill.Resources.Creator do
  @moduledoc """
  The user who created a resource (`created_by`), shown in the dashboard so
  that members of large organizations know whom to ask about it.

  It is set once, when the resource is created, from the signed-in user (the
  `created_by_id:` option of the `create_*` functions), never from params. The dashboard's resource lists preload
  only the user's id and name; JSON includes it only where it was preloaded,
  so it is not sent to devices.
  """
  import Ecto.Query

  alias Castmill.Accounts.User
  alias Castmill.Repo

  @doc """
  Sets the creator of a new resource from the `created_by_id:` option. It is a
  separate option, never read from the resource's attrs, so that request
  params can't set it.
  """
  def put(%Ecto.Changeset{} = changeset, opts) do
    case Keyword.get(opts, :created_by_id) do
      nil -> changeset
      user_id -> Ecto.Changeset.put_change(changeset, :created_by_id, user_id)
    end
  end

  @doc """
  Preloads the creators' ids and names of a list of resources of one type,
  in one query. Resources without a creator field are returned as they are.
  """
  def preload([%schema{} | _] = resources) do
    if :created_by in schema.__schema__(:associations),
      do: Repo.preload(resources, created_by: from(u in User, select: struct(u, [:id, :name]))),
      else: resources
  end

  def preload(resources), do: resources

  @doc "Adds the creator to a resource's JSON when it was preloaded."
  def put_json(map, %User{id: id, name: name}),
    do: Map.put(map, :created_by, %{id: id, name: name})

  def put_json(map, nil), do: Map.put(map, :created_by, nil)
  def put_json(map, _not_loaded), do: map
end
