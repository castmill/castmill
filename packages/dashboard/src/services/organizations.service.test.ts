import { beforeEach, describe, expect, it, vi } from 'vitest';
import { authFetch } from '../components/auth';
import { OrganizationsService } from './organizations.service';

vi.mock('../components/auth', () => ({
  authFetch: vi.fn(),
}));

describe('OrganizationsService.inviteUser', () => {
  beforeEach(() => {
    vi.mocked(authFetch).mockReset();
    vi.mocked(authFetch).mockResolvedValue(
      new Response(JSON.stringify({ data: { id: 1 } }), { status: 200 })
    );
  });

  it.each([null, 3600, 10800, 86400, 604800])(
    'sends membership duration %s separately from invitation expiry',
    async (duration) => {
      await expect(
        OrganizationsService.inviteUser(
          'org-1',
          'support@example.com',
          'member',
          duration
        )
      ).resolves.toEqual({ id: 1 });
      expect(authFetch).toHaveBeenCalledWith(
        expect.stringContaining('/organizations/org-1/invitations'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            email: 'support@example.com',
            role: 'member',
            membership_duration_seconds: duration,
          }),
        })
      );
    }
  );

  it('defaults existing callers to permanent access', async () => {
    await OrganizationsService.inviteUser(
      'org-1',
      'support@example.com',
      'member'
    );
    const options = vi.mocked(authFetch).mock.calls[0][1]!;
    expect(
      JSON.parse(options.body as string).membership_duration_seconds
    ).toBeNull();
  });
});
