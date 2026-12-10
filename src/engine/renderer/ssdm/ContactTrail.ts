import * as THREE from 'three';

const CAPACITY = 96;
const RADIUS = 0.72;
const SPACING = 0.42;
const TILE_SIZE = 8;
const NEARBY_RANGE = 24;
const MAX_TILES = 4096;

export const CONTACT_GLSL = /* glsl */ `
  uniform int uContactCount;
  uniform float uContactTime;
  uniform vec4 uContactBounds;
  uniform vec3 uContacts[${CAPACITY}]; // camera-relative XZ, timestamp

  float contactPressure(vec2 xz, float rebound){
    if (uContactCount == 0 || any(lessThan(xz, uContactBounds.xy)) || any(greaterThan(xz, uContactBounds.zw))) return 0.0;
    float pressure = 0.0;
    for (int i = 0; i < uContactCount; i++) {
      vec3 contact = uContacts[i];
      vec2 d = xz - contact.xy;
      float distance2 = dot(d, d);
      if (distance2 >= ${RADIUS * RADIUS}) continue;
      float weight = 1.0 - smoothstep(0.06, ${RADIUS * RADIUS}, distance2);
      pressure = max(pressure, weight * exp(-rebound * max(0.0, uContactTime - contact.z)));
    }
    return pressure;
  }
`;

/** World-space footprints retained in a sparse archive. The GPU only sees the nearby subset. */
export class ContactTrail {
  readonly uniforms = {
    uContactCount: { value: 0 },
    uContactTime: { value: 0 },
    uContactBounds: { value: new THREE.Vector4() },
    uContacts: { value: Array.from({ length: CAPACITY }, () => new THREE.Vector3()) },
  };
  private readonly tiles = new Map<string, Map<string, THREE.Vector3>>();
  private readonly nearby: THREE.Vector3[] = [];
  private readonly worldBounds = new THREE.Vector4();
  private lastFootprint: THREE.Vector3 | null = null;
  private needsSelection = true;
  private selectionX = NaN;
  private selectionZ = NaN;

  update(walker: THREE.Vector3 | null, time: number): void {
    const u = this.uniforms;
    if (time < u.uContactTime.value) {
      this.tiles.clear();
      this.lastFootprint = null;
      this.needsSelection = true;
    }
    u.uContactTime.value = time;
    if (!walker) {
      this.lastFootprint = null;
      return;
    }
    const last = this.lastFootprint;
    if (!last) {
      this.push(walker.x, walker.z, time);
      return;
    }
    const x = last.x, z = last.y;
    const d = Math.hypot(walker.x - x, walker.z - z);
    if (d > 5) {
      this.push(walker.x, walker.z, time);
    } else if (d >= SPACING) {
      const steps = Math.ceil(d / SPACING);
      for (let i = 1; i <= steps; i++) {
        this.push(x + (walker.x - x) * i / steps, z + (walker.z - z) * i / steps, time);
      }
    } else {
      last.z = time;
    }
  }

  prepare(cameraPosition: THREE.Vector3): void {
    if (!this.tiles.size) {
      this.uniforms.uContactCount.value = 0;
      return;
    }
    const sx = Math.floor(cameraPosition.x / SPACING), sz = Math.floor(cameraPosition.z / SPACING);
    if (this.needsSelection || sx !== this.selectionX || sz !== this.selectionZ) {
      this.needsSelection = false;
      this.selectionX = sx;
      this.selectionZ = sz;
      this.selectNearby((sx + 0.5) * SPACING, (sz + 0.5) * SPACING);
    }
    // Subtract the camera in CPU double precision before uploading positions.
    const { x, z } = cameraPosition;
    const b = this.worldBounds;
    this.uniforms.uContactBounds.value.set(b.x - x, b.y - z, b.z - x, b.w - z);
    for (let i = 0; i < this.nearby.length; i++) {
      const stamp = this.nearby[i];
      this.uniforms.uContacts.value[i].set(stamp.x - x, stamp.y - z, stamp.z);
    }
  }

  private selectNearby(x: number, z: number): void {
    const nearest = this.nearby;
    nearest.length = 0;
    const distance = (stamp: THREE.Vector3) => (stamp.x - x) ** 2 + (stamp.y - z) ** 2;
    for (let row = Math.floor((z - NEARBY_RANGE) / TILE_SIZE); row <= Math.floor((z + NEARBY_RANGE) / TILE_SIZE); row++) {
      for (let col = Math.floor((x - NEARBY_RANGE) / TILE_SIZE); col <= Math.floor((x + NEARBY_RANGE) / TILE_SIZE); col++) {
        const tile = this.tiles.get(`${col}:${row}`);
        if (tile) for (const stamp of tile.values()) if (distance(stamp) <= NEARBY_RANGE ** 2) nearest.push(stamp);
      }
    }
    if (nearest.length > CAPACITY) {
      nearest.sort((a, b) => distance(a) - distance(b));
      nearest.length = CAPACITY;
    }
    this.uniforms.uContactCount.value = nearest.length;
    if (!nearest.length) return;
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (const stamp of nearest) {
      x0 = Math.min(x0, stamp.x);
      z0 = Math.min(z0, stamp.y);
      x1 = Math.max(x1, stamp.x);
      z1 = Math.max(z1, stamp.y);
    }
    this.worldBounds.set(x0 - RADIUS, z0 - RADIUS, x1 + RADIUS, z1 + RADIUS);
  }

  private push(x: number, z: number, time: number): void {
    const key = `${Math.floor(x / TILE_SIZE)}:${Math.floor(z / TILE_SIZE)}`;
    const tile = this.tiles.get(key) ?? new Map<string, THREE.Vector3>();
    // Retain time-independent footprints, but bound memory on very long walks.
    this.tiles.delete(key);
    this.tiles.set(key, tile);
    if (this.tiles.size > MAX_TILES) this.tiles.delete(this.tiles.keys().next().value!);
    const cell = `${Math.floor(x / SPACING)}:${Math.floor(z / SPACING)}`;
    const stamp = tile.get(cell) ?? new THREE.Vector3();
    stamp.set(x, z, time);
    tile.set(cell, stamp);
    this.lastFootprint = stamp;
    this.needsSelection = true;
  }
}
