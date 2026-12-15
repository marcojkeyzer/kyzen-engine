import { Clock } from './Clock';

type TaskScheduler = {
  postTask(callback: () => void, options: { priority: 'background'; signal: AbortSignal }): Promise<void>;
};

/** Frame-driven, renderer-agnostic loop with optional display pacing. */
export class GameLoop {
  readonly clock = new Clock();

  private raf: ((cb: FrameRequestCallback) => number) | null = null;
  private frameId: number | null = null;
  private channel: MessageChannel | null = null;
  private taskAbort: AbortController | null = null;
  private taskPending = false;
  private retryId: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly update: (delta: number, elapsed: number) => void,
    private readonly isUncapped: () => boolean = () => false,
    private readonly canSubmitFrame: () => boolean = () => true,
  ) {}

  /** Start the loop. A renderer may supply its own display-paced callback. */
  start(raf: (cb: FrameRequestCallback) => number = requestAnimationFrame.bind(globalThis)): void {
    if (this.raf !== null) return;
    this.raf = raf;
    this.clock.start();
    document.addEventListener('visibilitychange', this.visibilityChanged);
    this.schedule();
  }

  private schedule(): void {
    if (!this.raf || document.hidden || this.frameId !== null || this.taskPending || this.retryId !== null) return;
    if (this.isUncapped()) {
      // Queue one task at a time so input can run between frames. Unlike an
      // animation callback, this does not wait for the next display refresh.
      this.taskPending = true;
      const scheduler = (globalThis as { scheduler?: TaskScheduler }).scheduler;
      if (scheduler?.postTask) {
        // Let browser input, paint, and loading tasks take precedence.
        const { signal } = (this.taskAbort ??= new AbortController());
        void scheduler.postTask(this.runTask, { priority: 'background', signal }).catch((error: unknown) => {
          if (!signal.aborted) throw error;
        });
      } else {
        if (!this.channel) {
          this.channel = new MessageChannel();
          this.channel.port1.onmessage = this.runTask;
        }
        this.channel.port2.postMessage(null);
      }
    } else {
      this.frameId = this.raf((now) => {
        this.frameId = null;
        // The fixed-step input/kinematic timer continues while a GPU fence is
        // pending. Skip submission rather than adding latency to the queue.
        if (!this.canSubmitFrame()) { this.schedule(); return; }
        this.frame(now);
      });
    }
  }

  private readonly runTask = (): void => {
    this.taskPending = false;
    if (!this.raf || document.hidden) return;
    if (!this.isUncapped()) {
      this.schedule();
      return;
    }
    if (!this.canSubmitFrame()) {
      // Back off only when the renderer is busy, instead of queueing more
      // GPU work or spinning on its fence. There is no target frame rate.
      this.retryId = setTimeout(() => {
        this.retryId = null;
        this.schedule();
      }, 1);
      return;
    }
    this.frame(performance.now());
  };

  private frame(now: number): void {
    if (!this.raf || document.hidden) return;
    this.clock.tick(now);
    this.update(this.clock.delta, this.clock.elapsed);
    this.schedule();
  }

  private readonly visibilityChanged = (): void => {
    if (document.hidden) {
      if (this.frameId !== null) cancelAnimationFrame(this.frameId);
      if (this.retryId !== null) clearTimeout(this.retryId);
      this.frameId = null;
      this.retryId = null;
    } else {
      this.clock.resync();
      this.schedule();
    }
  };

  stop(): void {
    if (this.frameId !== null) cancelAnimationFrame(this.frameId);
    if (this.retryId !== null) clearTimeout(this.retryId);
    this.retryId = null;
    document.removeEventListener('visibilitychange', this.visibilityChanged);
    this.taskAbort?.abort();
    this.taskAbort = null;
    this.channel?.port1.close();
    this.channel?.port2.close();
    this.channel = null;
    this.taskPending = false;
    this.frameId = null;
    this.raf = null;
  }
}
