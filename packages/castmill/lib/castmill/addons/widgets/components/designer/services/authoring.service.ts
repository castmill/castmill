import { authFetch } from '../../../../common/services/auth-fetch';
import type {
  Draft,
  DraftOp,
  Starter,
  ValidationReport,
  WidgetSummary,
} from '../model/types';

/**
 * Client of the widget authoring API (`CastmillWeb.WidgetAuthoringController`,
 * see agents/systems/WIDGET-AUTHORING.md).
 */

/** An authoring API error: HTTP status plus the body's `code` and fields. */
export class AuthoringError extends Error {
  constructor(
    message: string,
    public status: number,
    public code: string,
    public body: Record<string, any> = {}
  ) {
    super(message);
    this.name = 'AuthoringError';
  }
}

export interface WriteResult {
  revision: number;
  report: ValidationReport;
  assigned_ids?: string[];
  reference?: string;
}

export interface CreatedWidget {
  widget: WidgetSummary;
  draft: { revision: number };
  report: ValidationReport;
}

export interface CreateWidgetAttrs {
  name: string;
  description?: string;
  aspect_ratio?: string;
  starter?: string;
}

/** Every section of the draft the designer edits. */
export const DESIGNER_SECTIONS = [
  'template',
  'options_schema',
  'data_schema',
  'translations',
  'fonts',
  'assets',
  'fixtures',
  'settings',
  'report',
];

export type DraftResponse = Draft & {
  widget_id: number;
  revision: number;
  updated_by_id?: string | null;
  updated_at?: string;
  report: ValidationReport;
};

export interface AuthoringApi {
  starters(): Promise<Starter[]>;
  create(attrs: CreateWidgetAttrs): Promise<CreatedWidget>;
  clone(widgetId: number, name?: string): Promise<CreatedWidget>;
  getDraft(widgetId: number): Promise<DraftResponse>;
  patchDraft(
    widgetId: number,
    baseRevision: number,
    ops: DraftOp[]
  ): Promise<WriteResult>;
  publish(
    widgetId: number,
    baseRevision: number
  ): Promise<{
    widget: WidgetSummary;
    version: number;
    report: ValidationReport;
  }>;
  discard(widgetId: number): Promise<WriteResult>;
  putFixture(
    widgetId: number,
    name: string,
    attrs: { options?: object; data?: object; active?: boolean }
  ): Promise<WriteResult>;
  deleteFixture(widgetId: number, name: string): Promise<WriteResult>;
  uploadAsset(
    widgetId: number,
    category: string,
    file: File,
    name?: string
  ): Promise<WriteResult>;
  deleteAsset(
    widgetId: number,
    category: string,
    name: string
  ): Promise<WriteResult>;
  rename(widgetId: number, name: string): Promise<void>;
}

const enc = encodeURIComponent;

export function createAuthoringApi(
  baseUrl: string,
  organizationId: string
): AuthoringApi {
  const root = `${baseUrl}/dashboard/organizations/${organizationId}/widgets`;

  const request = async <T>(
    path: string,
    init: RequestInit & { json?: unknown } = {}
  ): Promise<T> => {
    const { json, ...rest } = init;
    const headers = new Headers(rest.headers);
    if (json !== undefined) headers.set('Content-Type', 'application/json');
    const response = await authFetch(`${root}${path}`, {
      ...rest,
      headers,
      body: json !== undefined ? JSON.stringify(json) : rest.body,
    });
    let body: any = {};
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    if (!response.ok) {
      throw new AuthoringError(
        body.error || response.statusText || 'Request failed',
        response.status,
        body.code || 'error',
        body
      );
    }
    return body.data as T;
  };

  return {
    starters: () => request('/starters?preview=true'),
    create: (attrs) => request('', { method: 'POST', json: attrs }),
    clone: (widgetId, name) =>
      request(`/${widgetId}/clone`, {
        method: 'POST',
        json: name ? { name } : {},
      }),
    getDraft: (widgetId) =>
      request(`/${widgetId}/draft?sections=${DESIGNER_SECTIONS.join(',')}`),
    patchDraft: (widgetId, baseRevision, ops) =>
      request(`/${widgetId}/draft`, {
        method: 'PATCH',
        json: { base_revision: baseRevision, ops },
      }),
    publish: (widgetId, baseRevision) =>
      request(`/${widgetId}/publish`, {
        method: 'POST',
        json: { base_revision: baseRevision },
      }),
    discard: (widgetId) => request(`/${widgetId}/discard`, { method: 'POST' }),
    putFixture: (widgetId, name, attrs) =>
      request(`/${widgetId}/fixtures/${enc(name)}`, {
        method: 'PUT',
        json: attrs,
      }),
    deleteFixture: (widgetId, name) =>
      request(`/${widgetId}/fixtures/${enc(name)}`, { method: 'DELETE' }),
    uploadAsset: (widgetId, category, file, name) => {
      const form = new FormData();
      form.append('category', category);
      if (name) form.append('name', name);
      form.append('file', file);
      return request(`/${widgetId}/assets`, { method: 'POST', body: form });
    },
    deleteAsset: (widgetId, category, name) =>
      request(`/${widgetId}/assets/${enc(category)}/${enc(name)}`, {
        method: 'DELETE',
      }),
    rename: async (widgetId, name) => {
      await request(`/${widgetId}`, { method: 'PATCH', json: { name } });
    },
  };
}
