const MIN_SCALE = 0.5;
const STEP = 0.125;

/** Hysteresis keeps the render targets from resizing on intermittent spikes.
 * Drop quickly under load and give the GPU ample headroom before going back up. */
export class FrameBudget {
  scale = 1;
  private limit = 1;
  private average = 0;
  private slow = 0;
  private fast = 0;
  private settling = 0;

  reset(limit = this.limit): void {
    this.limit = this.scale = limit;
    this.average = this.slow = this.fast = this.settling = 0;
  }

  sample(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    if (this.settling > 0) { this.settling--; return; }
    this.average = this.average ? this.average * 0.72 + Math.min(100, ms) * 0.28 : Math.min(100, ms);
    this.slow = ms > 20 && this.average > 20 ? this.slow + 1 : 0;
    this.fast = ms < 13 && this.average < 11 ? this.fast + 1 : 0;
    const next = this.slow >= 4 ? Math.max(MIN_SCALE, this.scale - STEP)
      : this.fast >= 30 ? Math.min(this.limit, this.scale + STEP) : this.scale;
    if (next !== this.scale) {
      this.scale = next;
      this.average = this.slow = this.fast = 0;
      this.settling = 5;
    }
  }
}

interface TimerExtension {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

/** Bounded asynchronous timer queries, with no blocking result reads. */
export class GpuFrameTimer {
  private readonly gl: WebGL2RenderingContext;
  private readonly ext: TimerExtension | null;
  private readonly pending: WebGLQuery[] = [];
  private readonly free: WebGLQuery[] = [];
  private active: WebGLQuery | null = null;

  constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  }

  get available(): boolean { return !!this.ext; }

  poll(sample: (ms: number) => void): void {
    if (!this.ext || !this.pending.length) return;
    const gl = this.gl;
    if (gl.getParameter(this.ext.GPU_DISJOINT_EXT)) {
      for (const q of this.pending.splice(0)) gl.deleteQuery(q);
      return;
    }
    const query = this.pending[0];
    if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) return;
    this.pending.shift();
    sample(gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6);
    this.free.push(query);
  }

  begin(): void {
    if (!this.ext || this.pending.length >= 3) return;
    this.active = this.free.pop() ?? this.gl.createQuery();
    if (this.active) this.gl.beginQuery(this.ext.TIME_ELAPSED_EXT, this.active);
  }

  end(): void {
    if (!this.ext || !this.active) return;
    this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
    this.pending.push(this.active);
    this.active = null;
  }

  reset(): void {
    for (const q of this.pending.splice(0)) this.gl.deleteQuery(q);
  }

  dispose(): void {
    this.end();
    this.reset();
    for (const q of this.free.splice(0)) this.gl.deleteQuery(q);
  }
}
