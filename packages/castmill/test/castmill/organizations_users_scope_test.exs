defmodule Castmill.OrganizationsUsersScopeTest do
  @moduledoc """
  Temporary and support memberships stop giving access at `expires_at`
  because every read of organizations_users is restricted to active
  memberships (`OrganizationsUsers.active/1` or `active_membership?/1`).
  This test fails when code in lib/ reads the table without that scope.

  A query that must see every membership (writes, cleanups, account
  deletion judging all memberships at one instant) is marked with a
  `# membership-scope: all` comment on its line or up to three lines above,
  with the reason.
  """
  use ExUnit.Case, async: true

  @marker "membership-scope: all"

  @patterns [
    ~r/\bin\s+(Castmill\.Organizations\.)?OrganizationsUsers\b(?!Access)/,
    ~r/Repo\.(get_by|get|one|all)!?\(\s*(Castmill\.Organizations\.)?OrganizationsUsers\b(?!Access)/,
    ~r/OrganizationsUsers\.base_query\(\)/,
    ~r/join_through:\s*"organizations_users"/,
    ~r/\bin\s+"organizations_users"/,
    ~r/(from|join)\s+organizations_users\b/i,
    # User.organizations and Organization.users go through the table; the
    # patterns also catch other schemas' associations of these names, which
    # are marked when they do not.
    ~r/assoc\(\w+,\s*:(organizations|users)\)/,
    ~r/preload(\(|:)[^)]*(:(organizations|users)\b|\b(organizations|users):)/
  ]

  @scopes [
    "active_membership?(",
    "OrganizationsUsers.active()",
    "|> active()"
  ]

  # The schema module defines the table and the scope itself.
  @skip ["lib/castmill/organizations/organizations_users.ex"]

  test "every organizations_users read in lib/ is scoped to active memberships" do
    root = Path.expand("../..", __DIR__)

    violations =
      Path.wildcard(Path.join(root, "lib/**/*.{ex,exs}"))
      |> Enum.map(&Path.relative_to(&1, root))
      |> Enum.reject(&(&1 in @skip))
      |> Enum.flat_map(fn path -> violations(path, File.read!(Path.join(root, path))) end)

    assert violations == [],
           """
           These organizations_users queries skip the active-membership scope.
           Use OrganizationsUsers.active/1 or OrganizationsUsers.active_membership?/1,
           or mark a query that must see expired memberships with
           `# #{@marker}` and the reason:

           #{Enum.join(violations, "\n")}
           """
  end

  test "the guard finds an unscoped query and accepts scoped or marked ones" do
    assert [_] = violations("x.ex", "from(ou in OrganizationsUsers, where: ou.user_id == ^id)")
    assert [_] = violations("x.ex", "Repo.get_by(OrganizationsUsers, user_id: id)")

    assert [_] =
             violations(
               "x.ex",
               "many_to_many :users, User, join_through: \"organizations_users\""
             )

    assert [] =
             violations("x.ex", """
             from(ou in OrganizationsUsers,
               where: OrganizationsUsers.active_membership?(ou)
             )
             """)

    assert [] =
             violations("x.ex", """
             # membership-scope: all (cleanup)
             from(ou in OrganizationsUsers, where: ou.user_id == ^id)
             """)

    assert [] = violations("x.ex", "from(a in OrganizationsUsersAccess, where: true)")

    for source <- [
          "Repo.query!(\"select * from organizations_users\")",
          "from(u in User, preload: [:organizations])",
          "from(u in User, preload: [organizations: o])",
          "Repo.preload(user, organizations: :network)",
          "Repo.preload(organization, :users)",
          "from(o in Organization, join: u in assoc(o, :users))"
        ] do
      assert [_] = violations("x.ex", source), source
    end
  end

  defp violations(path, source) do
    lines = String.split(source, "\n")
    indexed = Enum.with_index(lines)

    for {line, index} <- indexed,
        not String.starts_with?(String.trim_leading(line), "#"),
        Enum.any?(@patterns, &Regex.match?(&1, line)),
        not marked?(lines, index),
        not scoped?(lines, index) do
      "#{path}:#{index + 1}: #{String.trim(line)}"
    end
  end

  # The marker is on the line or up to three lines above it (the comment
  # goes above the statement that starts the query).
  defp marked?(lines, index) do
    lines
    |> Enum.slice(max(index - 3, 0)..index)
    |> Enum.any?(&String.contains?(&1, @marker))
  end

  # The statement: the line and those after it up to a blank line.
  defp scoped?(lines, index) do
    lines
    |> Enum.drop(index)
    |> Enum.take_while(&(String.trim(&1) != ""))
    |> Enum.take(20)
    |> Enum.any?(fn line -> Enum.any?(@scopes, &String.contains?(line, &1)) end)
  end
end
