import { render, screen, fireEvent, waitFor } from '@solidjs/testing-library';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import ChannelsPage from './channels-page';
import { I18nProvider } from '../../i18n';
import { ToastProvider } from '@castmill/ui-common';
import * as storeModule from '../../store/store';

const {
  mockFetchChannels,
  mockGetChannel,
  mockUpdateChannel,
  mockSearchParams,
} = vi.hoisted(() => ({
  mockFetchChannels: vi.fn(),
  mockGetChannel: vi.fn(),
  mockUpdateChannel: vi.fn(),
  mockSearchParams: {} as Record<string, string | undefined>,
}));

// Mock the channels service
vi.mock('../../services/channels.service', () => ({
  ChannelsService: vi.fn().mockImplementation(() => ({
    fetchChannels: mockFetchChannels,
    getChannel: mockGetChannel,
    removeChannel: vi.fn(() => Promise.resolve({ success: true })),
    addChannel: vi.fn(() =>
      Promise.resolve({ data: { id: 3, name: 'New Channel' } })
    ),
    updateChannel: mockUpdateChannel,
  })),
  JsonChannel: {} as any,
}));

vi.mock('./channel-view', () => ({
  ChannelView: (props: {
    channel: { id: number };
    canEdit: boolean;
    onSubmit: (update: { id: number; name: string }) => Promise<void>;
  }) => (
    <div>
      Calendar details
      <button
        disabled={!props.canEdit}
        onClick={() =>
          void props
            .onSubmit({ id: props.channel.id, name: 'Renamed' })
            .catch(() => {})
        }
      >
        Rename test
      </button>
    </div>
  ),
}));

// Mock the quotas service
vi.mock('../../services/quotas.service', () => ({
  QuotasService: {
    getResourceQuota: vi.fn(() =>
      Promise.resolve({
        used: 2,
        total: 10,
      })
    ),
  },
  ResourceQuota: {} as any,
}));

// Mock the hooks
vi.mock('../../hooks', () => ({
  useTeamFilter: () => ({
    teams: () => [],
    selectedTeamId: () => null,
    setSelectedTeamId: vi.fn(),
  }),
}));

const { mockUsePermissions } = vi.hoisted(() => ({
  mockUsePermissions: vi.fn(),
}));
vi.mock('../../hooks/usePermissions', () => ({
  usePermissions: mockUsePermissions,
}));

vi.mock('../../hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: () => ({
    registerShortcutAction: vi.fn(),
    unregisterShortcutAction: vi.fn(),
  }),
}));

vi.mock('@solidjs/router', () => ({
  useSearchParams: () => [mockSearchParams, vi.fn()],
  useLocation: () => ({
    pathname: '/channels',
  }),
}));

