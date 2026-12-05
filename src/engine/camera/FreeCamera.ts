import * as THREE from 'three';

export interface CameraView {
  position: readonly [number, number, number];
  target: readonly [number, number, number];
  speed?: number;
}

export interface CameraPose {
  pos: readonly [number, number, number];
  yaw: number;
  pitch: number;
  speed: number;
}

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
  private static readonly STORAGE_KEY = 'kyzen.engine.camera.v1';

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
    this.load();
    this.applyOrientation();
    this.bind();
  }

  /** Persist position/orientation/speed so a reload resumes the session. */
  private save(): void {
    try {
      localStorage.setItem(FreeCamera.STORAGE_KEY, JSON.stringify(this.getPose()));
    } catch {
      /* storage may be unavailable */
    }
  }

  private load(): void {
    try {
      const raw = localStorage.getItem(FreeCamera.STORAGE_KEY);
      if (!raw) return;
      const c = JSON.parse(raw) as { pos: [number, number, number]; yaw: number; pitch: number; speed: number };
      if (Array.isArray(c.pos) && c.pos.length === 3) {
        this.camera.position.fromArray(c.pos);
        this.yaw = c.yaw ?? this.startYaw;
        this.pitch = c.pitch ?? this.startPitch;
        this.speed = c.speed ?? this.startSpeed;
      }
    } catch {
      /* ignore corrupt/unavailable storage */
    }
  }

  /** Read the current fly speed (so the UI can display it). */
  getSpeed(): number {
    return this.speed;
  }

  getPose(): CameraPose {
    const { x, y, z } = this.camera.position;
    return { pos: [x, y, z], yaw: this.yaw, pitch: this.pitch, speed: this.speed };
  }

  /** Restore both the rendered pose and the fly controller's input state. */
  setPose({ pos, yaw, pitch, speed }: CameraPose): void {
    this.keys.clear();
    this.camera.position.set(...pos);
    this.yaw = yaw;
    this.pitch = pitch;
    this.speed = Math.min(FreeCamera.maxSpeed, Math.max(FreeCamera.minSpeed, speed));
    this.applyOrientation();
    this.save();
  }

  /** Jump to a preset and synchronize drag-to-look and reload persistence. */
  setView({ position, target, speed = this.speed }: CameraView): void {
    this.keys.clear();
    this.camera.position.set(...position);
    this.camera.lookAt(...target);
    this.yaw = this.camera.rotation.y;
    this.pitch = this.camera.rotation.x;
    this.speed = Math.min(FreeCamera.maxSpeed, Math.max(FreeCamera.minSpeed, speed));
    this.applyOrientation();
    this.save();
  }

  /** Reset camera to its starting pose and clear the saved pose. */
  reset(): void {
    this.pitch = this.startPitch;
    this.yaw = this.startYaw;
    this.speed = this.startSpeed;
    this.camera.position.copy(this.startPos);
    this.applyOrientation();
    try {
      localStorage.removeItem(FreeCamera.STORAGE_KEY);
    } catch {
      /* ignore */
    }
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
      this.save();
    }
  }

  private applyOrientation(): void {
    this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
  }

  private bind(): void {
    this.dom.style.cursor = this.dragging ? 'grabbing' : 'grab';

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 && e.button !== 2) return;
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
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
      this.save();
    };
    const onUp = (e: MouseEvent) => {
      this.dragging = false;
      this.dom.style.cursor = 'grab';
      if (e.button === 2) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      // Don't hijack keyboard activation of presets or slider adjustment.
      if (e.target instanceof HTMLElement && (
        (e.code === 'Space' && e.target.closest('button')) ||
        (e.code.startsWith('Arrow') && e.target.matches('input, select'))
      )) return;
      // Don't treat Ctrl/Meta+letter combos (browser shortcuts) as movement.
      if ((e.ctrlKey || e.metaKey) && e.code.startsWith('Key')) return;
      this.keys.add(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      this.keys.delete(e.code);
      this.save();
    };
    const onBlur = () => this.keys.clear();
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      this.speed = Math.min(FreeCamera.maxSpeed, Math.max(FreeCamera.minSpeed, this.speed * factor));
      this.save();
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