import { Machine, Timers, TimerEntry } from '../interfaces/machine';

function scheduleKey(timers: Timers) {
  const events: Record<string, boolean> = {};
  for (const kind of ['on', 'off'] as const) {
    for (const { hours, minutes, weekDays } of timers[kind]) {
      const days = weekDays.includes('ALL')
        ? ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']
        : weekDays;
      for (const day of days)
        events[`${kind}:${day}:${hours}:${minutes}`] = true;
    }
  }
  return Object.keys(events).sort().join(',');
}

/**
 * Manages device on/off timers.
 *
 * If the hardware `Machine` integration exposes `getTimers` / `setTimers`,
 * those are used directly. Otherwise a software fallback stores timers in
 * the device settings and performs periodic checks to turn the player on/off.
 *
 * The manager emits actions via callbacks rather than directly controlling the
 * player, keeping it decoupled from the Device class.
 */
export class TimerManager {
  private timerCheckInterval?: ReturnType<typeof setInterval>;
  private appliedMode?: 'software' | 'hardware';
  private appliedSchedule?: string;
  private lastKnownTimerOff?: boolean;
  private pendingPlaybackTransition = false;
  private pendingSchedule = Promise.resolve(false);
  private timerOperations = Promise.resolve<void>(undefined);

  get scheduleRevision() {
    return this.pendingSchedule;
  }

  // SCAP clears and rebuilds its timer lists one entry at a time. Serialize
  // REST and channel writes and compare completed requests, not partial reads.
  applySchedule(
    timers: Timers,
    startupRevision?: Promise<boolean>
  ): Promise<boolean> {
    if (startupRevision && startupRevision !== this.pendingSchedule) {
      // A newer channel update arrived while the startup request was in flight.
      return this.pendingSchedule;
    }
    const apply = async () => {
      const key = scheduleKey(timers);
      if (key === this.appliedSchedule) {
        if (startupRevision) {
          this.pendingPlaybackTransition = false;
          return false;
        }
        return this.pendingPlaybackTransition;
      }
      const wasOff = await this.readTimerOffState();
      this.appliedSchedule = undefined;
      await this.setTimers(timers);
      // A software fallback is provisional: retry native timers on rejoin.
      if (!this.integration.setTimers || this.mode === 'hardware') {
        this.appliedSchedule = key;
      }
      const isOff = this.lastKnownTimerOff;
      const needsTransition =
        isOff !== undefined &&
        (wasOff === undefined ? isOff : wasOff !== isOff);
      if (startupRevision) {
        // Startup applies the resulting state before playback begins.
        this.pendingPlaybackTransition = false;
        return needsTransition;
      }
      if (needsTransition) {
        this.pendingPlaybackTransition = true;
      }
      return this.pendingPlaybackTransition;
    };
    const operation = this.serialize(apply);
    this.pendingSchedule = operation;
    return operation;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const operation = this.timerOperations.then(task, task);
    this.timerOperations = operation.then(
      () => undefined,
      () => undefined
    );
    return operation;
  }

  acknowledgePlaybackTransition(): void {
    this.pendingPlaybackTransition = false;
  }

  get mode() {
    return (
      this.appliedMode ?? (this.integration.setTimers ? undefined : 'software')
    );
  }

  constructor(
    private integration: Machine,
    private callbacks: {
      onTurnOff: () => Promise<void> | void;
      onTurnOn: () => Promise<void> | void;
    }
  ) {}

  // ── Public API ──────────────────────────────────────────────

  /** Restore the last applied mode without suppressing a fresh hardware retry. */
  async restoreMode(): Promise<void> {
    if (this.mode === undefined) await this.readStoredTimers();
  }

  /**
   * Get timers. If the hardware supports getTimers, use that.
   * Otherwise, use the fallback implementation that stores timers in settings.
   */
  async getTimers(): Promise<Timers> {
    const stored =
      this.mode === undefined ? await this.readStoredTimers() : undefined;
    if (this.integration.getTimers && this.appliedMode !== 'software') {
      try {
        return await this.integration.getTimers();
      } catch (error) {
        console.warn('Hardware getTimers failed, using fallback:', error);
      }
    }

    return stored ?? this.readStoredTimers();
  }

