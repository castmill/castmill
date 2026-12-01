defmodule Castmill.Addons.ComponentInfo do
  @moduledoc """
  Describes an add-on's dashboard component.

  `organization_roles` optionally lists the organization roles (as strings,
  e.g. `["admin", "billing_manager"]`) whose members see the component in an
  organization; `nil` shows it to every member. The dashboard hides the
  component and its route from other roles. This is only UI: the add-on's
  endpoints must still check access themselves.
  """
  @derive {Jason.Encoder,
           only: [
             :id,
             :name,
             :name_key,
             :description,
             :version,
             :icon,
             :path,
             :mount_point,
             :mount_path,
             :keyboard_shortcut,
             :translations_path,
             :organization_roles
           ]}
  defstruct id: nil,
            name: nil,
            name_key: nil,
            description: nil,
            version: nil,
            icon: nil,
            path: nil,
            mount_point: nil,
            mount_path: nil,
            keyboard_shortcut: nil,
            translations_path: nil,
            organization_roles: nil
end
