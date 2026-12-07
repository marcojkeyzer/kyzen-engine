import { GameLoop } from './core/GameLoop';
import type { Renderer } from './renderer/Renderer';

/**
 * Engine facade. Owns the loop and a renderer backend.
 *
 * System hooks (ECS, physics, input, fixed timestep) slot in here as they are
 * added. For now the loop hands a renderable "world" to the backend each frame.
 */
export class Engine {
  readonly loop: GameLoop;

  constructor(
    readonly renderer: Renderer,
    private readonly world: unknown = {},
    private readonly onFrame?: (delta: number, elapsed: number) => void,
    isUncapped?: () => boolean,
  ) {
    this.loop = new GameLoop((delta, elapsed) => {
      // Future: run ECS/physics systems here, then update world, then render.
      this.onFrame?.(delta, elapsed);
      this.renderer.render(this.world, isUncapped?.());
    }, isUncapped, () => this.renderer.canSubmitFrame?.() ?? true);
  }

  /** Boot the loop. */
  start(): void {
    this.loop.start();
  }

  stop(): void {
    this.loop.stop();
  }
}