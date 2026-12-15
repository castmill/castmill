import { JsonFile } from './json-file.interface';

export interface JsonMedia {
  id: number;
  mimetype: string;
  name: string;
  status: 'uploading' | 'transcoding' | 'ready' | 'failed';
  status_message: string | null;
  meta: any;
  files: { [context: string]: JsonFile };
  inserted_at: string;
  updated_at: string;
  size?: number;
  /** Only in dashboard resource lists: the user who uploaded the media. */
  created_by?: { id: string; name: string | null } | null;
}
