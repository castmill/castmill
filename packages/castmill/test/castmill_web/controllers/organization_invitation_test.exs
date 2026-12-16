defmodule CastmillWeb.OrganizationInvitationTest do
  use CastmillWeb.ConnCase

  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Ecto.Query, only: [from: 2]

  alias Castmill.Organizations

  setup %{conn: conn} do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    user = user_fixture(%{network_id: network.id, name: "Org Admin"})

    # Add user to organization as admin
    {:ok, _} =
      Organizations.create_organizations_user(%{
        organization_id: organization.id,
        user_id: user.id,
        role: :admin
      })

    conn =
      conn
      |> put_req_header("accept", "application/json")
      |> put_bearer_auth(user)

    %{
      conn: conn,
      network: network,
      organization: organization,
      user: user
    }
  end

  describe "preview_invitation/2 - no auth required" do
    test "invite, preview and resend retain a temporary membership duration", %{
      conn: conn,
      organization: organization
    } do
      response =
        post(conn, ~p"/dashboard/organizations/#{organization.id}/invitations", %{
          "email" => "temporary@example.com",
          "role" => "member",
          "membership_duration_seconds" => 10800
        })

      assert json_response(response, 201) == %{}
      [invitation] = Organizations.list_invitations(%{organization_id: organization.id})
      assert invitation.membership_duration_seconds == 10800

      preview =
        get(build_conn(), ~p"/dashboard/organizations_invitations/#{invitation.token}/preview")
        |> json_response(200)

      assert preview["membership_duration_seconds"] == 10800

      resent =
        post(
          conn,
          ~p"/dashboard/organizations/#{organization.id}/invitations/#{invitation.id}/resend"
        )
        |> json_response(200)

      assert resent["data"]["membership_duration_seconds"] == 10800
    end

    test "the sender cannot accept their own invitation after an email change", %{
      conn: conn,
      organization: organization,
      user: user
    } do
      response =
        post(conn, ~p"/dashboard/organizations/#{organization.id}/invitations", %{
          "email" => "own-mailbox@example.com",
          "role" => "admin"
        })

      assert json_response(response, 201) == %{}
      [invitation] = Organizations.list_invitations(%{organization_id: organization.id})
      assert invitation.invited_by_id == user.id

      # The sender's (temporary) membership ends, then they take the mailbox.
      Castmill.Repo.delete_all(
        from(ou in Castmill.Organizations.OrganizationsUsers,
          where: ou.organization_id == ^organization.id and ou.user_id == ^user.id
        )
      )

      {:ok, renamed} = Castmill.Accounts.update_user(user, %{email: invitation.email})

      response =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(renamed)
        |> post(~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(response, 400)
      assert Organizations.get_user_role(organization.id, user.id) == nil
    end

    test "rejects an unsupported duration", %{conn: conn, organization: organization} do
      conn =
        post(conn, ~p"/dashboard/organizations/#{organization.id}/invitations", %{
          "email" => "invalid-duration@example.com",
          "role" => "member",
          "membership_duration_seconds" => 5
        })

      assert %{"membership_duration_seconds" => _} = json_response(conn, 422)["errors"]
    end

    test "returns invitation details for valid token with non-existent user", %{
      conn: _conn,
      organization: organization
    } do
      # Create invitation for email that doesn't exist
      new_email = "newuser@example.com"

      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_email,
          role: :member
        })

      # Preview invitation without auth (conn without session)
      conn_no_auth = build_conn()

      conn =
        get(conn_no_auth, ~p"/dashboard/organizations_invitations/#{invitation.token}/preview")

      assert json_response(conn, 200) == %{
               "email" => new_email,
               "organization_name" => organization.name,
               "organization_id" => organization.id,
               "status" => "invited",
               "expires_at" => DateTime.to_iso8601(invitation.expires_at),
               "membership_duration_seconds" => nil,
               "user_exists" => false,
               "expired" => false
             }
    end

    test "returns invitation details with user_exists=true for existing user", %{
      conn: _conn,
      organization: organization,
      network: network
    } do
      # Create a user first
      existing_user =
        user_fixture(%{
          network_id: network.id,
          email: "existing@example.com",
          name: "Existing User"
        })

      # Create invitation for existing user's email
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: existing_user.email,
          role: :member
        })

      # Preview invitation
      conn_no_auth = build_conn()

      conn =
        get(conn_no_auth, ~p"/dashboard/organizations_invitations/#{invitation.token}/preview")

      response = json_response(conn, 200)
      assert response["email"] == existing_user.email
      assert response["user_exists"] == true
    end

    test "returns 404 for invalid token", %{conn: _conn} do
      conn_no_auth = build_conn()
      conn = get(conn_no_auth, ~p"/dashboard/organizations_invitations/invalid-token/preview")

      assert json_response(conn, 404) == %{"error" => "Invalid or expired invitation"}
    end

    test "marks invitation as expired when past expires_at", %{
      conn: _conn,
      organization: organization
    } do
      # Create invitation that expired yesterday
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: "test@example.com",
          role: :member,
          expires_at: DateTime.add(DateTime.utc_now(), -1, :day)
        })

      conn_no_auth = build_conn()

      conn =
        get(conn_no_auth, ~p"/dashboard/organizations_invitations/#{invitation.token}/preview")

      response = json_response(conn, 200)
      assert response["expired"] == true
    end
  end

  describe "accept_invitation/2 - auth required" do
    test "successfully accepts invitation for authenticated user", %{
      organization: organization,
      network: network
    } do
      # Create a new user who will accept the invitation
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: "invited@example.com",
          name: "Invited User"
        })

      # Create invitation
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_user.email,
          role: :member
        })

      # Authenticate as the invited user
      conn_invited =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      # Accept invitation
      conn =
        post(conn_invited, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn, 200) == %{}

      # Verify user is now in organization
      org_user = Organizations.get_organizations_user(organization.id, new_user.id)
      assert org_user != nil
      assert org_user.role == :member
    end

    test "rejects invitation if user email doesn't match", %{
      organization: organization,
      network: network
    } do
      # Create invitation for one email
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: "user1@example.com",
          role: :member
        })

      # Try to accept with different user
      different_user =
        user_fixture(%{
          network_id: network.id,
          email: "user2@example.com",
          name: "Different User"
        })

      conn_different =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(different_user)

      conn =
        post(conn_different, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert response(conn, 403)
    end

    test "rejects expired invitation", %{
      organization: organization,
      network: network
    } do
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: "test@example.com",
          name: "Expired User"
        })

      # Create expired invitation
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_user.email,
          role: :member,
          expires_at: DateTime.add(DateTime.utc_now(), -1, :day)
        })

      conn_new =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      conn = post(conn_new, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert response(conn, 400)
    end

    test "requires authentication", %{organization: organization} do
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: "test@example.com",
          role: :member
        })

      # Try to accept without auth
      conn_no_auth = build_conn()

      conn =
        post(conn_no_auth, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      # Should redirect to login or return 401
      assert response(conn, 401)
    end
  end

  describe "invitation workflow with signup" do
    test "new user can preview invitation, signup, and accept", %{
      conn: _conn,
      organization: organization,
      network: network
    } do
      new_email = "newbie@example.com"

      # 1. Create invitation
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_email,
          role: :member
        })

      # 2. Preview invitation (no auth)
      conn_no_auth = build_conn()

      conn =
        get(conn_no_auth, ~p"/dashboard/organizations_invitations/#{invitation.token}/preview")

      response = json_response(conn, 200)
      assert response["email"] == new_email
      assert response["user_exists"] == false

      # 3. User would now signup with passkey (tested separately in signup_controller_test.exs)
      # For this test, we'll create the user directly
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: new_email,
          name: "Newbie User"
        })

      # 4. Accept invitation after signup
      conn_new_user =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      conn =
        post(conn_new_user, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn, 200) == %{}

      # 5. Verify user is in organization
      org_user = Organizations.get_organizations_user(organization.id, new_user.id)
      assert org_user != nil
      assert org_user.role == :member
    end
  end

  describe "invitation roles and permissions" do
    test "admin invitation grants admin role", %{
      organization: organization,
      network: network
    } do
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: "admin@example.com",
          name: "Admin Invitee"
        })

      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_user.email,
          role: :admin
        })

      conn_new =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      conn = post(conn_new, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn, 200) == %{}

      org_user = Organizations.get_organizations_user(organization.id, new_user.id)
      assert org_user.role == :admin
    end

    test "guest invitation grants guest role", %{
      organization: organization,
      network: network
    } do
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: "guest@example.com",
          name: "Guest Invitee"
        })

      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_user.email,
          role: :guest
        })

      conn_new =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      conn = post(conn_new, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn, 200) == %{}

      org_user = Organizations.get_organizations_user(organization.id, new_user.id)
      assert org_user.role == :guest
    end
  end

  describe "multiple invitations" do
    test "user can accept same invitation twice (idempotent)", %{
      organization: organization,
      network: network
    } do
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: "test@example.com",
          name: "Duplicate Invitee"
        })

      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_user.email,
          role: :member
        })

      conn_new =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      # Accept once
      conn_result1 =
        post(conn_new, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn_result1, 200) == %{}

      # Accept again - should succeed (idempotent)
      conn_result2 =
        post(conn_new, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn_result2, 200) == %{}
    end

    test "different user cannot accept already-accepted invitation", %{
      organization: organization,
      network: network
    } do
      # Create first user and accept invitation
      first_user =
        user_fixture(%{
          network_id: network.id,
          email: "first@example.com",
          name: "First User"
        })

      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: first_user.email,
          role: :member
        })

      conn_first =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(first_user)

      conn_result =
        post(conn_first, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn_result, 200) == %{}

      # Create second user and try to accept the same invitation
      second_user =
        user_fixture(%{
          network_id: network.id,
          email: "second@example.com",
          name: "Second User"
        })

      conn_second =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(second_user)

      # Should fail with 403 because the second user's email doesn't match the invitation
      conn_result =
        post(conn_second, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert response(conn_result, 403)
    end
  end

  describe "reject_invitation/2" do
    test "successfully rejects invitation", %{
      conn: conn,
      organization: organization
    } do
      # Create invitation
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: "reject@example.com",
          role: :member
        })

      # Reject invitation
      conn = post(conn, ~p"/dashboard/organizations_invitations/#{invitation.token}/reject")

      assert json_response(conn, 200) == %{}

      # Verify invitation status is rejected
      rejected_invitation = Organizations.get_invitation(invitation.token)
      assert rejected_invitation.status == "rejected"
    end

    test "cannot reject already accepted invitation", %{
      organization: organization,
      network: network
    } do
      new_user =
        user_fixture(%{
          network_id: network.id,
          email: "already-accepted@example.com",
          name: "Already Accepted User"
        })

      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: new_user.email,
          role: :member
        })

      # Accept the invitation first
      conn_accepted =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(new_user)

      conn =
        post(conn_accepted, ~p"/dashboard/organizations_invitations/#{invitation.token}/accept")

      assert json_response(conn, 200) == %{}

      # Try to reject already accepted invitation
      conn =
        post(conn_accepted, ~p"/dashboard/organizations_invitations/#{invitation.token}/reject")

      assert response(conn, 400)
    end

    test "cannot reject already rejected invitation", %{
      conn: conn,
      organization: organization
    } do
      {:ok, invitation} =
        Organizations.create_organizations_invitation(%{
          organization_id: organization.id,
          email: "double-reject@example.com",
          role: :member
        })

      # Reject once
      conn = post(conn, ~p"/dashboard/organizations_invitations/#{invitation.token}/reject")
      assert json_response(conn, 200) == %{}

      # Try to reject again
      conn = post(conn, ~p"/dashboard/organizations_invitations/#{invitation.token}/reject")
      assert response(conn, 400)
    end

    test "returns error for invalid token", %{conn: conn} do
      conn = post(conn, ~p"/dashboard/organizations_invitations/invalid-token/reject")
      assert response(conn, 400)
    end
  end

  describe "resend_invitation/2" do
    import Swoosh.TestAssertions

    defp resend_path(organization, invitation_id),
      do: ~p"/dashboard/organizations/#{organization.id}/invitations/#{invitation_id}/resend"

    test "sends the invitation again with a new link", %{
      conn: conn,
      organization: organization
    } do
      {:ok, old_token} =
        Organizations.invite_user(organization.id, "resend@example.com", :editor)

      assert_email_sent(to: "resend@example.com")
      invitation = Organizations.get_invitation(old_token)

      conn = post(conn, resend_path(organization, invitation.id))

      assert %{"data" => data} = json_response(conn, 200)
      assert data["id"] == invitation.id
      assert data["email"] == "resend@example.com"
      assert data["role"] == "editor"
      assert data["status"] == "invited"
      assert data["token"] != old_token

      assert_email_sent(fn email ->
        assert email.to == [{"", "resend@example.com"}]
        assert email.text_body =~ data["token"]
        refute email.text_body =~ old_token
        true
      end)
    end

    test "only organization admins can resend", %{
      network: network,
      organization: organization
    } do
      {:ok, token} = Organizations.invite_user(organization.id, "guarded@example.com", :member)
      invitation = Organizations.get_invitation(token)

      member = user_fixture(%{network_id: network.id})
      {:ok, _} = Organizations.add_user(organization.id, member.id, :member)

      conn =
        build_conn()
        |> put_req_header("accept", "application/json")
        |> put_bearer_auth(member)
        |> post(resend_path(organization, invitation.id))

      assert response(conn, 403)
      assert Organizations.get_invitation(token)
    end

    test "returns 409 while the invitation is being delivered by another request", %{
      conn: conn,
      organization: organization
    } do
      {:ok, token} = Organizations.invite_user(organization.id, "busy@example.com", :member)
      invitation = Organizations.get_invitation(token)

      {:ok, session} =
        Castmill.Repo.config()
        |> Keyword.take([:hostname, :port, :username, :password, :database])
        |> Postgrex.start_link()

      {namespace, key} = Organizations.invitation_lock_key(organization.id, invitation.email)
      Postgrex.query!(session, "SELECT pg_advisory_lock($1, hashtext($2))", [namespace, key])

      conn = post(conn, resend_path(organization, invitation.id))
      assert json_response(conn, 409) == %{"error" => "invitation_busy"}

      GenServer.stop(session)
    end

    test "returns 502 when the email cannot be queued", %{
      conn: conn,
      organization: organization
    } do
      {:ok, token} = Organizations.invite_user(organization.id, "queue@example.com", :member)
      invitation = Organizations.get_invitation(token)

      conn =
        Castmill.FailingMailerAdapter.with_failing_mailer(fn ->
          post(conn, resend_path(organization, invitation.id))
        end)

      assert json_response(conn, 502) == %{"error" => "invitation_email_not_sent"}
    end

    test "does not resend accepted invitations", %{
      conn: conn,
      network: network,
      organization: organization
    } do
      invitee = user_fixture(%{network_id: network.id, email: "accepted@example.com"})
      {:ok, token} = Organizations.invite_user(organization.id, invitee.email, :member)
      {:ok, invitation} = Organizations.accept_invitation(token, invitee.id)

      conn = post(conn, resend_path(organization, invitation.id))

      assert json_response(conn, 409) == %{"error" => "already_accepted"}
    end

    test "returns 404 for invitations of other organizations", %{
      conn: conn,
      network: network,
      organization: organization
    } do
      other = organization_fixture(%{network_id: network.id, name: "Other Org"})
      {:ok, token} = Organizations.invite_user(other.id, "other@example.com", :member)
      invitation = Organizations.get_invitation(token)

      conn = post(conn, resend_path(organization, invitation.id))
      assert json_response(conn, 404) == %{"error" => "invitation_not_found"}

      conn = post(conn, resend_path(organization, "not-an-id"))
      assert json_response(conn, 404) == %{"error" => "invitation_not_found"}
    end
  end
end