  private async readStoredTimers(): Promise<Timers> {
    const timersJson = await this.integration.getSetting('TIMERS');
    const stored = this.parseStoredTimers(timersJson);
    // A hardware write may have completed while the setting was loading.
    if (
      this.mode === undefined &&
      (stored.appliedMode === 'software' || stored.appliedMode === 'hardware')
    ) {
      this.appliedMode = stored.appliedMode;
    }
    return stored.timers;
  }

  private parseStoredTimers(value: string | null): {
    timers: Timers;
    appliedMode?: 'software' | 'hardware';
  } {
    if (!value) return { timers: { on: [], off: [] } };
    try {
      const parsed = JSON.parse(value);
      return {
        timers: {
          on: Array.isArray(parsed?.on) ? parsed.on : [],
          off: Array.isArray(parsed?.off) ? parsed.off : [],
        },
        appliedMode:
          parsed?.appliedMode === 'software' ||
          parsed?.appliedMode === 'hardware'
            ? parsed.appliedMode
            : undefined,
      };
    } catch {
      return { timers: { on: [], off: [] } };
    }
  }

  /**
   * Set timers. If the hardware supports setTimers, use that.
   * Otherwise, use the fallback implementation that stores timers in settings
   * and implements software-based on/off control.
   *
   * After persisting, the TIMER_OFF state is computed by looking at which
   * timer event (on or off) occurred most recently. If neither on nor off
   * timers exist the device is considered on.
   */
  async setTimers(timers: Timers): Promise<void> {
    let hardware = false;
    let previousSoftwareMode = false;
    let previousTimers: Timers = { on: [], off: [] };
    if (this.integration.setTimers) {
      const previous = this.parseStoredTimers(
        await this.integration.getSetting('TIMERS')
      );
      previousTimers = previous.timers;
      previousSoftwareMode =
        (this.appliedMode ?? previous.appliedMode) === 'software';

      // Persist a hardware-mode guard before touching native alarms. If a
      // native cleanup later fails, restart must not revive an old software
      // schedule alongside partially installed native timers.
      await this.integration.setSetting(
        'TIMERS',
        JSON.stringify({ ...previous.timers, appliedMode: 'hardware' })
      );
      this.dispose();
      this.appliedMode = 'hardware';
      try {
        await this.integration.setTimers(timers);
        hardware = true;
      } catch (error) {
        console.warn(
          'Hardware setTimers failed, clearing native timers:',
          error
        );
        try {
          await this.clearNativeTimers();
        } catch (cleanupError) {
          await this.wakeFromTimerStandby();
          throw cleanupError;
        }
      }
    }

    const mode = hardware ? 'hardware' : 'software';
    const stored = this.integration.setTimers
      ? { ...timers, appliedMode: mode }
      : timers;
    try {
      await this.integration.setSetting('TIMERS', JSON.stringify(stored));
    } catch (persistenceError) {
      if (!this.integration.setTimers) throw persistenceError;

      if (hardware) {
        try {
          await this.clearNativeTimers();
        } catch (cleanupError) {
          await this.wakeFromTimerStandby();
          throw cleanupError;
        }

        try {
          await this.integration.setSetting(
            'TIMERS',
            JSON.stringify({ ...timers, appliedMode: 'software' })
          );
        } catch (fallbackPersistenceError) {
          await this.restorePreviousTimerMode(
            previousSoftwareMode,
            previousTimers
          );
          throw fallbackPersistenceError;
        }

        hardware = false;
      } else {
        await this.restorePreviousTimerMode(
          previousSoftwareMode,
          previousTimers
        );
        throw persistenceError;
      }
    }

    this.appliedMode = hardware ? 'hardware' : 'software';
    try {
      await this.computeTimerOffState(timers);
    } finally {
      if (!hardware) this.scheduleTimerChecks();
    }
  }

  private async restorePreviousTimerMode(
    previousSoftwareMode: boolean,
    previousTimers: Timers
  ) {
    if (previousSoftwareMode) {
      try {
        await this.integration.setSetting(
          'TIMERS',
          JSON.stringify({ ...previousTimers, appliedMode: 'software' })
        );
      } catch {
        this.appliedMode = 'hardware';
        await this.wakeFromTimerStandby();
        return;
      }

      this.appliedMode = 'software';
      this.scheduleTimerChecks();
      return;
    }

    this.appliedMode = 'hardware';
    await this.wakeFromTimerStandby();
  }

