import * as THREE from 'three';

/**
 * Free-fly camera: drag to look, WASD/arrows to move, Space/Control for vertical,
 * Shift to sprint. `reset()` returns it to its starting pose (wired to a UI button).
 * Drives an externally-owned camera (the renderer's), so resize/shader logic stays
 * in one place.
 */
export class FreeCamera {
  private readonly keys = new Set<string>();
  private readonly startPos: THREE.Vector3;
  private readonly startPitch: number;
  private readonly startYaw: number;
  private readonly startSpeed: number;

  private yaw = 0;
  private pitch = -0.46;
  private lastX = 0;
  private lastY = 0;
  private dragging = false;
  private speed = 16;
  private static readonly minSpeed = 1;
  private static readonly maxSpeed = 500;

  constructor(
    readonly camera: THREE.PerspectiveCamera,
    private readonly dom: HTMLElement,
  ) {
    camera.rotation.order = 'YXZ';
    this.startPos = camera.position.clone();
    this.startPitch = this.pitch;
    this.startYaw = this.yaw;
    this.startSpeed = this.speed;
    this.applyOrientation();
    this.bind();
  }

  /** Read the current fly speed (so the UI can display it). */
  getSpeed(): number {
    return this.speed;
  }

  /** Reset camera to its starting pose. */
  reset(): void {
    this.pitch = this.startPitch;
    this.yaw = this.startYaw;
    this.speed = this.startSpeed;
    this.camera.position.copy(this.startPos);
    this.applyOrientation();
  }

  /** Advance movement by frame delta (seconds). */
  update(delta: number): void {
    // Fly along the actual view direction (including pitch), not just the ground plane.
    const fwd = new THREE.Vector3();
    this.camera.getWorldDirection(fwd); // normalized 3D view direction
    const right = new THREE.Vector3().crossVectors(fwd, this.camera.up).normalize();

    const forward = (this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0) -
                    (this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0);
    const strafe = (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0) -
                   (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    const vertical = (this.keys.has('Space') ? 1 : 0) -
                     (this.keys.has('ControlLeft') || this.keys.has('ControlRight') ? 1 : 0);

    const move = new THREE.Vector3();
    move.addScaledVector(fwd, forward);
    move.addScaledVector(right, strafe);
    move.y += vertical;

    if (move.lengthSq() > 0) {
      move.normalize();
      const sprint = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
      const speed = this.speed * (sprint ? 3 : 1);
      this.camera.position.addScaledVector(move, speed * delta);
    }
  }

  private applyOrientation(): void {
    this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
  }

  private bind(): void {
    this.dom.style.cursor = this.dragging ? 'grabbing' : 'grab';

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 && e.button !== 2) return;
      this.dragging = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dom.style.cursor = 'grabbing';
      e.preventDefault();
    };
    const onMove = (e: MouseEvent) => {
      if (!this.dragging) return;
      const dx = e.clientX - this.lastX;
      const dy = e.clientY - this.lastY;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.yaw -= dx * 0.003;
      this.pitch -= dy * 0.003;
      this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch));
      this.applyOrientation();
    };
    const onUp = (e: MouseEvent) => {
      this.dragging = false;
      this.dom.style.cursor = 'grab';
      if (e.button === 2) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // Don't treat Ctrl/Meta+letter combos (browser shortcuts) as movement.
      if ((e.ctrlKey || e.metaKey) && e.code.startsWith('Key')) return;
      this.keys.add(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent) => this.keys.delete(e.code);
    const onBlur = () => this.keys.clear();
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      this.speed = Math.min(FreeCamera.maxSpeed, Math.max(FreeCamera.minSpeed, this.speed * factor));
    };

    this.dom.addEventListener('mousedown', onDown);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    this.dom.addEventListener('contextmenu', (e) => e.preventDefault());
    this.dom.addEventListener('wheel', onWheel, { passive: false });
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
  }
}