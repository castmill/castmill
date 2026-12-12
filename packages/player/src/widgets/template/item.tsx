import { Component, JSX, Switch, Match, Show, createMemo } from 'solid-js';

import { ResourceManager } from '@castmill/cache';

import { Group, GroupComponent, resolveGroupContext } from './group';
import { checkFilter, isVisible } from './visibility';
import { Image, ImageComponent } from './image';
import {
  PaginatedList,
  PaginatedListComponent,
  ListComponent,
} from './paginated-list';
import { Scroller, ScrollerComponent } from './scroller';
import { ImageCarousel, ImageCarouselComponent } from './image-carousel';
import { Text, TextComponent, TextComponentOptions } from './text';
import { TemplateConfig, resolveOption } from './binding';
import { Video, VideoComponent } from './video';
import { Web, WebComponent } from './web';
import { QRCode, QRCodeComponent } from './qr-code';
import {
  TemplateComponent,
  TemplateComponentType,
  TemplateComponentTypeUnion,
} from './template';
import { Layout, LayoutComponent } from './layout';
import { Timeline } from './timeline';
import { PlayerGlobals } from '../../interfaces/player-globals.interface';

/**
 * Resolves bindings in style objects.
 * Allows style properties to use bindings like { key: "data.progress_percent" }
 */
function resolveStyleBindings(
  style: Record<string, any>,
  config: TemplateConfig,
  context: any,
  globals: PlayerGlobals
): Record<string, any> {
  const resolvedStyle: Record<string, any> = {};
  const keys = Object.keys(style);

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    resolvedStyle[key] = resolveOption(style[key], config, context, globals);
  }

  return resolvedStyle;
}

/**
 * Sets `data-cm-id` on the root element(s) a component rendered, also when it
 * renders through a reactive branch (`Show`, `Switch`). Only used with the
 * `designer` global, so devices render exactly as before.
 */
export function tagDesignerNode(node: JSX.Element, id: string): JSX.Element {
  if (typeof node === 'function') {
    // Solid inserts a function child reactively.
    return (() =>
      tagDesignerNode(
        (node as () => JSX.Element)(),
        id
      )) as unknown as JSX.Element;
  }
  if (Array.isArray(node)) {
    return node.map((child) => tagDesignerNode(child, id)) as JSX.Element;
  }
  if (node && (node as Element).nodeType === 1) {
    (node as Element).setAttribute('data-cm-id', id);
  }
  return node;
}

const Empty: Component<{ onReady: () => void }> = (props) => {
  props.onReady();
  return <></>;
};

/**
 * The Item component is the component that acts as a switcher and glue
 * between the different component types.
 *
 * It is responsible for resolving every component's options of the template,
 * and passing them to the appropriate component.
 *
 */
export const Item: Component<{
  config: TemplateConfig;
  context: any;
  component: TemplateComponentTypeUnion;
  timeline: Timeline;
  resourceManager: ResourceManager;
  globals: PlayerGlobals;
  onReady: () => void;
  onLayoutUpdate?: () => void;
}> = (props) => {
  const style = createMemo(() => {
    let resolvedStyle = props.component.style || {};
    if ((props.component as TemplateComponent).$styles) {
      const $styles = (props.component as TemplateComponent).$styles!;
      for (let i = 0; i < $styles.length; i++) {
        if (
          $styles[i] &&
          checkFilter(
            $styles[i]!.filter,
            props.config,
            props.context,
            props.globals
          )
        ) {
          resolvedStyle = { ...resolvedStyle, ...$styles[i]!.style };
        }
      }
    }

    return resolveStyleBindings(
      resolvedStyle,
      props.config,
      props.context,
      props.globals
    );
  });

  const designerId = props.globals.designer
    ? (props.component as TemplateComponent).$id
    : undefined;
  const render = (node: JSX.Element) =>
    designerId ? tagDesignerNode(node, designerId) : node;

  return (
    <Show
      when={isVisible(
        props.component as { filter?: Record<string, any>; when?: any },
        props.config,
        props.context,
        props.globals
      )}
      fallback={<Empty onReady={props.onReady} />}
    >
      {render(
        <Switch fallback={<p>Invalid component type...</p>}>
          <Match when={props.component.type == TemplateComponentType.Image}>
            <Image
              name={props.component.name}
              opts={ImageComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              style={style()}
              animations={props.component.animations}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.Video}>
            <Video
              name={props.component.name}
              opts={VideoComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              style={style()}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.Web}>
            <Web
              name={props.component.name}
              opts={WebComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              style={style()}
              animations={props.component.animations}
              timeline={props.timeline}
              globals={props.globals}
              onReady={props.onReady}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.Text}>
            <Text
              name={props.component.name}
              opts={TextComponent.resolveOptions(
                props.component.opts as TextComponentOptions,
                props.config,
                props.context,
                props.globals,
                (props.component as TextComponent).editable
              )}
              animations={(props.component as TextComponent).animations}
              style={style()}
              timeline={props.timeline}
              onReady={props.onReady}
              onLayoutUpdate={props.onLayoutUpdate}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.Group}>
            <Group
              name={props.component.name}
              config={props.config}
              context={resolveGroupContext(
                props.component as GroupComponent,
                props.config,
                props.context,
                props.globals
              )}
              limit={resolveOption(
                (props.component as GroupComponent).opts?.limit,
                props.config,
                props.context,
                props.globals
              )}
              components={(props.component as GroupComponent).components}
              style={style()}
              animations={(props.component as GroupComponent).animations}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
              onLayoutUpdate={props.onLayoutUpdate}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.Layout}>
            <Layout
              name={props.component.name}
              opts={LayoutComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              component={props.component as LayoutComponent}
              style={style()}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
            />
          </Match>
          {/* Note: 'list' type is handled by fromJSON which returns PaginatedListComponent */}
          <Match
            when={props.component.type == TemplateComponentType.PaginatedList}
          >
            <PaginatedList
              name={props.component.name}
              config={props.config}
              opts={PaginatedListComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              component={(props.component as PaginatedListComponent).component}
              style={style()}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
              onLayoutUpdate={props.onLayoutUpdate}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.Scroller}>
            <Scroller
              name={props.component.name}
              config={props.config}
              opts={ScrollerComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              component={(props.component as ScrollerComponent).component}
              style={style()}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
              onLayoutUpdate={props.onLayoutUpdate}
            />
          </Match>
          <Match
            when={props.component.type == TemplateComponentType.ImageCarousel}
          >
            <ImageCarousel
              name={props.component.name}
              config={props.config}
              context={props.context}
              opts={ImageCarouselComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              style={style()}
              timeline={props.timeline}
              resourceManager={props.resourceManager}
              globals={props.globals}
              onReady={props.onReady}
            />
          </Match>
          <Match when={props.component.type == TemplateComponentType.QRCode}>
            <QRCode
              name={props.component.name}
              opts={QRCodeComponent.resolveOptions(
                props.component.opts,
                props.config,
                props.context,
                props.globals
              )}
              style={style()}
              animations={props.component.animations}
              timeline={props.timeline}
              onReady={props.onReady}
            />
          </Match>
        </Switch>
      )}
    </Show>
  );
};
