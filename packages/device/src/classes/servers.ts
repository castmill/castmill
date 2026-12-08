/** A Castmill server that the device can connect to. */
export interface DeviceServer {
  name: string;
  url: string;
  /** Used until another server is selected. */
  default?: boolean;
  /**
   * The dashboard of this server, opened by the registration QR code. The
   * build's default server uses `VITE_DASHBOARD_URL` (or the player's origin).
   */
  dashboardUrl?: string;
}

/** The Castmill servers offered on every player. */
export const CASTMILL_SERVERS: readonly DeviceServer[] = [
  { name: 'Production', url: 'https://castmill.net', default: true },
  { name: 'Development', url: 'https://castmill.dev' },
];

/**
 * Makes `defaultBaseUrl` the default server: a listed server is marked as the
 * default, any other address is added first as a "Default" entry. An empty or
 * invalid address leaves the list unchanged. `dashboardUrl`, if given, becomes
 * the default server's dashboard.
 */
export function withDefaultServer(
  servers: readonly DeviceServer[],
  defaultBaseUrl?: string,
  dashboardUrl?: string
): DeviceServer[] {
  const url = defaultBaseUrl ? normalizeServerUrl(defaultBaseUrl) : undefined;
  if (!url) {
    if (defaultBaseUrl) {
      console.warn(`Ignoring invalid default server: ${defaultBaseUrl}`);
    }
    return [...servers];
  }
  const listed = servers.some((server) => server.url === url);
  const defaultDashboard = dashboardUrl ? { dashboardUrl } : {};
  return [
    ...(listed
      ? []
      : [{ name: 'Default', url, default: true, ...defaultDashboard }]),
    ...servers.map((server) => ({
      name: server.name,
      url: server.url,
      ...(server.dashboardUrl ? { dashboardUrl: server.dashboardUrl } : {}),
      ...(server.url === url ? { default: true, ...defaultDashboard } : {}),
    })),
  ];
}

/**
 * Servers offered in the device menu under Settings → Server on every player
 * (except the legacy adapter, whose server is fixed by the embedding player).
 * `VITE_DEFAULT_BASE_URL`, set when building `@castmill/device`, selects or
 * adds the default server. The older `VITE_DEV_BASE_URL` and
 * `VITE_PRODUCTION_BASE_URL` remain fallbacks, so existing builds keep their
 * server. Any other server can be typed in with Custom….
 */
export const DEFAULT_SERVERS: readonly DeviceServer[] = withDefaultServer(
  CASTMILL_SERVERS,
  import.meta.env.VITE_DEFAULT_BASE_URL ||
    import.meta.env.VITE_DEV_BASE_URL ||
    import.meta.env.VITE_PRODUCTION_BASE_URL
);

export const getDefaultServer = (servers: readonly DeviceServer[]) =>
  servers.find((server) => server.default) ?? servers[0];

/**
 * Turns a typed server address into a base URL: `https://` is added when no
 * scheme is given and trailing slashes are removed. Returns undefined for
 * anything that is not an http(s) URL. A regular expression, not `URL`,
 * because old WebOS players run Chrome 38.
 */
export function normalizeServerUrl(value: string): string | undefined {
  let url = value.trim();
  if (!url) return undefined;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = `https://${url}`;
  url = url.replace(/\/+$/, '');
  const match = /^(https?):\/\/([^\s/?#@]+)(\/[^\s?#]*)?$/i.exec(url);
  if (!match) return undefined;
  const [, scheme, host, path = ''] = match;
  // host, optionally with :port; IPv6 literals in brackets
  const hostMatch =
    /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)(:(\d{1,5}))?$/i.exec(
      host
    );
  if (!hostMatch || (hostMatch[6] && Number(hostMatch[6]) > 65535)) {
    return undefined;
  }
  const hostname = hostMatch[1];
  if (hostname[0] === '[') {
    if (!isIpv6(hostname.slice(1, -1))) return undefined;
  } else if (/(^|\.)(\d+|0x[0-9a-f]*)$/i.test(hostname) && !isIpv4(hostname)) {
    // Browsers read a host ending in a number as an IPv4 address.
    return undefined;
  }
  return `${scheme.toLowerCase()}://${host.toLowerCase()}${path}`;
}

/**
 * The page origin when a phone could open it as a dashboard: an http(s)
 * origin that is not the device itself. Players served from `localhost`
 * (Android), `file:` (webOS) or app schemes have no dashboard there.
 */
export function remoteOrigin(origin: string): string | undefined {
  const match = /^https?:\/\/([^/:]+|\[[^\]]+\])(:\d+)?$/i.exec(origin);
  if (!match) return undefined;
  const host = match[1].toLowerCase();
  return host === 'localhost' ||
    host === '[::1]' ||
    host.indexOf('127.') === 0 ||
    host === '0.0.0.0'
    ? undefined
    : origin;
}

/** Whether `value` is a dotted IPv4 address with four decimal octets. */
function isIpv4(value: string): boolean {
  const octets = value.split('.');
  return (
    octets.length === 4 &&
    octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  );
}

/** Whether `value` is an IPv6 address, optionally ending in an IPv4 one. */
function isIpv6(value: string): boolean {
  const halves = value.split('::');
  if (halves.length > 2) return false;
  const groups = (half: string) => (half ? half.split(':') : []);
  const head = groups(halves[0]);
  const tail = halves.length === 2 ? groups(halves[1]) : [];
  const all = head.concat(tail);
  let count = all.length;
  const last = all[all.length - 1];
  if (last !== undefined && last.indexOf('.') !== -1) {
    if (!isIpv4(last)) return false;
    all.pop();
    count++;
  }
  if (all.some((group) => !/^[0-9a-f]{1,4}$/i.test(group))) return false;
  return halves.length === 2 ? count < 8 : count === 8;
}
