import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@solidjs/testing-library';
import { I18nProvider } from '../../i18n';
import { createSignal } from 'solid-js';
import { ChannelView } from './channel-view';
import type { JsonChannel } from '../../services/channels.service';

const automationsProps = vi.fn();

vi.mock('./channel-automations', () => ({
  ChannelAutomations: (props: {
    range?: { start: number; end: number };
    onMarkersChange: (markers: { time: number; label: string }[]) => void;
  }) => {
    automationsProps(props);
    props.onMarkersChange([{ time: 5, label: 'Marker' }]);
    return <div data-testid="automations" />;
  },
}));
vi.mock('./calendar-view', () => ({
  CalendarView: (props: {
    markers?: { label: string }[];
    onWeekChange: (start: number, end: number) => void;
  }) => {
    props.onWeekChange(10, 20);
    // Unchanged ranges are ignored.
    props.onWeekChange(10, 20);
    return (
      <div data-testid="calendar">
        {props.markers?.map((marker) => marker.label).join(',')}
      </div>
    );
  },
}));

describe('ChannelView', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('stacks the notice, automations and the calendar', () => {
    const channel = { id: 3, name: 'Main', timezone: 'UTC' } as JsonChannel;
    const { container } = render(() => (
      <I18nProvider>
        <ChannelView organizationId="org" channel={channel} />
      </I18nProvider>
    ));

    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toMatch(/channel-view/);
    expect(root.getAttribute('style')).toBeNull();
    expect(
      screen.getByText(
        'To display content, set a default playlist or add a scheduled entry for this channel.'
      )
    ).toBeInTheDocument();
    expect(screen.getByTestId('calendar')).toHaveTextContent('Marker');
    expect(automationsProps.mock.lastCall![0].range).toEqual({
      start: 10,
      end: 20,
    });
  });

  it('saves a trimmed name and prevents blank or unchanged submissions', async () => {
    const channel = { id: 3, name: 'Main', timezone: 'UTC' } as JsonChannel;
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    render(() => (
      <I18nProvider>
        <ChannelView
          organizationId="org"
          channel={channel}
          canEdit
          onSubmit={onSubmit}
        />
      </I18nProvider>
    ));

    const input = screen.getByLabelText('Name') as HTMLInputElement;
    const save = screen.getByRole('button', { name: 'Save' });
    expect(input.value).toBe('Main');
    expect(save).toBeDisabled();
    fireEvent.input(input, { target: { value: '   ' } });
    expect(save).toBeDisabled();
    fireEvent.input(input, { target: { value: ' Renamed ' } });
    fireEvent.click(save);
    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({ id: 3, name: 'Renamed' })
    );
    await waitFor(() => expect(input.value).toBe('Renamed'));
  });

  it('keeps the draft available to retry after an error and blocks concurrent saves', async () => {
    const channel = { id: 3, name: 'Main', timezone: 'UTC' } as JsonChannel;
    let reject!: (error: Error) => void;
    const onSubmit = vi.fn(
      () =>
        new Promise<void>((_, fail) => {
          reject = fail;
        })
    );
    render(() => (
      <I18nProvider>
        <ChannelView
          organizationId="org"
          channel={channel}
          canEdit
          onSubmit={onSubmit}
        />
      </I18nProvider>
    ));
    const input = screen.getByLabelText('Name') as HTMLInputElement;
    fireEvent.input(input, { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(input).toBeDisabled();
    reject(new Error('Failed'));
    await waitFor(() => expect(input).not.toBeDisabled());
    expect(input.value).toBe('Renamed');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('does not allow renaming without update permission', () => {
    const onSubmit = vi.fn();
    render(() => (
      <I18nProvider>
        <ChannelView
          organizationId="org"
          channel={{ id: 3, name: 'Main', timezone: 'UTC' } as JsonChannel}
          canEdit={false}
          onSubmit={onSubmit}
        />
      </I18nProvider>
    ));
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('updates an untouched name when the channel changes without overwriting a draft', () => {
    const [channel, setChannel] = createSignal({
      id: 3,
      name: 'Main',
      timezone: 'UTC',
    } as JsonChannel);
    render(() => (
      <I18nProvider>
        <ChannelView organizationId="org" channel={channel()} canEdit />
      </I18nProvider>
    ));
    const input = screen.getByLabelText('Name') as HTMLInputElement;
    setChannel({ ...channel(), name: 'Renamed' });
    expect(input.value).toBe('Renamed');
    fireEvent.input(input, { target: { value: 'Draft' } });
    setChannel({ ...channel(), name: 'Another name' });
    expect(input.value).toBe('Draft');
  });
});
