/**
 * The `.webos-startup` screen (styled in index.html) is shown by the boot
 * placeholder and by PlayerFrame until @castmill/device shows its own
 * progress. Its label names the current step, so a slow display does not look
 * stuck. Texts are English only, like the rest of the player UI.
 */
export function setStartupStep(
  screen: HTMLElement | null | undefined,
  label: string
): void {
  const element = screen?.querySelector('.webos-startup__label');
  if (element) element.textContent = label;
}

/** Replaces the progress with the error message. */
export function showStartupFailure(
  screen: HTMLElement | null | undefined,
  error: unknown
): void {
  if (!screen) return;
  screen.style.display = 'flex';
  screen.setAttribute('role', 'alert');
  screen.textContent = error instanceof Error ? error.message : String(error);
}
