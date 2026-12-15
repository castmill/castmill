defmodule Castmill.Resources.PlaylistTransition do
  @moduledoc """
  Transitions players run between playlist items: `%{"type" => "crossfade",
  "duration" => "medium"}`. A playlist sets the default in
  `settings.transition`; a playlist item may override the transition into it
  (from the previous item) with its own `transition`.
  """

  @types ["none", "crossfade", "sweep-right", "side-scroll", "flip", "cube"]
  @durations ["short", "medium", "long"]

  def types, do: @types
  def durations, do: @durations

  @doc """
  Validates a transition. `nil` is valid (no transition or, for an item, the
  playlist default). Keys may be strings or atoms.
  """
  @spec validate(term()) :: :ok | {:error, String.t()}
  def validate(nil), do: :ok

  def validate(transition) when is_map(transition) do
    keys = transition |> Map.keys() |> Enum.map(&to_string/1)
    type = get(transition, "type", :type)
    duration = get(transition, "duration", :duration)

    cond do
      type not in @types ->
        {:error, "transition type must be one of: #{Enum.join(@types, ", ")}"}

      not is_nil(duration) and duration not in @durations ->
        {:error, "transition duration must be one of: #{Enum.join(@durations, ", ")}"}

      keys -- ["type", "duration"] != [] ->
        {:error, "transition only accepts type and duration"}

      true ->
        :ok
    end
  end

  def validate(_invalid), do: {:error, "transition must be a map with type and duration fields"}

  @doc "Validates the transition in `field` of a changeset."
  def validate_change(changeset, field) do
    Ecto.Changeset.validate_change(changeset, field, fn ^field, value ->
      case validate(value) do
        :ok -> []
        {:error, message} -> [{field, message}]
      end
    end)
  end

  defp get(map, string_key, atom_key) do
    case Map.fetch(map, string_key) do
      {:ok, value} -> value
      :error -> Map.get(map, atom_key)
    end
  end
end
