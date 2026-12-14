import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportAccessService } from './support-access.service';
import { authFetch } from '../components/auth';

vi.mock('../components/auth', () => ({ authFetch: vi.fn() }));
vi.mock('../env', () => ({ baseUrl: 'http://api' }));

const reply = (status: number, body: unknown) =>
  ({
    ok: status < 300,
    status,
    statusText: 'Status',
    json: () => Promise.resolve(body),
  }) as Response;

const url = 'http://api/dashboard/organizations/org-1/support-access';

describe('SupportAccessService', () => {
  beforeEach(() => {
    vi.mocked(authFetch).mockReset();
  });

  it('gets the support access overview', async () => {
    const overview = { active: [], history: [], limits: {}, permissions: {} };
    vi.mocked(authFetch).mockResolvedValue(reply(200, overview));

    expect(await SupportAccessService.get('org-1')).toEqual(overview);
    expect(authFetch).toHaveBeenCalledWith(url);
  });

  it.each([
    ['extend', 7, { days: 7 }],
    ['convert', 'admin', { convert: 'admin' }],
  ] as const)('%s sends a PATCH', async (method, value, body) => {
    vi.mocked(authFetch).mockResolvedValue(reply(200, { data: { id: 'g' } }));

    const grant = await (SupportAccessService[method] as any)(
      'org-1',
      'g',
      value
    );

    expect(grant).toEqual({ id: 'g' });
    expect(authFetch).toHaveBeenCalledWith(`${url}/grants/g`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  });

  it('ends a grant', async () => {
    vi.mocked(authFetch).mockResolvedValue(reply(200, { data: { id: 'g' } }));

    expect(await SupportAccessService.end('org-1', 'g')).toEqual({ id: 'g' });
    expect(authFetch).toHaveBeenCalledWith(`${url}/grants/g`, {
      method: 'DELETE',
    });
  });

  it('throws the error code', async () => {
    vi.mocked(authFetch).mockResolvedValue(
      reply(409, { error: 'limit_reached' })
    );

    await expect(SupportAccessService.extend('org-1', 'g', 7)).rejects.toThrow(
      'limit_reached'
    );
  });
});
