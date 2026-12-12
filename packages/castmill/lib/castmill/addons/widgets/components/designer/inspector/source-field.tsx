import { Component, For, JSX, Match, Switch, createMemo } from 'solid-js';
import { Button, tabKeyTarget } from '@castmill/ui-common';

import {
  DATA_FORMATS,
  OptionType,
  ValueSource,
  dataBinding,
  dataKeys,
  fallbackValue,
  makeOption,
  optionBinding,
  optionKey,
  valueSource,
} from '../model/bindings';
import { setAt } from '../model/node-ops';
import type { Draft, DraftOp } from '../model/types';
import { SelectField } from './fields';

export interface SourceFieldProps {
  t: (key: string, params?: Record<string, unknown>) => string;
  label: string;
  draft: Draft;
  /** Node address of the property (`node:<id>/opts/text`). */
  path: string;
  value: unknown;
  type: OptionType;
  /** Name for a new option (e.g. "headline text"). */
  optionName: string;
  /** Offer data bindings (and formatters for text). */
  data?: boolean;
  formats?: boolean;
  edit: (ops: DraftOp[], coalesce?: string) => void;
  /** The editor of a fixed value. */
  fixed: (value: unknown, set: (value: unknown) => void) => JSX.Element;
}

const KINDS = ['fixed', 'option', 'data'] as const;

/**
 * A node property that is a fixed value, a widget option or data: a source
 * switch, then the fixed editor, an option picker with "Make it an option",
 * or a data key and format picker.
 */
export const SourceField: Component<SourceFieldProps> = (props) => {
  const t = props.t;
  const source = createMemo<ValueSource>(() => valueSource(props.value));
  const kinds = () => KINDS.filter((kind) => kind !== 'data' || props.data);
  const set = (value: unknown, coalesce?: string) =>
    props.edit(setAt(props.draft, props.path, value), coalesce);

  const options = () =>
    Object.keys(props.draft.options_schema || {}).map((key) => ({
      value: key,
      label: key,
    }));
  const keys = () =>
    dataKeys(props.draft).map(({ key }) => ({ value: key, label: key }));

  const choose = (kind: (typeof KINDS)[number]) => {
    const current = source();
    if (kind === current.kind) return;
    const fallback = fallbackValue(props.value);
    if (kind === 'fixed') set(fallback ?? '');
    else if (kind === 'option') {
      const first = options()[0];
      if (first) set(optionBinding(first.value, fallback));
      else newOption();
    } else {
      const first = keys()[0];
      set(dataBinding(first ? first.value : 'value', null));
    }
  };

  const newOption = () =>
    props.edit(
      makeOption(
        props.draft,
        props.path,
        optionKey(props.draft.options_schema, props.optionName),
        props.type
      )
    );

  const tabs: HTMLButtonElement[] = [];
  const onKeyDown = (event: KeyboardEvent, index: number) => {
    const next = tabKeyTarget(event, index, kinds().length);
    if (next === undefined) return;
    tabs[next]?.focus();
    choose(kinds()[next]);
  };

  return (
    <fieldset class="designer-source">
      <legend class="designer-field__label">{props.label}</legend>
      <div
        class="designer-source__kinds"
        role="radiogroup"
        aria-label={props.label}
      >
        <For each={kinds()}>
          {(kind, index) => (
            <button
              ref={(el) => (tabs[index()] = el)}
              type="button"
              role="radio"
              aria-checked={source().kind === kind}
              tabIndex={source().kind === kind ? 0 : -1}
              class="designer-source__kind"
              classList={{ 'is-active': source().kind === kind }}
              onClick={() => choose(kind)}
              onKeyDown={(event) => onKeyDown(event, index())}
            >
              {t(`widgets.designer.source.${kind}`)}
            </button>
          )}
        </For>
      </div>
      <Switch>
        <Match when={source().kind === 'fixed'}>
          {props.fixed(props.value, (value) => set(value, props.path))}
        </Match>
        <Match when={source().kind === 'option'}>
          <div class="designer-source__row">
            <SelectField
              label={t('widgets.designer.source.option')}
              value={(source() as { key: string }).key}
              options={options()}
              onChange={(key) =>
                set(optionBinding(key, fallbackValue(props.value)))
              }
            />
            <Button
              label={t('widgets.designer.source.makeOption')}
              color="secondary"
              onClick={newOption}
            />
          </div>
        </Match>
        <Match when={source().kind === 'data'}>
          <div class="designer-source__row">
            <SelectField
              label={t('widgets.designer.source.dataKey')}
              value={(source() as { key: string }).key}
              options={withCurrent(keys(), (source() as { key: string }).key)}
              onChange={(key) =>
                set(
                  dataBinding(
                    key,
                    (source() as { format: string | null }).format
                  )
                )
              }
            />
            {props.formats && (
              <SelectField
                label={t('widgets.designer.source.format')}
                value={
                  DATA_FORMATS.find(
                    (f) =>
                      f.format ===
                      (source() as { format: string | null }).format
                  )?.id || 'none'
                }
                options={DATA_FORMATS.map((f) => ({
                  value: f.id,
                  label: t(`widgets.designer.formats.${f.id}`),
                }))}
                onChange={(id) =>
                  set(
                    dataBinding(
                      (source() as { key: string }).key,
                      DATA_FORMATS.find((f) => f.id === id)?.format ?? null
                    )
                  )
                }
              />
            )}
          </div>
        </Match>
        <Match when={source().kind === 'advanced'}>
          <p class="designer-field__hint">
            {t('widgets.designer.source.advanced')}
          </p>
        </Match>
      </Switch>
    </fieldset>
  );
};

const withCurrent = (
  options: { value: string; label: string }[],
  current: string
) =>
  options.some((o) => o.value === current)
    ? options
    : [{ value: current, label: current }, ...options];
