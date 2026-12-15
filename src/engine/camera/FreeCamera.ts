import * as THREE from 'three';
import { MAX_FLY_SPEED } from '../settings/Settings';

const MOVE_KEYS = new Set(['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'ControlLeft', 'ControlRight']);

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
  walking?: boolean;
  thirdPerson?: boolean;
}

export interface PlayerSettings {
  walkSpeed: number;
  jumpHeight: number;
  radius: number;
  height: number;
  fov: number;
  thirdPerson: boolean;
}

/**
 * Free-fly camera: drag to look, WASD/arrows to move, Space/Control for vertical,
 * Shift to sprint. `reset()` returns it to its starting pose (wired to a UI button).
 * Drives an externally-owned camera (the renderer's), so resize/shader logic stays
 * in one place.
 */
export class FreeCamera {
  readonly playerPosition = new THREE.Vector3();
  private readonly keys = new Set<string>();
  private readonly move = new THREE.Vector3();
  private readonly forward = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly startPos: THREE.Vector3;
  private readonly startPitch: number;
  private readonly startYaw: number;
  private readonly startSpeed: number;
  private static readonly STORAGE_KEY = 'kyzen.engine.camera.v1';

  /** Last consumed input event, not the time rendering happened to sample it. */
  lastInputTime = performance.now();
  private readonly events = new AbortController();
  private kinematicTimer: ReturnType<typeof setInterval> | null = null;
  private kinematicTime = performance.now();
  private accumulator = 0;

  /** Independent fixed 240 Hz simulation, with a bounded catch-up after stalls. */
  startKinematics(): void {
    if (this.kinematicTimer !== null) return;
    this.kinematicTime = performance.now();
    this.kinematicTimer = setInterval(() => this.sampleKinematics(), 1000 / 240);
  }

  sampleKinematics(now = performance.now()): number {
    if (document.hidden) { this.accumulator = 0; this.kinematicTime = now; return this.lastInputTime; }
    this.accumulator += Math.min(.1, Math.max(0, (now - this.kinematicTime) / 1000));
    this.kinematicTime = now;
    const step = 1 / 240;
    while (this.accumulator >= step) { this.update(step); this.accumulator -= step; }
    this.applyOrientation();
    return this.lastInputTime;
  }

  dispose(): void {
    if (this.kinematicTimer !== null) clearInterval(this.kinematicTimer);
    this.kinematicTimer = null;
    this.events.abort();
    this.walkEpoch++;
  }

  private yaw = 0;
  private pitch = -0.46;
  private lastX = 0;
  private lastY = 0;
  private dragging = false;
  private navigationUntil = 0;
  private nextMotionSave = 0;
  private speed = 16;
  private walking = false;
  private grounded = false;
  private cachedGroundInitialized = false;
  private walkPending = false;
  private walkEpoch = 0;
  private probeDelay = 0;
  private movingOnGround = false;
  private settleGround = false;
  private blockedX = 0;
  private blockedZ = 0;
  private thirdPerson = false;
  private walkPace = 3.6;
  private jumpHeight = 1.2;
  private radius = 0.35;
  private height = 1.8;
  private floorHeight = 0;
  private floorTarget = 0;
  private jumpOffset = 0;
  private jumpVelocity = 0;
  private static readonly gravity = 14;
  private static readonly minSpeed = 1;
  private static readonly maxSpeed = MAX_FLY_SPEED;

  constructor(
    readonly camera: THREE.PerspectiveCamera,
    private readonly dom: HTMLElement,
    private readonly groundHeight?: (x: number, z: number, radius: number) => Promise<number | null>,
    private readonly onFlySpeedChange?: (speed: number) => void,
    private readonly onThirdPersonChange?: (enabled: boolean) => void,
    private readonly groundHeightNow?: (x: number, z: number, radius: number) => number | null,
  ) {
    camera.rotation.order = 'YXZ';
    this.startPos = camera.position.clone();
    this.playerPosition.copy(camera.position);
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
      const c = JSON.parse(raw) as CameraPose;
      if (Array.isArray(c.pos) && c.pos.length === 3) {
        this.playerPosition.fromArray(c.pos);
        this.thirdPerson = c.thirdPerson === true;
        this.yaw = c.yaw ?? this.startYaw;
        this.pitch = c.pitch ?? this.startPitch;
        this.assignFlySpeed(c.speed ?? this.startSpeed, false);
        this.setWalking(c.walking === true);
      }
    } catch {
      /* ignore corrupt/unavailable storage */
    }
  }

  /** Read the current fly speed (so the UI can display it). */
  getSpeed(): number {
    return this.walking ? this.walkSpeed() : this.speed;
  }

  private assignFlySpeed(speed: number, notify: boolean): boolean {
    if (!Number.isFinite(speed)) return false;
    const next = Math.min(FreeCamera.maxSpeed, Math.max(FreeCamera.minSpeed, Math.round(speed)));
    if (next === this.speed) return false;
    this.speed = next;
    if (notify) this.onFlySpeedChange?.(next);
    return true;
  }

  setFlySpeed(speed: number): void {
    if (this.assignFlySpeed(speed, false)) this.save();
  }

  get eyeHeight(): number { return this.height - 0.15; }
  get capsuleRadius(): number { return this.radius; }
  get capsuleHeight(): number { return this.height; }
  isWalking(): boolean { return this.walking; }
  isGrounded(): boolean { return this.walking && this.grounded && this.jumpVelocity === 0 && this.jumpOffset === 0; }
  isThirdPerson(): boolean { return this.thirdPerson; }

  configurePlayer(config: PlayerSettings): void {
    const radius = Math.min(config.radius, config.height * 0.5);
    if (radius !== this.radius || config.height !== this.height) {
      this.radius = radius;
      this.height = config.height;
      if (this.walking) this.setWalking(true);
      this.applyOrientation();
    }
    this.walkPace = config.walkSpeed;
    this.jumpHeight = config.jumpHeight;
    if (this.camera.fov !== config.fov) {
      this.camera.fov = config.fov;
      this.camera.updateProjectionMatrix();
    }
    if (this.assignThirdPerson(config.thirdPerson, false)) this.save();
  }

  toggleThirdPerson(): void {
    this.assignThirdPerson(!this.thirdPerson, true);
    this.save();
  }

  private assignThirdPerson(enabled: boolean, notify: boolean): boolean {
    if (enabled === this.thirdPerson) return false;
    this.thirdPerson = enabled;
    this.applyOrientation();
    if (notify) this.onThirdPersonChange?.(enabled);
    return true;
  }

  toggleFlyMode(): void {
    this.setWalking(!this.walking);
    this.save();
  }

  private setWalking(walking: boolean): void {
    this.walking = walking && !!this.groundHeight;
    this.grounded = false;
    this.cachedGroundInitialized = false;
    this.walkPending = false;
    this.probeDelay = 0;
    this.movingOnGround = false;
    this.settleGround = false;
    this.blockedX = this.blockedZ = 0;
    this.jumpOffset = 0;
    this.jumpVelocity = 0;
    this.walkEpoch++;
  }

  private sprinting(): boolean { return this.keys.has('ShiftLeft') || this.keys.has('ShiftRight'); }
  private walkSpeed(): number { return this.walkPace * (this.sprinting() ? 2 : 1); }

  isNavigating(): boolean {
    if (this.dragging || this.jumpOffset > 0 || this.jumpVelocity !== 0 || performance.now() < this.navigationUntil) return true;
    for (const key of this.keys) if (MOVE_KEYS.has(key)) return true;
    return false;
  }

  private saveWhileMoving(): void {
    const now = performance.now();
    this.navigationUntil = now + 150;
    if (now >= this.nextMotionSave) {
      this.nextMotionSave = now + 250;
      this.save();
    }
  }

  getPose(): CameraPose {
    const { x, y, z } = this.playerPosition;
    return { pos: [x, y, z], yaw: this.yaw, pitch: this.pitch, speed: this.speed, walking: this.walking, thirdPerson: this.thirdPerson };
  }

  /** Restore both the rendered pose and the fly controller's input state. */
  setPose({ pos, yaw, pitch, speed, walking, thirdPerson }: CameraPose): void {
    this.keys.clear();
    this.setWalking(walking === true);
    this.playerPosition.set(...pos);
    this.yaw = yaw;
    this.pitch = pitch;
    this.assignThirdPerson(thirdPerson === true, true);
    this.assignFlySpeed(speed, true);
    this.applyOrientation();
    this.save();
  }

  /** Jump to a preset and synchronize drag-to-look and reload persistence. */
  setView({ position, target, speed = this.speed }: CameraView): void {
    this.keys.clear();
    this.setWalking(false);
    this.assignThirdPerson(false, true);
    this.playerPosition.set(...position);
    this.camera.position.copy(this.playerPosition);
    this.camera.lookAt(...target);
    this.yaw = this.camera.rotation.y;
    this.pitch = this.camera.rotation.x;
    this.assignFlySpeed(speed, true);
    this.applyOrientation();
    this.save();
  }

  /** Reset camera to its starting pose and clear the saved pose. */
  reset(): void {
    this.setWalking(false);
    this.pitch = this.startPitch;
    this.yaw = this.startYaw;
    this.assignFlySpeed(this.startSpeed, true);
    this.assignThirdPerson(false, true);
    this.playerPosition.copy(this.startPos);
    this.applyOrientation();
    try {
      localStorage.removeItem(FreeCamera.STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }

  /** Advance movement by frame delta (seconds). */
  update(delta: number): void {
    const forward = (this.keys.has('KeyW') || this.keys.has('ArrowUp') ? 1 : 0) -
                    (this.keys.has('KeyS') || this.keys.has('ArrowDown') ? 1 : 0);
    const strafe = (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0) -
                   (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    const vertical = (this.keys.has('Space') ? 1 : 0) -
                     (this.keys.has('ControlLeft') || this.keys.has('ControlRight') ? 1 : 0);

    if (this.walking) {
      if (this.groundHeightNow) { this.updateWalkCached(delta, forward, strafe); return; }
      this.updateWalk(delta, forward, strafe);
      return;
    }
    if (!forward && !strafe && !vertical) return;
    // Fly along the actual view direction (including pitch), not just the ground plane.
    const fwd = this.viewDirection();
    const right = this.right.crossVectors(fwd, this.camera.up).normalize();
    const move = this.move.copy(fwd).multiplyScalar(forward).addScaledVector(right, strafe);
    move.y += vertical;

    if (move.lengthSq() > 0) {
      move.normalize();
      const speed = Math.min(FreeCamera.maxSpeed, this.speed * (this.sprinting() ? 3 : 1));
      this.playerPosition.addScaledVector(move, speed * delta);
      this.applyOrientation();
      this.saveWhileMoving();
    }
  }

  /** Collision runs synchronously against a CPU cache of terrain vertices. GPU
   * refreshes happen ahead of the capsule, never in the fixed-step critical path. */
  private updateWalkCached(dt: number, forward: number, strafe: number): void {
    const pos = this.playerPosition;
    const speed = this.walkSpeed(), length = Math.max(1, Math.hypot(forward, strafe));
    const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
    const dx = (cos * strafe - sin * forward) / length * speed * dt;
    const dz = -(cos * forward + sin * strafe) / length * speed * dt;
    this.probeDelay -= dt;
    if (this.probeDelay <= 0 && !this.walkPending) {
      this.probeDelay = .025;
      this.walkPending = true;
      const epoch = this.walkEpoch;
      void this.groundHeight?.(pos.x, pos.z, this.radius).catch(() => null).finally(() => {
        if (epoch === this.walkEpoch) this.walkPending = false;
      });
    }
    const floor = this.groundHeightNow!(pos.x, pos.z, this.radius);
    if (floor === null) return; // Never extrapolate through an uncached ledge.
    if (!this.cachedGroundInitialized) {
      this.cachedGroundInitialized = true;
      pos.y = floor + this.eyeHeight;
      this.grounded = true;
    }
    let nextFloor = this.groundHeightNow!(pos.x + dx, pos.z + dz, this.radius);
    const feet = pos.y - this.eyeHeight;
    const stepUp = this.grounded && this.jumpVelocity === 0;
    if (nextFloor !== null && nextFloor <= feet + (stepUp ? .45 : .05)) {
      pos.x += dx; pos.z += dz;
      if (stepUp && nextFloor > feet) pos.y = nextFloor + this.eyeHeight;
    } else { nextFloor = floor; }
    this.jumpVelocity -= FreeCamera.gravity * dt;
    pos.y += this.jumpVelocity * dt;
    this.floorHeight = this.floorTarget = nextFloor;
    if (pos.y - this.eyeHeight <= nextFloor) {
      pos.y = nextFloor + this.eyeHeight;
      this.jumpVelocity = 0; this.grounded = true;
    } else this.grounded = false;
    this.jumpOffset = 0;
    this.applyOrientation();
    if (dx || dz || !this.grounded) this.saveWhileMoving();
  }

  private updateWalk(delta: number, forward: number, strafe: number): void {
    const probe = this.groundHeight;
    if (!probe) return;
    const dt = Math.min(delta, 0.15);
    const moving = forward !== 0 || strafe !== 0;
    if (this.movingOnGround && !moving) this.settleGround = true;
    this.movingOnGround = moving;
    this.probeDelay -= dt;
    const pos = this.playerPosition;
    const cos = Math.cos(this.yaw), sin = Math.sin(this.yaw);
    const length = Math.max(1, Math.hypot(forward, strafe));
    const dx = (cos * strafe - sin * forward) / length;
    const dz = -(cos * forward + sin * strafe) / length;
    const speed = this.walkSpeed();

    // Input advances every rendered frame. An asynchronous probe only changes
    // the ground target, so delayed readbacks cannot make XZ move in bursts.
    if (this.grounded) {
      const y = pos.y;
      const blocked = dx * this.blockedX + dz * this.blockedZ > 0.7 && this.jumpOffset < 0.45;
      if (moving && !blocked) {
        const step = Math.min(2, speed * dt);
        pos.x += step * dx;
        pos.z += step * dz;
      }
      if (this.jumpVelocity !== 0 || this.jumpOffset > 0) {
        const g = FreeCamera.gravity;
        this.jumpOffset += this.jumpVelocity * dt - 0.5 * g * dt * dt;
        this.jumpVelocity -= g * dt;
        if (this.jumpOffset <= 0) { this.jumpOffset = 0; this.jumpVelocity = 0; }
      }
      const error = this.floorTarget - this.floorHeight;
      this.floorHeight += Math.abs(error) < 0.001 ? error : error * (1 - Math.exp(-20 * dt));
      pos.y = this.floorHeight + this.eyeHeight + this.jumpOffset;
      if ((moving && !blocked) || pos.y !== y) {
        this.applyOrientation();
        this.saveWhileMoving();
      }
    }

    if (this.walkPending || (this.grounded && (moving ? this.probeDelay > 0 : !this.settleGround))) return;
    const ahead = this.grounded && moving ? Math.min(1, speed * 0.06) : 0;
    const epoch = this.walkEpoch;
    this.settleGround = false;
    this.walkPending = true;
    this.probeDelay = 0.025;
    void probe(pos.x + ahead * dx, pos.z + ahead * dz, this.radius).catch(() => null).then((height) => {
      if (epoch !== this.walkEpoch || !this.walking) return;
      this.walkPending = false;
      if (height === null || !Number.isFinite(height)) {
        this.settleGround = true;
        return;
      }
      if (!this.grounded) {
        this.grounded = true;
        this.floorHeight = this.floorTarget = height;
        pos.y = height + this.eyeHeight;
        this.applyOrientation();
        this.saveWhileMoving();
      } else if (ahead > 0 && !this.movingOnGround) {
        // The user stopped while we were sampling ahead. Now sample at their feet.
        this.settleGround = true;
      } else if (ahead > 0 && height - this.floorHeight > this.jumpOffset + Math.max(0.45, 1.5 * ahead)) {
        this.blockedX = dx;
        this.blockedZ = dz;
      } else {
        this.blockedX = this.blockedZ = 0;
        this.floorTarget = height;
      }
    });
  }

  private viewDirection(): THREE.Vector3 {
    const horizontal = Math.cos(this.pitch);
    return this.forward.set(-Math.sin(this.yaw) * horizontal, Math.sin(this.pitch), -Math.cos(this.yaw) * horizontal);
  }

  private applyOrientation(): void {
    this.camera.position.copy(this.playerPosition);
    this.camera.rotation.set(this.pitch, this.yaw, 0, 'YXZ');
    if (this.thirdPerson) {
      this.camera.position.addScaledVector(this.viewDirection(), -Math.max(4, this.height * 2.3));
      if (this.walking && this.grounded) this.camera.position.y = Math.max(this.camera.position.y, this.floorHeight + 0.45);
      this.camera.lookAt(this.playerPosition);
    }
  }

  private bind(): void {
    this.dom.style.cursor = this.dragging ? 'grabbing' : 'grab';

    const onDown = (e: PointerEvent) => {
      if (e.button !== 0 && e.button !== 2) return;
      this.lastInputTime = performance.now();
      this.dom.setPointerCapture(e.pointerId);
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      this.dragging = true;
      this.lastX = e.clientX;
      this.lastY = e.clientY;
      this.dom.style.cursor = 'grabbing';
      e.preventDefault();
    };
    const onMove = (e: PointerEvent) => {
      if (!this.dragging) return;
      const coalesced = e.getCoalescedEvents?.() ?? [];
      for (const sample of coalesced.length ? coalesced : [e]) {
        const dx = sample.clientX - this.lastX;
        const dy = sample.clientY - this.lastY;
        this.lastX = sample.clientX;
        this.lastY = sample.clientY;
        this.yaw -= dx * 0.003;
        this.pitch = Math.max(-1.35, Math.min(1.35, this.pitch - dy * 0.003));
        this.lastInputTime = sample.timeStamp;
      }
      this.applyOrientation();
      this.saveWhileMoving();
    };
    const onUp = (e: MouseEvent) => {
      if (this.dragging) this.save();
      this.dragging = false;
      this.dom.style.cursor = 'grab';
      if (e.button === 2) e.preventDefault();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      this.lastInputTime = performance.now();
      // Don't hijack keyboard activation of presets or slider adjustment.
      if (e.target instanceof HTMLElement && (
        e.target.closest('dialog') ||
        (e.code === 'Space' && e.target.closest('button, summary, input')) ||
        (e.code.startsWith('Arrow') && e.target.matches('input, select'))
      )) return;
      // Don't treat Ctrl/Meta+letter combos (browser shortcuts) as movement.
      if ((e.ctrlKey || e.metaKey) && e.code.startsWith('Key')) return;
      if ((e.code === 'KeyF' || e.code === 'KeyT') && !e.altKey) {
        if (!(e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable]'))) {
          if (!e.repeat) {
            if (e.code === 'KeyF') this.toggleFlyMode();
            else this.toggleThirdPerson();
          }
          e.preventDefault();
        }
        return;
      }
      if (e.code === 'Space' && this.walking) {
        e.preventDefault();
        if (!e.repeat && this.isGrounded() && this.jumpHeight > 0) this.jumpVelocity = Math.sqrt(2 * FreeCamera.gravity * this.jumpHeight);
        return;
      }
      this.keys.add(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown'].includes(e.code)) e.preventDefault();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      this.lastInputTime = performance.now();
      if (this.keys.delete(e.code) && MOVE_KEYS.has(e.code)) this.save();
    };
    const onBlur = () => {
      if (this.isNavigating()) this.save();
      this.dragging = false;
      this.keys.clear();
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (this.walking) return;
      const next = e.deltaY < 0 ? Math.max(this.speed + 1, this.speed * 1.25) : Math.min(this.speed - 1, this.speed * 0.8);
      if (this.assignFlySpeed(next, true)) this.save();
    };

    const { signal } = this.events;
    this.dom.style.touchAction = 'none';
    this.dom.addEventListener('pointerdown', onDown as EventListener, { signal });
    window.addEventListener('pointermove', onMove, { signal });
    window.addEventListener('pointerup', onUp, { signal });
    window.addEventListener('pointercancel', onBlur, { signal });
    this.dom.addEventListener('contextmenu', (e) => e.preventDefault(), { signal });
    this.dom.addEventListener('wheel', onWheel, { passive: false, signal });
    window.addEventListener('keydown', onKeyDown, { signal });
    window.addEventListener('keyup', onKeyUp, { signal });
    window.addEventListener('blur', onBlur, { signal });
    document.addEventListener('visibilitychange', () => {
      this.kinematicTime = performance.now(); this.accumulator = 0;
      if (document.hidden) onBlur();
    }, { signal });
  }
}