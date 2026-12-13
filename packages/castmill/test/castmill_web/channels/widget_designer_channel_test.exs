defmodule CastmillWeb.WidgetDesignerChannelTest do
  use CastmillWeb.ChannelCase, async: false

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures
  import Phoenix.ConnTest, only: [build_conn: 0, get: 2, json_response: 2]
  import Plug.Conn, only: [assign: 3]

  alias Castmill.{Organizations, Repo}
  alias Castmill.Widgets.Authoring
  alias CastmillWeb.{Presence, WidgetDesignerChannel}

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})

    users =
      Map.new([:manager, :member], fn role ->
        user = user_fixture(%{network_id: network.id})
        {:ok, _} = Organizations.set_user_role(organization.id, user.id, role)
        {role, user}
      end)

    {:ok, %{widget: widget}} =
      Authoring.create_widget(organization.id, users.manager.id, %{
        "name" => "Designer #{System.unique_integer([:positive])}",
        "starter" => "announcement"
      })

    %{organization: organization, users: users, widget: widget}
  end

  defp flush_pushes do
    Process.sleep(50)

    receive do
      %Phoenix.Socket.Message{} -> flush_pushes()
    after
      0 -> :ok
    end
  end

  defp join_as(user, widget_id) do
    CastmillWeb.UserSocket
    |> socket(user.id, %{user: user})
    |> subscribe_and_join(WidgetDesignerChannel, "widget_designer:#{widget_id}")
  end

  test "only authors of the organization's own widgets may join", ctx do
    assert {:ok, reply, _} = join_as(ctx.users.manager, ctx.widget.id)
    assert reply == %{user_id: ctx.users.manager.id}
    assert {:error, %{reason: "unauthorized"}} = join_as(ctx.users.member, ctx.widget.id)
    assert {:error, %{reason: "unauthorized"}} = join_as(ctx.users.manager, widget_fixture().id)
    assert {:error, %{reason: "unauthorized"}} = join_as(ctx.users.manager, "nope")

    other = organization_fixture(%{network_id: ctx.organization.network_id, name: "Other"})

    {:ok, %{widget: foreign}} =
      Authoring.create_widget(other.id, nil, %{"name" => "Foreign", "starter" => "blank"})

    assert {:error, %{reason: "unauthorized"}} = join_as(ctx.users.manager, foreign.id)
  end

  test "pushes every draft write with its revision, ops and actor", ctx do
    {:ok, _, socket} = join_as(ctx.users.manager, ctx.widget.id)
    ops = [%{"op" => "replace", "path" => "/settings/aspect_ratio", "value" => "1:1"}]

    {:ok, _} =
      Authoring.apply_ops(ctx.organization.id, ctx.users.manager.id, ctx.widget.id, 0, ops)

    actor_id = ctx.users.manager.id
    actor_name = ctx.users.manager.name

    assert_push "draft", %{revision: 1, ops: ^ops, actor_id: ^actor_id, actor_name: ^actor_name}

    # A member who lost authoring rights stops receiving writes.
    {:ok, _} = Organizations.set_user_role(ctx.organization.id, actor_id, :member)
    assert {:stop, :normal, _} = WidgetDesignerChannel.handle_info({:widget_draft, %{}}, socket)
  end

  test "stops when the widget moves to another organization", ctx do
    {:ok, _, socket} = join_as(ctx.users.manager, ctx.widget.id)
    other = organization_fixture(%{network_id: ctx.organization.network_id, name: "New owner"})

    {:ok, _} =
      Castmill.Widgets.set_widget_scope(ctx.widget, %{organization_id: other.id})

    assert {:stop, :normal, _} = WidgetDesignerChannel.handle_info({:widget_draft, %{}}, socket)

    # Nor does it receive the new owner's presence, or update its own.
    assert {:stop, :normal, _} = WidgetDesignerChannel.handle_out("presence_diff", %{}, socket)

    Process.unlink(socket.channel_pid)
    monitor = Process.monitor(socket.channel_pid)
    ref = push(socket, "view", %{"selected" => "x"})
    assert_reply ref, :error, %{reason: "unauthorized"}
    assert_receive {:DOWN, ^monitor, :process, _, :normal}
  end

  test "does not expose the previous owner's sessions after the widget moves", ctx do
    {:ok, _, socket} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _
    assert_reply push(socket, "view", %{"selected" => "old"}), :ok

    other = organization_fixture(%{network_id: ctx.organization.network_id, name: "New owner"})
    new_author = user_fixture(%{network_id: ctx.organization.network_id})
    {:ok, _} = Organizations.set_user_role(other.id, new_author.id, :manager)
    {:ok, widget} = Castmill.Widgets.set_widget_scope(ctx.widget, %{organization_id: other.id})

    # Before anyone else joins (which would make the old channel drop its
    # presence), the new owner's designer state already omits it.
    assert WidgetDesignerChannel.designer_state(widget.id, other.id) == []

    conn =
      build_conn()
      |> assign(:current_user, Repo.reload!(new_author))
      |> get("/dashboard/organizations/#{other.id}/widgets/#{widget.id}/designer")

    assert %{"data" => %{"sessions" => []}} = json_response(conn, 200)

    # The previous owner's channel has not handled a message since, so its
    # presence is still tracked, but it is not shown to the new owner.
    {:ok, _, _} = join_as(new_author, widget.id)
    assert_push "presence_state", presences
    assert Map.keys(presences) == [new_author.id]

    new_author_id = new_author.id

    assert [%{user_id: ^new_author_id}] =
             WidgetDesignerChannel.designer_state(widget.id, other.id)
  end

  test "presence diffs omit the previous owner's sessions after the widget moves", ctx do
    {:ok, _, old_socket} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _
    assert_reply push(old_socket, "view", %{"selected" => "old"}), :ok
    flush_pushes()

    other = organization_fixture(%{network_id: ctx.organization.network_id, name: "New owner"})
    new_author = user_fixture(%{network_id: ctx.organization.network_id})
    {:ok, _} = Organizations.set_user_role(other.id, new_author.id, :manager)
    {:ok, widget} = Castmill.Widgets.set_widget_scope(ctx.widget, %{organization_id: other.id})

    Process.unlink(old_socket.channel_pid)
    monitor = Process.monitor(old_socket.channel_pid)
    {:ok, _, _} = join_as(new_author, widget.id)
    assert_push "presence_state", _

    # The old session stops on the new author's join; its leave (with its name
    # and view state) is not pushed to the new owner, who never saw it.
    assert_receive {:DOWN, ^monitor, :process, _, :normal}
    old_id = ctx.users.manager.id
    refute_push "presence_diff", %{joins: %{^old_id => _}}
    refute_push "presence_diff", %{leaves: %{^old_id => _}}
  end

  test "does not expose a previous owner's session of an author in both organizations", ctx do
    {:ok, _, old_socket} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _
    assert_reply push(old_socket, "view", %{"selected" => "old"}), :ok
    flush_pushes()

    # The author also belongs to the new owner, so membership alone would
    # still let their old organization's session through.
    other = organization_fixture(%{network_id: ctx.organization.network_id, name: "New owner"})
    new_author = user_fixture(%{network_id: ctx.organization.network_id})

    for user <- [new_author, ctx.users.manager],
        do: {:ok, _} = Organizations.set_user_role(other.id, user.id, :manager)

    {:ok, widget} = Castmill.Widgets.set_widget_scope(ctx.widget, %{organization_id: other.id})

    assert WidgetDesignerChannel.designer_state(widget.id, other.id) == []

    # The old channel does not get to stop (and drop its presence) on the new
    # author's join, so its session is still tracked while they are shown.
    :sys.suspend(old_socket.channel_pid)
    old_presence = Presence.list(Authoring.topic(widget.id))[ctx.users.manager.id]
    assert [%{view: %{"selected" => "old"}}] = old_presence.metas

    {:ok, _, socket} = join_as(new_author, widget.id)
    assert_push "presence_state", presences
    assert Map.keys(presences) == [new_author.id]

    # Nor is it pushed as a join.
    old_id = ctx.users.manager.id

    assert {:noreply, _} =
             WidgetDesignerChannel.handle_out(
               "presence_diff",
               %{joins: %{old_id => old_presence}, leaves: %{}},
               socket
             )

    refute_push "presence_diff", %{joins: %{^old_id => _}}
    :sys.resume(old_socket.channel_pid)
  end

  test "presence diffs remove sessions shown before their user lost access", ctx do
    other_manager = user_fixture(%{network_id: ctx.organization.network_id})
    {:ok, _} = Organizations.set_user_role(ctx.organization.id, other_manager.id, :manager)

    {:ok, _, _} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _
    {:ok, _, socket} = join_as(other_manager, ctx.widget.id)
    other_id = other_manager.id
    assert_push "presence_diff", %{joins: %{^other_id => _}}

    # Its session stops on its next message, after its user lost access.
    {:ok, _} = Organizations.set_user_role(ctx.organization.id, other_id, :member)
    Process.unlink(socket.channel_pid)
    monitor = Process.monitor(socket.channel_pid)
    push(socket, "view", %{"selected" => "x"})
    assert_receive {:DOWN, ^monitor, :process, _, :normal}

    assert_push "presence_diff", %{leaves: %{^other_id => %{metas: [_]}}}
  end

  test "does not track or push presence when access is lost before after_join", ctx do
    {:ok, _, socket} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _

    {:ok, _} = Organizations.set_user_role(ctx.organization.id, ctx.users.manager.id, :member)

    assert {:stop, :normal, _} = WidgetDesignerChannel.handle_info(:after_join, socket)
    refute_push "presence_state", _
  end

  test "keeps any fixture name authoring accepts in the view state", ctx do
    {:ok, _, socket} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _

    # 255 codepoints (765 bytes) is a valid fixture name; 256 is not.
    name = String.duplicate("示", 255)
    assert_reply push(socket, "view", %{"fixture" => name, "selected" => "a"}), :ok
    assert [%{view: %{"fixture" => ^name}}] = state(ctx)

    assert_reply push(socket, "view", %{"fixture" => name <> "示", "selected" => "a"}), :ok
    assert [%{view: view}] = state(ctx)
    assert view == %{"selected" => "a"}

    # A node id is still a short scalar.
    assert_reply push(socket, "view", %{"selected" => String.duplicate("x", 129)}), :ok
    assert [%{view: view}] = state(ctx)
    assert view == %{}
  end

  defp state(ctx), do: WidgetDesignerChannel.designer_state(ctx.widget.id, ctx.organization.id)

  test "tracks open designers and their view state", ctx do
    {:ok, _, socket} = join_as(ctx.users.manager, ctx.widget.id)
    assert_push "presence_state", _

    ref =
      push(socket, "view", %{
        "selected" => "k3f9a2ab",
        "fixture" => "Default",
        "shape" => "portrait",
        "size" => "1080x1920",
        "time" => 1500,
        "ignored" => "x",
        "fixture_too_long" => String.duplicate("x", 500)
      })

    assert_reply ref, :ok
    user_id = ctx.users.manager.id

    assert [
             %{
               user_id: ^user_id,
               view:
                 %{
                   "selected" => "k3f9a2ab",
                   "fixture" => "Default",
                   "shape" => "portrait",
                   "size" => "1080x1920",
                   "time" => 1500
                 } = view
             }
           ] = WidgetDesignerChannel.designer_state(ctx.widget.id, ctx.organization.id)

    assert map_size(view) == 5

    # The dashboard route reads it too (e.g. for MCP's get_designer_state).
    conn =
      build_conn()
      |> assign(:current_user, Repo.reload!(ctx.users.manager))
      |> get("/dashboard/organizations/#{ctx.organization.id}/widgets/#{ctx.widget.id}/designer")

    assert %{
             "data" => %{
               "revision" => 0,
               "sessions" => [%{"view" => %{"selected" => "k3f9a2ab"}}]
             }
           } =
             json_response(conn, 200)

    Process.unlink(socket.channel_pid)
    ref = leave(socket)
    assert_reply ref, :ok
    Process.sleep(50)
    assert WidgetDesignerChannel.designer_state(ctx.widget.id, ctx.organization.id) == []
  end
end
