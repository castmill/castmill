defmodule Castmill.Repo.Migrations.NormalizeResourceTagIds do
  use Ecto.Migration

  def up do
    execute("LOCK TABLE resource_tags IN ACCESS EXCLUSIVE MODE")

    execute("""
    WITH normalized AS (
      SELECT ctid, tag_id, resource_type, resource_id, #{canonical_id()} AS canonical_id
      FROM resource_tags
    ), ranked AS (
      SELECT ctid,
             row_number() OVER (
               PARTITION BY tag_id, resource_type, canonical_id
               ORDER BY (resource_id = canonical_id) DESC, resource_id
             ) AS position
      FROM normalized
    )
    DELETE FROM resource_tags
    WHERE ctid IN (SELECT ctid FROM ranked WHERE position > 1)
    """)

    execute("""
    UPDATE resource_tags AS rt
    SET resource_id = normalized.canonical_id
    FROM (
      SELECT ctid, #{canonical_id()} AS canonical_id
      FROM resource_tags
    ) AS normalized
    WHERE rt.ctid = normalized.ctid AND rt.resource_id <> normalized.canonical_id
    """)
  end

  # Deduplicated associations cannot be restored.
  def down, do: :ok

  defp canonical_id do
    """
    CASE
      WHEN resource_type IN ('media', 'playlist', 'channel')
           AND resource_id ~ '^[+]?[0-9]+$'
           AND ltrim(ltrim(resource_id, '+'), '0') <> ''
        THEN ltrim(ltrim(resource_id, '+'), '0')
      WHEN resource_type = 'device'
           AND (resource_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                OR resource_id ~* '^[0-9a-f]{32}$')
        THEN resource_id::uuid::text
      ELSE resource_id
    END
    """
  end
end
