import { Clock } from './Clock';

/**
 * Frame-driven engine loop.
 *
 * `update` is called once per rendered frame. Time is passed in from the
 * Clock so systems never reach for their own timing. Renderer-agnostic: this
 * loop knows nothing about WebGL/WebGPU.
 */
export class GameLoop {
  readonly clock = new Clock();

  private frameId: number | null = null;
  private raf:
    | ((cb: FrameRequestCallback) => number)
    | undefined = undefined;

  constructor(
    private readonly update: (delta: number, elapsed: number) => void,
  ) {}

  /** Start the loop. Pass the renderer's requestAnimationFrame if it has one. */
  start(raf: (cb: FrameRequestCallback) => number = requestAnimationFrame.bind(globalThis)): void {
    if (this.frameId !== null) return;
    // Bind the raf so its `this` stays correct (browser APIs require window).
    this.raf = typeof raf.bind === 'function' ? raf.bind(globalThis) : raf;
    this.clock.start();
    const frame = (now: number) => {
      this.clock.tick(now);
      this.update(this.clock.delta, this.clock.elapsed);
      this.frameId = this.raf?.(frame) ?? null;
    };
    this.frameId = this.raf(frame);
  }

  stop(): void {
    if (this.frameId !== null && this.raf) {
      cancelAnimationFrame(this.frameId);
    }
    this.frameId = null;
    this.raf = undefined;
  }
}