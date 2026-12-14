defmodule Castmill.Widgets.Authoring.Ops do
  @moduledoc """
  The operation language of widget drafts, shared by the designer, the server and
  MCP (see `agents/systems/WIDGET-AUTHORING.md`). Pure functions over a draft
  document (`Castmill.Widgets.WidgetDraft.document/1`).

  Ops are a JSON Patch (RFC 6902) subset: `add`, `remove`, `replace`, `move`,
  `copy` and `test`. A path (and `from`) is a JSON pointer into the document
  (`/template/components/0/style/color`, `/fixtures/0/data/title`) or a node
  address: `node:<$id>` or `node:<$id>/<pointer>` (`node:k3f9a2/style/color`),
  resolved against the document as it is when the op runs.

  Every template node carries a stable, unique `$id`, managed here: ops can't
  write `$id` keys, and nodes that `add`, `copy` or `replace` put in the template
  get a new `$id` when they have none or a taken one (a copy never steals the
  original's). The asset manifest (`/assets`) is read-only: the asset API manages it.

  Ops can't grow a document past a budget: 8,000,000 bytes of JSON and a
  template of as many nodes as fit in the template size limit (lint
  `limits.templateBytes` over the bytes of a node with its `$id`), nested at
  most `limits.templateDepth` levels deep. Each op is
  checked against it from the sizes of what it adds and removes (a move onto
  itself neither), before it runs, so a few ops can't build a huge document
  (copies of a value into itself double it). Ops that shrink a document
  already over budget still apply.

  A batch has at most `limits.opsPerBatch` ops. Ops that don't write where
  nodes are reuse the template's node index instead of scanning it again, and
  the nodes a batch scans (the template's nodes, for each op that adds, moves
  or removes nodes) are at most `limits.nodeScansPerBatch`.

  Besides the new document, applying ops returns the keys they wrote and read,
  which `Castmill.Widgets.Authoring` compares to rebase writes based on an older
  revision: a write commutes with the writes since its base when none of its keys
  is a prefix of (or equal to) one of theirs. A key is the JSON pointer of what
  was written or read, anchored to the deepest template node containing it
  (`#k3f9a2/style/color`, `#k3f9a2` for the whole node, `/settings/aspect_ratio`
  outside the template), so edits to a node commute with moves of it. A change
  that shifts an array (an `add` or `remove` of an element) writes the whole
  array (`#<parent $id>/components`), and overwriting or removing a value writes
  its position (the array of an element) and every node inside it, as does a
  `move` for the nodes it takes out of the template. Reads are
  what an op depends on without changing it: `test` and `copy` sources with the
  nodes inside them, and the positions its path goes through: every array an
  index goes through and every template node a JSON pointer goes through
  (paths written against an older revision may now reach something else; node
  addresses don't).
  """

  alias Castmill.Widgets.{TemplateLint, WidgetDraft}

  @read_only_sections ["assets"]
  @id_pattern ~r/^[A-Za-z0-9_-]{1,32}$/
  # The document budget (see the moduledoc). The bytes are the API's request
  # body limit; the nodes those of a template within its size limit, as every
  # node takes at least `{"$id":"<8 characters>"}`.
  @max_bytes 8_000_000
  @node_bytes 18
  # The JSON of a `$id` value `new_id/1` makes: eight characters, quoted.
  @id_bytes 10
  @max_nodes div(TemplateLint.table()["limits"]["templateBytes"], @node_bytes)
  # Template nodes nest at most as deep as lint allows a template's JSON, so
  # paths to them (`nodes/1`) stay short.
  @max_depth TemplateLint.table()["limits"]["templateDepth"]
  # A batch applies at most this many ops: each op that changes where the
  # template's nodes are scans it, while the draft is locked.
  @max_ops TemplateLint.table()["limits"]["opsPerBatch"]
  # And scans at most this many template nodes: the work of a batch of ops
  # that add, move or remove nodes is their count times the template's size.
  @max_scans TemplateLint.table()["limits"]["nodeScansPerBatch"]
  # The process dictionary keys of the `skeleton/1` kept while ops apply and
  # of the nodes scanned for it.
  @memo {__MODULE__, :skeleton}
  @scans {__MODULE__, :scans}

  @doc """
  Applies `ops` in order. Returns `{:ok, %{document, touched, reads, assigned_ids}}`
  (`touched`: the keys written, `reads`: the other keys read, `assigned_ids`: the
  `$id`s given to new nodes), or `{:error, {:invalid_op, index, message}}` for the
  first op that fails. A batch has at most `limits.opsPerBatch` ops.
  """
  def apply_ops(_document, ops) when is_list(ops) and length(ops) > @max_ops,
    do: {:error, {:invalid_op, nil, "a batch can have at most #{@max_ops} ops"}}

  def apply_ops(document, ops) when is_list(ops) do
    # The template's skeleton is kept while its nodes stay where they are, so
    # ops that don't move, add or remove nodes (most of a batch) don't scan it.
    Process.put(@memo, nil)
    Process.put(@scans, 0)

    try do
      reduce_ops(document, ops)
    after
      Process.delete(@memo)
      Process.delete(@scans)
    end
  end

  def apply_ops(_document, _ops), do: {:error, {:invalid_op, nil, "ops must be a list"}}

  defp reduce_ops(document, ops) do
    ops
    |> Enum.with_index()
    |> Enum.reduce_while({:ok, document, json_bytes(document), [], [], []}, fn {op, index},
                                                                               {:ok, doc, bytes,
                                                                                writes, reads,
                                                                                ids} ->
      # The keys are gathered in reverse, as appending to them would copy
      # them on every op.
      with {:ok, bytes} <- budget(doc, bytes, op),
           {:ok, doc, op_writes, op_reads, op_ids} <- apply_op(doc, op),
           :ok <- scan_budget() do
        {:cont,
         {:ok, doc, bytes, Enum.reverse(op_writes, writes), Enum.reverse(op_reads, reads),
          Enum.reverse(op_ids, ids)}}
      else
        {:error, message} -> {:halt, {:error, {:invalid_op, index, message}}}
      end
    end)
    |> case do
      {:ok, doc, _bytes, writes, reads, ids} ->
        writes = writes |> Enum.reverse() |> Enum.uniq()
        reads = reads |> Enum.reverse() |> Enum.uniq()

        {:ok,
         %{
           document: doc,
           touched: writes,
           reads: reads -- writes,
           assigned_ids: Enum.reverse(ids)
         }}

      error ->
        error
    end
  end

  @doc """
  Checks a whole document, as a new draft gets it, against the budget ops keep
  (see the moduledoc), counting the `$id` that `assign_ids/1` will give each
  node without a valid, unique one. Returns `:ok` or `{:error, message}`.
  """
  def check_budget(document) do
    template = document["template"]
    nodes = within_depth?(template) && nodes(template)

    cond do
      nodes == false ->
        {:error, "the template would nest nodes more than #{@max_depth} levels deep"}

      length(nodes) > @max_nodes ->
        {:error, "the template would exceed #{@max_nodes} nodes"}

      json_bytes(document) + id_bytes(for({_segs, node} <- nodes, do: node), MapSet.new()) >
          @max_bytes ->
        {:error, "the draft would exceed #{@max_bytes} bytes"}

      true ->
        :ok
    end
  end

  @doc """
  Checks one `op` on `document` against the budget, as `apply_ops/2` does: only
  an op that grows a document past it is refused. For the writes the server
  makes for an op of its own (the asset manifest, the synced description).
  Returns `:ok` or `{:error, message}`.
  """
  def check_budget(document, op) do
    with {:ok, _bytes} <- budget(document, json_bytes(document), op), do: :ok
  end

  # The JSON bytes the `$id`s `ensure_ids/4` gives `nodes` (none for those that
  # keep a valid `$id` not in `taken`, nor already kept by an earlier one) add.
  defp id_bytes(nodes, taken) do
    {bytes, _taken} =
      Enum.reduce(nodes, {0, taken}, fn node, {bytes, taken} ->
        if free_id?(node["$id"], taken),
          do: {bytes, MapSet.put(taken, node["$id"])},
          else: {bytes + new_id_bytes(node), taken}
      end)

    bytes
  end

  # A new `$id` (`new_id/1`, always eight characters) replaces the value of the
  # node's `$id` or is added as a member, with a comma when it has others.
  defp new_id_bytes(%{"$id" => old}), do: @id_bytes - json_bytes(old)
  defp new_id_bytes(node), do: json_bytes("$id") + 1 + @id_bytes + separator(map_size(node))

  defp apply_op(doc, %{"op" => "add", "path" => path} = op) when is_map_key(op, "value") do
    with {:ok, segs, fixed} <- target(doc, path),
         {:ok, new_doc, landed, written} <- add(doc, segs, op["value"]) do
      new_doc = edited(doc, segs, new_doc)
      ensure_ids(new_doc, landed, writes(doc, segs, written), index_reads(doc, segs, fixed))
    end
  end

  defp apply_op(doc, %{"op" => "remove", "path" => path}) do
    with {:ok, segs, fixed} <- target(doc, path),
         {:ok, new_doc} <- remove(doc, segs) do
      {:ok, edited(doc, segs, new_doc), overwrites(doc, segs), index_reads(doc, segs, fixed), []}
    end
  end

  defp apply_op(doc, %{"op" => "replace", "path" => path} = op) when is_map_key(op, "value") do
    with {:ok, segs, fixed} <- target(doc, path),
         {:ok, _old} <- fetch(doc, segs),
         {:ok, new_doc} <- update_parent(doc, segs, &put_existing(&1, &2, op["value"])) do
      new_doc = edited(doc, segs, new_doc)
      ensure_ids(new_doc, segs, overwrites(doc, segs), index_reads(doc, segs, fixed))
    end
  end

  defp apply_op(doc, %{"op" => "move", "from" => from, "path" => path}) do
    with {:ok, from_segs, from_fixed} <- target(doc, from),
         {:ok, value} <- fetch(doc, from_segs),
         {:ok, to_segs, to_fixed} <- target(doc, path),
         :ok <- not_into_itself(from_segs, to_segs) do
      # Moving a value onto itself changes nothing (RFC 6902); removing it
      # first could take away the node the destination address names.
      if from_segs == to_segs,
        do:
          {:ok, doc, [],
           index_reads(doc, from_segs, from_fixed) ++ index_reads(doc, to_segs, to_fixed), []},
        else: move(doc, from_segs, from_fixed, value, path)
    end
  end

  defp apply_op(doc, %{"op" => "copy", "from" => from, "path" => path}) do
    with {:ok, from_segs, from_fixed} <- locate(doc, from),
         {:ok, value} <- fetch(doc, from_segs),
         {:ok, to_segs, to_fixed} <- target(doc, path),
         {:ok, new_doc, landed, added} <- add(doc, to_segs, value) do
      new_doc = edited(doc, to_segs, new_doc)

      reads =
        subtree(doc, from_segs) ++
          index_reads(doc, from_segs, from_fixed) ++
          index_reads(doc, to_segs, to_fixed)

      ensure_ids(new_doc, landed, writes(doc, to_segs, added), reads)
    end
  end

  defp apply_op(doc, %{"op" => "test", "path" => path} = op) when is_map_key(op, "value") do
    with {:ok, segs, fixed} <- locate(doc, path),
         {:ok, value} <- fetch(doc, segs) do
      if value == op["value"],
        do: {:ok, doc, [], subtree(doc, segs) ++ index_reads(doc, segs, fixed), []},
        else: {:error, "test failed at #{path}"}
    end
  end

  defp apply_op(_doc, %{"op" => op}) when op in ~w(add remove replace move copy test),
    do: {:error, "#{op} is missing its path, from or value"}

  defp apply_op(_doc, _op),
    do: {:error, "op must be add, remove, replace, move, copy or test"}

  # --- Budget -------------------------------------------------------------------

  # The document's JSON size (an estimate, `bytes` before the op) after `op`, or
  # an error when the op would grow the document past the budget. Computed from
  # what the op adds and removes, before it runs. Ops that fail to resolve are
  # left to `apply_op/2`.
  defp budget(doc, bytes, op) do
    {added, removed} = change(doc, op)

    new_bytes =
      bytes +
        Enum.sum(
          # Nodes written to the template may get a new `$id`.
          for {value, key, _nodes, id_bytes} <- added,
              do: json_bytes(value) + key + id_bytes
        ) -
        Enum.sum(for {removed_bytes, _nodes} <- removed, do: removed_bytes)

    nodes = tuple_size(skeleton(doc["template"]).nodes)

    new_nodes =
      nodes + Enum.sum(for {_value, _key, added_nodes, _ids} <- added, do: added_nodes) -
        Enum.sum(for {_bytes, removed_nodes} <- removed, do: removed_nodes)

    cond do
      :too_deep in added ->
        {:error, "the template would nest nodes more than #{@max_depth} levels deep"}

      new_bytes > bytes and new_bytes > @max_bytes ->
        {:error, "the draft would exceed #{@max_bytes} bytes"}

      new_nodes > nodes and new_nodes > @max_nodes ->
        {:error, "the template would exceed #{@max_nodes} nodes"}

      true ->
        {:ok, new_bytes}
    end
  end

  # What `op` adds, as `addition/4`s, and removes, as `removal/3`s.
  defp change(doc, %{"op" => op, "path" => path} = op_map)
       when op in ~w(add replace) and is_map_key(op_map, "value") do
    case locate(doc, path) do
      {:ok, segs, _fixed} ->
        {[addition(doc, segs, op_map["value"], op == "add")], replaced(doc, segs, op == "add")}

      _ ->
        {[], []}
    end
  end

  defp change(doc, %{"op" => "remove", "path" => path}) do
    case locate(doc, path) do
      {:ok, segs, _fixed} -> {[], replaced(doc, segs, false)}
      _ -> {[], []}
    end
  end

  defp change(doc, %{"op" => op, "from" => from, "path" => path}) when op in ~w(copy move) do
    # A move writes to the document without its source (RFC 6902), and both
    # overwrite the value at their destination. A move onto itself changes
    # nothing (`apply_op/2`).
    with {:ok, from_segs, _} <- locate(doc, from),
         false <- op == "move" and match?({:ok, ^from_segs, _}, locate(doc, path)),
         {:ok, value} <- fetch(doc, from_segs),
         {:ok, base, moved} <- move_source(doc, op, from_segs, value),
         {:ok, segs, _} <- locate(base, path) do
      {[addition(base, segs, value, true)], moved ++ replaced(base, segs, true)}
    else
      _ -> {[], []}
    end
  end

  defp change(_doc, _op), do: {[], []}

  defp scan_budget do
    if Process.get(@scans, 0) <= @max_scans,
      do: :ok,
      else: {:error, "the batch changes the nodes of this template too often; split it"}
  end

  defp move_source(doc, "move", from_segs, value) do
    with {:ok, base} <- remove(doc, from_segs),
         do: {:ok, edited(doc, from_segs, base), [removal(doc, from_segs, value)]}
  end

  defp move_source(doc, _op, _from_segs, _value), do: {:ok, doc, []}

  # The value at `segs` that a write there removes (as a `removal/3`), if any:
  # none when it `inserts` into an array.
  defp replaced(doc, segs, inserts) do
    {parent_segs, _last} = Enum.split(segs, -1)

    with false <- inserts and match?({:ok, list} when is_list(list), fetch(doc, parent_segs)),
         {:ok, value} <- fetch(doc, segs) do
      [removal(doc, segs, value)]
    else
      _ -> []
    end
  end

  # The JSON bytes (with its key and separator, as `key_bytes/3` counts them
  # for what is added) and template nodes of `doc` that removing `value` at
  # `segs` takes away.
  defp removal(doc, segs, value) do
    {json_bytes(value) + key_bytes(doc, segs, false), length(inner(doc["template"], segs))}
  end

  # What the value at `segs` of `doc` takes besides its JSON: an object member
  # its key as JSON (quoted and escaped) and colon, and either a comma when its
  # container holds other members (written there, or removed from there, when
  # an array element `inserts`). A container of n members has n - 1 commas, so
  # the only member of one has none: adds, replacements and removals count the
  # size exactly and the estimate can't drift from the real size.
  defp key_bytes(doc, segs, inserts) do
    {parent_segs, [last]} = Enum.split(segs, -1)

    case fetch(doc, parent_segs) do
      {:ok, list} when is_list(list) ->
        separator(length(list) - if(inserts, do: 0, else: 1))

      {:ok, map} when is_map(map) ->
        json_bytes(last) + 1 +
          separator(map_size(map) - if(is_map_key(map, last), do: 1, else: 0))

      _ ->
        json_bytes(last) + 2
    end
  end

  defp separator(others), do: if(others > 0, do: 1, else: 0)

  # What writing `value` at `segs` of `doc` (where it `inserts`, as for
  # `key_bytes/3`) adds: `{value, key_bytes/3, nodes, id_bytes/2}`, with the
  # template nodes it brings (those of a node where `nodes/1` finds one, or of
  # each node in a `components` array of a node; values elsewhere, such as a
  # node's `style` or `opts`, bring none) and the bytes of the new `$id`s
  # `ensure_ids/4` gives them: all but one per valid `$id` the template doesn't
  # keep elsewhere get one, so moved nodes cost none. `:too_deep` when the nodes would nest
  # deeper than the depth limit, checked before any path to them is built.
  defp addition(doc, segs, value, inserts) do
    {parent, last} = Enum.split(segs, -1)

    roots =
      cond do
        node_slot?(doc, segs) -> [value]
        last == ["components"] and is_list(value) and node_at?(doc, parent) -> value
        true -> []
      end

    # A node slot's path names a node level with each `component(s)`.
    levels = @max_depth - Enum.count(segs, &(&1 in ["component", "components"]))

    cond do
      not Enum.all?(roots, &within_depth?(&1, levels)) ->
        :too_deep

      roots == [] ->
        {value, key_bytes(doc, segs, inserts), 0, 0}

      true ->
        overwrites = replaced(doc, segs, inserts) != []

        taken = taken_ids(doc, segs, overwrites)
        nodes = for root <- roots, {_segs, node} <- walk(root, [], []), do: node
        {value, key_bytes(doc, segs, inserts), length(nodes), id_bytes(nodes, taken)}
    end
  end

  # Whether a value written at `segs` of `doc` is where `walk/3` finds a node:
  # the template, a node's `component`, or an element of its `components` array.
  defp node_slot?(_doc, ["template"]), do: true

  defp node_slot?(doc, segs) do
    case Enum.split(segs, -2) do
      {node, ["components", _index]} ->
        node_at?(doc, node) and
          match?({:ok, list} when is_list(list), fetch(doc, node ++ ["components"]))

      {_, [_, "component"]} ->
        node_at?(doc, Enum.drop(segs, -1))

      _ ->
        false
    end
  end

  defp node_at?(doc, segs), do: node_slot?(doc, segs) and match?({:ok, %{}}, fetch(doc, segs))

  defp json_bytes(value), do: value |> Jason.encode_to_iodata!() |> IO.iodata_length()

  defp move(doc, from_segs, from_fixed, value, path) do
    with {:ok, removed_doc} <- remove(doc, from_segs),
         removed_doc = edited(doc, from_segs, removed_doc),
         # The destination is resolved again once the value is removed (RFC 6902).
         {:ok, to_segs, to_fixed} <- target(removed_doc, path),
         {:ok, new_doc, landed, added} <- add(removed_doc, to_segs, value) do
      new_doc = edited(removed_doc, to_segs, new_doc)

      # Moved nodes keep their $ids, unless the value came from outside the
      # template with ids the template already has. Nodes moved out of the
      # template are gone from it, so the move writes them too.
      ensure_ids(
        new_doc,
        landed,
        [slot(doc, from_segs) | gone_nodes(doc, from_segs, new_doc)] ++
          writes(removed_doc, to_segs, added),
        index_reads(doc, from_segs, from_fixed) ++ index_reads(removed_doc, to_segs, to_fixed)
      )
    end
  end

  defp not_into_itself(from, to) do
    if from != to and prefix?(from, to),
      do: {:error, "can't move a value into itself"},
      else: :ok
  end

  # --- Paths and keys -------------------------------------------------------------

  @doc """
  Resolves a path (JSON pointer or node address) to its segments in `document`.
  """
  def resolve(document, path) do
    with {:ok, segs, _fixed} <- locate(document, path), do: {:ok, segs}
  end

  # The segments of a path and how many leading ones a node address fixed
  # (0 for JSON pointers).
  defp locate(document, "node:" <> address) do
    {id, pointer} =
      case String.split(address, "/", parts: 2) do
        [id] -> {id, ""}
        [id, rest] -> {id, "/" <> rest}
      end

    with {:ok, sub} <- parse_pointer(pointer) do
      case skeleton(document["template"]).ids do
        %{^id => segs} -> {:ok, segs ++ sub, length(segs)}
        _ -> {:error, "no node with $id #{id}"}
      end
    end
  end

  defp locate(_document, pointer) when is_binary(pointer) do
    case parse_pointer(pointer) do
      {:ok, [section | _] = segs} ->
        if section in WidgetDraft.sections(),
          do: {:ok, segs, 0},
          else: {:error, "unknown draft section #{section}"}

      {:ok, []} ->
        {:error, "ops can't replace the whole draft"}

      error ->
        error
    end
  end

  defp locate(_document, _path), do: {:error, "path must be a string"}

  # A path an op writes: never a $id or the read-only asset manifest.
  defp target(doc, path) do
    with {:ok, segs, fixed} <- locate(doc, path) do
      cond do
        hd(segs) in @read_only_sections -> {:error, "#{hd(segs)} is managed by the asset API"}
        "$id" in segs -> {:error, "$id is managed by the server"}
        true -> {:ok, segs, fixed}
      end
    end
  end

  defp parse_pointer(""), do: {:ok, []}

  defp parse_pointer("/" <> rest) do
    {:ok,
     rest
     |> String.split("/")
     |> Enum.map(&(&1 |> String.replace("~1", "/") |> String.replace("~0", "~")))}
  end

  defp parse_pointer(pointer), do: {:error, "invalid path #{pointer}"}

  @doc "The JSON pointer of path segments."
  def pointer(segs),
    do:
      Enum.map_join(
        segs,
        &("/" <> (&1 |> String.replace("~", "~0") |> String.replace("/", "~1")))
      )

  # The key of path segments in `doc`: anchored to the deepest template node
  # containing them.
  defp key(doc, ["template" | _] = segs) do
    case deepest(doc["template"], segs) do
      {node_segs, id} when is_binary(id) ->
        "#" <> id <> pointer(Enum.drop(segs, length(node_segs)))

      _ ->
        pointer(segs)
    end
  end

  defp key(_doc, segs), do: pointer(segs)

  # The keys of the position of the value at `segs`: the array for an element
  # (its index can shift), else its key anchored to the node containing it (not
  # to the value itself, so replacing a node there writes its position).
  defp slot(doc, segs) do
    {parent, last} = Enum.split(segs, -1)

    case fetch(doc, parent) do
      {:ok, list} when is_list(list) -> key(doc, parent)
      _ -> key(doc, parent) <> pointer(last)
    end
  end

  # The keys of the template nodes at or under `segs`.
  defp inner_nodes(doc, segs),
    do: for({_node_segs, id} when is_binary(id) <- inner(doc["template"], segs), do: "#" <> id)

  # The keys of the template nodes at or under `segs` in `doc` that `new_doc`'s
  # template no longer has.
  defp gone_nodes(doc, segs, new_doc) do
    case inner_nodes(doc, segs) do
      [] -> []
      inner -> inner -- inner_nodes(new_doc, ["template"])
    end
  end

  # The keys a read of the value at `segs` depends on: the value and every node
  # inside it (their keys are anchored to them).
  defp subtree(doc, segs), do: [key(doc, segs) | inner_nodes(doc, segs)]

  # The keys overwriting or removing the value at `segs` writes: its position and
  # every node inside it, so it conflicts with stale edits of those nodes and
  # with stale paths that would now reach what replaced it.
  defp overwrites(doc, segs), do: [slot(doc, segs) | inner_nodes(doc, segs)]

  # The keys an `add` at `segs` touched (`written`: what `add` changed).
  defp writes(doc, segs, written) when written == segs, do: overwrites(doc, segs)
  defp writes(doc, _segs, written), do: [key(doc, written)]

  # The positions a path goes through after the `fixed` segments a node address
  # resolved: every array an index goes through and every template node a JSON
  # pointer goes through, as what is there may have changed since.
  defp index_reads(doc, segs, fixed) do
    %{index: index} = skeleton(doc["template"])

    for i <- (fixed + 1)..length(segs)//1,
        child = Enum.take(segs, i),
        is_map_key(index, child) or
          match?({:ok, list} when is_list(list), fetch(doc, Enum.take(segs, i - 1))),
        do: slot(doc, child)
  end

  @doc """
  Whether two sets of keys overlap: one is a prefix of (or equal to) another.
  The key `""` (the whole draft) overlaps everything.
  """
  def overlap?([], _other), do: false
  def overlap?(_keys, []), do: false

  def overlap?(keys, other) do
    if "" in keys or "" in other do
      true
    else
      # Linear in the keys (not in their pairs): every prefix of the other
      # keys, and the other keys themselves, as reversed segments.
      other = Enum.map(other, &prefixes/1)
      inside = other |> Enum.concat() |> MapSet.new()
      whole = MapSet.new(other, &List.last/1)

      Enum.any?(keys, fn key ->
        [segs | _] = prefixes = key |> prefixes() |> Enum.reverse()
        segs in inside or Enum.any?(prefixes, &(&1 in whole))
      end)
    end
  end

  # The prefixes of a key's segments, shortest first, each reversed (so they
  # share their tails).
  defp prefixes(key), do: key |> String.split("/") |> Enum.scan([], &[&1 | &2])

  defp prefix?(prefix, segs), do: Enum.take(segs, length(prefix)) == prefix

  # --- JSON Patch primitives ------------------------------------------------------

  @doc "The value at `segs` (from `resolve/2`): `{:ok, value}` or `{:error, message}`."
  def fetch(value, []), do: {:ok, value}

  def fetch(map, [key | rest]) when is_map(map) do
    case Map.fetch(map, key) do
      {:ok, child} -> fetch(child, rest)
      :error -> {:error, "path not found"}
    end
  end

  def fetch(list, [key | rest]) when is_list(list) do
    with {:ok, index} <- index(key, length(list) - 1), do: fetch(Enum.at(list, index), rest)
  end

  def fetch(_value, _segs), do: {:error, "path not found"}

  # Adds `value` at `segs`. Returns the document, the segments where the value
  # landed (an appended "-" becomes its index) and what the add touched.
  defp add(doc, segs, value) do
    {parent_segs, [last]} = Enum.split(segs, -1)

    with {:ok, parent} <- fetch(doc, parent_segs) do
      case parent do
        list when is_list(list) ->
          with {:ok, index} <-
                 if(last == "-", do: {:ok, length(list)}, else: index(last, length(list))),
               {:ok, doc} <- update(doc, parent_segs, &{:ok, List.insert_at(&1, index, value)}) do
            {:ok, doc, parent_segs ++ [Integer.to_string(index)], parent_segs}
          end

        map when is_map(map) ->
          with {:ok, doc} <- update(doc, parent_segs, &{:ok, Map.put(&1, last, value)}) do
            {:ok, doc, segs, segs}
          end

        _ ->
          {:error, "path not found"}
      end
    end
  end

  # Removes the value at `segs`.
  defp remove(doc, segs) do
    {parent_segs, [last]} = Enum.split(segs, -1)

    with {:ok, _value} <- fetch(doc, segs) do
      update(doc, parent_segs, fn
        list when is_list(list) -> {:ok, List.delete_at(list, String.to_integer(last))}
        map -> {:ok, Map.delete(map, last)}
      end)
    end
  end

  defp put_existing(list, key, value) when is_list(list) do
    with {:ok, index} <- index(key, length(list) - 1),
         do: {:ok, List.replace_at(list, index, value)}
  end

  defp put_existing(map, key, value) when is_map(map), do: {:ok, Map.put(map, key, value)}

  defp update_parent(doc, segs, fun) do
    {parent_segs, [last]} = Enum.split(segs, -1)
    update(doc, parent_segs, &fun.(&1, last))
  end

  defp update(value, [], fun), do: fun.(value)

  defp update(map, [key | rest], fun) when is_map(map) do
    with {:ok, child} <- fetch(map, [key]),
         {:ok, child} <- update(child, rest, fun),
         do: {:ok, Map.put(map, key, child)}
  end

  defp update(list, [key | rest], fun) when is_list(list) do
    with {:ok, index} <- index(key, length(list) - 1),
         {:ok, child} <- update(Enum.at(list, index), rest, fun),
         do: {:ok, List.replace_at(list, index, child)}
  end

  defp update(_value, _segs, _fun), do: {:error, "path not found"}

  defp index(key, max) do
    with true <- is_binary(key) and Regex.match?(~r/^(0|[1-9][0-9]*)$/, key),
         index when index <= max <- String.to_integer(key) do
      {:ok, index}
    else
      _ -> {:error, "invalid array index #{key}"}
    end
  end

  # --- Template nodes and $ids ----------------------------------------------------

  @doc """
  The template's nodes in traversal order (depth first, children by index), as
  `{segments, node}` with segments from the document root (`["template", ...]`).
  """
  def nodes(template), do: template |> walk(["template"], []) |> Enum.reverse()

  # The template's nodes as `{segments, $id}` in `nodes/1` order (`nodes`, a
  # tuple), the index of each by its segments (`index`) and the segments of the
  # first with each `$id` (`ids`). While `apply_ops/2` runs it is computed once
  # for the templates `edited/3` finds the same nodes in (else every time).
  defp skeleton(template) do
    case Process.get(@memo, :off) do
      {templates, skeleton} = memo when is_list(templates) ->
        if template in templates, do: skeleton, else: new_skeleton(template, memo)

      memo ->
        new_skeleton(template, memo)
    end
  end

  defp new_skeleton(template, memo) do
    nodes = for {segs, node} <- nodes(template), do: {segs, node["$id"]}

    skeleton = %{
      nodes: List.to_tuple(nodes),
      index: nodes |> Enum.with_index() |> Map.new(fn {{segs, _id}, i} -> {segs, i} end),
      ids: nodes |> Enum.reverse() |> Map.new(fn {segs, id} -> {id, segs} end)
    }

    if memo != :off do
      Process.put(@memo, {[template], skeleton})
      Process.put(@scans, Process.get(@scans, 0) + length(nodes))
    end

    skeleton
  end

  # `new_doc`, written at `segs` of `doc`: when that is not where nodes are
  # (`node_position?/2`), its template's nodes are where `doc`'s are, so it
  # shares `doc`'s skeleton. A template that didn't change is the same term,
  # which `in` matches at once; the few kept are those of the current op.
  defp edited(doc, segs, new_doc) do
    with false <- node_position?(doc, segs),
         {templates, skeleton} <- Process.get(@memo),
         true <- doc["template"] in templates do
      Process.put(@memo, {Enum.take([new_doc["template"] | templates], 4), skeleton})
    end

    new_doc
  end

  # Whether `segs` of `doc` is where `walk/3` finds a node, or a node's
  # `components`: only writes there add, move or remove nodes.
  defp node_position?(doc, segs) do
    {parent, last} = Enum.split(segs, -1)
    node_slot?(doc, segs) or (last == ["components"] and node_at?(doc, parent))
  end

  # The skeleton's nodes at or under `segs`: a run of `nodes/1` (depth first)
  # from the node at `segs`, or from the first child of a node's `components`.
  defp inner(template, segs) do
    %{nodes: nodes, index: index} = skeleton(template)

    start =
      case Enum.split(segs, -1) do
        _ when is_map_key(index, segs) -> index[segs]
        {node, ["components"]} when is_map_key(index, node) -> index[node] + 1
        _ -> tuple_size(nodes)
      end

    start
    |> Stream.iterate(&(&1 + 1))
    |> Stream.take_while(&(&1 < tuple_size(nodes) and prefix?(segs, elem(elem(nodes, &1), 0))))
    |> Enum.map(&elem(nodes, &1))
  end

  # The `$id`s of the template's nodes, but those at or under `segs` when the
  # write there `overwrites` them.
  defp taken_ids(doc, segs, overwrites) do
    for {s, id} <- Tuple.to_list(skeleton(doc["template"]).nodes),
        not (overwrites and prefix?(segs, s)),
        into: MapSet.new(),
        do: id
  end

  defp walk(%{} = node, segs, acc) do
    acc = [{segs, node} | acc]

    acc =
      case node["components"] do
        children when is_list(children) ->
          children
          |> Enum.with_index()
          |> Enum.reduce(acc, fn {child, index}, acc ->
            walk(child, segs ++ ["components", Integer.to_string(index)], acc)
          end)

        _ ->
          acc
      end

    case node["component"] do
      %{} = child -> walk(child, segs ++ ["component"], acc)
      _ -> acc
    end
  end

  defp walk(_value, _segs, acc), do: acc

  @doc """
  Whether the template's nodes (as `nodes/1` finds them) nest at most
  `levels` deep (the template depth limit by default). Linear, and looks no
  deeper than that.
  """
  def within_depth?(template, levels \\ @max_depth)

  def within_depth?(%{} = node, levels) when levels > 0 do
    children = if is_list(node["components"]), do: node["components"], else: []

    Enum.all?([node["component"] | children], fn
      %{} = child -> within_depth?(child, levels - 1)
      _ -> true
    end)
  end

  def within_depth?(%{}, _levels), do: false
  def within_depth?(_value, _levels), do: true

  @doc """
  Gives every template node without a valid, unique `$id` a new one. Returns
  `{template, assigned_ids}`.
  """
  def assign_ids(template) do
    {:ok, %{"template" => template}, [], [], ids} =
      ensure_ids(%{"template" => template}, ["template"], [], [])

    {template, ids}
  end

  # New ids for the nodes at or under `segs` that have none or one that is taken,
  # by nodes elsewhere or earlier in the subtree. One traversal (in `nodes/1`
  # order) rebuilds only the nodes on the way to `segs` and under it.
  defp ensure_ids(doc, ["template" | _] = segs, writes, reads) do
    if node_position?(doc, segs),
      do: assign_new_ids(doc, segs, writes, reads),
      else: {:ok, doc, writes, reads, []}
  end

  defp ensure_ids(doc, _segs, writes, reads), do: {:ok, doc, writes, reads, []}

  defp assign_new_ids(doc, segs, writes, reads) do
    taken = taken_ids(doc, segs, true)

    case node_ids(doc["template"], ["template"], segs, taken, []) do
      {_template, _taken, []} ->
        {:ok, doc, writes, reads, []}

      {template, _taken, ids} ->
        {:ok, %{doc | "template" => template}, writes, reads, Enum.reverse(ids)}
    end
  end

  # `node` (at `node_segs`) with ids for it and the nodes under it that are at or
  # under `segs`, new ids prepended to `ids`. Children come like in `walk/3`.
  defp node_ids(%{} = node, node_segs, segs, taken, ids) do
    cond do
      prefix?(segs, node_segs) ->
        {node, taken, ids} = own_id(node, taken, ids)
        children_ids(node, node_segs, segs, taken, ids)

      prefix?(node_segs, segs) ->
        children_ids(node, node_segs, segs, taken, ids)

      true ->
        {node, taken, ids}
    end
  end

  defp node_ids(value, _node_segs, _segs, taken, ids), do: {value, taken, ids}

  defp children_ids(node, node_segs, segs, taken, ids) do
    {node, taken, ids} =
      case node["components"] do
        children when is_list(children) ->
          {children, {taken, ids}} =
            children
            |> Enum.with_index()
            |> Enum.map_reduce({taken, ids}, fn {child, index}, {taken, ids} ->
              child_segs = node_segs ++ ["components", Integer.to_string(index)]
              {child, taken, ids} = node_ids(child, child_segs, segs, taken, ids)
              {child, {taken, ids}}
            end)

          {Map.put(node, "components", children), taken, ids}

        _ ->
          {node, taken, ids}
      end

    case node["component"] do
      %{} = child ->
        {child, taken, ids} = node_ids(child, node_segs ++ ["component"], segs, taken, ids)
        {Map.put(node, "component", child), taken, ids}

      _ ->
        {node, taken, ids}
    end
  end

  defp own_id(node, taken, ids) do
    id = node["$id"]

    if free_id?(id, taken) do
      {node, MapSet.put(taken, id), ids}
    else
      id = new_id(taken)
      {Map.put(node, "$id", id), MapSet.put(taken, id), [id | ids]}
    end
  end

  defp free_id?(id, taken),
    do: is_binary(id) and Regex.match?(@id_pattern, id) and not MapSet.member?(taken, id)

  defp new_id(taken) do
    id = 5 |> :crypto.strong_rand_bytes() |> Base.encode32(case: :lower, padding: false)
    if MapSet.member?(taken, id), do: new_id(taken), else: id
  end

  @doc "The template without `$id`s, as players get it."
  def strip_ids(%{} = node) do
    node
    |> Map.delete("$id")
    |> then(fn
      %{"components" => children} = node when is_list(children) ->
        Map.put(node, "components", Enum.map(children, &strip_ids/1))

      node ->
        node
    end)
    |> then(fn
      %{"component" => %{} = child} = node -> Map.put(node, "component", strip_ids(child))
      node -> node
    end)
  end

  def strip_ids(value), do: value

  @doc """
  The `$id`s of the nodes of `nodes/1` by path, for `node_id_at/2`.
  """
  def node_index(nodes), do: Map.new(nodes, fn {segs, node} -> {segs, node["$id"]} end)

  @doc """
  The `$id` of the deepest node (of `node_index/1`) containing a JSON pointer, or nil:
  one lookup per depth of the pointer, however many nodes there are.
  """
  def node_id_at(index, "/template" <> _ = pointer) when is_map(index) do
    {:ok, segs} = parse_pointer(pointer)

    length(segs)..1//-1
    |> Enum.map(&Enum.take(segs, &1))
    |> Enum.find(&Map.has_key?(index, &1))
    |> then(&index[&1])
  end

  def node_id_at(_index, _pointer), do: nil

  # The deepest node of `template` containing `segs`, as `{segments, $id}`, or nil.
  defp deepest(template, segs) do
    %{nodes: nodes, index: index} = skeleton(template)

    Enum.find_value(length(segs)..1//-1, fn i ->
      with i when is_integer(i) <- index[Enum.take(segs, i)], do: elem(nodes, i)
    end)
  end
end
