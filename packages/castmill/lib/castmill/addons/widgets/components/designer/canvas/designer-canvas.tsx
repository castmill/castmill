import {
  Component,
  For,
  Show,
  createEffect,
  createMemo,
  createSignal,
  on,
  onCleanup,
  onMount,
} from 'solid-js';
import { IconButton } from '@castmill/ui-common';
import { BsArrowsAngleContract, BsZoomIn, BsZoomOut } from 'solid-icons/bs';

import { WidgetView } from '../../../../playlists/components/widget-view';
import type { AddonStore } from '../../../../common/interfaces/addon-store';
import { previewData, previewOptions, previewWidget } from '../model/preview';
import type { Draft } from '../model/types';
import type { DocChange } from '../store/draft-store';
import {
  Box,
  HANDLES,
  Handle,
  boxStyle,
  dragBox,
  emOnScreen,
  relativeBox,
} from './geometry';
import { cssEscape, patchStyles } from './style-patch';
import './canvas.scss';

export interface DesignerCanvasProps {
  store: AddonStore;
  t: (key: string, params?: Record<string, unknown>) => string;
  draft: Draft;
  widget: { id: number; name: string; slug?: string };
  change: DocChange;
  shape: string;
  selectedId: string | null;
  hoverId: string | null;
  /** Nodes a remote write just changed (briefly outlined). */
  highlightIds: string[];
  /** Move and resize on the canvas (off on coarse pointers: use the inspector). */
  manipulate: boolean;
  /** Whether a node can be moved/resized (not the root). */
  movable: (id: string) => boolean;
  onSelect: (id: string | null) => void;
  onHover: (id: string | null) => void;
  /** A finished move or resize: style values for the node. */
  onGeometry: (id: string, style: Record<string, string | undefined>) => void;
}

const REBUILD_MS = 150;
const DRAG_THRESHOLD = 3;
const MAX_OUTLINES = 40;
const ZOOMS = [1, 1.5, 2, 3];

interface Drag {
  id: string;
  handle: Handle | 'move';
  pointerId: number;
  x: number;
  y: number;
  box: Box;
  parent: Box;
  emPx: number;
  scale: number;
  element: HTMLElement;
  transform: string;
  moved: boolean;
  dx: number;
  dy: number;
}

/**
 * The designer canvas: a live `WidgetView` of the draft (the player's
 * `designer` global tags rendered nodes with `data-cm-id`), hover and
 * selection outlines, and on-canvas move/resize that commits one style edit
 * on pointerup (a CSS transform moves the element meanwhile).
 */
