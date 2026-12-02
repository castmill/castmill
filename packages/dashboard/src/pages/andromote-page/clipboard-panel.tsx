import {
  Component,
  createEffect,
  createSignal,
  on,
  onCleanup,
  onMount,
  Show,
} from 'solid-js';
import { Button, Drawer, Switch, useToast } from '@castmill/ui-common';
import { BsClipboardCheck, BsClipboardPlus, BsSend } from 'solid-icons/bs';
import { useI18n } from '../../i18n';

export interface ClipboardPanelProps {
  /** Latest device clipboard text, null until known. */
  deviceText: () => string | null;
  connected: () => boolean;
  /** Sets the device clipboard. */
  onSend: (text: string) => void;
  /** Asks the device for its clipboard. */
  onRequest: () => void;
  onClose: () => void;
}

const browserClipboard = () =>
  typeof navigator !== 'undefined' ? navigator.clipboard : undefined;

export const ClipboardPanel: Component<ClipboardPanelProps> = (props) => {
  const { t } = useI18n();
  const toast = useToast();
  const [draft, setDraft] = createSignal('');
  const [autoSync, setAutoSync] = createSignal(false);
  let lastSynced: string | null = null;

  onMount(() => {
    if (props.connected()) props.onRequest();
  });

  const send = (text: string) => {
    if (!props.connected()) {
      toast.error(t('andromote.clipboard.notConnected'));
      return;
    }
    props.onSend(text);
    lastSynced = text;
    toast.success(t('andromote.clipboard.sent'));
  };

  const copyToComputer = async () => {
    const text = props.deviceText();
    if (text === null) return;
    try {
      await browserClipboard()!.writeText(text);
      toast.success(t('andromote.clipboard.copied'));
    } catch {
      toast.error(t('andromote.clipboard.copyFailed'));
    }
  };

  const pasteFromComputer = async () => {
    const clipboard = browserClipboard();
    if (!clipboard?.readText) {
      toast.info(t('andromote.clipboard.pasteUnavailable'));
      return;
    }
    try {
      setDraft(await clipboard.readText());
    } catch {
      toast.info(t('andromote.clipboard.pasteUnavailable'));
    }
  };

  // Auto sync: device changes go to this computer; when the window regains
  // focus, a changed local clipboard goes to the device.
  createEffect(
    on(props.deviceText, (text) => {
      if (!autoSync() || text === null || text === lastSynced) return;
      lastSynced = text;
      browserClipboard()
        ?.writeText(text)
        .catch(() => undefined);
    })
  );

  const onWindowFocus = async () => {
    if (!autoSync() || !props.connected()) return;
    try {
      const text = await browserClipboard()?.readText?.();
      if (text && text !== lastSynced && text !== props.deviceText()) {
        lastSynced = text;
        props.onSend(text);
      }
    } catch {
      // Reading the clipboard needs permission; ignore when denied.
    }
  };

  onMount(() => window.addEventListener('focus', onWindowFocus));
  onCleanup(() => window.removeEventListener('focus', onWindowFocus));

  return (
    <Drawer
      title={t('andromote.clipboard.title')}
      description={t('andromote.clipboard.description')}
      closeButtonTitle={t('common.close')}
      size="sm"
      onClose={props.onClose}
      contentClass="andromote-panel-drawer"
    >
      <div class="andromote-clipboard">
        <section class="andromote-clipboard-section">
          <h3>{t('andromote.clipboard.deviceHeading')}</h3>
          <Show
            when={props.deviceText() !== null}
            fallback={
              <p class="andromote-muted">{t('andromote.clipboard.empty')}</p>
            }
          >
            <pre
              class="andromote-clipboard-text"
              data-testid="device-clipboard"
            >
              {props.deviceText()}
            </pre>
          </Show>
          <div class="andromote-row">
            <Button
              label={t('andromote.clipboard.copyToComputer')}
              icon={BsClipboardCheck}
              color="secondary"
              disabled={props.deviceText() === null}
              onClick={copyToComputer}
            />
            <Button
              label={t('andromote.clipboard.refresh')}
              color="secondary"
              disabled={!props.connected()}
              onClick={() => props.onRequest()}
            />
          </div>
        </section>

        <section class="andromote-clipboard-section">
          <label class="andromote-label" for="andromote-clipboard-input">
            {t('andromote.clipboard.sendHeading')}
          </label>
          <textarea
            id="andromote-clipboard-input"
            class="andromote-textarea"
            rows={5}
            value={draft()}
            placeholder={t('andromote.clipboard.placeholder')}
            onInput={(event) => setDraft(event.currentTarget.value)}
          />
          <div class="andromote-row">
            <Button
              label={t('andromote.clipboard.pasteFromComputer')}
              icon={BsClipboardPlus}
              color="secondary"
              onClick={pasteFromComputer}
            />
            <Button
              label={t('andromote.clipboard.sendToDevice')}
              icon={BsSend}
              disabled={!draft() || !props.connected()}
              onClick={() => send(draft())}
            />
          </div>
        </section>

        <section class="andromote-clipboard-section">
          <Switch
            name={t('andromote.clipboard.autoSync')}
            key="auto-sync"
            isActive={autoSync()}
            disabled={false}
            onToggle={() => setAutoSync(!autoSync())}
          />
          <p class="andromote-muted">{t('andromote.clipboard.autoSyncHint')}</p>
        </section>
      </div>
    </Drawer>
  );
};