  private async wakeFromTimerStandby(): Promise<void> {
    try {
      if (await this.isTimerOff()) {
        await this.writeTimerOffState(false);
        await this.callbacks.onTurnOn();
      }
    } catch {
      // Preserve the original timer persistence/cleanup failure.
    }
  }

  private async clearNativeTimers(): Promise<void> {
    // Read the device directly: getTimers() here could return cached software timers.
    await this.integration.setTimers!({ on: [], off: [] });
    const remaining = await this.integration.getTimers?.();
    if (
      !Array.isArray(remaining?.on) ||
      !Array.isArray(remaining?.off) ||
      remaining.on.length ||
      remaining.off.length
    ) {
      throw new Error('Could not verify hardware timer cleanup');
    }
  }
  /**
   * Determine the correct TIMER_OFF state based on the most recent timer
   * event that would have fired before now.
   *
   * - If neither on nor off timers exist → device is on (TIMER_OFF = false).
   * - If the most recent event is an off-timer → TIMER_OFF = true.
   * - If the most recent event is an on-timer → TIMER_OFF = false.
   */
  async computeTimerOffState(
    timers: Timers,
    now: Date = new Date()
  ): Promise<void> {
    const event = this.latestEvent(timers, now);
    await this.writeTimerOffState(event.off);
  }

  private async writeTimerOffState(off: boolean): Promise<void> {
    await this.integration.setSetting('TIMER_OFF', String(off));
    this.lastKnownTimerOff = off;
  }

  private latestEvent(timers: Timers, now: Date) {
    // findPreviousTimer is exclusive; include the exact boundary here.
    const before = new Date(now.getTime() + 1);
    const on = this.findPreviousTimer(timers.on, before);
    const off = this.findPreviousTimer(timers.off, before);
    return off && (!on || off >= on)
      ? { off: true, at: off }
      : { off: false, at: on };
  }

  /**
   * Start monitoring timers without starting the full player.
   * Used when the device is in timer-off state to detect ON timers.
   */
  startTimerMonitoring() {
    if (this.mode !== 'hardware') this.scheduleTimerChecks();
  }

  // Native ON alarms can boot the display without updating the app's standby
  // flag. Reconcile once from the saved schedule, not SCAP alarm readback.
  isTimerOffAtStartup(): Promise<boolean> {
    return this.serialize(async () => {
      const off = await this.isTimerOff();
      if (!off || this.mode === 'software') return off;
      const timers = await this.readStoredTimers();
      if (this.mode !== 'hardware') return off;
      const event = this.latestEvent(timers, new Date());
      if (!event.at || event.off) return off;
      await this.writeTimerOffState(false);
      return false;
    });
  }

  /**
   * Check if player is currently off due to timer
   */
  async isTimerOff(): Promise<boolean> {
    return (await this.readTimerOffState()) ?? false;
  }

  private async readTimerOffState(): Promise<boolean | undefined> {
    const timerOff = await this.integration.getSetting('TIMER_OFF');
    if (timerOff === 'true') this.lastKnownTimerOff = true;
    else if (timerOff === 'false') this.lastKnownTimerOff = false;
    return this.lastKnownTimerOff;
  }

  /**
   * Get next scheduled on time
   */
  async getNextOnTime(): Promise<Date | null> {
    const timers = await this.getTimers();
    if (timers.on.length === 0) return null;
    return this.findNextTimer(timers.on, new Date());
  }

  /**
   * Get next scheduled off time based on configured off-timers
   */
  async getNextOffTime(): Promise<Date | null> {
    const timers = await this.getTimers();
    if (timers.off.length === 0) return null;
    return this.findNextTimer(timers.off, new Date());
  }

  /**
   * Stop the timer check interval. Should be called when the device is shutting down.
   */
  dispose() {
    if (this.timerCheckInterval) {
      clearInterval(this.timerCheckInterval);
      this.timerCheckInterval = undefined;
    }
  }

  // ── Internal helpers (exposed for testing via static) ───────

