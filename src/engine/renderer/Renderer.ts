/**
 * Renderer backend interface.
 *
 * This is the contract every renderer backend must satisfy. It's deliberately
 * small: a backend owns a drawing surface, can resize, and can render a
 * renderable "world" snapshot. Engine code (ECS, scene, loop) depends only on
 * this interface — never on a specific backend.
 *
 * Backends: see ../backends/three/ThreeRenderer.ts (WebGL2 today, WebGPU later).
 */
export interface Renderer {
  readonly domElement: HTMLCanvasElement;

  /** Called when the host container resizes. */
  resize(width: number, height: number): void;

  /**
   * Render one frame of a world. The world is a plain snapshot of scene data
   * (or the scene graph itself). The renderer decides how to draw it.
   */
  render(world: unknown, trackGpuCompletion?: boolean): void;

  /** Optional backpressure for unpaced rendering; never wait synchronously. */
  canSubmitFrame?(): boolean;

  /** Release GPU resources. */
  dispose(): void;
}