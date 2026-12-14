defmodule Castmill.Widgets.SafeSvg do
  @moduledoc """
  Decides whether an SVG is static artwork that is safe to serve as it is.

  The document is parsed with the namespace-aware `:xmerl_sax_parser` (which
  creates no atoms) so that checks see expanded element and attribute names and
  values with character references decoded. Anything not on the allowlists is
  refused: elements must be static SVG elements, attributes must not be event
  handlers, and every link (`href`, `url(...)`) must point to a local fragment
  or an embedded raster image. Only UTF-8 without NUL characters is parsed (so
  markup cannot hide in another encoding the parser would decode), and document
  type declarations are refused before parsing, so no entities are ever expanded.
  """

  @svg_ns "http://www.w3.org/2000/svg"
  @xlink_ns "http://www.w3.org/1999/xlink"
  @xml_ns "http://www.w3.org/XML/1998/namespace"

  # Editor metadata (Inkscape, Illustrator exports): never rendered or run.
  @metadata_ns [
    "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
    "http://purl.org/dc/elements/1.1/",
    "http://creativecommons.org/ns#",
    "http://web.resource.org/cc/",
    "http://www.inkscape.org/namespaces/inkscape",
    "http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd"
  ]

  @elements ~w(svg g defs desc title metadata symbol use switch image style
    path rect circle ellipse line polyline polygon text tspan textPath
    linearGradient radialGradient stop pattern clipPath mask marker filter
    feBlend feColorMatrix feComponentTransfer feComposite feConvolveMatrix
    feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood
    feFuncA feFuncB feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode
    feMorphology feOffset fePointLight feSpecularLighting feSpotLight feTile
    feTurbulence)

  # Attributes holding plain text (names, labels, descriptions) that are never
  # parsed as CSS or URLs, so free text such as "Today's logo" is allowed.
  # Every other attribute (style, fill, clip-path, marker-end, ...) may carry
  # CSS such as url() and goes through the CSS check.
  @text_attributes ~w(id class role lang title alt)
  @text_attribute_prefixes ["aria-", "data-"]

  @safe_ref ~r/^(#|data:image\/(png|jpeg|gif|webp)[;,])/
  # CSS strings and url() tokens, scanned left to right like a CSS tokenizer:
  # a string outside url() is consumed whole, so text inside it is never read
  # as a reference, and a string cannot contain its own quote or a line break.
  @css_token ~r/"[^"\n\r\f]*"|'[^'\n\r\f]*'|url\(\s*(?:"([^"\n\r\f]*)"|'([^'\n\r\f]*)'|([^)"'\s]*))\s*\)/i
  # Escapes and comments could hide a url() from the checks below.
  @css_unsafe ~r/\\|\/\*|@import|image-set\s*\(|src\s*\(/i

  @doc "Returns true when `body` is a static SVG without active content."
  def safe?(body) when is_binary(body) do
    String.valid?(body) and not String.contains?(body, <<0>>) and
      not Regex.match?(~r/<!(doctype|entity)/i, body) and
      case :xmerl_sax_parser.stream(body,
             event_fun: &event/3,
             event_state: %{stack: [], ok: true}
           ) do
        # The parser stops after the root element; anything but whitespace
        # after it (processing instructions, more elements) is refused.
        {:ok, %{ok: ok}, rest} -> ok and String.trim(to_string(rest)) == ""
        _ -> false
      end
  end

  def safe?(_body), do: false

  defp event(_event, _location, %{ok: false} = state), do: state

  defp event({:startElement, uri, name, _qname, attrs}, _location, %{stack: stack} = state) do
    name = to_string(name)
    uri = to_string(uri)

    ok =
      element_allowed?(uri, name, stack) and
        Enum.all?(attrs, fn {a_uri, prefix, a_name, value} ->
          attribute_allowed?(
            to_string(a_uri),
            to_string(prefix),
            to_string(a_name),
            to_string(value)
          )
        end)

    %{state | ok: ok, stack: [{name, ""} | stack]}
  end

  defp event({:characters, text}, _location, %{stack: [{"style", css} | rest]} = state),
    do: %{state | stack: [{"style", css <> to_string(text)} | rest]}

  defp event(
         {:endElement, _uri, _name, _qname},
         _location,
         %{stack: [{name, css} | rest]} = state
       ),
       do: %{state | ok: name != "style" or css_safe?(css), stack: rest}

  # Processing instructions such as xml-stylesheet could load a stylesheet.
  defp event({:processingInstruction, _target, _data}, _location, state), do: %{state | ok: false}

  defp event(_event, _location, state), do: state

  # The root must be the SVG-namespace svg element, whatever its prefix.
  defp element_allowed?(uri, name, []), do: uri == @svg_ns and name == "svg"

  defp element_allowed?(uri, name, _stack) when uri in ["", @svg_ns], do: name in @elements

  defp element_allowed?(uri, _name, stack), do: uri in @metadata_ns and stack != []

  # A prefix that is not bound to a namespace is refused.
  defp attribute_allowed?("", prefix, _name, _value) when prefix != "", do: false

  defp attribute_allowed?(uri, _prefix, name, value) when uri in ["", @xlink_ns] do
    cond do
      uri == "" and String.starts_with?(String.downcase(name), "on") -> false
      name == "href" -> safe_ref?(value)
      text_attribute?(name) -> true
      true -> css_safe?(value)
    end
  end

  # xml:base would let local fragment references resolve against another
  # document, so only the XML attributes that do not affect URLs are allowed.
  # Their values are names, not CSS, so they are not parsed as CSS.
  defp attribute_allowed?(@xml_ns, _prefix, name, _value), do: name in ~w(lang space id)

  # Editor metadata attributes (such as `inkscape:label`) are never rendered,
  # styled or run, so any value is allowed; parsing free text such as
  # "Today's logo" as CSS would refuse ordinary editor exports.
  defp attribute_allowed?(uri, _prefix, _name, _value), do: uri in @metadata_ns

  defp text_attribute?(name),
    do: name in @text_attributes or String.starts_with?(name, @text_attribute_prefixes)

  defp safe_ref?(value) do
    value
    |> String.replace(~r/[\x00-\x20]/, "")
    |> String.downcase()
    |> String.match?(@safe_ref)
  end

  # Style sheets, style attributes and presentation attributes may only refer
  # to local fragments or embedded images, and must not import other sheets.
  # Anything left after removing the tokens must not be a url() or a quote
  # (an unterminated string).
  defp css_safe?(css) do
    refs =
      for [token | value] <- Regex.scan(@css_token, css),
          String.match?(token, ~r/^url/i),
          do: Enum.join(value)

    not Regex.match?(@css_unsafe, css) and
      not (@css_token |> Regex.replace(css, "") |> String.match?(~r/url\s*\(|["']/i)) and
      Enum.all?(refs, &safe_ref?/1)
  end
end