  /**
   * Schedule periodic checks for software timer implementation
   */
  scheduleTimerChecks() {
    // Check timers every minute
    if (this.timerCheckInterval) {
      clearInterval(this.timerCheckInterval);
    }

    this.timerCheckInterval = setInterval(() => {
      this.checkTimers();
    }, 60000); // Check every minute

    // Also check immediately
    this.checkTimers();
  }

  /**
   * Check if any timer should trigger now (software fallback implementation)
   */
  async checkTimers(now: Date = new Date()) {
    const revision = this.pendingSchedule;
    const check = async () => {
      if (revision !== this.pendingSchedule || this.mode === 'hardware') return;

      const timers = await this.readStoredTimers();
      if (this.mode !== 'software') return;
      const event = this.latestEvent(timers, now);
      if (!event.at) return;

      // Sleep or browser throttling can skip entire windows. Reconcile the
      // current window, but keep standalone on/off alarms minute-specific.
      const standalone = !timers.on.length || !timers.off.length;
      if (standalone && now.getTime() - event.at.getTime() >= 60_000) return;
      const current = await this.isTimerOff();
      if (revision !== this.pendingSchedule) return;
      if ((!standalone || !event.off) && event.off === current) return;

      await this.writeTimerOffState(event.off);
      if (revision !== this.pendingSchedule) {
        await this.writeTimerOffState(current);
        return;
      }
      if (event.off) await this.callbacks.onTurnOff();
      else await this.callbacks.onTurnOn();
    };
    await this.serialize(check);
  }

  /**
   * Find the most recent timer occurrence before the given time.
   * Returns null if no previous occurrence exists within the past 7 days.
   */
  findPreviousTimer(timers: TimerEntry[], before: Date): Date | null {
    if (timers.length === 0) return null;

    const dayMap: Record<string, number> = {
      SUN: 0,
      MON: 1,
      TUE: 2,
      WED: 3,
      THU: 4,
      FRI: 5,
      SAT: 6,
    };

    let closestTime: Date | null = null;
    let minDiff = Infinity;

    for (const timer of timers) {
      const days = timer.weekDays.includes('ALL')
        ? [0, 1, 2, 3, 4, 5, 6]
        : timer.weekDays.map((d) => dayMap[d]);

      for (const day of days) {
        // Resolve DST gaps and repeated hours on the occurrence's own date.
        const daysBack = (before.getDay() - day + 7) % 7;
        const occurrence = (offset: number) => {
          const date = new Date(before);
          date.setDate(before.getDate() - offset);
          date.setHours(timer.hours, timer.minutes, 0, 0);
          return date;
        };
        let timerDate = occurrence(daysBack);
        if (timerDate >= before) timerDate = occurrence(daysBack + 7);

        const diff = before.getTime() - timerDate.getTime();
        if (diff > 0 && diff < minDiff) {
          minDiff = diff;
          closestTime = timerDate;
        }
      }
    }

    return closestTime;
  }

  /**
   * Find the next timer occurrence after the given time
   */
  findNextTimer(timers: TimerEntry[], after: Date): Date | null {
    if (timers.length === 0) return null;

    const dayMap: Record<string, number> = {
      SUN: 0,
      MON: 1,
      TUE: 2,
      WED: 3,
      THU: 4,
      FRI: 5,
      SAT: 6,
    };

    let closestTime: Date | null = null;
    let minDiff = Infinity;

    for (const timer of timers) {
      const days = timer.weekDays.includes('ALL')
        ? [0, 1, 2, 3, 4, 5, 6]
        : timer.weekDays.map((d) => dayMap[d]);

      for (const day of days) {
        const timerDate = new Date(after);
        timerDate.setHours(timer.hours, timer.minutes, 0, 0);

        // Adjust to correct day of week
        const currentDay = after.getDay();
        let daysToAdd = day - currentDay;
        if (daysToAdd < 0 || (daysToAdd === 0 && timerDate <= after)) {
          daysToAdd += 7;
        }
        timerDate.setDate(timerDate.getDate() + daysToAdd);

        const diff = timerDate.getTime() - after.getTime();
        if (diff > 0 && diff < minDiff) {
          minDiff = diff;
          closestTime = timerDate;
        }
      }
    }

    return closestTime;
  }
}
