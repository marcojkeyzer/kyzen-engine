/**
 * Game clock.
 *
 * Decoupled from requestAnimationFrame so the engine can later support
 * fixed timesteps and interpolation without reworking the loop. We just
 * supply seconds elapsed each tick.
 */
export class Clock {
  private last = 0;

  /** Seconds since the clock started (monotonic). */
  elapsed = 0;

  /** Delta of the most recent tick, in seconds. */
  delta = 0;

  /** Begin or restart the clock. */
  start(): void {
    this.elapsed = 0;
    this.resync();
  }

  /** Resume ticking without treating time spent paused as a frame delta. */
  resync(): void {
    this.last = performance.now();
    this.delta = 0;
  }

  /**
   * Advance the clock. Call once per frame with the current high-res time.
   * Returns the frame delta in seconds.
   */
  tick(now: number): number {
    if (this.last === 0) {
      this.start();
      return 0;
    }
    this.delta = Math.max(0, (now - this.last) / 1000);
    this.last = now;
    this.elapsed += this.delta;
    return this.delta;
  }
}