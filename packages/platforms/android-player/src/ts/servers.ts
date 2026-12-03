import type { DeviceServer } from '@castmill/device';

/** Servers offered in the device menu under Settings → Server. */
export function getServers(
  localUrl: string = import.meta.env.VITE_LOCAL_BASE_URL ||
    'http://192.168.68.57:4000'
): DeviceServer[] {
  return [
    { name: 'Production', url: 'https://castmill.net', default: true },
    { name: 'Development', url: 'https://castmill.dev' },
    { name: 'Local', url: localUrl },
  ];
}
