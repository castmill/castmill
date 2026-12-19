import type { AddonStore } from '../../../../common/interfaces/addon-store';
import type { AuthoringApi, WriteResult } from '../services/authoring.service';
import type { Draft, DraftOp } from '../model/types';

/** What every widget-level panel (options, samples, assets, settings) gets. */
export interface PanelProps {
  store: AddonStore;
  t: (key: string, params?: Record<string, unknown>) => string;
  draft: Draft;
  widget: { id: number; name: string; slug?: string };
  edit: (ops: DraftOp[], coalesce?: string) => void;
  api: AuthoringApi;
  /** After another endpoint wrote the draft (assets): catch up. */
  wrote: (result: Pick<WriteResult, 'revision' | 'report'>) => void;
  notify: (kind: 'success' | 'error', message: string) => void;
}
