defmodule Castmill.Widgets.SafeSvgTest do
  use ExUnit.Case, async: true

  alias Castmill.Widgets.{PackageProcessor, SafeSvg}

  defp svg(inner, attrs \\ ""),
    do:
      ~s|<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"#{attrs}>#{inner}</svg>|

  describe "accepts static artwork" do
    test "bundled widget icons" do
      # Only the bundled artwork: other tests write uploaded assets under
      # priv/static (widget_assets) while the suite runs.
      files =
        Path.wildcard(Path.join(:code.priv_dir(:castmill), "static/{images,widgets}/**/*.svg"))

      assert files != []

      for file <- files, do: assert(SafeSvg.safe?(File.read!(file)), file)
    end

    test "local references, embedded images and editor metadata" do
      for body <- [
            svg(
              ~s|<defs><linearGradient id="g"><stop offset="0"/></linearGradient></defs>| <>
                ~s|<rect fill="url('#g')" style="fill: url(&quot;#g&quot;)"/>| <>
                ~s|<rect fill="url( #g )"/><use xlink:href="#g"/><use href="#g"/>|
            ),
            svg(~s|<image href="data:image/png;base64,iVBORw0KGgo="/>|),
            svg(~s|<text xml:lang="en" xml:space="preserve">a</text>|),
            svg(~s|<style>rect { fill: url(#g); }</style><rect/>|),
            svg(~s|<style>text { font-family: "url(x)", 'a b'; fill: url("#g") }</style>|),
            ~s|<?xml version="1.0" encoding="UTF-8"?>| <>
              svg(
                ~s|<metadata><rdf:RDF/></metadata><sodipodi:namedview/><g inkscape:label="a"/>| <>
                  ~s|<g inkscape:label="Today's logo" sodipodi:docname='"logo".svg'/>| <>
                  ~s|<g xml:id="Today's"/>|,
                ~s| xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"| <>
                  ~s| xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"| <>
                  ~s| xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape"|
              )
          ] do
        assert SafeSvg.safe?(body), body
      end
    end

    test "plain-text attributes with quotes and url( in their text" do
      for body <- [
            svg("", ~s| aria-label="Today's logo" role="img"|),
            svg(~s|<g aria-description='The "best" logo' title="It's url(x"/>|),
            svg(~s|<rect id="Today's" class='a "b"' data-note="url(https://example.com/a"/>|),
            svg(~s|<use xlink:title="Today's logo" href="#a"/>|)
          ] do
        assert SafeSvg.safe?(body), body
      end
    end
  end

  describe "refuses active content" do
    test "a root that is not the SVG-namespace svg element" do
      for body <- [
            "<svg></svg>",
            ~s|<svg xmlns="http://www.w3.org/1999/xhtml"/>|,
            ~s|<s:svg xmlns:s="http://www.w3.org/1999/xhtml"/>|
          ] do
        refute SafeSvg.safe?(body), body
      end
    end

    test "elements outside the static allowlist, whatever their prefix" do
      for body <- [
            svg("<script>1</script>"),
            svg(~s|<s:script>1</s:script>|, ~s| xmlns:s="http://www.w3.org/2000/svg"|),
            svg(~s|<h:script>1</h:script>|, ~s| xmlns:h="http://www.w3.org/1999/xhtml"|),
            svg("<foreignObject/>"),
            svg(~s|<a><set attributeName="href" to="#x"/></a>|),
            svg(~s|<a><set attributeName="&#x68;ref" to="#x"/></a>|),
            svg(~s|<animate attributeName="fill"/>|),
            ~s|<g xmlns="http://www.w3.org/2000/svg"/>|
          ] do
        refute SafeSvg.safe?(body), body
      end
    end

    test "event handlers and links that leave the document, after decoding" do
      for body <- [
            svg("", ~s| onload="x()"|),
            svg("", ~s| aria-label="a" onclick="x()"|),
            svg(~s|<rect style="background:url(javascript:x())"/>|),
            svg(~s|<rect fill="url(http://example.com/a)"/>|),
            svg(~s|<rect fill="url('#a"/>|),
            svg(~s|<rect marker-end="url(//example.com/a#m)"/>|),
            svg(~s|<rect cursor="url(//example.com/a.cur)"/>|),
            svg(~s|<use href="other.svg#a"/>|),
            svg(~s|<use xlink:href="&#x6a;avascript:x()"/>|),
            svg(~s|<image href="data:image/svg+xml,&lt;svg/&gt;"/>|),
            svg(~s|<use x:href="#a"/>|),
            svg(~s|<use href="#a"/>|, ~s| xml:base="https://example.com/a.svg"|),
            svg(~s|<g xml:base="https://example.com/"><use href="#a"/></g>|),
            svg(~s|<style>@font-face { src: url(https://example.com/f.woff) }</style>|),
            svg(~s|<rect style="fill: image-set('#a' 1x)"/>|),
            svg(~s|<rect fill="url(https://example.com/a.svg#g)"/>|),
            svg(~s|<rect style="fill: url( 'https://example.com/a' )"/>|),
            svg(~s|<rect style="fill: url(#a) url(//example.com/b)"/>|),
            svg(~s|<rect style="fill: u\\72l(//example.com/b)"/>|),
            svg(~s|<rect style="fill: url('#a' x); stroke: url(//example.com/b)')"/>|),
            svg(~s|<style>a { fill: url("#a" x) } b { fill: url(//example.com/b)") }</style>|),
            svg(~s|<style>a { fill: url("#a\n) } b { fill: url(//example.com/b) }"\n)</style>|),
            svg(~s|<rect style="fill: url('#a&#10;); stroke: url(//example.com/b) '&#10;)"/>|),
            svg(~s|<rect style="fill: url('#a&#13;); stroke: url(//example.com/b) '&#13;)"/>|),
            svg(
              ~s|<style>a { font-family: "url('#a"; fill: url(//example.com/b); x: "')" }</style>|
            ),
            svg(
              ~s|<rect style="font-family: 'url(&quot;#a'; fill: url(//example.com/b) &quot;)'"/>|
            ),
            svg(~s|<rect style="font-family: 'a; fill: url(#a)"/>|),
            svg(~s|<style>a { fill: url(#a) /* b */ }</style>|),
            svg(~s|<rect style="fill: url(#a) /* b */"/>|),
            svg(~s|<style>@import "https://example.com/a.css";</style>|),
            svg(~s|<style><![CDATA[rect { fill: url(]]>//example.com/a)}</style>|),
            svg(~s|<?xml-stylesheet href="https://example.com/a.css"?><rect/>|),
            svg("") <> ~s|<?xml-stylesheet href="https://example.com/a.css"?>|,
            svg("") <> svg("")
          ] do
        refute SafeSvg.safe?(body), body
      end
    end

    test "document type declarations and malformed documents" do
      refute SafeSvg.safe?(~s|<!DOCTYPE svg [<!ENTITY a "b">]>| <> svg("&a;"))
      refute SafeSvg.safe?("<svg")
      refute SafeSvg.safe?(nil)
    end

    test "documents in encodings other than UTF-8" do
      doctype = ~s|<!DOCTYPE svg [<!ENTITY a "b">]>| <> svg("<text>&a;</text>")

      for body <- [doctype, svg("")],
          encoding <- [{:utf16, :little}, {:utf16, :big}, {:utf32, :little}],
          bom <- ["", <<0xFF, 0xFE>>, <<0xFE, 0xFF>>] do
        refute SafeSvg.safe?(bom <> :unicode.characters_to_binary(body, :utf8, encoding))
      end
    end
  end

  describe "PackageProcessor.validate_asset/3" do
    test "uses the parsing validator for SVG assets" do
      assert {:ok, _} =
               PackageProcessor.validate_asset(
                 "icons",
                 "a.svg",
                 svg(~s|<linearGradient id="g"/><rect fill="url('#g')"/>|)
               )

      assert {:ok, _} =
               PackageProcessor.validate_asset(
                 "icons",
                 "a.svg",
                 ~s|<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:rect/></s:svg>|
               )

      assert {:error, _} =
               PackageProcessor.validate_asset("icons", "a.svg", ~s|<html><svg/></html>|)

      assert {:error, _} =
               PackageProcessor.validate_asset(
                 "icons",
                 "a.svg",
                 svg(~s|<s:script>1</s:script>|, ~s| xmlns:s="http://www.w3.org/2000/svg"|)
               )
    end
  end
end
