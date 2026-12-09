import { describe, expect, it, vi } from 'vitest';
import { ChannelsService } from './channels.service';
import { authFetch } from '../components/auth';

vi.mock('../components/auth', () => ({ authFetch: vi.fn() }));

describe('ChannelsService.updateChannel', () => {
  it('sends the channel update to the organization endpoint', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce({ status: 200 } as Response);
    const service = new ChannelsService('https://example.com', 'org-1');

    await service.updateChannel({ id: 3, name: 'Renamed' });

    expect(authFetch).toHaveBeenCalledWith(
      'https://example.com/dashboard/organizations/org-1/channels/3',
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ update: { id: 3, name: 'Renamed' } }),
      }
    );
  });

  it('rejects when the server rejects an update', async () => {
    vi.mocked(authFetch).mockResolvedValueOnce({
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ errors: ['Forbidden'] }),
    } as Response);
    const service = new ChannelsService('https://example.com', 'org-1');

    await expect(
      service.updateChannel({ id: 3, name: 'Renamed' })
    ).rejects.toThrow('Forbidden');
  });
});
