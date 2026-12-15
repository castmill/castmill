import { Accessor, createSignal, onCleanup } from 'solid-js';
import { Presence, type Socket } from 'phoenix';
import type { DesignerSession, DesignerView, DraftPush } from '../model/types';

/**
 * The designer's live connection (`widget_designer:<widget_id>`): draft
 * pushes, presence (who else has the designer open) and this session's view
 * state, which agents read to act on "this".
 */
export interface DesignerChannel {
  /** Other open designers (this browser's own session left out). */
  others: Accessor<DesignerSession[]>;
  connected: Accessor<boolean>;
  /** Pushes the view state (throttled; unchanged values are skipped). */
  setView: (view: DesignerView) => void;
}

const VIEW_THROTTLE_MS = 500;

export function useDesignerChannel(
  socket: Socket | undefined,
  widgetId: number,
  onDraft: (push: DraftPush) => void
): DesignerChannel {
  const [others, setOthers] = createSignal<DesignerSession[]>([]);
  const [connected, setConnected] = createSignal(false);
  let view: DesignerView = {};
  let sent = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (!socket || typeof (socket as any).channel !== 'function') {
    return { others, connected, setView: () => undefined };
  }

  const channel = socket.channel(`widget_designer:${widgetId}`, {});
  const presence = new Presence(channel);
  let selfId: string | null = null;
  let selfRef: string | null = null;

  const listSessions = () => {
    const sessions: DesignerSession[] = [];
    presence.list((userId: string, { metas }: { metas: any[] }) => {
      for (const meta of metas) {
        // This tab's own entry: our user and the ref Presence tracked for us.
        if (
          userId === selfId &&
          (selfRef === null || meta.phx_ref === selfRef)
        ) {
          if (selfRef === null) selfRef = meta.phx_ref;
          continue;
        }
        sessions.push({ userId, name: meta.name || '', view: meta.view || {} });
      }
    });
    setOthers(sessions);
  };

  presence.onSync(listSessions);
  channel.on('draft', (push: DraftPush) => onDraft(push));
  channel
    .join()
    .receive('ok', (reply: { user_id?: string }) => {
      selfId = reply && reply.user_id ? reply.user_id : null;
      setConnected(true);
      sent = '';
      flushView();
    })
    .receive('error', () => {
      setConnected(false);
    });
  channel.onError(() => {
    setConnected(false);
  });

  const flushView = () => {
    timer = undefined;
    const payload = JSON.stringify(view);
    if (payload === sent || !connected()) return;
    sent = payload;
    channel.push('view', view);
  };

  onCleanup(() => {
    if (timer) clearTimeout(timer);
    channel.leave();
  });

  return {
    others,
    connected,
    setView: (next) => {
      view = next;
      if (!timer) timer = setTimeout(flushView, VIEW_THROTTLE_MS);
    },
  };
}
