import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AndromoteService,
  unregisteredAndromoteApi,
} from './andromote.service';

vi.mock('../components/auth', () => ({
  authFetch: vi.fn((...args: any[]) => (global.fetch as any)(...args)),
}));

vi.mock('../env', () => ({ baseUrl: 'https://api.example.com' }));

global.fetch = vi.fn();

const response = (body: unknown, status = 200) => ({
  ok: status < 300,
  status,
  statusText: 'Status',
  json: async () => body,
});

const BASE = 'https://api.example.com/dashboard/devices/d%2F1/andromote';

describe('AndromoteService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a session', async () => {
    const grant = {
      session: { id: 's1', status: 'requested' },
      token: 't',
      relay_path: '/andromote/relay/websocket',
    };
    (global.fetch as any).mockResolvedValueOnce(response(grant, 201));
    await expect(AndromoteService.createSession('d/1')).resolves.toEqual(grant);
    expect(global.fetch).toHaveBeenCalledWith(
      `${BASE}/sessions`,
      expect.objectContaining({ method: 'POST', credentials: 'include' })
    );
  });

  it('rejects with the HTTP status', async () => {
    (global.fetch as any).mockResolvedValueOnce(
      response({ error: 'session_conflict' }, 409)
    );
    await expect(AndromoteService.createSession('d/1')).rejects.toMatchObject({
      status: 409,
    });
  });

  it('refreshes a session token', async () => {
    (global.fetch as any).mockResolvedValueOnce(response({ token: 't2' }));
    await expect(AndromoteService.refreshToken('d/1', 's 1')).resolves.toEqual({
      token: 't2',
    });
    expect(global.fetch).toHaveBeenCalledWith(
      `${BASE}/sessions/s%201/token`,
      expect.objectContaining({ method: 'POST' })
    );
  });

  it('ends a session, optionally with keepalive', async () => {
    (global.fetch as any).mockResolvedValue(response(null, 204));
    await AndromoteService.endSession('d/1', 's1');
    await AndromoteService.endSession('d/1', 's1', true);
    expect(global.fetch).toHaveBeenNthCalledWith(
      1,
      `${BASE}/sessions/s1`,
      expect.objectContaining({ method: 'DELETE', keepalive: false })
    );
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      `${BASE}/sessions/s1`,
      expect.objectContaining({ keepalive: true })
    );
  });
});

describe('unregisteredAndromoteApi', () => {
  const UNREG =
    'https://api.example.com/dashboard/organizations/o%2F1/andromote/unregistered/i1/sessions';

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses the organization-scoped session endpoints', async () => {
    const api = unregisteredAndromoteApi('o/1');
    (global.fetch as any)
      .mockResolvedValueOnce(response({ token: 't' }, 201))
      .mockResolvedValueOnce(response({ token: 't2' }))
      .mockResolvedValueOnce(response(null, 204));

    await api.createSession('i1');
    await api.refreshToken('i1', 's1');
    await api.endSession('i1', 's1', true);

    const calls = (global.fetch as any).mock.calls;
    expect(calls[0][0]).toBe(UNREG);
    expect(calls[0][1]).toMatchObject({ method: 'POST' });
    expect(calls[1][0]).toBe(`${UNREG}/s1/token`);
    expect(calls[2][0]).toBe(`${UNREG}/s1`);
    expect(calls[2][1]).toMatchObject({ method: 'DELETE', keepalive: true });
  });
});
