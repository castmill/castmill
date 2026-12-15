import styles from './recovery-blocked.module.scss';

export function RecoveryBlockedComponent() {
  return (
    <div class={styles.container}>
      <div class={styles.content} role="alert">
        <h1>Automatic recovery is blocked</h1>
        <p>
          This player has lost its stored credentials and needs to recover them.
          Recovery is only possible while the screen's owner allows it.
        </p>
        <p>
          Ask an organization admin or device manager to allow recovery for this
          screen on its Maintenance tab. Recovery is allowed for at most 24
          hours and works once.
        </p>
        <p>
          See the documentation for more information:{' '}
          <a href="https://docs.castmill.io/docs/players/troubleshooting#the-screen-shows-automatic-recovery-is-blocked">
            docs.castmill.io
          </a>
        </p>
        <p class={styles.note}>This screen will refresh automatically.</p>
      </div>
    </div>
  );
}
