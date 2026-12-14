defmodule Castmill.Text do
  @moduledoc "Text helpers shared by contexts."

  @doc """
  The longest prefix of `string` made of whole graphemes with at most `max`
  codepoints. Postgres `varchar(n)` columns count codepoints, which a grapheme
  (a letter with combining marks, as in NFD text) can have several of, so
  `String.slice/3` can exceed them.
  """
  def truncate_codepoints(string, max) do
    string
    |> String.graphemes()
    |> Enum.reduce_while({"", 0}, fn grapheme, {prefix, count} ->
      count = count + length(String.codepoints(grapheme))
      if count <= max, do: {:cont, {prefix <> grapheme, count}}, else: {:halt, {prefix, count}}
    end)
    |> elem(0)
  end
end