export const DesignerCanvas: Component<DesignerCanvasProps> = (props) => {
  const [previewDoc, setPreviewDoc] = createSignal(props.draft);
  const [root, setRoot] = createSignal<HTMLElement>();
  const [zoom, setZoom] = createSignal(0);
  const [boxes, setBoxes] = createSignal<{
    hover: Box[];
    selected: Box[];
    highlight: Box[];
  }>({
    hover: [],
    selected: [],
    highlight: [],
  });
  const [ghost, setGhost] = createSignal<Box | null>(null);
  const [canvasHover, setCanvasHover] = createSignal<string | null>(null);
  let stage!: HTMLDivElement;
  let rebuild: ReturnType<typeof setTimeout> | undefined;
  let drag: Drag | null = null;
  let pendingSelect: { id: string | null; pointerId: number } | null = null;

  // Style-only edits patch the rendered elements; others rebuild (debounced).
  createEffect(
    on(
      () => props.change,
      (change) => {
        if (
          change.source !== 'reset' &&
          patchStyles(root(), props.draft, change.touched)
        )
          return;
        if (rebuild) clearTimeout(rebuild);
        rebuild = setTimeout(() => setPreviewDoc(props.draft), REBUILD_MS);
      },
      { defer: true }
    )
  );
  onCleanup(() => rebuild && clearTimeout(rebuild));

  const widget = createMemo(() =>
    previewWidget(previewDoc(), props.widget, props.shape)
  );
  const options = createMemo(() => previewOptions(previewDoc()) as any);
  const data = createMemo(() => previewData(previewDoc()) as any);
  const config = createMemo(() => ({
    widget_id: props.widget.id,
    options: {},
    data: {},
  }));

  const elementsOf = (id: string | null): HTMLElement[] => {
    const el = root();
    if (!id || !el) return [];
    const found = el.querySelectorAll<HTMLElement>(
      `[data-cm-id="${cssEscape(id)}"]`
    );
    return Array.prototype.slice.call(found, 0, MAX_OUTLINES);
  };

  const boxesOf = (ids: (string | null)[], container: DOMRect) =>
    ids
      .flatMap((id) => elementsOf(id))
      .map((el) => relativeBox(el.getBoundingClientRect(), container));

  // Outlines follow animations, playback and layout: measured every frame.
  onMount(() => {
    let frame = 0;
    const measure = () => {
      frame = requestAnimationFrame(measure);
      if (!stage) return;
      const container = stage.getBoundingClientRect();
      setBoxes({
        hover: boxesOf([props.hoverId || canvasHover()], container),
        selected: boxesOf([props.selectedId], container),
        highlight: boxesOf(props.highlightIds, container),
      });
    };
    frame = requestAnimationFrame(measure);
    onCleanup(() => cancelAnimationFrame(frame));
  });

  const hitId = (target: EventTarget | null): string | null => {
    const el = target instanceof Element ? target : null;
    if (!el || el.closest('[data-preview-controls]')) return null;
    const hit = el.closest('[data-cm-id]');
    return hit && root()?.contains(hit) ? hit.getAttribute('data-cm-id') : null;
  };

  const startDrag = (
    event: PointerEvent,
    id: string,
    handle: Handle | 'move'
  ) => {
    const element = elementsOf(id)[0];
    // Positions are relative to the containing block (offsetParent).
    const parent =
      element &&
      ((element.offsetParent || element.parentElement) as HTMLElement | null);
    if (!element || !parent) return;
    const container = stage.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    drag = {
      id,
      handle,
      pointerId: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      box: relativeBox(rect, container),
      parent: relativeBox(parent.getBoundingClientRect(), container),
      emPx: emOnScreen(element),
      scale: element.offsetWidth ? rect.width / element.offsetWidth : 1,
      element,
      transform: element.style.transform,
      moved: false,
      dx: 0,
      dy: 0,
    };
    stage.setPointerCapture?.(event.pointerId);
    // Escape cancels the drag wherever the focus is.
    document.addEventListener('keydown', onKeyDown, true);
    event.preventDefault();
  };

  const endDrag = (commit: boolean) => {
    document.removeEventListener('keydown', onKeyDown, true);
    const current = drag;
    drag = null;
    setGhost(null);
    if (!current) return;
    current.element.style.transform = current.transform;
    const box = ghostBox(current);
    if (commit && current.moved && box) {
      props.onGeometry(
        current.id,
        boxStyle(box, current.parent, current.emPx, current.handle)
      );
    }
  };

  const ghostBox = (current: Drag) =>
    dragBox(current.box, current.handle, current.dx, current.dy);

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return;
    const handle = (event.target as HTMLElement).getAttribute?.(
      'data-handle'
    ) as Handle | null;
    if (handle && props.selectedId) {
      startDrag(event, props.selectedId, handle);
      return;
    }
    const id = hitId(event.target);
    if (
      id &&
      id === props.selectedId &&
      props.manipulate &&
      props.movable(id)
    ) {
      startDrag(event, id, 'move');
      return;
    }
    if ((event.target as Element).closest?.('[data-preview-controls]')) return;
    pendingSelect = { id, pointerId: event.pointerId };
  };

  const onPointerMove = (event: PointerEvent) => {
    if (drag && event.pointerId === drag.pointerId) {
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      if (!drag.moved && Math.abs(dx) + Math.abs(dy) < DRAG_THRESHOLD) return;
      drag.moved = true;
      drag.dx = dx;
      drag.dy = dy;
      setGhost(ghostBox(drag));
      if (drag.handle === 'move') {
        const prefix = drag.transform ? `${drag.transform} ` : '';
        drag.element.style.transform = `${prefix}translate(${dx / drag.scale}px, ${dy / drag.scale}px)`;
      }
      return;
    }
    const id = hitId(event.target);
    if (id !== canvasHover()) {
      setCanvasHover(id);
      props.onHover(id);
    }
  };

  const onPointerUp = (event: PointerEvent) => {
    if (drag && event.pointerId === drag.pointerId) {
      endDrag(true);
      return;
    }
    if (pendingSelect && pendingSelect.pointerId === event.pointerId) {
      props.onSelect(pendingSelect.id);
    }
    pendingSelect = null;
  };

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === 'Escape' && drag) {
      endDrag(false);
      event.stopPropagation();
    }
  }
  onCleanup(() => document.removeEventListener('keydown', onKeyDown, true));

  const zoomTo = (index: number) =>
    setZoom(Math.max(0, Math.min(ZOOMS.length - 1, index)));
  const formatPercent = (value: number) =>
    props.store.i18n?.formatNumber(value, { style: 'percent' }) ??
    `${Math.round(value * 100)}%`;

  return (
    <div class="designer-canvas">
      <div
        class="designer-canvas__toolbar"
        role="toolbar"
        aria-label={props.t('widgets.designer.canvas.toolbar')}
      >
        <IconButton
          icon={BsZoomOut}
          title={props.t('widgets.designer.canvas.zoomOut')}
          onClick={() => zoomTo(zoom() - 1)}
          disabled={zoom() === 0}
        />
        <span class="designer-canvas__zoom" aria-live="polite">
          {zoom() === 0
            ? props.t('widgets.designer.canvas.fit')
            : formatPercent(ZOOMS[zoom()])}
        </span>
        <IconButton
          icon={BsZoomIn}
          title={props.t('widgets.designer.canvas.zoomIn')}
          onClick={() => zoomTo(zoom() + 1)}
          disabled={zoom() === ZOOMS.length - 1}
        />
        <IconButton
          icon={BsArrowsAngleContract}
          title={props.t('widgets.designer.canvas.zoomFit')}
          onClick={() => zoomTo(0)}
          disabled={zoom() === 0}
        />
      </div>
      <div class="designer-canvas__viewport">
        <div
          ref={stage}
          class="designer-canvas__stage"
          classList={{ 'is-zoomed': zoom() > 0 }}
          style={{ '--canvas-zoom': String(ZOOMS[zoom()]) }}
          dir="ltr"
          data-testid="designer-stage"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={() => endDrag(false)}
          onPointerLeave={() => {
            if (!drag && canvasHover()) {
              setCanvasHover(null);
              props.onHover(null);
            }
          }}
        >
          <WidgetView
            widget={widget()}
            config={config() as any}
            options={options()}
            previewData={data()}
            baseUrl={props.store.env.baseUrl}
            locale={props.store.i18n?.locale()}
            designer
            onRendered={setRoot}
          />
          <div class="designer-canvas__overlay" aria-hidden="true">
            <For each={boxes().highlight}>
              {(box) => (
                <div
                  class="designer-canvas__outline is-remote"
                  style={boxCss(box)}
                />
              )}
            </For>
            <For each={boxes().hover}>
              {(box) => (
                <div
                  class="designer-canvas__outline is-hover"
                  style={boxCss(box)}
                />
              )}
            </For>
            <For each={boxes().selected}>
              {(box) => (
                <div
                  class="designer-canvas__outline is-selected"
                  style={boxCss(box)}
                />
              )}
            </For>
            <Show when={ghost()}>
              {(box) => (
                <div class="designer-canvas__ghost" style={boxCss(box())} />
              )}
            </Show>
            <Show
              when={
                props.manipulate &&
                props.selectedId &&
                props.movable(props.selectedId) &&
                (ghost() || boxes().selected[0])
              }
            >
              {(box) => (
                <div
                  class="designer-canvas__handles"
                  style={boxCss(box() as Box)}
                >
                  <For each={HANDLES}>
                    {(handle) => (
                      <span
                        class={`designer-canvas__handle is-${handle}`}
                        data-handle={handle}
                      />
                    )}
                  </For>
                </div>
              )}
            </Show>
          </div>
        </div>
      </div>
    </div>
  );
};

const boxCss = (box: Box) => ({
  left: `${box.left}px`,
  top: `${box.top}px`,
  width: `${box.width}px`,
  height: `${box.height}px`,
});
