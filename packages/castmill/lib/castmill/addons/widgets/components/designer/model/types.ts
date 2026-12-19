import type { DraftDocument, DraftOp } from '@castmill/player/lint';

export type { DraftDocument, DraftOp };

/** A template node as the draft stores it (with its `$id`). */
export interface TemplateNode {
  $id?: string;
  type: string;
  name?: string;
  style?: Record<string, unknown>;
  $styles?: {
    filter?: Record<string, unknown>;
    style: Record<string, unknown>;
  }[];
  opts?: Record<string, unknown>;
  when?: unknown;
  filter?: Record<string, unknown>;
  animations?: Record<string, unknown>[];
  components?: TemplateNode[];
  component?: TemplateNode;
  [key: string]: unknown;
}

export interface Fixture {
  name: string;
  options?: Record<string, unknown>;
  data?: Record<string, unknown>;
}

export interface AssetEntry {
  path?: string;
  url: string;
  key?: string;
  size?: number;
}

export type AssetManifest = Record<string, Record<string, AssetEntry>>;

export interface DraftSettings {
  description?: string | null;
  aspect_ratio?: string | null;
  update_interval_seconds?: number | null;
  [key: string]: unknown;
}

/** The draft document (`WidgetDraft.sections/0`). */
export interface Draft extends DraftDocument {
  template: TemplateNode;
  options_schema: Record<string, any>;
  data_schema: Record<string, any>;
  translations: Record<string, any>;
  fonts: { name: string; url: string; optional?: boolean }[];
  assets: AssetManifest;
  fixtures: Fixture[];
  active_fixture: string | null;
  settings: DraftSettings;
}

/** A validation finding (`Castmill.Widgets.Validation.report/2`). */
export interface Finding {
  severity: 'error' | 'warning';
  rule: string;
  path: string;
  node_id?: string | null;
  node_name?: string | null;
  message_key: string;
  params: Record<string, unknown>;
  message?: string;
}

export interface ValidationReport {
  valid: boolean;
  errors: number;
  warnings: number;
  findings: Finding[];
  truncated?: boolean;
}

/** The widget summary the authoring API returns. */
export interface WidgetSummary {
  id: number;
  name: string;
  slug: string;
  description?: string | null;
  aspect_ratio?: string | null;
  published: boolean;
  scope?: string;
  can_manage?: boolean;
}

export interface Starter {
  id: string;
  name: string;
  description: string;
  aspect_ratio: string;
  translations: Record<string, { name?: string; description?: string }>;
  /** With `?preview=true`: what a live thumbnail needs. */
  preview?: {
    template: TemplateNode;
    options_schema?: Record<string, any>;
    data_schema?: Record<string, any>;
    fonts?: Draft['fonts'];
    fixture?: Fixture | null;
  };
}

/** A `draft` push of the designer channel. */
export interface DraftPush {
  widget_id: number;
  revision: number;
  ops: DraftOp[] | null;
  actor_id: string;
  actor_name?: string | null;
  published_version?: number;
}

/** One open designer (presence), with its view state. */
export interface DesignerSession {
  userId: string;
  name: string;
  view: DesignerView;
}

export interface DesignerView {
  selected?: string | null;
  fixture?: string | null;
  shape?: string | null;
  size?: string | null;
  time?: number | null;
}
