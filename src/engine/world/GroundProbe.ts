import * as THREE from 'three';

/** Sample the same triangles as the innermost (one-meter) terrain ring.
 * Cache a local patch asynchronously so fixed-step walking uses CPU queries. */
export class GroundProbe {
  private static readonly EDGE = 65;
  private readonly target = new THREE.WebGLRenderTarget(GroundProbe.EDGE, GroundProbe.EDGE, { depthBuffer: false });
  private cache?: { x: number; z: number; pixels: Uint8Array; revision: number };
  private pending?: Promise<void>;
  private disposed = false;
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  constructor(terrainField: string, uniforms: Record<string, THREE.IUniform>) {
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */ `
        uniform vec2 uGroundXZ;
        out vec4 outColor;
        ${terrainField}
        void main(){
          // Cache integer vertices of the exact one-meter collision triangles.
          float h = elevation(uGroundXZ + floor(gl_FragCoord.xy));
          // Millimeter precision over a signed elevation range, no float framebuffer needed.
          float n = floor(clamp((h + 8192.0) * 1024.0, 0.0, 16777215.0));
          outColor = vec4(floor(n / 65536.0), floor(mod(n, 65536.0) / 256.0), mod(n, 256.0), 255.0) / 255.0;
        }
      `,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: { ...uniforms, uGroundXZ: { value: new THREE.Vector2() } },
    }));
    this.mesh.frustumCulled = false;
  }

  /** CPU-only collision query. A cache miss means stop, never walk into unknown ground. */
  sampleNow(x: number, z: number, radius: number, revision: number): number | null {
    const cache = this.cache, edge = GroundProbe.EDGE;
    if (!cache || cache.revision !== revision) return null;
    const ground = (wx: number, wz: number): number | null => {
      const px = wx - cache.x, pz = wz - cache.z;
      const ix = Math.floor(px), iz = Math.floor(pz), u = px - ix, v = pz - iz;
      if (ix < 0 || iz < 0 || ix + 1 >= edge || iz + 1 >= edge) return null;
      const at = (dx: number, dz: number) => {
        const i = ((iz + dz) * edge + ix + dx) * 4, p = cache.pixels;
        return (p[i] * 65536 + p[i + 1] * 256 + p[i + 2]) / 1024 - 8192;
      };
      return u + v <= 1 ? at(1, 0) * u + at(0, 1) * v + at(0, 0) * (1 - u - v)
        : at(1, 0) * (1 - v) + at(0, 1) * (1 - u) + at(1, 1) * (u + v - 1);
    };
    const r = radius * .8;
    const samples = [ground(x, z), ground(x + r, z), ground(x - r, z), ground(x, z + r), ground(x, z - r)];
    if (samples.some(v => v === null)) return null;
    return Math.max(samples[0]!, ...samples.slice(1).map(v => v! - .4 * radius));
  }

  async sample(renderer: THREE.WebGLRenderer, camera: THREE.Camera, x: number, z: number, radius: number, revision = 0): Promise<number | null> {
    const c = this.cache;
    const refresh = !c || c.revision !== revision || Math.abs(x - c.x - 32) > 16 || Math.abs(z - c.z - 32) > 16;
    if (refresh && !this.pending && !this.disposed) {
      const ox = Math.floor(x) - 32, oz = Math.floor(z) - 32;
      this.mesh.material.uniforms.uGroundXZ.value.set(ox, oz);
      const previous = renderer.getRenderTarget();
      try {
        renderer.setRenderTarget(this.target);
        renderer.render(this.mesh, camera);
      } finally { renderer.setRenderTarget(previous); }
      const edge = GroundProbe.EDGE, pixels = new Uint8Array(edge * edge * 4);
      this.pending = renderer.readRenderTargetPixelsAsync(this.target, 0, 0, edge, edge, pixels).then(() => {
        if (!this.disposed) this.cache = { x: ox, z: oz, pixels, revision };
      }).catch(() => { /* Retain the last valid patch; unknown terrain stays blocked. */ })
        .finally(() => { this.pending = undefined; });
    }
    if (this.sampleNow(x, z, radius, revision) === null && this.pending) await this.pending;
    return this.sampleNow(x, z, radius, revision);
  }

  dispose(): void {
    this.disposed = true;
    this.target.dispose();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
