import { Component, For, Show } from 'solid-js';
import { Button, Drawer, Notice } from '@castmill/ui-common';

import { fixFor } from '../model/fixes';
import type { Draft, DraftOp, Finding, ValidationReport } from '../model/types';
import './problems.scss';

export interface ProblemsDrawerProps {
  t: (key: string, params?: Record<string, unknown>) => string;
  report: ValidationReport | undefined;
  draft: Draft;
  onClose: () => void;
  onSelect: (nodeId: string) => void;
  edit: (ops: DraftOp[]) => void;
}

/** A finding in plain language: its `message_key`, else the server's English message. */
export function findingMessage(
  t: ProblemsDrawerProps['t'],
  finding: Finding
): string {
  const text = t(finding.message_key, finding.params);
  return text === finding.message_key ? finding.message || finding.rule : text;
}

/** The draft's validation report, with "Show" and, where mechanical, "Fix". */
export const ProblemsDrawer: Component<ProblemsDrawerProps> = (props) => {
  const t = props.t;
  const findings = () => props.report?.findings || [];
  const fix = (finding: Finding) =>
    fixFor(
      props.draft,
      finding,
      t('widgets.designer.motion.groupName', { name: finding.node_name || '' })
    );

  return (
    <Drawer
      title={t('widgets.designer.problems.title')}
      closeButtonTitle={t('common.close')}
      onClose={props.onClose}
      size="md"
      placement="right"
    >
      <div class="designer-problems">
        <Show
          when={findings().length > 0}
          fallback={
            <Notice tone="info">{t('widgets.designer.problems.none')}</Notice>
          }
        >
          <p class="designer-problems__summary">
            {t('widgets.designer.problems.summary', {
              errors: props.report?.errors ?? 0,
              warnings: props.report?.warnings ?? 0,
            })}
          </p>
          <ul class="designer-problems__list">
            <For each={findings()}>
              {(finding) => (
                <li
                  class="designer-problems__item"
                  classList={{ [`is-${finding.severity}`]: true }}
                >
                  <span class="designer-problems__severity">
                    {t(`widgets.designer.problems.${finding.severity}`)}
                  </span>
                  <p class="designer-problems__message">
                    {findingMessage(t, finding)}
                  </p>
                  <Show when={finding.node_name}>
                    <p class="designer-problems__where">{finding.node_name}</p>
                  </Show>
                  <div class="designer-problems__actions">
                    <Show when={finding.node_id}>
                      <Button
                        label={t('widgets.designer.problems.show')}
                        color="secondary"
                        onClick={() =>
                          props.onSelect(finding.node_id as string)
                        }
                      />
                    </Show>
                    <Show when={fix(finding)}>
                      {(ops) => (
                        <Button
                          label={t('widgets.designer.problems.fix')}
                          color="primary"
                          onClick={() => props.edit(ops())}
                        />
                      )}
                    </Show>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <Show when={props.report?.truncated}>
            <p class="designer-problems__summary">
              {t('widgets.designer.problems.truncated')}
            </p>
          </Show>
        </Show>
      </div>
    </Drawer>
  );
};
