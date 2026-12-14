defmodule Castmill.Widgets.PackagesTest do
  # Not async: package extraction uses the shared temp directory, which other
  # upload tests inspect.
  use Castmill.DataCase, async: false

  import Ecto.Query, only: [from: 2]
  import Castmill.NetworksFixtures
  import Castmill.OrganizationsFixtures
  import Castmill.PlaylistsFixtures

  alias Castmill.Resources
  alias Castmill.Repo
  alias Castmill.Widgets

  alias Castmill.Widgets.{
    Integrations,
    NetworkAccess,
    PackageProcessor,
    Packages,
    WidgetDeferredAsset
  }

  @logo <<137, 80, 78, 71, 13, 10, 26, 10>>
  @font "wOF2-font"
  @icon ~s(<svg xmlns="http://www.w3.org/2000/svg"/>)

  setup do
    network = network_fixture()
    organization = organization_fixture(%{network_id: network.id})
    slug = "pkg-#{System.unique_integer([:positive])}"
    test = self()

    store = fn key, body, content_type ->
      send(test, {:stored, key, body, content_type})
      {:ok, "https://cdn.test/" <> key}
    end

    delete = fn key ->
      send(test, {:deleted, key})
      :ok
    end

    %{
      network: network,
      organization: organization,
      slug: slug,
      store: store,
      delete: delete
    }
  end

  defp widget_json(ctx, overrides \\ %{}) do
    Map.merge(
      %{
        "name" => "Listing #{ctx.slug}",
        "slug" => ctx.slug,
        "icon" => "assets/icons/icon.svg",
        "template" => %{
          "type" => "group",
          "name" => "root",
          "style" => %{"background-image" => "url({{asset:images.logo}})"},
          "components" => [
            %{
              "type" => "image",
              "name" => "logo",
              "opts" => %{"url" => "{{ asset:images.logo }}"}
            }
          ]
        },
        "options_schema" => %{"title" => %{"type" => "string", "default" => "Hi"}},
        "assets" => %{
          "icons" => %{"main" => %{"path" => "assets/icons/icon.svg"}},
          "images" => %{"logo" => %{"path" => "assets/images/logo.png"}},
          "fonts" => %{"body" => %{"path" => "assets/fonts/Body.woff2", "name" => "Body"}}
        },
        "integration" => %{
          "name" => "listing",
          "fetcher" => "test_choices",
          "refresh_mode" => "on_demand",
          "credential_schema" => %{"auth_type" => "none"},
          "config" => %{"auth_type" => "none", "max" => 1}
        },
        "meta" => %{"managed_by" => "package"},
        "is_system" => true,
        "organization_id" => ctx.organization.id
      },
      overrides
    )
  end

  defp zip(widget, extra_files \\ []) do
    path = Path.join(System.tmp_dir!(), "package-#{System.unique_integer([:positive])}.zip")

    files =
      [
        {~c"widget.json", Jason.encode!(widget)},
        {~c"assets/icons/icon.svg", @icon},
        {~c"assets/images/logo.png", @logo},
        {~c"assets/fonts/Body.woff2", @font}
      ] ++ extra_files

    {:ok, _} = :zip.create(String.to_charlist(path), files)
    on_exit(fn -> File.rm(path) end)
    %Plug.Upload{path: path, filename: "listing.zip", content_type: "application/zip"}
  end

  defp json(widget) do
    path = Path.join(System.tmp_dir!(), "package-#{System.unique_integer([:positive])}.json")
    File.write!(path, Jason.encode!(widget))
    on_exit(fn -> File.rm(path) end)
    %Plug.Upload{path: path, filename: "widget.json", content_type: "application/json"}
  end

  defp text_widget(ctx) do
    widget_json(ctx)
    |> Map.drop(["assets", "icon", "integration"])
    |> Map.put("template", %{"type" => "text", "name" => "t", "opts" => %{"text" => "Hi"}})
  end

  defp install(ctx, upload, opts \\ []),
    do:
      Packages.install(
        ctx.network.id,
        upload,
        Keyword.merge([store: ctx.store, delete: ctx.delete], opts)
      )

  defp logo_key(ctx), do: Packages.asset_key(ctx.slug, "assets/images/logo.png", @logo)

  defp stored_keys do
    receive do
      {:stored, key, _body, _type} -> [key | stored_keys()]
    after
      0 -> []
    end
  end

  defp deleted_keys do
    receive do
      {:deleted, key} -> [key | deleted_keys()]
    after
      0 -> []
    end
  end

  defp use_widget(ctx, widget, options) do
    {:ok, _} = NetworkAccess.set_access(ctx.network.id, widget.id, "all")
    playlist = playlist_fixture(%{organization_id: ctx.organization.id, name: "Lobby"})

    {:ok, _} =
      Resources.insert_item_into_playlist(playlist.id, nil, widget.id, 0, 1000, options)

    playlist
  end

  describe "install/3" do
    test "installs a package as a hidden network widget with stored assets", ctx do
      user = user_fixture()
      upload = zip(widget_json(ctx))

      # Template lint warnings come back with the binding warnings.
      assert {:ok, %{widget: widget, created: true, version: 1, warnings: [font_warning]}} =
               install(ctx, upload, uploaded_by: user.id)

      assert font_warning =~ "/fonts/0: Font Body blocks the item"

      assert widget.network_id == ctx.network.id
      refute widget.is_system
      assert is_nil(widget.organization_id)
      refute Packages.managed?(widget)

      assert_received {:stored, "widget-assets/" <> logo_key, @logo, "image/png"}
      assert_received {:stored, "widget-assets/" <> _icon, @icon, "image/svg+xml"}
      assert_received {:stored, "widget-assets/" <> _font, @font, "font/woff2"}

      logo = "https://cdn.test/widget-assets/" <> logo_key
      assert logo =~ ~r"/#{ctx.slug}/[0-9a-f]{16}/images/logo.png$"
      assert widget.template["style"]["background-image"] == "url(#{logo})"
      assert hd(widget.template["components"])["opts"]["url"] == logo
      assert widget.icon =~ ~r"^https://cdn.test/widget-assets/#{ctx.slug}/.+/icons/icon.svg$"
      assert [%{"name" => "Body", "url" => "https://cdn.test/" <> _}] = widget.fonts

      assert NetworkAccess.get_widget(ctx.network.id, widget.id).access == "hidden"

      integration = Integrations.get_integration_by_widget_and_name(widget.id, "listing")

      assert integration.pull_config["fetcher_module"] ==
               "Castmill.Widgets.Integrations.Fetchers.TestChoices"

      assert integration.pull_config["max"] == 1
      assert integration.credential_schema == %{"auth_type" => "none"}
      assert integration.refresh_mode == "on_demand"
      assert is_nil(integration.pull_endpoint)

      assert [%{version: 1, filename: "listing.zip", uploaded_by_id: uploaded_by}] =
               Packages.list_versions(widget.id)

      assert uploaded_by == user.id
      assert Packages.get_version(widget.id, 1).content == File.read!(upload.path)

      urls = [widget.icon, hd(widget.fonts)["url"], logo]

      assert Enum.sort(Packages.get_version(widget.id, 1).asset_keys) ==
               urls
               |> Enum.map(&String.replace_prefix(&1, "https://cdn.test/", ""))
               |> Enum.sort()

      assert is_nil(Packages.get_version(widget.id, 2))
      widget_id = widget.id
      assert %{^widget_id => %{version: 1}} = Packages.latest_versions([widget.id])
      assert Packages.latest_versions([]) == %{}
    end

    test "installs plain widget.json packages", ctx do
      assert {:ok, %{widget: installed, created: true}} = install(ctx, json(text_widget(ctx)))
      refute_received {:stored, _, _, _}
      assert installed.fonts == []
      assert is_nil(Integrations.get_integration_by_widget_and_name(installed.id, "listing"))
    end

    test "installs a widget with a long slug whose icon URL is longer than 255", ctx do
      ctx = %{ctx | slug: String.duplicate("s", 240)}

      assert {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      assert String.length(widget.icon) > 255
      assert Repo.get!(Castmill.Widgets.Widget, widget.id).icon == widget.icon
    end

    test "a new version updates the widget and its integration and keeps its access", ctx do
      {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      {:ok, _} = NetworkAccess.set_access(ctx.network.id, widget.id, "all")

      update =
        widget_json(ctx, %{
          "description" => "Rotates listings",
          "integration" => %{
            "name" => "listing",
            "fetcher" => "test_choices",
            "config" => %{"max" => 3}
          }
        })
        |> Map.delete("icon")

      assert {:ok, %{widget: updated, created: false, version: 2}} = install(ctx, zip(update))
      assert updated.id == widget.id
      assert updated.description == "Rotates listings"
      assert is_nil(updated.icon)
      assert NetworkAccess.get_widget(ctx.network.id, widget.id).access == "all"

      integration = Integrations.get_integration_by_widget_and_name(widget.id, "listing")
      assert integration.pull_config["max"] == 3
      assert integration.refresh_mode == "scheduled"
      assert Enum.map(Packages.list_versions(widget.id), & &1.version) == [2, 1]
    end

    test "keeps the last 10 versions and deletes assets only older versions used", ctx do
      {:ok, _} = install(ctx, zip(widget_json(ctx)))
      first_keys = stored_keys()
      assert length(first_keys) == 3

      upload = json(Map.put(text_widget(ctx), "integration", widget_json(ctx)["integration"]))
      for _ <- 2..10, do: assert({:ok, _} = install(ctx, upload))
      assert deleted_keys() == []

      assert {:ok, %{version: 11}} = install(ctx, upload)

      widget = Widgets.get_widget_by_slug(ctx.slug)
      assert Enum.map(Packages.list_versions(widget.id), & &1.version) == Enum.to_list(11..2//-1)
      assert Enum.sort(deleted_keys()) == Enum.sort(first_keys)
    end

    test "keeps old assets that saved playlist items still reference", ctx do
      schema = %{"background" => %{"type" => "string", "default" => "{{asset:images.logo}}"}}
      first = widget_json(ctx, %{"options_schema" => schema})
      {:ok, %{widget: widget}} = install(ctx, zip(first))
      first_keys = stored_keys()
      [logo] = Enum.filter(first_keys, &String.ends_with?(&1, "/images/logo.png"))
      playlist = use_widget(ctx, widget, %{"background" => "https://cdn.test/" <> logo})

      upload =
        text_widget(ctx)
        |> Map.put("options_schema", %{"background" => %{"type" => "string"}})
        |> Map.put("integration", widget_json(ctx)["integration"])
        |> json()

      for _ <- 2..11, do: assert({:ok, _} = install(ctx, upload))

      assert Enum.sort(deleted_keys()) == Enum.sort(first_keys -- [logo])
      assert Repo.get_by(WidgetDeferredAsset, slug: ctx.slug, key: logo)

      [item] = Resources.get_playlist_items(playlist.id)

      assert {:ok, _} =
               Widgets.update_widget_config(
                 playlist.id,
                 item.id,
                 %{"background" => "removed"},
                 nil
               )

      assert {:ok, _} = install(ctx, upload)
      assert deleted_keys() == [logo]
      refute Repo.get_by(WidgetDeferredAsset, slug: ctx.slug, key: logo)
    end

    test "deletes the assets of refused uploads unless a kept version uses them", ctx do
      {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      kept = stored_keys()
      use_widget(ctx, widget, %{})

      required =
        widget_json(ctx, %{
          "options_schema" => %{"estate" => %{"type" => "string", "required" => true}}
        })
        |> put_in(["assets", "images", "photo"], %{"path" => "assets/images/photo.png"})

      assert {:error, {:incompatible, [_]}} =
               install(ctx, zip(required, [{~c"assets/images/photo.png", "photo"}]))

      assert [photo] = stored_keys() -- kept
      assert photo =~ ~r"/images/photo.png$"
      assert deleted_keys() == [photo]

      # A new widget that can't be installed keeps nothing.
      other = %{ctx | slug: "#{ctx.slug}-other"}
      invalid = widget_json(other, %{"options_schema" => %{"x" => "nope"}})
      assert {:error, %Ecto.Changeset{}} = install(other, zip(invalid))
      assert Enum.sort(deleted_keys()) == Enum.sort(stored_keys())
    end

    test "deletes the stored assets when storing one fails", ctx do
      # Files are stored in path order, so the logo is stored last.
      store = fn key, body, type ->
        if type == "image/png", do: {:error, :unavailable}, else: ctx.store.(key, body, type)
      end

      assert {:error, "Failed to store asset assets/images/logo.png" <> _} =
               install(ctx, zip(widget_json(ctx)), store: store)

      stored = stored_keys()
      assert length(stored) == 2
      # The logo's key was tracked before storing, so its deletion is tried too.
      assert Enum.sort(stored) == Enum.sort(deleted_keys()) -- [logo_key(ctx)]
      # Scoped to the slug: unsandboxed tests (and runs) sharing the database
      # commit trackers of their own.
      refute Repo.exists?(from(a in WidgetDeferredAsset, where: a.slug == ^ctx.slug))
    end

    test "refuses slugs used by other scopes and widgets the platform manages", ctx do
      other = network_fixture()
      upload = fn slug -> zip(widget_json(%{ctx | slug: slug})) end

      for attrs <- [
            %{is_system: false, network_id: other.id},
            %{is_system: false, organization_id: ctx.organization.id},
            %{is_system: true}
          ] do
        widget = widget_fixture(Map.put(attrs, :name, "Taken #{System.unique_integer()}"))
        assert {:error, :slug_taken} = install(ctx, upload.(widget.slug))
      end

      managed =
        widget_fixture(%{
          is_system: false,
          network_id: ctx.network.id,
          name: "Managed #{System.unique_integer()}",
          meta: %{"managed_by" => "castmill-saas"}
        })

      assert Packages.managed?(managed)
      assert {:error, :managed_widget} = install(ctx, upload.(managed.slug))
      assert {:error, :invalid_slug} = install(ctx, upload.("bad slug!"))
    end

    test "refuses unknown fetchers, asset references and invalid widgets", ctx do
      unknown_fetcher = widget_json(ctx, %{"integration" => %{"fetcher" => "nope"}})
      assert {:error, {:unknown_fetcher, "nope"}} = install(ctx, zip(unknown_fetcher))

      outside =
        widget_json(ctx, %{
          "integration" => %{"fetcher" => "Elixir.Castmill.Repo"}
        })

      assert {:error, {:unknown_fetcher, _}} = install(ctx, zip(outside))

      assert {:error, :invalid_integration} =
               install(ctx, zip(widget_json(ctx, %{"integration" => "rss"})))

      missing =
        widget_json(ctx, %{
          "template" => %{
            "type" => "image",
            "name" => "i",
            "opts" => %{"url" => "{{asset:images.nope}}"}
          }
        })

      assert {:error, "Unknown asset reference {{asset:images.nope}}"} =
               install(ctx, zip(missing))

      no_font =
        put_in(
          widget_json(ctx),
          ["assets", "fonts", "body", "path"],
          "assets/fonts/Missing.woff2"
        )

      assert {:error, "Unknown font asset assets/fonts/Missing.woff2"} =
               install(ctx, zip(no_font))

      assert {:error, %Ecto.Changeset{}} =
               install(ctx, zip(widget_json(ctx, %{"options_schema" => %{"x" => "nope"}})))

      assert {:error, "Widget must have a 'template' field"} =
               install(ctx, json(Map.delete(widget_json(ctx), "template")))

      assert is_nil(Widgets.get_widget_by_slug(ctx.slug))
    end

    test "refuses integrations without an installed fetcher or with dispatch overrides", ctx do
      integration = widget_json(ctx)["integration"]

      no_fetcher = widget_json(ctx, %{"integration" => Map.delete(integration, "fetcher")})

      assert {:error, "The widget's integration must declare an installed fetcher"} =
               install(ctx, zip(no_fetcher))

      for {key, value} <- [{"fetcher_module", nil}, {"endpoint", "http://10.0.0.1/"}] do
        overriding = put_in(integration, ["config", key], value)
        message = ~s(The widget's integration config can't set "#{key}")

        assert {:error, ^message} =
                 install(ctx, zip(widget_json(ctx, %{"integration" => overriding})))
      end

      for key <- ["authorization_url", "token_url"] do
        oauth =
          put_in(integration, ["credential_schema"], %{
            "auth_type" => "oauth2",
            "oauth2" => %{key => "http://127.0.0.1/token"}
          })

        assert {:error, "The widget's integration can't set OAuth URLs"} =
                 install(ctx, zip(widget_json(ctx, %{"integration" => oauth})))
      end

      # An integration in meta is checked too.
      in_meta =
        widget_json(ctx, %{"meta" => %{"integration" => %{"fetcher" => "nope"}}})
        |> Map.delete("integration")

      assert {:error, {:unknown_fetcher, "nope"}} = install(ctx, zip(in_meta))

      assert {:ok, %{widget: widget}} =
               install(ctx, zip(Map.put(in_meta, "meta", %{"integration" => integration})))

      assert widget.meta == %{"integration" => integration}
      assert Integrations.get_integration_by_widget_and_name(widget.id, "listing")
    end

    test "refuses versions that rename or remove the integration", ctx do
      {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      renamed = put_in(widget_json(ctx), ["integration", "name"], "listings")
      message = ~s(This version can't rename or remove the widget's integration "listing")

      assert {:error, ^message} = install(ctx, zip(renamed))
      assert {:error, ^message} = install(ctx, json(text_widget(ctx)))

      assert is_nil(Integrations.get_integration_by_widget_and_name(widget.id, "listings"))
      assert Enum.map(Packages.list_versions(widget.id), & &1.version) == [1]
    end

    test "an install failing after storing its assets leaves them to the next release", ctx do
      # Aborts the transaction once an asset is stored, so the install raises.
      store = fn key, body, type ->
        Repo.query("SELECT 1/0")
        ctx.store.(key, body, type)
      end

      assert_raise Postgrex.Error, fn -> install(ctx, zip(widget_json(ctx)), store: store) end
      stored = stored_keys()
      assert length(stored) == 3

      assert :ok = Packages.release_assets(ctx.slug, [], delete: ctx.delete)
      assert Enum.sort(deleted_keys()) == Enum.sort(stored)
    end

    test "reports storage failures", ctx do
      store = fn _key, _body, _type -> {:error, :unavailable} end

      assert {:error, "Failed to store asset assets/" <> _} =
               install(ctx, zip(widget_json(ctx)), store: store)
    end

    test "refuses updates that would make saved items invalid", ctx do
      {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      playlist = use_widget(ctx, widget, %{"title" => "Hello"})

      required =
        widget_json(ctx, %{
          "options_schema" => %{
            "title" => %{"type" => "string"},
            "estate" => %{"type" => "string", "required" => true}
          }
        })

      assert {:error, {:incompatible, [item]}} = install(ctx, zip(required))

      assert item == %{
               playlist_id: playlist.id,
               playlist_name: "Lobby",
               organization_id: ctx.organization.id,
               error: "Field estate is required but missing"
             }

      assert Enum.map(Packages.list_versions(widget.id), & &1.version) == [1]

      # Saved items lack the new option, so it can't be required (even with a default).
      with_default = put_in(required, ["options_schema", "estate", "default"], "1")
      assert {:error, {:incompatible, [_]}} = install(ctx, zip(with_default))

      optional = put_in(required, ["options_schema", "estate"], %{"type" => "string"})
      assert {:ok, %{version: 2}} = install(ctx, zip(optional))
    end

    test "refuses updates that would make saved data invalid", ctx do
      with_data = fn type -> widget_json(ctx, %{"data_schema" => %{"count" => type}}) end
      {:ok, %{widget: widget}} = install(ctx, zip(with_data.("string")))
      playlist = use_widget(ctx, widget, %{})
      [item] = Resources.get_playlist_items(playlist.id)

      # Absent data isn't validated.
      assert {:ok, %{version: 2}} = install(ctx, zip(with_data.("number")))
      assert {:ok, %{version: 3}} = install(ctx, zip(with_data.("string")))

      assert {:ok, _} = Widgets.update_widget_config(playlist.id, item.id, nil, %{"count" => "a"})

      assert {:error, {:incompatible, [%{playlist_id: playlist_id}]}} =
               install(ctx, zip(with_data.("number")))

      assert playlist_id == playlist.id
    end

    test "refuses updates that would shorten saved editable texts", ctx do
      editable = fn max ->
        widget_json(ctx, %{
          "template" => %{
            "type" => "text",
            "name" => "price",
            "opts" => %{"text" => "1"},
            "editable" => %{"key" => "price", "label" => "Price", "max_length" => max}
          }
        })
      end

      {:ok, %{widget: widget}} = install(ctx, zip(editable.(20)))
      use_widget(ctx, widget, %{"overrides" => %{"price" => %{"text" => "On request"}}})

      assert {:error, {:incompatible, [%{error: error}]}} = install(ctx, zip(editable.(5)))
      assert error =~ "price"
    end
  end

  describe "delete_network_widget/2" do
    test "deletes assets deferred while a saved playlist item referenced them", ctx do
      first = widget_json(ctx)
      {:ok, %{widget: widget}} = install(ctx, zip(first))
      first_keys = stored_keys()
      [logo] = Enum.filter(first_keys, &String.ends_with?(&1, "/images/logo.png"))
      playlist = use_widget(ctx, widget, %{"background" => "https://cdn.test/" <> logo})

      upload =
        text_widget(ctx)
        |> Map.put("integration", widget_json(ctx)["integration"])
        |> json()

      for _ <- 2..11, do: assert({:ok, _} = install(ctx, upload))
      assert Enum.sort(deleted_keys()) == Enum.sort(first_keys -- [logo])
      assert Repo.get_by(WidgetDeferredAsset, slug: ctx.slug, key: logo)

      Repo.delete!(playlist)

      assert {:ok, _} =
               Packages.delete_network_widget(ctx.network.id, widget.id, delete: ctx.delete)

      assert deleted_keys() == [logo]
      refute Repo.get_by(WidgetDeferredAsset, slug: ctx.slug, key: logo)
    end

    test "deletes uploaded widgets that no playlist uses", ctx do
      {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      other = network_fixture()

      assert {:error, :not_found} = Packages.delete_network_widget(other.id, widget.id)
      assert {:error, :not_found} = Packages.delete_network_widget(ctx.network.id, "x")

      playlist = use_widget(ctx, widget, %{})
      organization_id = ctx.organization.id

      assert {:error, {:in_use, [^organization_id]}} =
               Packages.delete_network_widget(ctx.network.id, widget.id)

      Castmill.Repo.delete!(playlist)
      stored = stored_keys()
      assert deleted_keys() == []

      assert {:ok, _} =
               Packages.delete_network_widget(ctx.network.id, to_string(widget.id),
                 delete: ctx.delete
               )

      assert is_nil(Widgets.get_widget_by_slug(ctx.slug))
      assert Packages.list_versions(widget.id) == []
      assert Enum.sort(deleted_keys()) == Enum.sort(stored)
    end

    test "logs the assets it can't delete", ctx do
      {:ok, %{widget: widget}} = install(ctx, zip(widget_json(ctx)))
      failing = fn _key -> {:error, :unavailable} end

      log =
        ExUnit.CaptureLog.capture_log(fn ->
          assert {:ok, _} =
                   Packages.delete_network_widget(ctx.network.id, widget.id, delete: failing)
        end)

      assert log =~ "Could not delete asset widget-assets/#{ctx.slug}/"
      assert is_nil(Widgets.get_widget_by_slug(ctx.slug))
    end

    test "never deletes widgets the platform manages", ctx do
      managed =
        widget_fixture(%{
          is_system: false,
          network_id: ctx.network.id,
          name: "Managed #{System.unique_integer()}",
          meta: %{"managed_by" => "castmill-saas"}
        })

      assert {:error, :managed_widget} =
               Packages.delete_network_widget(ctx.network.id, managed.id)
    end
  end

  describe "PackageProcessor" do
    test "ignores package files outside assets/" do
      path = Path.join(System.tmp_dir!(), "slip-#{System.unique_integer([:positive])}.zip")

      {:ok, _} =
        :zip.create(String.to_charlist(path), [
          {~c"widget.json", ~s({"name": "x", "template": {}})},
          {~c"assets/../../escaped.png", @logo},
          {~c"assets/images//double.png", @logo},
          {~c"assets/./images/dot.png", @logo},
          {~c"assets/images/ok.png", @logo}
        ])

      on_exit(fn -> File.rm(path) end)

      assert {:ok, _data, %{files: files} = assets} = PackageProcessor.process_zip_package(path)
      assert Map.keys(files) == ["assets/images/ok.png"]
      PackageProcessor.cleanup_assets(assets)
    end

    test "installs a package with unnormalized asset paths, skipping them", ctx do
      extra = [
        {~c"assets/images//double.png", @logo},
        {~c"assets/./images/dot.png", @logo}
      ]

      assert {:ok, %{version: 1}} = install(ctx, zip(widget_json(ctx), extra))
      assert_received {:stored, key, @logo, _type}
      assert key =~ ~r"^widget-assets/#{ctx.slug}/\w+/images/logo\.png$"
      refute_received {:stored, _key, @logo, _type}
    end

    test "resolves asset references anywhere but in the declaration" do
      data = %{
        "assets" => %{"images" => %{"bg" => %{"path" => "assets/bg.png"}}, "fonts" => []},
        "template" => %{"a" => ["x {{asset:images.bg}} y", 1, nil]},
        "icon" => "{{asset:images.bg}}"
      }

      url_for = fn "assets/bg.png" -> "/u/bg.png" end

      assert {:ok, resolved} = PackageProcessor.resolve_asset_references(data, url_for)
      assert resolved["template"] == %{"a" => ["x /u/bg.png y", 1, nil]}
      assert resolved["icon"] == "/u/bg.png"
      assert resolved["assets"] == data["assets"]

      assert {:ok, %{"t" => "plain"}} =
               PackageProcessor.resolve_asset_references(%{"t" => "plain"}, url_for)

      assert {:error, "Unknown asset reference {{asset:fonts.bg}}"} =
               PackageProcessor.resolve_asset_references(
                 %{"assets" => "nope", "t" => "{{asset:fonts.bg}}"},
                 url_for
               )
    end
  end

  describe "storage keys" do
    test "asset_key/3 refuses a path or slug escaping the slug's directory" do
      assert Packages.asset_key("w", "assets/images/a.png", "x") =~ ~r"^widget-assets/w/"

      for {slug, path} <- [
            {"w", "assets/../../other/a.png"},
            {"w", "assets/images/../a.png"},
            {"w", "assets/images//a.png"},
            {"w", "assets/images\\a.png"},
            {"w/..", "assets/images/a.png"},
            {"", "assets/images/a.png"}
          ] do
        assert_raise ArgumentError, fn -> Packages.asset_key(slug, path, "x") end
      end
    end

    @tag capture_log: true
    test "public storage refuses keys leaving its directory, deleting nothing" do
      Castmill.PublicStorage.Fake.install()

      assert Castmill.PublicStorage.valid_key?("widget-assets/w/0123/images/a.png")
      assert {:ok, _url} = Castmill.PublicStorage.put("a/b.png", "x", "image/png")

      for key <- ["../a/b.png", "a/../b.png", "/a/b.png", "a\\b", "a/\0", "", nil] do
        refute Castmill.PublicStorage.valid_key?(key)
        assert {:error, :invalid_key} = Castmill.PublicStorage.put(key, "x", "image/png")
        assert :ok = Castmill.PublicStorage.delete(key)
      end

      assert Map.keys(Castmill.PublicStorage.Fake.files()) == ["a/b.png"]
      refute_received {:feed_media_deleted, _key}
    end

    test "public storage refuses to store unnormalized keys but still deletes them" do
      Castmill.PublicStorage.Fake.install()

      # Stored by older versions, which kept zip entry paths as they were.
      for key <- ["a//b.png", "a/./b.png"] do
        refute Castmill.PublicStorage.valid_key?(key)
        assert {:error, :invalid_key} = Castmill.PublicStorage.put(key, "x", "image/png")
        assert :ok = Castmill.PublicStorage.delete(key)
        assert_received {:feed_media_deleted, ^key}
      end
    end
  end

  describe "asset_references/1" do
    test "finds exactly the placeholders publishing resolves, whitespace included" do
      data = %{
        "template" => %{"a" => ["url({{\n\tasset:images.logo }})", 1, nil]},
        "icon" => "{{asset:fonts.main.woff}} {{asset:bad category.x}}"
      }

      assert Enum.sort(PackageProcessor.asset_references(data)) ==
               [{"fonts", "main.woff"}, {"images", "logo"}]

      data = Map.update!(data, "icon", &String.replace(&1, " {{asset:bad category.x}}", ""))

      declared = %{
        "images" => %{"logo" => %{"path" => "l.png"}},
        "fonts" => %{"main.woff" => %{"path" => "m.woff"}}
      }

      assert {:ok, resolved} =
               PackageProcessor.resolve_asset_references(
                 Map.put(data, "assets", declared),
                 &("/u/" <> &1)
               )

      assert PackageProcessor.asset_references(Map.delete(resolved, "assets")) == []
    end
  end

  describe "asset_reference_errors/2" do
    test "lists every unknown or malformed placeholder by path, refusing to publish them" do
      data = %{
        "assets" => %{"images" => %{"logo" => %{"path" => "l.png"}}},
        "template" => %{
          "a" => ["{{asset:images.logo}} {{asset:images.x}}", %{"b" => "{{asset:logo}}"}],
          "c" => "url({{ asset:images.my logo }}) {{ asset :images.logo}}"
        },
        "icon" => "{{asset:fonts.y}}"
      }

      url_for = &("/u/" <> &1)

      assert PackageProcessor.asset_reference_errors(data, url_for) == [
               {["icon"], "Unknown asset reference {{asset:fonts.y}}"},
               {["template", "a", 0], "Unknown asset reference {{asset:images.x}}"},
               {["template", "a", 1, "b"],
                "Malformed asset reference {{asset:logo}} (use {{asset:category.name}})"},
               {["template", "c"],
                "Malformed asset reference {{ asset:images.my logo }} (use {{asset:category.name}})"},
               {["template", "c"],
                "Malformed asset reference {{ asset :images.logo}} (use {{asset:category.name}})"}
             ]

      assert {:error, "Unknown asset reference {{asset:fonts.y}}"} =
               PackageProcessor.resolve_asset_references(data, url_for)

      assert {:error, "Malformed asset reference {{asset:logo}}" <> _} =
               PackageProcessor.resolve_asset_references(%{"t" => "{{asset:logo}}"}, url_for)

      # Only the resolvable ones are replaced.
      assert %{"template" => %{"a" => ["/u/l.png {{asset:images.x}}", _]}} =
               PackageProcessor.replace_asset_references(data, url_for)
    end
  end

  describe "IndexWidgetPackageAssetDirs migration" do
    unless Code.ensure_loaded?(Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs) do
      Code.require_file(
        "../../../priv/repo/migrations/20261214140000_index_widget_package_asset_dirs.exs",
        __DIR__
      )
    end

    test "backfills the directories ZIP packages recorded before reference", ctx do
      dir = "widget-assets/other/0123456789abcdef/"
      json = Jason.encode!(%{"name" => "Zip", "icon" => "https://cdn.test/#{dir}logo.png"})

      {:ok, {_name, zip}} =
        :zip.create(~c"package.zip", [{~c"widget.json", json}, {~c"a.txt", "plain"}], [:memory])

      widget = widget_fixture(%{is_system: false, organization_id: ctx.organization.id})

      package =
        Repo.insert!(%Castmill.Widgets.WidgetPackage{
          widget_id: widget.id,
          version: 1,
          filename: "zip.zip",
          content_type: "application/zip",
          size: byte_size(zip),
          sha256: "x",
          content: zip
        })

      assert Packages.missing_asset_dirs([dir]) == [dir]

      Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs.backfill_packages(Repo)

      assert Repo.reload!(package).asset_dirs == [dir]
      assert Packages.missing_asset_dirs([dir]) == []
    end

    test "the backfill takes no asset locks, so a concurrent install can't deadlock it", ctx do
      dir = "widget-assets/other/0123456789abcdef/"
      json = Jason.encode!(%{"name" => "Locked", "icon" => "https://cdn.test/#{dir}logo.png"})
      widget = widget_fixture(%{is_system: false, organization_id: ctx.organization.id})

      package =
        Repo.insert!(%Castmill.Widgets.WidgetPackage{
          widget_id: widget.id,
          version: 1,
          filename: "p.json",
          content_type: "application/json",
          size: byte_size(json),
          sha256: "x",
          content: json
        })

      # A separate session (an install) holding the asset lock of the owner,
      # until the test process (linked) exits.
      {:ok, holder} =
        Repo.config()
        |> Keyword.take([:hostname, :port, :username, :password, :database])
        |> Postgrex.start_link()

      Postgrex.query!(holder, "SELECT pg_advisory_lock(hashtext('widget-package:other'))", [])

      # Waiting for it would fail instead of hanging.
      Repo.query!("SET LOCAL lock_timeout = '5s'")

      advisory =
        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()"

      %{rows: [[before]]} = Repo.query!(advisory)

      Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs.backfill_packages(Repo)

      assert %{rows: [[^before]]} = Repo.query!(advisory)
      assert Repo.reload!(package).asset_dirs == [dir]
      assert Packages.missing_asset_dirs([dir]) == []

      # The recreated trigger indexes later writes of `asset_dirs`.
      other = "widget-assets/again/0123456789abcdef/"
      Repo.update!(Ecto.Changeset.change(package, asset_dirs: [other]))
      assert Packages.missing_asset_dirs([dir, other]) == [dir]
    end

    test "backfills JSON-escaped directories of JSON and ZIP packages", ctx do
      alias Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs, as: Migration

      dir = "widget-assets/other/0123456789abcdef/"
      # Valid JSON escaping every slash, as some encoders do.
      json =
        ~s({"name":"Escaped","icon":"https:\\/\\/cdn.test\\/#{String.replace(dir, "/", "\\/")}logo.png"})

      assert Jason.decode!(json)["icon"] == "https://cdn.test/#{dir}logo.png"

      {:ok, {_name, zip}} = :zip.create(~c"package.zip", [{~c"widget.json", json}], [:memory])
      widget = widget_fixture(%{is_system: false, organization_id: ctx.organization.id})

      packages =
        for {{content, type}, version} <-
              Enum.with_index([{json, "application/json"}, {zip, "application/zip"}], 1) do
          Repo.insert!(%Castmill.Widgets.WidgetPackage{
            widget_id: widget.id,
            version: version,
            filename: "p",
            content_type: type,
            size: byte_size(content),
            sha256: "x",
            content: content
          })
        end

      Migration.backfill_packages(Repo)

      assert Enum.map(packages, &Repo.reload!(&1).asset_dirs) == [[dir], [dir]]
    end

    test "inflates only a ZIP's widget.json, within the size limit" do
      alias Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs, as: Migration

      dir = "widget-assets/other/0123456789abcdef/"
      json = Jason.encode!(%{"icon" => "https://cdn.test/#{dir}logo.png"})
      # Unrelated entries, one referencing a directory: neither is read.
      big = :binary.copy("widget-assets/x/fedcba9876543210/ ", 100_000)

      {:ok, {_name, zip}} =
        :zip.create(
          ~c"package.zip",
          [{~c"big.bin", big}, {~c"w/widget.json", json}, {~c"other/widget.json", "{}"}],
          [:memory]
        )

      counting = fn get_bin ->
        bin = get_bin.()
        send(self(), {:inflated, byte_size(bin)})
        bin
      end

      assert Migration.package_dirs(zip, counting) == [dir]
      assert_received {:inflated, size} when size == byte_size(json)
      refute_received {:inflated, _}

      # A widget.json larger than the limit is scanned while inflating, not
      # inflated whole, escaped slashes included.
      escaped = "widget-assets\\/esc\\/fedcba9876543210\\/"
      padding = :binary.copy(" ", 10 * 1024 * 1024 + 1)

      huge =
        ~s({"icon":"https://cdn.test/#{dir}a.png","pad":"#{padding}","b":"#{escaped}b.png"})

      {:ok, {_name, zip}} = :zip.create(~c"package.zip", [{~c"widget.json", huge}], [:memory])

      assert Migration.package_dirs(zip, counting) ==
               Enum.sort([dir, "widget-assets/esc/fedcba9876543210/"])

      refute_received {:inflated, _}

      # Also when stored uncompressed.
      {:ok, {_name, zip}} =
        :zip.create(~c"package.zip", [{~c"widget.json", huge}], [:memory, uncompress: :all])

      assert Migration.package_dirs(zip, counting) ==
               Enum.sort([dir, "widget-assets/esc/fedcba9876543210/"])
    end

    test "decodes every JSON string escape in a widget.json larger than the limit" do
      alias Castmill.Repo.Migrations.IndexWidgetPackageAssetDirs, as: Migration

      # Valid JSON for `widget-assets/other/0123456789abcdef/` and
      # `widget-assets/uni/fedcba9876543210/`; an escaped backslash is not a slash.
      unicode = ~S(widget-assets\u002fother\u002F0123456789abcdef\u002f)
      mixed = ~S(widget\u002dassets/uni\/fedcba98765432\u00310/)
      not_dir = ~S(widget-assets\\u002fno\\u002f0123456789abcdef\\u002f)
      padding = :binary.copy(" ", 10 * 1024 * 1024 + 1)

      huge =
        ~s({"a":"#{unicode}a.png","pad":"#{padding}","b":"#{mixed}b.png","c":"#{not_dir}"})

      assert Jason.decode!(huge)["a"] == "widget-assets/other/0123456789abcdef/a.png"

      expected = ["widget-assets/other/0123456789abcdef/", "widget-assets/uni/fedcba9876543210/"]

      for opts <- [[:memory], [:memory, uncompress: :all]] do
        {:ok, {_name, zip}} = :zip.create(~c"package.zip", [{~c"widget.json", huge}], opts)
        assert Migration.package_dirs(zip) == expected
      end
    end
  end
end
