import { cleanup, fireEvent, render, screen } from '@solidjs/testing-library';
import { createSignal } from 'solid-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Device } from '../interfaces/device.interface';
import type { TelemetryHistory } from '../interfaces/telemetry-history';
import { minute } from './history-chart';
import { DevicesService } from '../services/devices.service';
import { DeviceTelemetry, formatPercent } from './device-telemetry';

vi.mock('../services/devices.service', () => ({
  DevicesService: { getDeviceTelemetry: vi.fn(), getTelemetryHistory: vi.fn() },
}));

const device = { id: 'device-1', online: true } as Device;
const offline = { ...device, online: false };
const point = { at: 0, minutes: 5, min: 0, avg: 0, max: 0, count: 1 };
const history: TelemetryHistory = {
  from: 0,
  to: 60 * minute,
  through: 30 * minute,
  lastContact: 45 * minute,
  timezone: 'Europe/Stockholm',
  connectionOnly: false,
  activity: [
    { from: 0, to: 15 * minute, state: 'offline_cached' },
    {
      from: 15 * minute,
      to: 45 * minute,
      state: 'likely_off',
      reason: 'scheduled_restart',
    },
    { from: 45 * minute, to: 60 * minute, state: 'disconnected' },
  ],
  schedule: [{ from: 10 * minute, to: 55 * minute, on: true }],
  trends: {
    cpu: [point, { ...point, at: 20 * minute, max: 99, avg: 45, count: 4 }],
    battery: [{ ...point, avg: 50, min: 50, max: 50 }],
  },
};
const load = vi.mocked(DevicesService.getTelemetryHistory);
const live = vi.mocked(DevicesService.getDeviceTelemetry);
const t = (key: string) => key.split('.').at(-1)!;

describe('formatPercent', () => {
  it('rounds and clamps', () => {
    expect(formatPercent(37.89)).toBe('38%');
    expect(formatPercent(0.4)).toBe('0%');
    expect(formatPercent(100.2)).toBe('100%');
    expect(formatPercent(-1)).toBe('0%');
  });
});

