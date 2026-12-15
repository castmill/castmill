import {
  Component,
  For,
  Show,
  createEffect,
  createResource,
  createSignal,
  on,
  onCleanup,
} from 'solid-js';
import { Button, Dropdown, SectionCard, useToast } from '@castmill/ui-common';
import {
  Device,
  DisplayOutput,
  DisplayWall,
  DisplaysView,
} from '../interfaces/device.interface';
import { DevicesService } from '../services/devices.service';

type T = (key: string, params?: Record<string, any>) => string;

// Why the server refuses a change (the codes of OsDisplaysController).
const REFUSALS: Record<string, string> = {
  output_in_two_walls: 'devices.displays.errors.outputInTwoWalls',
  output_not_available: 'devices.displays.errors.outputNotAvailable',
  not_first_output: 'devices.displays.errors.notFirstOutput',
  shared_pc: 'devices.displays.sharedPc',
  not_available: 'devices.displays.errors.notAvailable',
  invalid: 'devices.displays.errors.invalid',
};

const SIZES = [1, 2, 3, 4];
// Another screen of the PC can change the layout without this device
// reporting anything (a wall that takes this screen stops its player).
const REFRESH_INTERVAL = 10_000;
const MAX_BEZEL = 2000;

/** Width and height in pixels of a mode like "1920x1080@60". */
export function modeSize(mode: string): [number, number] | undefined {
  const m = /^(\d+)x(\d+)/.exec(mode);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** The size of the picture a wall shows, bezel gaps included. */
export function wallSize(
  cols: number,
  rows: number,
  bezel: [number, number],
  mode: string
): [number, number] | undefined {
  const size = modeSize(mode);
  if (!size) return undefined;
  return [
    cols * size[0] + (cols - 1) * bezel[0],
    rows * size[1] + (rows - 1) * bezel[1],
  ];
}

/**
 * The screens of a Castmill OS PC and its video walls (castmill-os
 * ADR-0013). A PC runs one Castmill device per connected screen. A video
 * wall makes this device fill a grid of the PC's screens: this device's
 * screen is the first one (top left), and the devices on the wall's other
 * screens stop playing while the wall exists.
 */
export const DeviceDisplays: Component<{
  baseUrl: string;
  device: Device;
  /** False for users who may only look: no Identify, no changes. */
  canEdit?: boolean;
  t: T;
}> = (props) => {
  const toast = useToast();
  const [data, { mutate, refetch }] = createResource(
    () => props.device.id,
    (id) => DevicesService.getDisplays(props.baseUrl, id)
  );
  // The PC reported something new (a change was applied, confirmed or undone).
  createEffect(
    on(
      () => props.device.displays_report?.received_at,
      () => void refetch(),
      { defer: true }
    )
  );
  const refresh = setInterval(() => void refetch(), REFRESH_INTERVAL);
  onCleanup(() => clearInterval(refresh));
  const view = (): DisplaysView | undefined =>
    (data.state === 'ready' || data.state === 'refreshing'
      ? data()?.displays
      : undefined) ?? undefined;

  // Not for users who may only look, and not on a PC shared with another
  // organization.
  const canEdit = () => props.canEdit !== false && !view()?.shared;

  const [busy, setBusy] = createSignal(false);
  // The wall being edited: its grid, its cells (output names, row by row;
  // null while empty) and its bezel gap. Undefined: not editing.
  const [cols, setCols] = createSignal(2);
  const [rows, setRows] = createSignal(1);
  const [cells, setCells] = createSignal<(string | null)[]>([]);
  const [bezel, setBezel] = createSignal<[number, number]>([0, 0]);
  const [editing, setEditing] = createSignal(false);
  const [picked, setPicked] = createSignal<number>();

  const output = (name: string | null): DisplayOutput | undefined =>
    view()?.outputs.find((o) => o.name === name);
  /** The wall this device shows, if any. */
  const ownWall = (): DisplayWall | undefined =>
    view()?.walls.find((w) => w.outputs[0] === view()!.output);
  /** The wall of another device that takes this device's screen. */
  const takenBy = (): DisplayWall | undefined =>
    view()?.walls.find(
      (w) =>
        w.outputs[0] !== view()!.output && w.outputs.includes(view()!.output)
    );
  const otherWalls = (): DisplayWall[] =>
    view()?.walls.filter((w) => w.outputs[0] !== view()!.output) ?? [];
  const deviceName = (name: string) => output(name)?.device?.name ?? name;

  /**
   * Screens that can go into this device's wall, wherever they are now. The
   * saved wall's own screens stay usable even while disconnected; this follows
   * the saved wall, not the draft, which a resize or a cancelled edit changes.
   */
  const usable = (o: DisplayOutput) =>
    o.name === view()!.output ||
    !!ownWall()?.outputs.includes(o.name) ||
    (o.connected &&
      !o.in_use &&
      !otherWalls().some((w) => w.outputs.includes(o.name)));
  /** Screens that can still be placed into this device's wall. */
  const free = (o: DisplayOutput) =>
    usable(o) && o.name !== view()!.output && !cells().includes(o.name);
  /**
   * How many screens this device's wall can have. A grid with more places
   * than that could never be completed.
   */
  const capacity = () => view()?.outputs.filter(usable).length ?? 0;
  /** The sizes of one side of the grid that fit with `other` on the other. */
  const sizes = (other: number, current: number) =>
    SIZES.filter((n) => n === current || n * other <= capacity()).map((n) => ({
      value: String(n),
      name: String(n),
    }));

  const resize = (c: number, r: number) => {
    const next: (string | null)[] = Array(c * r).fill(null);
    cells()
      .filter(Boolean)
      .slice(0, c * r)
      .forEach((name, i) => (next[i] = name));
    setCols(c);
    setRows(r);
    setCells(next);
    // The selected place may be gone.
    setPicked(undefined);
  };

  const startEditing = () => {
    const v = view();
    if (!v) return;
    const wall = ownWall();
    if (wall) {
      const [c, r] = wall.grid.split('x').map(Number);
      setCols(c);
      setRows(r);
      setCells([...wall.outputs]);
      setBezel([...wall.bezel]);
    } else {
      if (capacity() < 2) return;
      setCols(2);
      setRows(1);
      setCells([v.output, null]);
      setBezel([0, 0]);
    }
    setPicked(undefined);
    setEditing(true);
  };

  const place = (index: number, name: string) => {
    if (index === 0) return; // this device's own screen
    setCells(
      cells().map((c, i) => (i === index ? name : c === name ? null : c))
    );
    setPicked(undefined);
  };

  const complete = () => cells().length >= 2 && cells().every(Boolean);
  const size = () =>
    wallSize(cols(), rows(), bezel(), output(view()!.output)?.mode ?? '');

  // The server's reason for refusing a change, in words.
  const explain = (error: unknown) => {
    const code = error instanceof Error ? error.message : String(error);
    const key = REFUSALS[code];
    return key ? props.t(key) : code;
  };

  const run = async (
    fn: () => Promise<unknown>,
    done: string,
    failed: string
  ) => {
    if (busy()) return;
    setBusy(true);
    try {
      await fn();
      toast.success(props.t(done));
    } catch (error) {
      toast.error(props.t(failed, { error: explain(error) }));
    } finally {
      setBusy(false);
    }
  };

  // Only this device's wall is sent: the server keeps the PC's other walls
  // as they are now, whatever this tab last loaded.
  const save = (own: DisplayWall | null) =>
    run(
      async () => {
        const { displays } = await DevicesService.setDisplays(
          props.baseUrl,
          props.device.id,
          own
        );
        mutate({ displays });
        setEditing(false);
      },
      'devices.displays.saved',
      'devices.displays.saveFailed'
    );

  const identify = () =>
    run(
      () => DevicesService.identifyDisplays(props.baseUrl, props.device.id),
      'devices.displays.identifying',
      'devices.displays.identifyFailed'
    );

  const stateLabel = (o: DisplayOutput) => {
    if (o.in_use) return props.t('devices.displays.inUse');
    if (!o.connected) return props.t('devices.displays.notConnected');
    return o.device?.name ?? props.t('devices.displays.noDevice');
  };

  const bezelInput = (index: 0 | 1, label: string) => (
    <label class="device-displays-bezel">
      {props.t(label)}
      <input
        type="number"
        min="0"
        max={MAX_BEZEL}
        value={bezel()[index]}
        disabled={busy()}
        onInput={(e) => {
          const n = Math.round(Number(e.currentTarget.value));
          const next: [number, number] = [...bezel()];
          next[index] = Math.min(
            Math.max(Number.isFinite(n) ? n : 0, 0),
            MAX_BEZEL
          );
          setBezel(next);
        }}
      />
    </label>
  );

  return (
    <div class="device-displays">
      <Show when={data.error}>
        <p class="device-displays-help warning">
          {props.t('devices.displays.loadFailed')}
        </p>
      </Show>
      <Show when={data.state === 'ready' && !data()?.displays}>
        <p class="device-displays-help" role="status">
          {props.t('devices.displays.notReported')}
        </p>
      </Show>
      <Show when={view()}>
        {(v) => (
          <>
            <Show when={v().shared}>
              <p class="device-displays-help warning" role="status">
                {props.t('devices.displays.sharedPc')}
              </p>
            </Show>
            <SectionCard title={props.t('devices.displays.screens')}>
              <p class="device-displays-help">
                {props.t('devices.displays.screensHelp')}
              </p>
              <ul class="device-displays-outputs">
                <For each={v().outputs}>
                  {(o) => (
                    <li
                      classList={{
                        'device-displays-output': true,
                        current: o.name === v().output,
                        off: !o.connected || o.in_use,
                        draggable: editing() && free(o),
                      }}
                    >
                      <button
                        type="button"
                        disabled={!(editing() && free(o))}
                        draggable={editing() && free(o)}
                        onDragStart={(e) =>
                          e.dataTransfer?.setData('text/plain', o.name)
                        }
                        onClick={() => {
                          // Into the selected place, or the first empty one.
                          const empty = cells().findIndex((c) => !c);
                          const index =
                            picked() ?? (empty > 0 ? empty : undefined);
                          if (index !== undefined) place(index, o.name);
                        }}
                      >
                        <span class="number">{o.number}</span>
                        <span class="name">{o.name}</span>
                        <span class="mode">{o.mode}</span>
                        <span class="state">{stateLabel(o)}</span>
                      </button>
                    </li>
                  )}
                </For>
              </ul>
              <Show when={canEdit()}>
                <Button
                  label={props.t('devices.displays.identify')}
                  color="secondary"
                  disabled={busy()}
                  onClick={identify}
                />
              </Show>
            </SectionCard>

            <SectionCard title={props.t('devices.displays.wall')}>
              <Show when={v().trial || v().pending}>
                <p class="device-displays-help" role="status">
                  {props.t(
                    v().trial
                      ? 'devices.displays.checking'
                      : 'devices.displays.applying'
                  )}
                </p>
              </Show>
              <For each={v().errors}>
                {(error) => <p class="device-displays-help warning">{error}</p>}
              </For>

              <Show
                when={!takenBy()}
                fallback={
                  <p class="device-displays-help">
                    {props.t('devices.displays.partOfWall', {
                      device: deviceName(takenBy()!.outputs[0]),
                    })}
                  </p>
                }
              >
                <Show
                  when={editing()}
                  fallback={
                    <>
                      <p class="device-displays-help">
                        {ownWall()
                          ? props.t('devices.displays.wallOn', {
                              grid: ownWall()!.grid.replace('x', ' × '),
                              screens: ownWall()!
                                .outputs.map((n) => output(n)?.number ?? n)
                                .join(', '),
                            })
                          : props.t('devices.displays.wallHelp')}
                      </p>
                      <Show when={canEdit() && !ownWall() && capacity() < 2}>
                        <p class="device-displays-help" role="status">
                          {props.t('devices.displays.noFreeScreens')}
                        </p>
                      </Show>
                      <Show when={canEdit()}>
                        <div class="device-displays-actions">
                          <Button
                            label={props.t(
                              ownWall()
                                ? 'devices.displays.change'
                                : 'devices.displays.create'
                            )}
                            color="success"
                            disabled={busy() || (!ownWall() && capacity() < 2)}
                            onClick={startEditing}
                          />
                          <Show when={ownWall()}>
                            <Button
                              label={props.t('devices.displays.remove')}
                              color="danger"
                              disabled={busy()}
                              onClick={() => save(null)}
                            />
                          </Show>
                        </div>
                      </Show>
                    </>
                  }
                >
                  <p class="device-displays-help">
                    {props.t('devices.displays.editHelp')}
                  </p>
                  <div class="device-displays-controls">
                    <Dropdown
                      id="displays-columns"
                      label={props.t('devices.displays.columns')}
                      disabled={busy()}
                      value={String(cols())}
                      items={sizes(rows(), cols())}
                      onSelectChange={(value) =>
                        value && resize(Number(value), rows())
                      }
                    />
                    <Dropdown
                      id="displays-rows"
                      label={props.t('devices.displays.rows')}
                      disabled={busy()}
                      value={String(rows())}
                      items={sizes(cols(), rows())}
                      onSelectChange={(value) =>
                        value && resize(cols(), Number(value))
                      }
                    />
                    {bezelInput(0, 'devices.displays.bezelHorizontal')}
                    {bezelInput(1, 'devices.displays.bezelVertical')}
                  </div>
                  <div
                    class="device-displays-grid"
                    style={{
                      'grid-template-columns': `repeat(${cols()}, minmax(0, 1fr))`,
                      gap: `${Math.min(bezel()[1] / 10, 24)}px ${Math.min(bezel()[0] / 10, 24)}px`,
                    }}
                  >
                    <For each={cells()}>
                      {(name, index) => (
                        <button
                          type="button"
                          classList={{
                            'device-displays-cell': true,
                            empty: !name,
                            picked: picked() === index(),
                          }}
                          aria-label={
                            props.t('devices.displays.cell', {
                              position: index() + 1,
                            }) +
                            (name
                              ? `: ${output(name)?.number ?? ''} ${name}`
                              : '')
                          }
                          disabled={busy() || index() === 0}
                          onClick={() =>
                            name && index() !== 0
                              ? setCells(
                                  cells().map((c, i) =>
                                    i === index() ? null : c
                                  )
                                )
                              : setPicked(index())
                          }
                          onDragOver={(e) => e.preventDefault()}
                          onDrop={(e) => {
                            e.preventDefault();
                            const dropped =
                              e.dataTransfer?.getData('text/plain') ?? '';
                            const o = output(dropped);
                            if (o && free(o)) place(index(), o.name);
                          }}
                        >
                          <Show when={name} fallback="+">
                            <span class="number">{output(name)?.number}</span>
                            <span class="name">{name}</span>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                  <Show when={size()}>
                    <p class="device-displays-help">
                      {props.t('devices.displays.size', {
                        width: size()![0],
                        height: size()![1],
                      })}
                    </p>
                  </Show>
                  <div class="device-displays-actions">
                    <Button
                      label={props.t('devices.displays.apply')}
                      color="success"
                      disabled={busy() || !complete()}
                      onClick={() =>
                        save({
                          grid: `${cols()}x${rows()}`,
                          outputs: cells() as string[],
                          bezel: bezel(),
                        })
                      }
                    />
                    <Button
                      label={props.t('common.cancel')}
                      color="secondary"
                      disabled={busy()}
                      onClick={() => setEditing(false)}
                    />
                  </div>
                </Show>
              </Show>
            </SectionCard>
          </>
        )}
      </Show>
    </div>
  );
};
