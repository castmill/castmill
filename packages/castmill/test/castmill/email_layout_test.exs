defmodule Castmill.EmailLayoutTest do
  use Castmill.DataCase, async: true

  import Castmill.NetworksFixtures

  alias Castmill.{EmailBrand, EmailLayout, EmailRenderer}

  defp render(brand, blocks, opts \\ []),
    do: EmailLayout.render(brand, Keyword.merge([subject: "Subject", blocks: blocks], opts))

  test "renders the same content as HTML and text, escaped" do
    {html, text} =
      render(EmailBrand.castmill(), [
        {:heading, "Hello <you>"},
        {:text,
         ["Join ", {:strong, "A&B"}, " or read ", {:link, "the docs", "https://x.test/?a=1&b=2"}]},
        {:button, "Accept", "https://x.test/accept?token=a&b"},
        {:link, "https://x.test/accept?token=a&b"},
        {:code, "TOKEN-123"},
        {:steps, [{"First", "Do this"}, {"Second", ["Then ", {:strong, "that"}]}]},
        {:note, "Ignore if unexpected."}
      ])

    assert html =~ "Hello &lt;you&gt;"
    assert html =~ "<strong"
    assert html =~ "A&amp;B"
    assert html =~ ~s(href="https://x.test/accept?token=a&amp;b")
    refute html =~ "<you>"

    assert text =~ "Hello <you>"
    assert text =~ "Join A&B or read the docs (https://x.test/?a=1&b=2)"
    assert text =~ "Accept:\nhttps://x.test/accept?token=a&b"
    assert text =~ "TOKEN-123"
    assert text =~ "1. First: Do this\n2. Second: Then that"
    refute text =~ "<strong"
    refute text =~ "<a "
  end

  test "keeps a fixed width in Outlook" do
    {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}])

    assert html =~ ~s(<!--[if mso]><table role="presentation" width="560")
    assert html =~ "<!--[if mso]></td></tr></table><![endif]-->"
  end

  test "supports dark mode and has a preheader" do
    {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}], preheader: "Preview text")

    assert html =~ ~s(<meta name="color-scheme" content="light dark">)
    assert html =~ "@media (prefers-color-scheme: dark)"
    assert html =~ "Preview text"
  end

  test "Castmill emails show the Castmill logo for light and dark backgrounds" do
    {html, text} = render(EmailBrand.castmill(), [{:text, "Hi"}])

    assert html =~ "/images/email/castmill-logo-light.png"
    assert html =~ "/images/email/castmill-logo-dark.png"
    assert text =~ "support@castmill.com"
  end

  test "a network without a logo shows its name, and never Castmill" do
    brand = EmailBrand.for_network(network_fixture(%{name: "Tylöprint", logo: nil}))
    {html, text} = render(brand, [{:text, "Hi"}], reason: "Because.")

    refute html =~ "<img"
    assert html =~ "Tylöprint"

    for body <- [html, text] do
      refute body =~ "Castmill"
      refute body =~ "castmill-logo"
    end
  end

  test "network logos follow the dashboard's rules" do
    both =
      EmailBrand.for_network(
        network_fixture(%{
          logo: "https://cdn.test/dark.png",
          logo_light: "https://cdn.test/light.png"
        })
      )

    assert %{logo_url: "https://cdn.test/light.png", logo_dark_url: "https://cdn.test/dark.png"} =
             both

    {html, _} = render(both, [{:text, "Hi"}])
    assert html =~ "https://cdn.test/light.png"
    assert html =~ "https://cdn.test/dark.png"

    # A logo made for dark backgrounds only is shown on a dark backdrop.
    dark_only = EmailBrand.for_network(network_fixture(%{logo: "https://cdn.test/dark.png"}))
    assert %{logo_backdrop: :dark} = dark_only
    {html, _} = render(dark_only, [{:text, "Hi"}])
    assert html =~ ~s(bgcolor="#151925")

    # A logo made for light backgrounds only keeps a light backdrop in dark mode.
    light_only =
      EmailBrand.for_network(network_fixture(%{logo_light: "https://cdn.test/light.png"}))

    assert %{logo_backdrop: :light, logo_url: "https://cdn.test/light.png"} = light_only
    {html, _} = render(light_only, [{:text, "Hi"}])
    assert html =~ ~s(bgcolor="#ffffff")
    refute html =~ "cm-dark-only\" style"

    # Only web addresses end up in emails.
    unsafe = EmailBrand.for_network(network_fixture(%{logo: "javascript:alert(1)"}))
    assert %{logo_url: nil} = unsafe
  end

  test "invitation links get https:// when the network domain has no scheme" do
    brand = EmailBrand.for_network(network_fixture(%{name: "Tylöprint"}))

    {html, text} =
      EmailRenderer.render_organization_invite(
        "Acme",
        "Tylöprint",
        "a@b.test",
        "tok",
        "net-abc.castmill.test",
        brand
      )

    assert html =~ "https://net-abc.castmill.test/invite-organization/?token=tok"
    assert text =~ "https://net-abc.castmill.test/invite-organization/?token=tok"

    {html, _text} =
      EmailRenderer.render_team_invite("Team", "a@b.test", "tok", "https://x.test/", brand)

    assert html =~ "https://x.test/invite/?token=tok"
  end

  describe "newsletter blocks" do
    test "render images, lists, dividers and feature cards as HTML and text" do
      {html, text} =
        render(EmailBrand.castmill(), [
          {:image, "https://cdn.test/hero.png", "Rotate <screens>", url: "https://x.test/"},
          {:list, ["Devices in teams", ["Rotation ", {:strong, "offline"}]]},
          {:divider},
          {:feature,
           %{
             title: "Rotate & flip",
             text: ["Pick ", {:strong, "90"}, " degrees."],
             image: "https://cdn.test/rotation.png",
             image_alt: "Device details",
             url: "https://x.test/devices?a=1&b=2",
             label: "Try it"
           }}
        ])

      # Images keep a pixel width for Outlook and scale down elsewhere.
      assert html =~
               ~s(<img src="https://cdn.test/hero.png" alt="Rotate &lt;screens&gt;" width="478")

      assert html =~ "max-width: 478px; height: auto;"

      assert html =~
               ~s(<a href="https://x.test/" target="_blank" style="text-decoration: none;"><img)

      assert html =~ "<ul "
      assert html =~ "margin: 0 0 16px 24px"
      assert html =~ ~s(<li class="cm-body")
      assert html =~ "Rotation <strong"

      assert html =~ ~s(class="cm-rule" height="1")

      assert html =~ ~s(alt="Device details" width="436")
      assert html =~ "Rotate &amp; flip</a></h2>"
      assert html =~ ~s(href="https://x.test/devices?a=1&amp;b=2")
      assert html =~ "Try it &rarr;</a>"
      refute html =~ "Rotate & flip"

      assert text =~ "Rotate <screens> (https://x.test/)"
      assert text =~ "- Devices in teams\n- Rotation offline"
      assert text =~ "\n----------\n"

      assert text =~
               "Rotate & flip\nPick 90 degrees.\nTry it: https://x.test/devices?a=1&b=2"

      refute text =~ "<strong"
    end

    test "a feature without a link or image is plain text, and a small image keeps its width" do
      {html, text} =
        render(EmailBrand.castmill(), [
          {:feature, %{title: "Faster", text: "Uploads are faster."}},
          {:image, "https://cdn.test/icon.png", "", width: 120},
          {:image, "https://cdn.test/huge.png", "Huge", width: 2000}
        ])

      assert html =~ ">Faster</h2>"
      refute html =~ "&rarr;"
      assert html =~ ~s(alt="" width="120")
      assert html =~ ~s(alt="Huge" width="478")

      assert text =~ "Faster\nUploads are faster."
      # Decorative images (empty alt) are left out of the text version.
      refute text =~ "icon.png"
      assert text =~ "[Huge]"
    end

    test "linked images always have an accessible name" do
      {html, _text} =
        render(EmailBrand.castmill(), [
          {:feature,
           %{
             title: "Rotate",
             text: "Text",
             image: "https://cdn.test/f.png",
             url: "https://x.test/f"
           }},
          {:image, "https://cdn.test/deco.png", "", url: "https://x.test/deco"}
        ])

      # A linked feature image without alt text uses the title.
      assert html =~ ~s(<img src="https://cdn.test/f.png" alt="Rotate")
      # A decorative image (empty alt) is not linked.
      refute html =~ ~s(href="https://x.test/deco")
      assert html =~ ~s(<img src="https://cdn.test/deco.png" alt="")
    end

    test "decorative images with blank alt are left out of both parts" do
      {html, text} =
        render(EmailBrand.castmill(), [
          {:image, "https://cdn.test/deco.png", "  ", url: "https://x.test/deco"}
        ])

      refute html =~ "https://x.test/deco"
      refute text =~ "https://x.test/deco"
    end

    test "drop URLs that are not http(s), mailto or relative" do
      unsafe = [
        "javascript:alert(1)",
        " JavaScript:alert(1)",
        "java\tscript:alert(1)",
        "data:text/html,x"
      ]

      for url <- unsafe do
        {html, text} =
          render(
            EmailBrand.castmill(),
            [
              {:text, ["Read ", {:link, "this", url}]},
              {:button, "Click", url},
              {:link, url},
              {:image, url, "Alt"},
              {:image, "https://cdn.test/a.png", "Linked", url: url},
              {:feature, %{title: "Card", text: "Text", url: url, image: url, label: "Go"}}
            ],
            footer_links: [{"Unsubscribe", url}]
          )

        refute html =~ ~r/javascript|data:text/i
        refute text =~ ~r/javascript|data:text/i
        assert html =~ "Read this"
        assert html =~ ~s(src="https://cdn.test/a.png")
        refute html =~ "Click"
        refute html =~ "Unsubscribe"
        assert text =~ "Read this"
        assert text =~ "Card\nText"
      end

      {html, _text} =
        render(EmailBrand.castmill(), [
          {:text, [{:link, "Mail", "mailto:a@b.test"}, {:link, "Rel", "/devices"}]}
        ])

      assert html =~ ~s(href="mailto:a@b.test")
      assert html =~ ~s(href="/devices")
    end

    test "feature cards and dividers follow dark mode" do
      {html, _text} =
        render(EmailBrand.castmill(), [{:feature, %{title: "T", text: "X"}}, {:divider}])

      assert html =~ ~s(<td class="cm-subtle" bgcolor="#f3f4f6")
      assert html =~ ".cm-subtle { background-color: #1e2430 !important;"
      assert html =~ ".cm-rule { border-color: #262d3a !important; }"
      assert html =~ ~s(<h2 class="cm-link")
    end
  end

  describe "language, direction and footer" do
    test "English and left-to-right by default" do
      {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}])

      assert html =~ ~s(<html lang="en" xmlns=)
      refute html =~ ~s(dir=)
      assert html =~ ~s(<body class="cm-page")
    end

    test "an explicit left-to-right direction is declared, so clients don't impose theirs" do
      {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}], dir: "ltr")

      assert html =~ ~s(<html lang="en" dir="ltr" xmlns=)
      assert html =~ ~s(<body dir="ltr" class="cm-page")
      assert html =~ ~s(<table role="presentation" dir="ltr" width="100%")

      {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}], lang: "en")
      assert html =~ ~s(<html lang="en" dir="ltr" xmlns=)
      assert html =~ ~s(<body lang="en" dir="ltr" class="cm-page")
    end

    test "Arabic is right-to-left, also where clients drop the html attributes" do
      {html, _text} =
        render(EmailBrand.castmill(), [{:list, ["أ"]}, {:steps, [{"1", "x"}]}], lang: "ar")

      assert html =~ ~s(<html lang="ar" dir="rtl" xmlns=)
      assert html =~ ~s(<body lang="ar" dir="rtl" class="cm-page")
      assert html =~ ~s(<table role="presentation" lang="ar" dir="rtl" width="100%")
      # Indents and gaps move to the right.
      assert html =~ "margin: 0 24px 16px 0"
      assert html =~ "padding: 0 0 18px 14px"

      {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}], lang: "sv")
      assert html =~ ~s(<html lang="sv" dir="ltr" xmlns=)
      assert html =~ ~s(<body lang="sv" dir="ltr" class="cm-page")
      assert html =~ ~s(<table role="presentation" lang="sv" dir="ltr" width="100%")

      {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}], lang: "en", dir: "rtl")
      assert html =~ ~s(<html lang="en" dir="rtl")

      {html, _text} = render(EmailBrand.castmill(), [{:text, "Hi"}], lang: ~s("><script>))
      refute html =~ "<script>"
      refute html =~ ~s(lang=""><script>)
    end

    test "footer links, reason and a translated support line" do
      brand = EmailBrand.for_network(network_fixture(%{name: "Tylöprint", email: "help@ty.test"}))

      {html, text} =
        render(brand, [{:text, "Hi"}],
          reason: "You have an account on Tylöprint.",
          footer_links: [
            {"Unsubscribe from <releases>", "https://ty.test/u?t=1&topic=releases"},
            {"Unsubscribe from all", "https://ty.test/u?t=1"}
          ]
        )

      assert html =~
               ~s(<a href="https://ty.test/u?t=1&amp;topic=releases" target="_blank" class="cm-link" style="color: #6b7280;">Unsubscribe from &lt;releases&gt;</a> &nbsp;&middot;&nbsp; <a href="https://ty.test/u?t=1")

      assert text =~
               "You have an account on Tylöprint.\nUnsubscribe from <releases>: https://ty.test/u?t=1&topic=releases\nUnsubscribe from all: https://ty.test/u?t=1\n"

      assert html =~ "Questions? Reply to this email"

      {html, text} =
        render(brand, [{:text, "Hi"}],
          support: ["¿Preguntas? Escribe a ", {:link, "help@ty.test", "mailto:help@ty.test"}]
        )

      refute html =~ "Questions?"
      assert html =~ ~s(¿Preguntas? Escribe a <a href="mailto:help@ty.test")
      assert text =~ "¿Preguntas? Escribe a help@ty.test (mailto:help@ty.test)"

      {html, text} = render(brand, [{:text, "Hi"}], support: false)
      refute html =~ "Questions?"
      refute text =~ "Questions?"

      for body <- [html, text], do: refute(body =~ "Castmill")
    end
  end
end
