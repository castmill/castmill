defmodule Castmill.OrganizationsUsersScopeTest do
  @moduledoc """
  Temporary and support memberships stop giving access at `expires_at`
  because every read of organizations_users is restricted to active
  memberships (`OrganizationsUsers.active/1` or `active_membership?/1`).
  This test fails when code in lib/ reads the table without that scope.

  A query that must see every membership (writes, cleanups, account
  deletion judging all memberships at one instant) is marked with a
  `# membership-scope: all` comment, with the reason, from three lines above
  the statement up to the line of the read.

  Each file is parsed and every statement is checked as a whole, with the
  file's aliases resolved, so a read split across lines, piped or made
  through an alias is found, and a scope only counts in the same statement.
  """
  use ExUnit.Case, async: true

  @marker "membership-scope: all"

  # Local calls that scope the query.
  @scopes [:active_membership?]
  # Remote calls on OrganizationsUsers that scope the query.
  @scoped_calls [:active, :active_membership?]
  # Remote calls on OrganizationsUsers that start an unscoped query.
  @unscoped_calls [:base_query]
  @sql ~r/\b(from|join)\s+organizations_users\b/i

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
             OrganizationsUsers
             |> where([ou], ou.user_id == ^id)
             |> OrganizationsUsers.active()
             |> Repo.all()
             """)

    assert [] =
             violations("x.ex", """
             # membership-scope: all (cleanup)
             from(ou in OrganizationsUsers, where: ou.user_id == ^id)
             """)

    assert [] =
             violations("x.ex", """
             Repo.exists?(
               # membership-scope: all (the locked row)
               from(ou in OrganizationsUsers, where: ou.user_id == ^id)
             )
             """)

    assert [] = violations("x.ex", "from(a in OrganizationsUsersAccess, where: true)")

    assert [] =
             violations("x.ex", """
             %OrganizationsUsers{}
             |> OrganizationsUsers.changeset(attrs)
             |> Repo.insert()
             """)

    for source <- [
          "Repo.query!(\"select * from organizations_users\")",
          "from(u in User, preload: [:organizations])",
          "from(u in User, preload: [organizations: o])",
          "Repo.preload(user, organizations: :network)",
          "Repo.preload(organization, :users)",
          "from(o in Organization, join: u in assoc(o, :users))",
          "OrganizationsUsers.base_query() |> Repo.all()",
          # Split across lines, piped, aliased or fully qualified.
          "Repo.get_by(\n  OrganizationsUsers,\n  user_id: id\n)",
          "from(ou in\n  OrganizationsUsers, where: ou.user_id == ^id)",
          "OrganizationsUsers\n|> where([ou], ou.user_id == ^id)\n|> Repo.all()",
          "OrganizationsUsers |> Repo.all()",
          "Repo.all(Castmill.Organizations.OrganizationsUsers)",
          "alias Castmill.Organizations.OrganizationsUsers, as: OU\nRepo.all(from(ou in OU))",
          "alias Castmill.Organizations.{Organization, OrganizationsUsers}\nRepo.all(OrganizationsUsers)",
          "alias Castmill.Organizations\nRepo.all(Organizations.OrganizationsUsers)",
          "Repo.preload(user,\n  :organizations)",
          "user |> Repo.preload(:organizations)",
          "User |> preload(:organizations) |> Repo.all()",
          "from(ou in \"organizations_users\", select: ou.user_id)",
          "Ecto.assoc(user, :organizations) |> Repo.all()",
          "Repo.all(Ecto.assoc(organization, :users))",
          "alias Castmill.Organizations.OrganizationsUsers, as: OU, warn: false\nRepo.all(OU)",
          # A scope in another statement does not scope this one.
          "def f(id) do\n  q = from(ou in OrganizationsUsers, where: ou.user_id == ^id)\n  foo |> OrganizationsUsers.active()\n  Repo.all(q)\nend",
          # Nor does a scope inside a nested function body.
          "Repo.all(OrganizationsUsers) |> Enum.filter(fn ou -> active_membership?(ou) end)"
        ] do
      assert [_] = violations("x.ex", source), source
    end
  end

  # The file is parsed and every statement (each expression of a body: a
  # module, a function, a do/else block or a `->` clause) is checked as a
  # whole, so a read split across lines, piped, or through an alias is
  # found, and a scope only counts in the statement that reads.
  defp violations(path, source) do
    {:ok, ast, comments} =
      Code.string_to_quoted_with_comments(source,
        file: path,
        columns: true,
        token_metadata: true
      )

    markers =
      for %{line: line, text: text} <- comments, String.contains?(text, @marker), do: line

    aliases = aliases(ast)

    ast
    |> body()
    |> Enum.reject(&scoped?(&1, aliases))
    |> Enum.flat_map(fn statement ->
      {first, last} = lines(statement)

      for {line, read} <- reads(statement, aliases),
          not marked?(markers, first, line || last) do
        "#{path}:#{line || first}: #{read}"
      end
    end)
  end

  # The marker is on a comment from three lines above the statement up to
  # the line of the read (the statement's last line when the read, such as
  # a keyword, has no line of its own).
  defp marked?(markers, first, line), do: Enum.any?(markers, &(&1 >= first - 3 and &1 <= line))

  defp body({:__block__, _, exprs}), do: Enum.flat_map(exprs, &statement/1)
  defp body(nil), do: []
  defp body(expr), do: statement(expr)

  # The statement without its nested bodies, which are statements too.
  defp statement(expr) do
    {own, nested} =
      Macro.prewalk(expr, [], fn
        {:->, meta, [args, body]}, acc ->
          {{:->, meta, [args, nil]}, [body | acc]}

        {key, body}, acc when key in [:do, :else, :after, :rescue, :catch] ->
          {{key, nil}, [body | acc]}

        # Documentation is prose, not queries.
        {:@, _, [{doc, _, _}]}, acc when doc in [:doc, :moduledoc, :typedoc] ->
          {nil, acc}

        node, acc ->
          {node, acc}
      end)

    [own | nested |> Enum.reverse() |> Enum.flat_map(&body/1)]
  end

  # The statement's first and last lines (a pipeline's own line is that of
  # its first `|>`, so every node is looked at).
  defp lines(statement) do
    statement
    |> Macro.prewalk([], fn
      {_, meta, _} = node, acc when is_list(meta) ->
        {node, List.wrap(meta[:line]) ++ List.wrap(meta[:closing][:line]) ++ acc}

      node, acc ->
        {node, acc}
    end)
    |> elem(1)
    |> Enum.min_max(fn -> {1, 1} end)
  end

  # Every unscoped read in the statement as {line, description}.
  defp reads(statement, aliases) do
    statement
    |> Macro.prewalk([], fn node, acc -> read(node, aliases, acc) end)
    |> elem(1)
    |> Enum.reverse()
  end

  # A read names the table as a query source: the right side of `in`, the
  # start of a pipeline, or the first argument of a Repo function or of a
  # local call (Ecto.Query macros such as from/1, where/3 or subquery/1).
  # Other uses of the module (structs, changesets, remote calls on it,
  # aliases, a quota key) are not reads. base_query/0 is an unscoped read.
  defp read({directive, _, _}, _aliases, acc) when directive in [:alias, :import, :require],
    do: {nil, acc}

  defp read({:%, meta, [_module, fields]}, _aliases, acc), do: {{:%, meta, [nil, fields]}, acc}

  defp read({:in, meta, [_, source]} = node, aliases, acc),
    do: {node, source(source, meta, node, aliases, acc)}

  defp read({:|>, meta, [source, _]} = node, aliases, acc),
    do: {node, source(source, meta, node, aliases, acc)}

  defp read({{:., _, [module, :preload]}, meta, [first | _] = args} = node, aliases, acc) do
    # Repo.preload/2,3 and Ecto.Query.preload/2,3, also piped
    acc = if repo?(module), do: source(first, meta, node, aliases, acc), else: acc

    if membership_association?(args),
      do: {node, [{meta[:line], Macro.to_string(node)} | acc]},
      else: {node, acc}
  end

  # Ecto.assoc/2,3 reads like the query assoc/2 macro.
  defp read({{:., _, [{:__aliases__, _, [:Ecto]}, :assoc]}, meta, args} = node, aliases, acc)
       when is_list(args) and args != [] do
    {_, acc} = read({:assoc, meta, args}, aliases, acc)
    {node, acc}
  end

  defp read({{:., _, [module, fun]}, meta, args} = node, aliases, acc) do
    acc =
      cond do
        fun in @unscoped_calls and schema?(module, aliases) ->
          [{meta[:line], Macro.to_string(node)} | acc]

        repo?(module) and is_list(args) and args != [] ->
          source(hd(args), meta, node, aliases, acc)

        true ->
          acc
      end

    {node, acc}
  end

  defp read({:join_through, "organizations_users"} = node, _aliases, acc),
    do: {node, [{nil, "join_through: \"organizations_users\""} | acc]}

  defp read({fun, meta, [first | _] = args} = node, aliases, acc)
       when fun in [:assoc, :preload] and is_list(meta) do
    acc = source(first, meta, node, aliases, acc)

    if membership_association?(args),
      do: {node, [{meta[:line], Macro.to_string(node)} | acc]},
      else: {node, acc}
  end

  defp read({:preload, association} = node, _aliases, acc) do
    if membership_association?(association),
      do: {node, [{nil, "preload: " <> Macro.to_string(association)} | acc]},
      else: {node, acc}
  end

  defp read({fun, meta, [source | _]} = node, aliases, acc)
       when is_atom(fun) and is_list(meta) and fun not in [:__aliases__, :.],
       do: {node, source(source, meta, node, aliases, acc)}

  defp read(string, _aliases, acc) when is_binary(string) do
    if Regex.match?(@sql, string),
      do: {string, [{nil, inspect(string)} | acc]},
      else: {string, acc}
  end

  defp read(node, _aliases, acc), do: {node, acc}

  # Adds the read when `source` is OrganizationsUsers or its table name.
  defp source(source, meta, node, aliases, acc) do
    if source == "organizations_users" or schema?(source, aliases) do
      line = if is_tuple(source), do: elem(source, 1)[:line], else: meta[:line]
      [{line, Macro.to_string(node)} | acc]
    else
      acc
    end
  end

  defp repo?({:__aliases__, _, segments}),
    do: List.last(segments) == :Repo or segments == [:Ecto, :Query]

  defp repo?(_), do: false

  # User.organizations and Organization.users go through the table; this
  # also catches other schemas' associations of these names, which are
  # marked when they do not.
  defp membership_association?(association) do
    association
    |> Macro.prewalk(false, fn
      name, _ when name in [:organizations, :users] -> {name, true}
      {name, _} = node, _ when name in [:organizations, :users] -> {node, true}
      node, found -> {node, found}
    end)
    |> elem(1)
  end

  defp scoped?(statement, aliases) do
    statement
    |> Macro.prewalk(false, fn
      {fun, _, args} = node, _ when fun in @scopes and is_list(args) ->
        {node, true}

      {{:., _, [module, fun]}, _, _} = node, found ->
        {node, found or (fun in @scoped_calls and schema?(module, aliases))}

      node, found ->
        {node, found}
    end)
    |> elem(1)
  end

  # Whether a module reference names OrganizationsUsers, with the file's
  # aliases expanded.
  defp schema?({:__aliases__, _, [first | rest]}, aliases),
    do: List.last(Map.get(aliases, first, [first]) ++ rest) == :OrganizationsUsers

  defp schema?(_, _), do: false

  # The file's aliases as %{short_name => full segments}, including
  # `as:` and multi-alias forms.
  defp aliases(ast) do
    ast
    |> Macro.prewalk(%{}, fn
      {:alias, _, [{{:., _, [{:__aliases__, _, base}, :{}]}, _, modules} | _]} = node, acc ->
        acc =
          for {:__aliases__, _, segments} <- modules, into: acc do
            {List.last(segments), base ++ segments}
          end

        {node, acc}

      {:alias, _, [{:__aliases__, _, segments} | opts]} = node, acc ->
        name =
          case Keyword.get(List.flatten(opts), :as) do
            {:__aliases__, _, [name]} -> name
            _ -> List.last(segments)
          end

        {node, Map.put(acc, name, segments)}

      node, acc ->
        {node, acc}
    end)
    |> elem(1)
  end
end
