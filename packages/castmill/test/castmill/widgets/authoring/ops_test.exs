defmodule Castmill.Widgets.Authoring.OpsTest do
  use ExUnit.Case, async: true

  alias Castmill.Widgets.Authoring.Ops

  @cases Path.expand("../../../../../player/tests/fixtures/widget-ops-cases.json", __DIR__)
  @fixture @cases |> File.read!() |> Jason.decode!()

  defp at(document, pointer) do
    {:ok, segs} = Ops.resolve(document, pointer)

    Enum.reduce_while(segs, {:ok, document}, fn seg, {:ok, value} ->
      case value do
        %{} -> if Map.has_key?(value, seg), do: {:cont, {:ok, value[seg]}}, else: {:halt, :error}
        list when is_list(list) -> fetch_index(list, seg)
        _ -> {:halt, :error}
      end
    end)
  end

  defp fetch_index(list, seg) do
    case Integer.parse(seg) do
      {index, ""} when index < length(list) -> {:cont, {:ok, Enum.at(list, index)}}
      _ -> {:halt, :error}
    end
  end

  defp ids(template), do: for({_segs, node} <- Ops.nodes(template), do: node["$id"])

  # What `fun` returns, as `{:done, result}`, run in a process that is killed
  # once its heap passes `words`.
  defp within_heap(words, fun) do
    {pid, ref} =
      spawn_monitor(fn ->
        Process.flag(:max_heap_size, %{size: words, kill: true, error_logger: false})
        exit({:done, fun.()})
      end)

    receive do
      {:DOWN, ^ref, :process, ^pid, reason} -> reason
    end
  end

  describe "shared cases (same results as the designer's applyOps)" do
    for test_case <- @fixture["cases"] do
      @test_case test_case
      test @test_case["name"] do
        result = Ops.apply_ops(@fixture["document"], @test_case["ops"])

        case @test_case do
          %{"error" => index} ->
            assert {:error, {:invalid_op, ^index, message}} = result
            assert is_binary(message)

          _ ->
            assert {:ok, %{document: document, touched: touched, reads: reads}} = result
            assert touched == @test_case["touched"]
            assert reads == @test_case["reads"]

            for {pointer, value} <- @test_case["values"] || %{} do
              assert at(document, pointer) == {:ok, value}, pointer
            end

            for pointer <- @test_case["absent"] || [] do
              assert at(document, pointer) == :error, pointer
            end
        end
      end
    end
  end

  describe "$ids" do
    setup do
      %{document: @fixture["document"]}
    end

    test "added nodes without $id get unique ones", %{document: document} do
      node = %{
        "type" => "group",
        "components" => [%{"type" => "text", "opts" => %{"text" => "x"}}]
      }

      assert {:ok, %{document: document, assigned_ids: [id1, id2] = assigned}} =
               Ops.apply_ops(document, [
                 %{"op" => "add", "path" => "/template/components/-", "value" => node}
               ])

      assert Enum.all?(assigned, &Regex.match?(~r/^[a-z2-7]{8}$/, &1))
      assert id1 != id2
      assert at(document, "/template/components/2/$id") == {:ok, id1}
      assert at(document, "node:#{id2}/opts/text") == {:ok, "x"}
    end

    test "a copied node gets a new $id; the original keeps its own", %{document: document} do
      assert {:ok, %{document: document, assigned_ids: [new_c]}} =
               Ops.apply_ops(document, [
                 %{"op" => "copy", "from" => "node:c", "path" => "/template/components/0"}
               ])

      assert at(document, "/template/components/0/$id") == {:ok, new_c}
      assert at(document, "/template/components/2/components/0/$id") == {:ok, "c"}
      assert ids(document["template"]) == Enum.uniq(ids(document["template"]))
    end

    test "copying a group renews the $ids of its whole subtree", %{document: document} do
      assert {:ok, %{document: document, assigned_ids: [_, _] = assigned}} =
               Ops.apply_ops(document, [
                 %{"op" => "copy", "from" => "node:b", "path" => "/template/components/-"}
               ])

      refute "b" in assigned or "c" in assigned
      assert length(Enum.uniq(ids(document["template"]))) == 6
    end

    test "added nodes keep free $ids and replaced nodes may keep theirs", %{document: document} do
      assert {:ok, %{document: document, assigned_ids: []}} =
               Ops.apply_ops(document, [
                 %{
                   "op" => "add",
                   "path" => "/template/components/-",
                   "value" => %{"$id" => "free", "type" => "group"}
                 },
                 %{
                   "op" => "replace",
                   "path" => "node:a",
                   "value" => %{"$id" => "a", "type" => "text", "opts" => %{"text" => "new"}}
                 }
               ])

      assert at(document, "node:free/type") == {:ok, "group"}
      assert at(document, "node:a/opts/text") == {:ok, "new"}
    end

    test "a taken or invalid $id is replaced", %{document: document} do
      assert {:ok, %{document: document, assigned_ids: [id1, id2]}} =
               Ops.apply_ops(document, [
                 %{
                   "op" => "add",
                   "path" => "/template/components/-",
                   "value" => %{"$id" => "a", "type" => "group"}
                 },
                 %{
                   "op" => "add",
                   "path" => "/template/components/-",
                   "value" => %{"$id" => "bad id!", "type" => "group"}
                 }
               ])

      assert at(document, "/template/components/0/$id") == {:ok, "a"}
      assert at(document, "/template/components/2/$id") == {:ok, id1}
      assert at(document, "/template/components/3/$id") == {:ok, id2}
    end

    test "a node moved into the template from elsewhere can't duplicate a $id",
         %{document: document} do
      assert {:ok, %{document: document, assigned_ids: [new_id]}} =
               Ops.apply_ops(document, [
                 %{"op" => "copy", "from" => "node:a", "path" => "/fixtures/0/data/saved"},
                 %{
                   "op" => "move",
                   "from" => "/fixtures/0/data/saved",
                   "path" => "/template/components/-"
                 }
               ])

      assert at(document, "/template/components/2/$id") == {:ok, new_id}
      assert ids(document["template"]) == Enum.uniq(ids(document["template"]))
    end

    test "replacing a node also writes the nodes inside it", %{document: document} do
      assert {:ok, %{touched: touched}} =
               Ops.apply_ops(document, [
                 %{"op" => "replace", "path" => "node:b", "value" => %{"type" => "group"}}
               ])

      # A concurrent edit of a node inside the replaced one does not rebase.
      assert Ops.overlap?(touched, ["#c/opts/text"])
    end

    test "assign_ids/1 and strip_ids/1" do
      template = %{
        "type" => "group",
        "components" => [
          %{
            "type" => "paginated-list",
            "opts" => %{"items" => []},
            "component" => %{"type" => "text"}
          }
        ]
      }

      {with_ids, assigned} = Ops.assign_ids(template)
      assert length(assigned) == 3
      assert ids(with_ids) == assigned
      assert Ops.strip_ids(with_ids) == template
    end

    test "assigns the ids of a wide template in linear time" do
      # Updating the document from its root for each id is quadratic in the
      # template's width: four times the siblings took about sixteen times as
      # long, instead of about four.
      wide = fn n ->
        %{"type" => "group", "components" => List.duplicate(%{"type" => "text"}, n)}
      end

      template = wide.(13_000)

      {with_ids, assigned} = Ops.assign_ids(template)

      assert length(assigned) == 13_001
      assert ids(with_ids) == assigned
      assert Ops.strip_ids(with_ids) == template

      # Work, not time: reductions are deterministic, so the check holds on
      # slow or busy machines.
      work = fn n ->
        t = wide.(n)
        {:reductions, before} = Process.info(self(), :reductions)
        Ops.assign_ids(t)
        {:reductions, after_} = Process.info(self(), :reductions)
        after_ - before
      end

      small = max(work.(3_000), 1)
      assert work.(12_000) / small < 10
    end

    test "only nodes under the written path get ids", %{document: document} do
      style = %{"color" => "red"}

      assert {:ok, %{document: updated, assigned_ids: []}} =
               Ops.apply_ops(document, [
                 %{"op" => "add", "path" => "/template/style", "value" => style}
               ])

      assert updated["template"]["style"] == style
    end

    test "node_id_at/2 finds the deepest node of a pointer", %{document: document} do
      nodes = document["template"] |> Ops.nodes() |> Ops.node_index()

      assert Ops.node_id_at(nodes, "/template/components/1/components/0/style/color") == "c"
      assert Ops.node_id_at(nodes, "/template/components/1/name") == "b"
      assert Ops.node_id_at(nodes, "/template") == "root"
      assert Ops.node_id_at(nodes, "/options_schema/x") == nil
    end
  end

  describe "budget" do
    setup do
      big = List.duplicate(%{"type" => "text", "opts" => %{"text" => "x"}}, 14_000)
      %{document: @fixture["document"], big: big}
    end

    test "nodes moved into the template count against it", %{document: document, big: big} do
      ops = [
        %{"op" => "add", "path" => "/settings/nodes", "value" => big},
        %{"op" => "move", "from" => "/settings/nodes", "path" => "/template/components"}
      ]

      assert {:error, {:invalid_op, 1, "the template would exceed " <> _}} =
               Ops.apply_ops(document, ops)
    end

    test "copies and moves count the value they overwrite", %{document: document} do
      # A template just under the node budget.
      nodes = List.duplicate(%{"type" => "text"}, 13_000)
      document = put_in(document, ["template", "components"], nodes)
      document = put_in(document, ["settings", "nodes"], nodes)

      assert {:ok, _} =
               Ops.apply_ops(document, [
                 %{
                   "op" => "copy",
                   "from" => "/template/components",
                   "path" => "/template/components"
                 },
                 %{"op" => "move", "from" => "/settings/nodes", "path" => "/template/components"}
               ])
    end

    test "a value bigger than the budget is rejected before it is added", %{document: document} do
      value = String.duplicate("x", 8_000_000)

      assert {:error, {:invalid_op, 0, "the draft would exceed " <> _}} =
               Ops.apply_ops(document, [
                 %{"op" => "add", "path" => "/settings/x", "value" => value}
               ])
    end

    test "ops that shrink a document over the budget apply", %{document: document, big: big} do
      document = put_in(document, ["template", "components"], big)

      assert {:ok, %{document: document}} =
               Ops.apply_ops(document, [
                 %{"op" => "remove", "path" => "/template/components/0"},
                 %{
                   "op" => "replace",
                   "path" => "/template/components/1",
                   "value" => %{"type" => "text"}
                 }
               ])

      assert length(document["template"]["components"]) == 13_999
    end

    test "replacing a property over the budget counts its key once", %{document: document} do
      document =
        put_in(document, ["translations"], %{"en" => %{"x" => String.duplicate("x", 8_000_000)}})

      for op <- ~w(replace add) do
        assert {:ok, %{document: shrunk}} =
                 Ops.apply_ops(document, [
                   %{
                     "op" => op,
                     "path" => "/translations/en/x",
                     "value" => String.duplicate("x", 7_999_999)
                   }
                 ])

        assert byte_size(shrunk["translations"]["en"]["x"]) == 7_999_999
      end
    end

    test "a key is counted as its escaped JSON", %{document: document} do
      # Each quote takes two bytes of JSON.
      key = String.duplicate("\"", 1000)
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 7_998_500 - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      assert byte_size(Jason.encode!(document)) == 7_998_500
      assert byte_size(Jason.encode!(%{key => ""})) > 1500

      assert {:error, {:invalid_op, 0, "the draft would exceed " <> _}} =
               Ops.apply_ops(document, [
                 %{"op" => "add", "path" => "/translations/" <> key, "value" => ""}
               ])
    end

    test "moving array elements doesn't lower the size estimate", %{document: document} do
      document = Map.put(document, "fixtures", Enum.map(0..10, &%{"name" => "f#{&1}"}))
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 7_999_995 - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      moves =
        for _ <- 1..20, do: %{"op" => "move", "from" => "/fixtures/10", "path" => "/fixtures/-"}

      grow = %{"op" => "add", "path" => "/translations/q", "value" => "0123456789"}

      assert byte_size(Jason.encode!(document)) == 7_999_995

      assert {:error, {:invalid_op, 20, "the draft would exceed " <> _}} =
               Ops.apply_ops(document, moves ++ [grow])
    end

    test "emptying containers doesn't lower the size estimate", %{document: document} do
      # The only member of an object or array has no comma, so removing it
      # frees none: crediting one per emptied container let every removal
      # lower the estimate a byte below the real size.
      singles = for i <- 0..99, into: %{}, do: {"s#{i}", %{"k" => [0]}}
      document = Map.put(document, "settings", singles)
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 8_000_000 - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      # Each pair frees `0` and `"k":[]`: 700 bytes in all.
      removals =
        for i <- 0..99,
            path <- ["/settings/s#{i}/k/0", "/settings/s#{i}/k"],
            do: %{"op" => "remove", "path" => path}

      regrow = fn extra ->
        %{
          "op" => "replace",
          "path" => "/translations/p",
          "value" => String.duplicate("x", pad + extra)
        }
      end

      assert byte_size(Jason.encode!(document)) == 8_000_000

      assert {:ok, %{document: regrown}} = Ops.apply_ops(document, removals ++ [regrow.(700)])
      assert byte_size(Jason.encode!(regrown)) == 8_000_000

      assert {:error, {:invalid_op, 200, "the draft would exceed " <> _}} =
               Ops.apply_ops(document, removals ++ [regrow.(701)])
    end

    test "adding the only member of a container takes no separator", %{document: document} do
      # `settings` and `fonts` are empty: `"a":""` and `"abcd"` take six bytes.
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 7_999_994 - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      for {path, value} <- [{"/settings/a", ""}, {"/fonts/-", "abcd"}] do
        assert {:ok, %{document: grown}} =
                 Ops.apply_ops(document, [%{"op" => "add", "path" => path, "value" => value}])

        assert byte_size(Jason.encode!(grown)) == 8_000_000
      end
    end

    test "a move onto itself costs nothing", %{document: document} do
      # Counted as removing and reinserting the template, the move would add
      # the bytes of $ids its nodes already have.
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 7_999_995 - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      assert byte_size(Jason.encode!(document)) == 7_999_995

      for path <- ["/template", "node:root", "/template/components/1"] do
        from = if path == "node:root", do: "/template", else: path

        assert {:ok, %{document: ^document, touched: []}} =
                 Ops.apply_ops(document, [%{"op" => "move", "from" => from, "path" => path}])
      end
    end

    test "moves keep their $ids, so they cost no $id allowance", %{document: document} do
      # Charging every moved node a $id rejected size-neutral reorders at the
      # byte budget.
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 7_999_995 - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      assert byte_size(Jason.encode!(document)) == 7_999_995

      for {from, path} <- [
            {"/template/components/0", "/template/components/-"},
            {"/template/components/1", "/template/components/0"}
          ] do
        assert {:ok, %{document: moved, assigned_ids: []}} =
                 Ops.apply_ops(document, [%{"op" => "move", "from" => from, "path" => path}]),
               from

        assert byte_size(Jason.encode!(moved)) <= 8_000_000
      end
    end

    test "copied nodes still count the $ids they get", %{document: document} do
      # The copy's JSON (and a comma) fits exactly, but its new $id is longer
      # than "a".
      copied = byte_size(Jason.encode!(hd(document["template"]["components"]))) + 1
      empty = put_in(document, ["translations"], %{"p" => ""})
      pad = 8_000_000 - copied - byte_size(Jason.encode!(empty))
      document = put_in(document, ["translations"], %{"p" => String.duplicate("x", pad)})

      copy = %{
        "op" => "copy",
        "from" => "/template/components/0",
        "path" => "/template/components/-"
      }

      assert {:error, {:invalid_op, 0, "the draft would exceed " <> _}} =
               Ops.apply_ops(document, [copy])

      assert {:ok, %{document: copied_doc}} = Ops.apply_ops(empty, [copy])
      assert byte_size(Jason.encode!(copied_doc)) + pad > 8_000_000
    end

    test "template nodes nest at most templateDepth levels deep", %{document: document} do
      chain = fn levels ->
        Enum.reduce(2..levels//1, %{"type" => "group"}, fn _, node ->
          %{"type" => "group", "component" => node}
        end)
      end

      # `c` is three levels deep: the root, `b` and itself.
      assert {:ok, %{document: deepest}} =
               Ops.apply_ops(document, [
                 %{"op" => "add", "path" => "node:c/component", "value" => chain.(61)}
               ])

      assert Ops.within_depth?(deepest["template"])
      refute Ops.within_depth?(deepest["template"], 63)

      for op <- [
            %{"op" => "add", "path" => "node:c/component", "value" => chain.(62)},
            %{
              "op" => "replace",
              "path" => "/template/components/1/components",
              "value" => [chain.(63)]
            },
            %{"op" => "copy", "from" => "/template/components/1", "path" => "node:c/component"}
          ] do
        assert {:error, {:invalid_op, 0, "the template would nest nodes more than 64 " <> _}} =
                 Ops.apply_ops(if(op["op"] == "copy", do: deepest, else: document), [op]),
               inspect(op)
      end
    end

    test "a too deep value is rejected before the paths of its nodes are built", %{
      document: document
    } do
      # Each node's path copies its parent's, so building them for a chain of
      # n nodes takes memory quadratic in n: about 200 million words for this
      # one, which fits the byte and node budgets.
      chain =
        Enum.reduce(
          1..20_000,
          %{"type" => "text"},
          &%{"type" => "group", "component" => &2, "n" => &1}
        )

      op = %{"op" => "add", "path" => "/template/components/-", "value" => chain}

      assert {:done, {:error, {:invalid_op, 0, "the template would nest " <> _}}} =
               within_heap(4_000_000, fn -> Ops.apply_ops(document, [op]) end)
    end

    test "only values written where nodes go count against the node budget", %{
      document: document
    } do
      # A template at the node budget: the root and its children.
      max = div(Castmill.Widgets.TemplateLint.table()["limits"]["templateBytes"], 18)
      children = List.duplicate(%{"type" => "text", "opts" => %{"text" => "x"}}, max - 1)
      document = put_in(document, ["template", "components"], children)
      node = %{"type" => "group", "components" => [%{"type" => "text"}]}

      for op <- [
            %{"op" => "add", "path" => "/template/style", "value" => %{"color" => "blue"}},
            %{"op" => "add", "path" => "/template/components/0/opts/saved", "value" => node},
            %{
              "op" => "add",
              "path" => "/template/components/0/opts/components",
              "value" => [node]
            },
            %{
              "op" => "copy",
              "from" => "/template",
              "path" => "/template/components/0/opts/copy"
            },
            %{
              "op" => "replace",
              "path" => "/template/components/0",
              "value" => %{"type" => "text"}
            }
          ] do
        assert {:ok, _} = Ops.apply_ops(document, [op]), inspect(op)
      end

      for op <- [
            %{"op" => "add", "path" => "/template/components/-", "value" => %{"type" => "text"}},
            %{"op" => "add", "path" => "/template/components/0/component", "value" => node},
            %{"op" => "add", "path" => "/template/components/0/components", "value" => [node]},
            %{"op" => "replace", "path" => "/template/components/0", "value" => node},
            %{"op" => "copy", "from" => "/template/components/0", "path" => "/template/component"}
          ] do
        assert {:error, {:invalid_op, 0, "the template would exceed " <> _}} =
                 Ops.apply_ops(document, [op]),
               inspect(op)
      end
    end
  end

  test "gathers the keys of a batch in linear time" do
    # Appending each op's keys to those of the ops before it copies them
    # every time, which made a batch quadratic in its length: eight times the
    # ops took about twelve times the reductions (and fifty times as long).
    nodes = for i <- 1..100, do: %{"$id" => "n#{i}", "type" => "text"}
    document = put_in(@fixture["document"], ["template", "components"], nodes)
    test_op = %{"op" => "test", "path" => "/template", "value" => document["template"]}

    # Work, not time: reductions are deterministic, so the check holds on
    # slow or busy machines.
    work = fn n ->
      ops = List.duplicate(test_op, n)
      {:reductions, before} = Process.info(self(), :reductions)
      {:ok, %{reads: reads}} = Ops.apply_ops(document, ops)
      {:reductions, after_} = Process.info(self(), :reductions)
      assert length(reads) == 102
      after_ - before
    end

    small = max(work.(500), 1)
    assert work.(4_000) / small < 10
  end

  test "overlap?/2 compares pointers by prefix" do
    assert Ops.overlap?(["/template/components"], ["/template/components/1/style"])
    assert Ops.overlap?(["/template/components/1/style/color"], ["/template/components/1"])
    assert Ops.overlap?(["/settings/x"], [""])
    assert Ops.overlap?(["#a/style"], ["#a"])
    refute Ops.overlap?(["#a/style"], ["#ab/style", "#root/components"])
    refute Ops.overlap?(["/template/components/1/style"], ["/template/components/10/style"])
    refute Ops.overlap?(["/settings/aspect_ratio"], ["/fixtures/0/data"])
    refute Ops.overlap?(["/a"], [])
  end
end
