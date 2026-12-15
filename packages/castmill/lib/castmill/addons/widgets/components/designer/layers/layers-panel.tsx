import { Component, Show } from 'solid-js';
import { IconButton, MenuButton, TreeView } from '@castmill/ui-common';
import { BsFiles, BsPlusLg, BsTrash } from 'solid-icons/bs';

import { PALETTE_TYPES, PaletteType } from '../model/node-factory';
import { acceptsChildren, childrenOf } from '../model/tree';
import type { TemplateNode } from '../model/types';
import { NodeIcon } from './node-icon';
import './layers.scss';

export interface LayersPanelProps {
  t: (key: string, params?: Record<string, unknown>) => string;
  template: TemplateNode;
  selectedId: string | null;
  /** Nodes a remote write just changed. */
  highlightIds: string[];
  onSelect: (id: string) => void;
  onHover: (id: string | null) => void;
  onMove: (id: string, to: { parentId: string | null; index: number }) => void;
  onAdd: (type: PaletteType) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
}

/** The template's node tree with reordering, plus the "Add" palette. */
export const LayersPanel: Component<LayersPanelProps> = (props) => {
  const t = props.t;
  const isRoot = (id: string | null) => !id || id === props.template.$id;

  return (
    <section
      class="designer-layers"
      aria-label={t('widgets.designer.layers.title')}
    >
      <header class="designer-layers__header">
        <h3>{t('widgets.designer.layers.title')}</h3>
        <div class="designer-layers__actions">
          <IconButton
            icon={BsFiles}
            color="secondary"
            title={t('widgets.designer.layers.duplicate')}
            disabled={isRoot(props.selectedId)}
            onClick={() =>
              props.selectedId && props.onDuplicate(props.selectedId)
            }
          />
          <IconButton
            icon={BsTrash}
            color="danger"
            title={t('widgets.designer.layers.remove')}
            disabled={isRoot(props.selectedId)}
            onClick={() => props.selectedId && props.onRemove(props.selectedId)}
          />
          <MenuButton
            label={t('widgets.designer.layers.add')}
            icon={BsPlusLg}
            size="small"
            items={PALETTE_TYPES.map((type) => ({
              key: type,
              label: t(`widgets.designer.types.${type}`),
              onClick: () => props.onAdd(type),
            }))}
          />
        </div>
      </header>
      <TreeView<TemplateNode>
        class="designer-layers__tree"
        items={[props.template]}
        getId={(node) => node.$id as string}
        getChildren={(node) => childrenOf(node)}
        labels={{
          tree: t('widgets.designer.layers.title'),
          moveUp: t('widgets.designer.layers.moveUp'),
          moveDown: t('widgets.designer.layers.moveDown'),
        }}
        selectedId={props.selectedId}
        onSelect={(id) => props.onSelect(id)}
        onHover={props.onHover}
        onMove={(id, to) => props.onMove(id, to)}
        canMove={(node) => !isRoot(node.$id as string)}
        acceptsChildren={acceptsChildren}
        renderItem={(node) => (
          <span
            class="designer-layers__row"
            classList={{
              'is-remote': props.highlightIds.indexOf(node.$id as string) >= 0,
            }}
          >
            <NodeIcon type={node.type} />
            <span class="designer-layers__name">
              {node.name || t(`widgets.designer.types.${node.type}`)}
            </span>
            <Show when={node.name}>
              <span class="designer-layers__type">
                {t(`widgets.designer.types.${node.type}`)}
              </span>
            </Show>
          </span>
        )}
      />
    </section>
  );
};