describe('ChannelsPage - Delete Button Permission Tests', () => {
  let mockCanPerformAction: any;

  const renderWithProviders = (component: () => any) => {
    return render(() => (
      <I18nProvider>
        <ToastProvider>{component()}</ToastProvider>
      </I18nProvider>
    ));
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockUpdateChannel.mockResolvedValue(undefined);
    delete mockSearchParams.itemId;
    mockGetChannel.mockResolvedValue({
      id: 42,
      name: 'Unloaded channel',
    });
    mockFetchChannels.mockResolvedValue({
      data: [
        {
          id: 1,
          name: 'Channel 1',
          default_playlist_name: 'Default playlist 1',
          current_playlist_name: 'Scheduled playlist 1',
        },
        {
          id: 2,
          name: 'Channel 2',
          default_playlist_name: null,
          current_playlist_name: null,
        },
      ],
      count: 2,
    });

    // Mock the store
    vi.spyOn(storeModule, 'store', 'get').mockReturnValue({
      organizations: {
        selectedId: 'org-123',
        selectedName: 'Test Org',
      },
    } as any);

    // Get the mock function
    mockCanPerformAction = vi.fn((resource: string, action: string) => true);
    mockUsePermissions.mockReturnValue({
      canPerformAction: mockCanPerformAction,
    });
  });

  describe('Delete Button Permissions', () => {
    it('updates the channel and drawer title after renaming', async () => {
      mockFetchChannels
        .mockResolvedValueOnce({
          data: [{ id: 1, name: 'Channel 1' }],
          count: 1,
        })
        .mockResolvedValue({
          data: [{ id: 1, name: 'Renamed' }],
          count: 1,
        });
      renderWithProviders(() => <ChannelsPage />);
      fireEvent.click((await screen.findByText('Channel 1')).closest('tr')!);
      fireEvent.click(
        await screen.findByRole('button', { name: 'Rename test' })
      );
      await waitFor(() =>
        expect(mockUpdateChannel).toHaveBeenCalledWith({
          id: 1,
          name: 'Renamed',
        })
      );
      await waitFor(() =>
        expect(screen.getByText('Channel "Renamed"')).toBeInTheDocument()
      );
      expect(screen.getByText('Renamed')).toBeInTheDocument();
    });

    it('ignores a stale list refresh started while a rename is pending', async () => {
      let finishRename!: () => void;
      let finishOldRefresh!: (value: unknown) => void;
      mockUpdateChannel.mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finishRename = resolve;
        })
      );
      mockFetchChannels
        .mockResolvedValueOnce({
          data: [{ id: 1, name: 'Channel 1' }],
          count: 1,
        })
        .mockReturnValueOnce(
          new Promise((resolve) => {
            finishOldRefresh = resolve;
          })
        )
        .mockResolvedValue({ data: [{ id: 1, name: 'Renamed' }], count: 1 });
      renderWithProviders(() => <ChannelsPage />);
      fireEvent.click((await screen.findByText('Channel 1')).closest('tr')!);
      fireEvent.click(
        await screen.findByRole('button', { name: 'Rename test' })
      );
      fireEvent.click(screen.getByTitle('Close'));
      await waitFor(() => expect(mockFetchChannels).toHaveBeenCalledTimes(2));
      finishRename();
      await waitFor(() =>
        expect(screen.getByText('Renamed')).toBeInTheDocument()
      );
      finishOldRefresh({ data: [{ id: 1, name: 'Channel 1' }], count: 1 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByText('Renamed')).toBeInTheDocument();
    });

    it('does not update the title or row when renaming fails', async () => {
      mockUpdateChannel.mockRejectedValue(new Error('Failed'));
      renderWithProviders(() => <ChannelsPage />);
      fireEvent.click((await screen.findByText('Channel 1')).closest('tr')!);
      fireEvent.click(
        await screen.findByRole('button', { name: 'Rename test' })
      );
      await waitFor(() =>
        expect(screen.getByText(/Error saving channel/)).toBeInTheDocument()
      );
      expect(screen.getByText('Channel "Channel 1"')).toBeInTheDocument();
      expect(screen.getByText('Channel 1')).toBeInTheDocument();
    });
    it('shows the page description in list and tree views', async () => {
      renderWithProviders(() => <ChannelsPage />);
      const description = 'Schedule playlists and assign them to your devices.';
      expect(screen.getByText(description)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Tree view' }));
      expect(screen.getByText(description)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'List view' }));
      expect(screen.getByText(description)).toBeInTheDocument();
    });

    it('fetches a channel for a deep link outside the loaded page', async () => {
      mockSearchParams.itemId = '42';
      renderWithProviders(() => <ChannelsPage />);

      expect(await screen.findByText('Calendar details')).toBeInTheDocument();
      expect(mockGetChannel).toHaveBeenCalledWith(42);
    });

    it('ignores a deep-link fetch that resolves after a rename', async () => {
      mockSearchParams.itemId = '1';
      let finishDetail!: (channel: unknown) => void;
      mockGetChannel.mockReturnValueOnce(
        new Promise((resolve) => {
          finishDetail = resolve;
        })
      );
      renderWithProviders(() => <ChannelsPage />);

      // The list arrives first and the drawer is opened from it.
      fireEvent.click((await screen.findByText('Channel 1')).closest('tr')!);
      expect(mockGetChannel).toHaveBeenCalledWith(1);
      fireEvent.click(
        await screen.findByRole('button', { name: 'Rename test' })
      );
      await waitFor(() =>
        expect(screen.getByText('Channel "Renamed"')).toBeInTheDocument()
      );

      finishDetail({ id: 1, name: 'Channel 1' });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(screen.getByText('Channel "Renamed"')).toBeInTheDocument();
    });

    it('shows default and current playlists', async () => {
      renderWithProviders(() => <ChannelsPage />);

      expect(await screen.findByText('Default playlist 1')).toBeInTheDocument();
      expect(screen.getByText('Scheduled playlist 1')).toBeInTheDocument();
      expect(screen.getByText('Current playlist')).toBeInTheDocument();
      expect(screen.getAllByText('N/A')).toHaveLength(2);
    });

    it('refreshes playlist names when the calendar drawer closes', async () => {
      mockFetchChannels
        .mockResolvedValueOnce({
          data: [
            {
              id: 1,
              name: 'Channel 1',
              default_playlist_name: 'Old default playlist',
              current_playlist_name: 'Old current playlist',
            },
          ],
          count: 1,
        })
        .mockResolvedValue({
          data: [
            {
              id: 1,
              name: 'Channel 1',
              default_playlist_name: 'New default playlist',
              current_playlist_name: 'New current playlist',
            },
          ],
          count: 1,
        });

      renderWithProviders(() => <ChannelsPage />);

      const channelCell = await screen.findByText('Channel 1');
      fireEvent.click(channelCell.closest('tr')!);
      fireEvent.click(await screen.findByTitle('Close'));

      await waitFor(() => {
        expect(mockFetchChannels).toHaveBeenCalledTimes(2);
        expect(screen.getByText('New default playlist')).toBeInTheDocument();
        expect(screen.getByText('New current playlist')).toBeInTheDocument();
      });
    });

    it('should enable delete button when user has delete permissions and items are selected', async () => {
      // Mock user with delete permissions
      mockCanPerformAction.mockImplementation(
        (resource: string, action: string) => {
          if (resource === 'channels' && action === 'delete') return true;
          return true;
        }
      );

      renderWithProviders(() => <ChannelsPage />);

      await waitFor(() => {
        expect(screen.getByText('Channels')).toBeInTheDocument();
      });

      // Find the table and select a channel
      const checkboxes = screen.getAllByRole('checkbox');
      if (checkboxes.length > 1) {
        fireEvent.click(checkboxes[1]); // Click first data row checkbox

        await waitFor(() => {
          // Find the delete button (IconButton in toolbar)
          const deleteButtons = screen.getAllByRole('button');
          const deleteButton = deleteButtons.find((btn) =>
            btn.querySelector('svg')
          );
          expect(deleteButton).toBeDefined();
          if (deleteButton) {
            expect(deleteButton).not.toBeDisabled();
          }
        });
      }
    });

    it('should disable delete button when user lacks delete permissions', async () => {
      // Mock user WITHOUT delete permissions
      mockCanPerformAction.mockImplementation(
        (resource: string, action: string) => {
          if (resource === 'channels' && action === 'delete') return false;
          if (resource === 'channels' && action === 'create') return true;
          return true;
        }
      );

      renderWithProviders(() => <ChannelsPage />);

      await waitFor(() => {
        expect(screen.getByText('Channels')).toBeInTheDocument();
      });

      // Find the table and try to select a channel
      const checkboxes = screen.getAllByRole('checkbox');
      if (checkboxes.length > 1) {
        fireEvent.click(checkboxes[1]); // Click first data row checkbox

        await waitFor(() => {
          // Find the delete button - it should be disabled
          const deleteButtons = screen.getAllByRole('button');
          const deleteButton = deleteButtons.find((btn) =>
            btn.querySelector('svg')
          );
          expect(deleteButton).toBeDefined();
          if (deleteButton) {
            expect(deleteButton).toBeDisabled();
          }
        });
      }
    });

    it('should not render delete button when no items are selected even with permissions', async () => {
      // Mock user WITH delete permissions
      mockCanPerformAction.mockImplementation(
        (resource: string, action: string) => {
          if (resource === 'channels' && action === 'delete') return true;
          return true;
        }
      );

      renderWithProviders(() => <ChannelsPage />);

      await waitFor(() => {
        expect(screen.getByText('Channels')).toBeInTheDocument();
      });

      // Don't select any items — the delete button lives inside selectionActions
      // which only renders when items are selected, so it should be absent.
      const deleteButton = screen.queryByText('common.delete');
      expect(deleteButton).toBeNull();
    });

    it('should not render delete button when user lacks delete permissions AND no items selected', async () => {
      // Mock user WITHOUT delete permissions
      mockCanPerformAction.mockImplementation(
        (resource: string, action: string) => {
          if (resource === 'channels' && action === 'delete') return false;
          return true;
        }
      );

      renderWithProviders(() => <ChannelsPage />);

      await waitFor(() => {
        expect(screen.getByText('Channels')).toBeInTheDocument();
      });

      // Don't select any items — the delete button lives inside selectionActions
      // which only renders when items are selected, so it should be absent.
      const deleteButton = screen.queryByText('common.delete');
      expect(deleteButton).toBeNull();
    });
  });

  describe('Create Button Permissions', () => {
    it('should enable create button when user has create permissions', async () => {
      mockCanPerformAction.mockImplementation(
        (resource: string, action: string) => {
          if (resource === 'channels' && action === 'create') return true;
          return true;
        }
      );

      renderWithProviders(() => <ChannelsPage />);

      await waitFor(() => {
        const buttons = screen.getAllByRole('button');
        const addButton = buttons.find((btn) =>
          btn.textContent?.includes('Add Channel')
        );
        expect(addButton).toBeDefined();
        if (addButton) {
          expect(addButton).not.toBeDisabled();
        }
      });
    });

    it('should disable create button when user lacks create permissions', async () => {
      mockCanPerformAction.mockImplementation(
        (resource: string, action: string) => {
          if (resource === 'channels' && action === 'create') return false;
          return true;
        }
      );

      renderWithProviders(() => <ChannelsPage />);

      await waitFor(() => {
        const buttons = screen.getAllByRole('button');
        const addButton = buttons.find((btn) =>
          btn.textContent?.includes('Add Channel')
        );
        expect(addButton).toBeDefined();
        if (addButton) {
          expect(addButton).toBeDisabled();
        }
      });
    });
  });
});
