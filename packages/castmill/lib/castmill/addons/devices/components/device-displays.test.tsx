import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Device, DisplaysView } from '../interfaces/device.interface';
import { DevicesService } from '../services/devices.service';
import { DeviceDisplays, wallSize } from './device-displays';

const toast = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('@castmill/ui-common', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@castmill/ui-common')>()),
  Button: (props: {
    label: string;
    disabled?: boolean;
    onClick?: () => void;
  }) => (
    <button disabled={props.disabled} onClick={props.onClick}>
      {props.label}
    </button>
  ),
  useToast: () => toast,
}));

vi.mock('../services/devices.service', () => ({
  DevicesService: {
    getDisplays: vi.fn(),
    setDisplays: vi.fn(),
    identifyDisplays: vi.fn(),
  },
}));

const t = (key: string, params?: Record<string, any>) =>
  params ? `${key} ${JSON.stringify(params)}` : key;

const device = {
  id: 'device-1',
  name: 'Left',
  displays_report: { revision: 0, received_at: '2026-12-08T10:00:00Z' },
} as unknown as Device;

const view = (extra: Partial<DisplaysView> = {}): DisplaysView => ({
  host: 'ab'.repeat(16),
  output: 'HDMI-A-1',
  shared: false,
  revision: 0,
  pending: false,
  trial: false,
  errors: [],
  outputs: [
    {
      name: 'HDMI-A-1',
      number: 1,
      connected: true,
      mode: '1920x1080@60',
      in_use: false,
      device: { id: 'device-1', name: 'Left', online: true },
    },
    {
      name: 'HDMI-A-2',
      number: 2,
      connected: true,
      mode: '1920x1080@60',
      in_use: false,
      device: { id: 'device-2', name: 'Right', online: true },
    },
    {
      name: 'HDMI-A-3',
      number: 3,
      connected: true,
      mode: '1920x1080@60',
      in_use: true,
      device: null,
    },
    {
      name: 'HDMI-A-4',
      number: 4,
      connected: false,
      mode: '',
      in_use: false,
      device: null,
    },
  ],
  walls: [],
  ...extra,
});

