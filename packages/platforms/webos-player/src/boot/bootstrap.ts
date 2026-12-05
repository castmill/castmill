import { waitForScap } from './scap-ready';
import { scheduleStartupRetry } from './startup-retry';
import { setStartupStep, showStartupFailure } from './startup-screen';

type AppModule = { start(root: HTMLElement): void };

export function showBootError(error: unknown): void {
  showStartupFailure(document.getElementById('webos-boot'), error);
}

/**
 * Starts the app only after SCAP is ready, because native SCAP wrappers
 * construct SCAP objects on import. Failures are shown and retried by reload.
 */
export async function bootstrap(
  loadApp: () => Promise<AppModule>
): Promise<void> {
  try {
    const root = document.getElementById('root');
    if (!(root instanceof HTMLElement)) {
      throw new Error('Root element not found.');
    }
    const boot = document.getElementById('webos-boot');
    setStartupStep(boot, 'Loading system libraries');
    await waitForScap();
    setStartupStep(boot, 'Loading player');
    (await loadApp()).start(root);
  } catch (error) {
    console.error('WebOS player boot failed', error);
    showBootError(error);
    scheduleStartupRetry();
  }
}
