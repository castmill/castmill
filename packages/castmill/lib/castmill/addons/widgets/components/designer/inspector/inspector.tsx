import { Component, JSX, Show } from 'solid-js';
import { SectionCard } from '@castmill/ui-common';

import type { NodeEntry } from '../model/tree';
import { ContentSection } from './content-section';
import { InspectorContext, setProp } from './context';
import { TextField } from './fields';
import { LayoutSection } from './layout-section';
import { MotionSection } from './motion-section';
import { StyleSection } from './style-section';
import { VisibilitySection } from './visibility-section';
import './inspector.scss';

export interface InspectorProps extends Omit<InspectorContext, 'entry'> {
  entry: NodeEntry | undefined;
}

const CONTENT_TYPES = ['text', 'image', 'qr-code'];

/** The selected node's curated properties, in sections. */
export const Inspector: Component<InspectorProps> = (props) => {
  const t = props.t;
  return (
    <div class="designer-inspector">
      <Show
        when={props.entry}
        fallback={
          <p class="designer-inspector__empty">
            {t('widgets.designer.inspector.empty')}
          </p>
        }
      >
        {(entry) => {
          const ctx: InspectorContext = {
            get t() {
              return props.t;
            },
            get draft() {
              return props.draft;
            },
            get entry() {
              return entry();
            },
            edit: (ops, coalesce) => props.edit(ops, coalesce),
            select: (id) => props.select(id),
          };
          const isRoot = () => entry().parentId === null;
          const section = (key: string, body: JSX.Element) => (
            <SectionCard
              title={t(`widgets.designer.inspector.${key}`)}
              class={`designer-inspector__section is-${key}`}
            >
              {body}
            </SectionCard>
          );
          return (
            <>
              <TextField
                label={t('widgets.designer.inspector.name')}
                value={entry().node.name || ''}
                onInput={(value) => setProp(ctx, 'name', value || undefined)}
              />
              <Show when={CONTENT_TYPES.indexOf(entry().node.type) >= 0}>
                {section('content', <ContentSection ctx={ctx} />)}
              </Show>
              <Show when={!isRoot()}>
                {section('layout', <LayoutSection ctx={ctx} />)}
              </Show>
              {section('style', <StyleSection ctx={ctx} />)}
              <Show when={!isRoot()}>
                {section('visibility', <VisibilitySection ctx={ctx} />)}
                {section('motion', <MotionSection ctx={ctx} />)}
              </Show>
            </>
          );
        }}
      </Show>
    </div>
  );
};
