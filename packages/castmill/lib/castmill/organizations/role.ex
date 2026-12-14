defmodule Castmill.Organizations.Role do
  @moduledoc """
  An organization member's role, stored as a string.

  Besides Castmill's own roles, addons can add roles with the optional
  `organization_roles/0` callback (see `Castmill.Addons.AddonBehaviour`).
  An addon role has the permissions of the core role it names, and the
  addon decides what else it may do, e.g. in its own endpoints.
  """
  use Ecto.Type

  @core [:admin, :manager, :member, :editor, :publisher, :device_manager, :guest]

  @doc "Castmill's own roles."
  def core, do: @core

  @doc "Every valid role: Castmill's and the addons'."
  def all, do: @core ++ Enum.map(addon_roles(), & &1.id)

  @doc """
  The roles addons add, as maps with `:id` (atom), `:name`, `:name_key` (a
  translation key or nil) and `:permissions` (the core role whose
  permissions it has). Invalid definitions are skipped.
  """
  def addon_roles do
    Castmill.Addons.Supervisor.list_addons()
    |> Enum.filter(&(Code.ensure_loaded?(&1) and function_exported?(&1, :organization_roles, 0)))
    |> Enum.flat_map(& &1.organization_roles())
    |> Enum.filter(&valid_definition?/1)
    |> Enum.map(&Map.merge(%{name_key: nil}, &1))
  end

  @doc """
  The role catalog the role pickers offer: Castmill's roles (`core`) and the
  roles addons add (`addon_roles`, with `:id`, `:name` and `:name_key`).
  """
  def catalog do
    %{
      core: @core,
      addon_roles: Enum.map(addon_roles(), &Map.take(&1, [:id, :name, :name_key]))
    }
  end

  @doc """
  The core role whose permissions `role` has: the role itself for core
  roles, the role named by its addon for addon roles, nil otherwise.
  """
  def permissions_role(role) when role in @core, do: role

  def permissions_role(role) do
    Enum.find_value(addon_roles(), fn addon_role ->
      if addon_role.id == role, do: addon_role.permissions
    end)
  end

  # A definition must name a new role and a core role's permissions.
  defp valid_definition?(%{id: id, name: name, permissions: permissions}),
    do: is_atom(id) and id not in @core and is_binary(name) and permissions in @core

  defp valid_definition?(_definition), do: false

  # Ecto.Type

  @impl true
  def type, do: :string

  @impl true
  def cast(role) when is_atom(role) and not is_nil(role) do
    if role in all(), do: {:ok, role}, else: :error
  end

  def cast(role) when is_binary(role) do
    case Enum.find(all(), &(Atom.to_string(&1) == role)) do
      nil -> :error
      found -> {:ok, found}
    end
  end

  def cast(_role), do: :error

  @impl true
  def dump(role) when is_atom(role) and not is_nil(role) do
    if role in all(), do: {:ok, Atom.to_string(role)}, else: :error
  end

  def dump(role) when is_binary(role) do
    with {:ok, found} <- cast(role), do: {:ok, Atom.to_string(found)}
  end

  def dump(_role), do: :error

  # A stored role stays loadable after its addon is removed; it then has no
  # permissions.
  @impl true
  def load(role) when is_binary(role), do: {:ok, String.to_atom(role)}
  def load(_role), do: :error
end