const mount = (displays: DisplaysView | null) => {
  vi.mocked(DevicesService.getDisplays).mockResolvedValue({ displays });
  return render(() => (
    <DeviceDisplays baseUrl="http://x" device={device} t={t} />
  ));
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('wallSize', () => {
  it('adds the bezel gaps to the screens', () => {
    expect(wallSize(2, 1, [40, 0], '1920x1080@60')).toEqual([3880, 1080]);
    expect(wallSize(2, 2, [40, 20], '3840x2160')).toEqual([7720, 4340]);
    expect(wallSize(2, 1, [0, 0], '')).toBeUndefined();
  });
});

describe('DeviceDisplays', () => {
  it('lists the screens of the PC and identifies them', async () => {
    vi.mocked(DevicesService.identifyDisplays).mockResolvedValue(undefined);
    mount(view());

    expect(await screen.findByText('Right')).toBeTruthy();
    expect(screen.getByText('devices.displays.inUse')).toBeTruthy();
    expect(screen.getByText('devices.displays.notConnected')).toBeTruthy();

    fireEvent.click(screen.getByText('devices.displays.identify'));
    await waitFor(() =>
      expect(DevicesService.identifyDisplays).toHaveBeenCalledWith(
        'http://x',
        'device-1'
      )
    );
  });

  it('creates a wall: this screen first, another one picked into the second place', async () => {
    const wall = {
      grid: '2x1',
      outputs: ['HDMI-A-1', 'HDMI-A-2'],
      bezel: [0, 0] as [number, number],
    };
    vi.mocked(DevicesService.setDisplays).mockResolvedValue({
      displays: view({ walls: [wall], revision: 1, pending: true }),
    });
    mount(view());

    fireEvent.click(await screen.findByText('devices.displays.create'));
    const apply = screen.getByText(
      'devices.displays.apply'
    ) as HTMLButtonElement;
    expect(apply.disabled).toBe(true);

    // The first place is this device's screen and can't be changed.
    const first = screen.getByLabelText(
      'devices.displays.cell {"position":1}: 1 HDMI-A-1'
    ) as HTMLButtonElement;
    expect(first.disabled).toBe(true);

    // A screen of another organization can't be picked. A free one is a
    // button (for keyboard users too) and goes into the first empty place.
    const button = (text: string) =>
      screen.getByText(text).closest('button') as HTMLButtonElement;
    expect(button('HDMI-A-3').disabled).toBe(true);
    expect(button('Right').disabled).toBe(false);
    fireEvent.click(button('Right'));
    expect(apply.disabled).toBe(false);
    expect(
      screen.getByText('devices.displays.size {"width":3840,"height":1080}')
    ).toBeTruthy();

    fireEvent.click(apply);
    await waitFor(() =>
      expect(DevicesService.setDisplays).toHaveBeenCalledWith(
        'http://x',
        'device-1',
        wall
      )
    );
    // Back to the summary, waiting for the PC.
    expect(await screen.findByText('devices.displays.applying')).toBeTruthy();
    expect(screen.getByText('devices.displays.remove')).toBeTruthy();
  });

  it('offers only grids that the free screens can fill', async () => {
    mount(
      view({
        outputs: [
          ...view().outputs,
          {
            name: 'DP-1',
            number: 5,
            connected: true,
            mode: '1920x1080@60',
            in_use: false,
            device: null,
          },
        ],
      })
    );

    fireEvent.click(await screen.findByText('devices.displays.create'));

    // Three screens: this one, Right and DP-1. Not the screen of another
    // organization, nor the connector without a screen.
    const options = (label: string) =>
      Array.from(
        (screen.getByLabelText(label) as HTMLSelectElement).options
      ).map((o) => o.value);
    expect(options('devices.displays.columns')).toEqual(['1', '2', '3']);
    expect(options('devices.displays.rows')).toEqual(['1']);

    const button = (text: string) =>
      screen.getByText(text).closest('button') as HTMLButtonElement;
    expect(button('HDMI-A-4').disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('devices.displays.columns'), {
      target: { value: '1' },
    });
    expect(options('devices.displays.rows')).toEqual(['1', '2', '3']);
  });

  it("keeps the saved wall's disconnected screen when the grid shrinks", async () => {
    const wall = {
      grid: '3x1',
      outputs: ['HDMI-A-1', 'HDMI-A-4', 'HDMI-A-2'],
      bezel: [0, 0] as [number, number],
    };
    mount(
      view({
        walls: [wall],
        outputs: view().outputs.map((o) =>
          o.name === 'HDMI-A-2' ? { ...o, in_use: true } : o
        ),
      })
    );

    fireEvent.click(await screen.findByText('devices.displays.change'));
    const options = (label: string) =>
      Array.from(
        (screen.getByLabelText(label) as HTMLSelectElement).options
      ).map((o) => o.value);

    // Shrinking drops the disconnected screen from the draft…
    fireEvent.change(screen.getByLabelText('devices.displays.columns'), {
      target: { value: '1' },
    });
    // …but the original size can still be chosen again.
    expect(options('devices.displays.columns')).toEqual(['1', '2', '3']);
  });

  it('does not count screens of a wall that was removed after a cancelled edit', async () => {
    const wall = {
      grid: '2x1',
      outputs: ['HDMI-A-1', 'HDMI-A-4'],
      bezel: [0, 0] as [number, number],
    };
    // Right is taken, so only the disconnected screen made a second one.
    const outputs = view().outputs.map((o) =>
      o.name === 'HDMI-A-2' ? { ...o, in_use: true, device: null } : o
    );
    vi.mocked(DevicesService.setDisplays).mockResolvedValue({
      displays: view({ outputs, walls: [] }),
    });
    mount(view({ outputs, walls: [wall] }));

    fireEvent.click(await screen.findByText('devices.displays.change'));
    fireEvent.click(screen.getByText('common.cancel'));
    fireEvent.click(await screen.findByText('devices.displays.remove'));

    const create = (await screen.findByText(
      'devices.displays.create'
    )) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText('devices.displays.noFreeScreens')).toBeTruthy();
  });

  it('needs a second free screen to create a wall', async () => {
    mount(
      view({
        outputs: view().outputs.map((o) =>
          o.name === 'HDMI-A-2' ? { ...o, in_use: true, device: null } : o
        ),
      })
    );

    const create = (await screen.findByText(
      'devices.displays.create'
    )) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    expect(screen.getByText('devices.displays.noFreeScreens')).toBeTruthy();
  });

  it('removes this wall only: the server keeps the walls of other devices', async () => {
    const mine = {
      grid: '2x1',
      outputs: ['HDMI-A-1', 'HDMI-A-2'],
      bezel: [0, 0] as [number, number],
    };
    const other = {
      grid: '1x2',
      outputs: ['HDMI-A-4', 'HDMI-A-5'],
      bezel: [0, 0] as [number, number],
    };
    vi.mocked(DevicesService.setDisplays).mockResolvedValue({
      displays: view({ walls: [other] }),
    });
    mount(view({ walls: [mine, other] }));

    fireEvent.click(await screen.findByText('devices.displays.remove'));
    await waitFor(() =>
      expect(DevicesService.setDisplays).toHaveBeenCalledWith(
        'http://x',
        'device-1',
        null
      )
    );
  });

  it("says so when the screen is part of another device's wall, and shows the PC's errors", async () => {
    mount(
      view({
        output: 'HDMI-A-2',
        walls: [
          { grid: '2x1', outputs: ['HDMI-A-1', 'HDMI-A-2'], bezel: [0, 0] },
        ],
        errors: ['layout 3 undone: no player on HDMI-A-1 within 1m30s'],
      })
    );

    expect(
      await screen.findByText('devices.displays.partOfWall {"device":"Left"}')
    ).toBeTruthy();
    expect(screen.queryByText('devices.displays.create')).toBeNull();
    expect(screen.getByText(/layout 3 undone/)).toBeTruthy();
  });

  it('shows the screens and the wall to users who may not change them, without the buttons', async () => {
    vi.mocked(DevicesService.getDisplays).mockResolvedValue({
      displays: view({
        walls: [
          { grid: '2x1', outputs: ['HDMI-A-1', 'HDMI-A-2'], bezel: [0, 0] },
        ],
      }),
    });
    render(() => (
      <DeviceDisplays
        baseUrl="http://x"
        device={device}
        canEdit={false}
        t={t}
      />
    ));

    expect(await screen.findByText('Right')).toBeTruthy();
    expect(screen.getByText(/devices\.displays\.wallOn/)).toBeTruthy();
    for (const key of ['identify', 'change', 'remove', 'create']) {
      expect(screen.queryByText(`devices.displays.${key}`)).toBeNull();
    }
  });

  it("explains the server's refusal of a change", async () => {
    const error = vi.fn();
    toast.error = error;
    vi.mocked(DevicesService.setDisplays).mockRejectedValue(
      new Error('output_in_two_walls')
    );
    mount(
      view({
        walls: [
          { grid: '2x1', outputs: ['HDMI-A-1', 'HDMI-A-2'], bezel: [0, 0] },
        ],
      })
    );

    fireEvent.click(await screen.findByText('devices.displays.remove'));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        'devices.displays.saveFailed {"error":"devices.displays.errors.outputInTwoWalls"}'
      )
    );
  });

  it('is read-only on a PC shared with another organization', async () => {
    mount(view({ shared: true }));

    expect(await screen.findByText('devices.displays.sharedPc')).toBeTruthy();
    expect(screen.getByText('Right')).toBeTruthy();
    for (const key of ['identify', 'create']) {
      expect(screen.queryByText(`devices.displays.${key}`)).toBeNull();
    }
  });

  it('says what is missing for a device that has not reported its screens', async () => {
    mount(null);
    expect(
      await screen.findByText('devices.displays.notReported')
    ).toBeTruthy();
    expect(screen.queryByText('devices.displays.identify')).toBeNull();
  });
});