describe('DeviceTelemetry', () => {
  beforeEach(() => {
    live.mockReset().mockResolvedValue({});
    load.mockReset().mockResolvedValue(history);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('keeps storage precision while rounding CPU, signal and battery', async () => {
    load.mockResolvedValue({ ...history, activity: [] });
    vi.mocked(DevicesService.getDeviceTelemetry).mockResolvedValue({
      cpuUsagePercent: 37.89,
      storage: { usedBytes: 356, totalBytes: 10000 },
      network: { type: 'wifi', wifiSignalStrengthPercent: 71.5 },
      battery: { levelPercent: 99.6, isCharging: false },
    } as never);

    render(() => <DeviceTelemetry baseUrl="" device={device} locale="en-US" />);

    expect(await screen.findByText('38%')).toBeInTheDocument();
    expect(screen.getByText('3.56%')).toBeInTheDocument();
    expect(screen.getByText('72%')).toBeInTheDocument();
    expect(screen.getByText('100%')).toBeInTheDocument();
    expect(screen.queryByText(/37\.89/)).toBeNull();
  });

  it('shows synced evidence offline and inspects estimates, samples and gaps by keyboard and touch', async () => {
    render(() => (
      <DeviceTelemetry baseUrl="/api" device={offline} t={t} locale="en-US" />
    ));
    const plot = await screen.findByRole('slider');
    expect(live).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledWith(
      '/api',
      device.id,
      '24h',
      expect.any(AbortSignal)
    );
    expect(
      screen.getByText('availability').nextElementSibling
    ).toHaveTextContent('100%');
    expect(screen.getByText('observed').nextElementSibling).toHaveTextContent(
      '5minutesShort / 45minutesShort'
    );
    const help = screen.getByRole('button', { name: 'availability' });
    fireEvent.focus(help);
    expect(screen.getByRole('tooltip')).toHaveTextContent('availabilityHelp');
    fireEvent.keyDown(help, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(
      screen.getByText('interruptions').nextElementSibling
    ).toHaveTextContent('0minutesShort');
    expect(plot.getAttribute('aria-valuetext')).toContain('disconnected');
    expect(
      screen.getByText('disconnected', { selector: 'strong' })
    ).toBeVisible();
    fireEvent.keyDown(plot, { key: 'Home' });
    expect(plot.getAttribute('aria-valuetext')).toMatch(
      /offline_cached.*cpu.*0\s%/
    );
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent(
      /offline_cached.*01:00 – 01:10.*cpu: 0 %.*01:00 – 01:05/
    );
    expect(tip).not.toHaveTextContent(/samples|avg/);
    vi.spyOn(plot, 'getBoundingClientRect').mockReturnValue({
      left: 20,
      width: 200,
    } as DOMRect);
    fireEvent(
      plot,
      Object.assign(
        new MouseEvent('pointerdown', { clientX: 90, bubbles: true }),
        { pointerType: 'touch' }
      )
    );
    expect(plot.getAttribute('aria-valuetext')).toMatch(
      /likely_off.*scheduled_restart.*avg 45.*samples: 4/
    );
    expect(tip).toHaveTextContent(/cpu: avg 45 %.*01:20 – 01:25.*samples: 4/);
    fireEvent(
      plot,
      new MouseEvent('pointermove', { clientX: 120, bubbles: true })
    );
    expect(plot.getAttribute('aria-valuetext')).toContain('noSamples');
    expect(screen.getByRole('tooltip')).toHaveTextContent('noSamples');
    fireEvent.pointerLeave(plot);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(screen.getByRole('combobox')).toHaveValue('cpu');
    expect(screen.getByText('avg').nextElementSibling).toHaveTextContent(
      '36 %'
    );
    expect(screen.getByText('range').nextElementSibling).toHaveTextContent(
      '0 – 99 %'
    );
    expect(screen.getByText('samples').nextElementSibling).toHaveTextContent(
      '5'
    );
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'battery' },
    });

    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByText('avg').nextElementSibling).toHaveTextContent(
      '50 %'
    );
    fireEvent.click(screen.getByRole('button', { name: 'refresh' }));
    expect(load).toHaveBeenCalledTimes(2);
    expect(live).not.toHaveBeenCalled();
  });

  it('labels the value scale and device-local time, switching units with the metric', async () => {
    load.mockResolvedValue({
      ...history,
      to: 24 * 60 * minute,
      trends: {
        cpu: [point],
        temp0: [{ ...point, min: 2.6, max: 2.6, avg: 2.6 }],
      },
    });
    render(() => (
      <DeviceTelemetry baseUrl="" device={offline} t={t} locale="en-US" />
    ));
    const plot = await screen.findByRole('slider');
    expect(plot).toHaveTextContent('75 %');
    expect(screen.getAllByText('01:00')).toHaveLength(2);
    expect(screen.getByText('Jan 2')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox'), {
      target: { value: 'temp0' },
    });
    expect(plot).toHaveTextContent('2.6°');
    expect(plot).not.toHaveTextContent('75 %');
  });

  it('aborts old ranges and ignores late responses without re-reading hardware', async () => {
    let resolve!: (d: TelemetryHistory) => void;
    load
      .mockReturnValueOnce(
        new Promise((r) => {
          resolve = r;
        })
      )
      .mockResolvedValueOnce({
        ...history,
        activity: [],
        schedule: [],
        connectionOnly: true,
        timezone: 'Invalid',
        trends: { cpu: [] },
      })
      .mockRejectedValueOnce(new Error('failed'));
    const { unmount } = render(() => (
      <DeviceTelemetry baseUrl="" device={device} t={t} />
    ));
    fireEvent.click(screen.getByRole('radio', { name: '7d' }));
    expect(load.mock.calls[0][3].aborted).toBe(true);
    expect(await screen.findByText('connectionOnly')).toBeInTheDocument();
    resolve(history);
    await Promise.resolve();
    expect(screen.getByText('unknown (UTC)')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByText('scheduled')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: '30d' }));
    expect(await screen.findByText('error')).toBeInTheDocument();
    expect(load.mock.calls.map((call) => call[2])).toEqual([
      '24h',
      '7d',
      '30d',
    ]);
    expect(live).toHaveBeenCalledTimes(1);
    unmount();
    expect(load.mock.calls[2][3].aborted).toBe(true);
  });

  it('refreshes on reconnect and while visible, without polling the live endpoint', async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    const [current, setCurrent] = createSignal(offline);
    const { unmount } = render(() => (
      <DeviceTelemetry baseUrl="" device={current()} t={t} />
    ));
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(load).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    setCurrent(device);
    setCurrent({ ...device, name: 'Renamed' });
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(load).toHaveBeenCalledTimes(4);
    expect(live).toHaveBeenCalledTimes(1);
    unmount();
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(load).toHaveBeenCalledTimes(4);
  });

  it.each(['dark', 'light'])(
    'selects the hottest temperature from a live card in RTL (%s)',
    async (theme) => {
      live.mockResolvedValue({ temperatures: [{ label: 'A', celsius: 42 }] });
      load.mockResolvedValue({
        ...history,
        trends: {
          cpu: [point],
          temp0: [point],
          temp1: [{ ...point, max: 75 }],
        },
      });
      render(() => (
        <div dir="rtl" data-theme={theme}>
          <DeviceTelemetry baseUrl="" device={device} t={t} locale="ar" />
        </div>
      ));
      fireEvent.click(
        await screen.findByRole('button', { name: /temperature/ })
      );
      expect(screen.getByRole('combobox')).toHaveFocus();
      expect(screen.getByRole('combobox')).toHaveValue('temp1');
      expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toMatch(
        /\p{Script=Arabic}/u
      );
    }
  );

  it('updates unnamed slots when a complete live sensor list arrives after history', async () => {
    let resolve!: (data: Record<string, unknown>) => void;
    live.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      })
    );
    load.mockResolvedValue({
      ...history,
      sensorLabels: {},
      trends: { temp0: [point], temp1: [point], temp2: [point], fan0: [point] },
    });
    render(() => <DeviceTelemetry baseUrl="" device={device} t={t} />);
    expect(
      await screen.findByRole('option', { name: 'temperature 1 °C' })
    ).toBeInTheDocument();
    resolve({
      temperatures: ['soc-thermal', 'gpu-thermal', 'test_battery'].map(
        (label) => ({ label, celsius: 42 })
      ),
      fanSpeeds: [{ label: 'case', rpm: 1000 }],
    });
    expect(
      await screen.findByRole('option', { name: 'soc-thermal °C' })
    ).toHaveValue('temp0');
    expect(screen.getByRole('option', { name: 'gpu-thermal °C' })).toHaveValue(
      'temp1'
    );
    expect(screen.getByRole('option', { name: 'test_battery °C' })).toHaveValue(
      'temp2'
    );
    expect(screen.getByRole('option', { name: 'case RPM' })).toHaveValue(
      'fan0'
    );
    expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toContain(
      'soc-thermal'
    );
  });

  it('does not overwrite saved names or guess at missing sensor slots', async () => {
    live.mockResolvedValue({
      temperatures: [
        { label: 'gpu', celsius: 45 },
        { label: 'soc', celsius: 47 },
      ],
      fanSpeeds: [{ label: 'case', rpm: 1000 }],
    });
    load.mockResolvedValue({
      ...history,
      sensorLabels: { temp0: 'soc', temp1: 'gpu' },
      trends: { temp0: [point], temp1: [point], fan1: [point] },
    });
    render(() => <DeviceTelemetry baseUrl="" device={device} t={t} />);
    expect(await screen.findByRole('option', { name: 'soc °C' })).toHaveValue(
      'temp0'
    );
    expect(screen.getByRole('option', { name: 'fanSpeed 2 RPM' })).toHaveValue(
      'fan1'
    );
  });

  it('uses stored sensor names offline in the selector and tooltip, with numbered fallbacks', async () => {
    load.mockResolvedValue({
      ...history,
      sensorLabels: {
        temp0: 'soc-thermal',
        temp1: 'gpu-thermal',
        temp2: 'test_battery',
        fan0: 'case',
      },
      trends: {
        temp0: [point],
        temp1: [point],
        temp2: [point],
        temp3: [point],
        fan0: [point],
      },
    });
    render(() => <DeviceTelemetry baseUrl="" device={offline} t={t} />);
    const selector = await screen.findByRole('combobox');
    expect(
      screen.getAllByRole('option').map((option) => option.textContent)
    ).toEqual([
      'soc-thermal °C',
      'gpu-thermal °C',
      'test_battery °C',
      'temperature 4 °C',
      'case RPM',
    ]);
    fireEvent.change(selector, { target: { value: 'temp2' } });
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'Home' });
    expect(screen.getByRole('tooltip')).toHaveTextContent('test_battery: 0 °C');
  });

  it('shows connectivity separately while the player timer is off', async () => {
    load.mockResolvedValue({
      ...history,
      activity: [{ from: 0, to: history.to, state: 'off', connected: true }],
    });
    render(() => <DeviceTelemetry baseUrl="" device={offline} t={t} />);
    expect(
      (await screen.findByRole('slider')).getAttribute('aria-valuetext')
    ).toContain('off · online');
  });

  it.each([
    [9, 'scheduleChange'],
    [121, 'issue'],
  ] as const)(
    'reports standby %i seconds after clearing the hardware schedule',
    async (seconds, status) => {
      const through = history.to - minute;
      const cleared = through - seconds * 1000;
      load.mockResolvedValue({
        ...history,
        through,
        alwaysOn: true,
        timerMode: 'hardware',
        activity: [
          { from: 0, to: through, state: 'off', connected: true },
          { from: through, to: history.to, state: 'online', connected: true },
        ],
        schedule: [
          { from: 0, to: cleared, on: false, mode: 'hardware' },
          { from: cleared, to: history.to, on: true, always: true },
        ],
      });
      render(() => <DeviceTelemetry baseUrl="" device={device} t={t} />);
      const headline = await screen.findByText(status, { selector: 'strong' });
      expect(headline.parentElement).toHaveTextContent('off · online');
      expect(headline.parentElement).not.toHaveTextContent('noData');
      expect(
        screen.getByText('interruptions').nextElementSibling
      ).toHaveTextContent(seconds === 9 ? '—' : '<1minutesShort');
    }
  );

  it('reaches a one-second interruption between minute steps by keyboard', async () => {
    const boundary = 30 * minute + 17000;
    load.mockResolvedValue({
      ...history,
      activity: [
        { from: 0, to: boundary + 1000, state: 'off', connected: true },
        {
          from: boundary + 1000,
          to: history.to,
          state: 'playing',
          connected: true,
        },
      ],
      schedule: [
        { from: 0, to: boundary - 2 * minute, on: false },
        { from: boundary - 2 * minute, to: history.to, on: true },
      ],
    });
    render(() => (
      <DeviceTelemetry baseUrl="" device={device} t={t} locale="en-US" />
    ));
    const plot = await screen.findByRole('slider');
    fireEvent.keyDown(plot, { key: 'ArrowDown' });
    expect(plot).toHaveAttribute('aria-valuenow', String(boundary));
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      /issue.*off.*01:30:17 – 01:30:18.*<1minutesShort/
    );
    fireEvent.keyDown(plot, { key: 'ArrowDown' });
    expect(screen.getByRole('tooltip')).toHaveTextContent('scheduleChange');
    fireEvent.keyDown(plot, { key: 'ArrowUp' });
    expect(plot).toHaveAttribute('aria-valuenow', String(boundary));
    fireEvent.keyDown(plot, { key: 'ArrowUp' });
    expect(plot).toHaveAttribute('aria-valuenow', String(boundary + 1000));
    expect(screen.getByRole('tooltip')).toHaveTextContent('playing');
  });

  it('shows standby as normal while still connected and explains hardware gaps without claiming power loss', async () => {
    load.mockResolvedValue({
      ...history,
      timerMode: 'hardware',
      alwaysOn: false,
      activity: [
        { from: 0, to: minute, state: 'off', connected: true },
        {
          from: minute,
          to: history.to,
          state: 'disconnected',
          connected: false,
        },
      ],
      schedule: [
        { from: 0, to: minute, on: false, mode: 'software' },
        { from: minute, to: history.to, on: false, mode: 'hardware' },
      ],
    });
    render(() => <DeviceTelemetry baseUrl="" device={offline} t={t} />);
    const plot = await screen.findByRole('slider');
    expect(screen.queryByText('connection')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'showConnection' }));
    expect(screen.getByText('connection')).toBeInTheDocument();
    expect(load).toHaveBeenCalledOnce();
    expect(
      screen.getByText('availability').nextElementSibling
    ).toHaveTextContent('—');
    expect(plot.getAttribute('aria-valuetext')).toMatch(
      /scheduledOff.*notConnected.*powerHint/
    );
    fireEvent.keyDown(plot, { key: 'Home' });
    expect(screen.getByRole('tooltip')).toHaveTextContent(
      /scheduledStandby.*online.*software.*standbyHint/
    );
    expect(screen.queryByText('during')).toBeNull();
  });

  it('toggles secondary tracks independently with legends directly above their bars', async () => {
    load.mockResolvedValue({ ...history, trends: {} });
    render(() => <DeviceTelemetry baseUrl="" device={offline} t={t} />);
    const plot = await screen.findByRole('slider');
    const schedule = screen.getByRole('checkbox', { name: 'showSchedule' });
    const connection = screen.getByRole('checkbox', { name: 'showConnection' });
    expect(schedule).toBeChecked();
    expect(connection).not.toBeChecked();
    fireEvent.click(connection);
    const tracks = plot.querySelectorAll('svg');
    expect(tracks).toHaveLength(3);
    expect(tracks[1].previousElementSibling).toHaveTextContent('connection');
    expect(tracks[2].previousElementSibling).toHaveTextContent('scheduled');
    fireEvent.click(schedule);
    expect(plot).not.toHaveTextContent('scheduled');
    expect(plot.querySelectorAll('svg')).toHaveLength(2);
    expect(connection).toBeChecked();
    fireEvent.click(connection);
    expect(plot.querySelectorAll('svg')).toHaveLength(1);
    expect(load).toHaveBeenCalledOnce();
  });

  it('labels pre-recording gaps and distinguishes recent playback from unreported minutes', async () => {
    load.mockResolvedValue({
      ...history,
      through: 59 * minute,
      alwaysOn: true,
      trends: {},
      activity: [
        { from: 45 * minute, to: 50 * minute, state: 'idle' },
        {
          from: 50 * minute,
          to: 59 * minute,
          state: 'playing',
          connected: true,
        },
        { from: 59 * minute, to: history.to, state: 'online', connected: true },
      ],
      schedule: [{ from: 0, to: history.to, on: true, always: true }],
    });
    render(() => (
      <DeviceTelemetry baseUrl="" device={device} t={t} locale="en-US" />
    ));
    const plot = await screen.findByRole('slider');
    expect(plot).toHaveTextContent('noHistory');
    expect(screen.queryByRole('checkbox', { name: 'showSchedule' })).toBeNull();
    expect(plot.querySelectorAll('svg')).toHaveLength(1);
    expect(screen.getByText('asExpected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'scheduledOff' })).toBeNull();
    expect(screen.getByText('observed').nextElementSibling).toHaveTextContent(
      '14minutesShort / 1hoursShort 0minutesShort'
    );
    expect(
      screen.getByText('availability').nextElementSibling
    ).toHaveTextContent('64.29%');
    expect(
      screen.getByText('interruptions').nextElementSibling
    ).toHaveTextContent('5minutesShort');
    fireEvent.keyDown(plot, { key: 'Home' });
    expect(screen.getByRole('tooltip')).toHaveTextContent('noHistory');
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('alwaysOn');
    fireEvent.keyDown(plot, { key: 'End' });
    expect(screen.getByRole('tooltip')).toHaveTextContent(/noData.*online/);
    expect(screen.getByRole('tooltip')).not.toHaveTextContent('alwaysOn');
  });

  it('counts always-on periods and hides playback for connection-only devices', async () => {
    load.mockResolvedValue({
      ...history,
      alwaysOn: true,
      connectionOnly: true,
      trends: {},
      activity: [{ from: 0, to: history.to, state: 'online', connected: true }],
      schedule: [{ from: 0, to: history.to, on: true, always: true }],
    });
    render(() => <DeviceTelemetry baseUrl="" device={offline} t={t} />);
    const plot = await screen.findByRole('slider');
    expect(plot.querySelectorAll('svg')).toHaveLength(1);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByText('alwaysOn')).toBeInTheDocument();
    expect(screen.queryByText('actual')).toBeNull();
    expect(plot.getAttribute('aria-valuetext')).toMatch(/online.*alwaysOn/);
  });

  it('distinguishes offline playback from its metric window across a clock change', async () => {
    const from = Date.parse('2026-10-25T00:45:00Z');
    const to = from + 30 * minute;
    load.mockResolvedValue({
      ...history,
      from,
      to,
      through: to,
      lastContact: from,
      activity: [{ from, to, state: 'offline_playing', connected: false }],
      schedule: [{ from, to, on: true, always: true }],
      trends: {
        cpu: [{ ...point, at: from, avg: 32.1, min: 32.1, max: 32.1 }],
      },
    });
    render(() => (
      <DeviceTelemetry baseUrl="" device={offline} t={t} locale="en-US" />
    ));
    fireEvent.keyDown(await screen.findByRole('slider'), { key: 'Home' });
    const tip = screen.getByRole('tooltip');
    expect(tip).toHaveTextContent(
      /offline_playing.*02:45 GMT\+2.*02:15 GMT\+1.*30minutesShort/
    );
    expect(tip).toHaveTextContent(/cpu: 32.1 %.*02:45 – 02:50/);
    expect(tip).not.toHaveTextContent(/asExpected|alwaysOn|samples/);
  });

  it('inspects the same instant regardless of pixel width', async () => {
    const disconnect = vi.fn();
    let resize!: (width: number) => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: ResizeObserverCallback) {
          resize = (width) =>
            cb(
              [{ contentRect: { width } } as ResizeObserverEntry],
              this as unknown as ResizeObserver
            );
        }
        observe() {}
        disconnect = disconnect;
      }
    );
    try {
      load.mockResolvedValue({
        ...history,
        to: 43200 * minute,
        activity: Array.from({ length: 50 }, (_, i) => ({
          from: i * minute,
          to: (i + 1) * minute,
          state: i % 2 ? 'online' : 'offline_idle',
        })),
        schedule: [],
        trends: {},
      });
      const { unmount } = render(() => (
        <DeviceTelemetry baseUrl="" device={offline} t={t} />
      ));
      const chart = await screen.findByRole('slider');
      resize(240);
      fireEvent.click(screen.getByRole('checkbox', { name: 'showConnection' }));
      expect(screen.queryByRole('tooltip')).toBeNull();
      fireEvent.keyDown(chart, { key: 'Home' });
      const tip = screen.getByRole('tooltip');
      expect(tip).toHaveTextContent('offline_idle');
      expect(tip).not.toHaveTextContent('online:');
      const first = chart.getAttribute('aria-valuetext');
      resize(720);
      expect(chart.getAttribute('aria-valuetext')).toBe(first);
      fireEvent.keyDown(chart, { key: 'ArrowRight' });
      expect(tip).toHaveTextContent('online');
      expect(tip).not.toHaveTextContent('offline_idle');
      expect(fireEvent.keyDown(chart, { key: 'Escape' })).toBe(false);
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(fireEvent.keyDown(chart, { key: 'Escape' })).toBe(true);
      unmount();
      expect(disconnect).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
