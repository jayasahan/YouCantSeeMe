/**
 * Wrapper around the Screen Wake Lock API (`navigator.wakeLock`) to prevent laptops
 * and phones from sleeping and throttling background workers during long local exports.
 */
export class ScreenWakeLockController {
  private sentinel: WakeLockSentinel | null = null;
  private wanted = false;
  private visibilityListener: (() => void) | null = null;

  public isActive(): boolean {
    return this.sentinel !== null && !this.sentinel.released;
  }

  public async acquire(): Promise<boolean> {
    this.wanted = true;
    if (
      typeof navigator === 'undefined' ||
      !('wakeLock' in navigator) ||
      typeof navigator.wakeLock?.request !== 'function'
    ) {
      return false;
    }

    if (!this.visibilityListener && typeof document !== 'undefined') {
      this.visibilityListener = () => {
        if (this.wanted && document.visibilityState === 'visible' && !this.isActive()) {
          void this.requestSentinel();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }

    return this.requestSentinel();
  }

  private async requestSentinel(): Promise<boolean> {
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!this.wanted) {
        await sentinel.release().catch(() => {});
        return false;
      }
      this.sentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (this.sentinel === sentinel) {
          this.sentinel = null;
        }
      });
      return true;
    } catch {
      // Browser may deny wake lock if tab is backgrounded or low-battery mode is active
      return false;
    }
  }

  public async release(): Promise<void> {
    this.wanted = false;
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
    const active = this.sentinel;
    this.sentinel = null;
    if (active && !active.released) {
      try {
        await active.release();
      } catch {
        // Ignore release race
      }
    }
  }
}
