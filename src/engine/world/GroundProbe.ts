import * as THREE from 'three';

/** Sample the same triangles as the innermost (one-meter) terrain ring.
 * Read the tiny target asynchronously so walking doesn't stall the GPU. */
export class GroundProbe {
  private readonly target = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false });
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;

  constructor(terrainField: string, uniforms: Record<string, THREE.IUniform>) {
    this.mesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
      vertexShader: 'void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: /* glsl */ `
        uniform vec2 uGroundXZ;
        uniform float uCapsuleRadius;
        out vec4 outColor;
        ${terrainField}
        float groundAt(vec2 xz){
          vec2 tile = floor(xz), uv = fract(xz);
          float a = elevation(tile + vec2(1.0, 0.0));
          float b = elevation(tile + vec2(0.0, 1.0));
          return uv.x + uv.y <= 1.0
            ? a * uv.x + b * uv.y + elevation(tile) * (1.0 - uv.x - uv.y)
            : a * (1.0 - uv.y) + b * (1.0 - uv.x) + elevation(tile + 1.0) * (uv.x + uv.y - 1.0);
        }
        void main(){
          float h = groundAt(uGroundXZ);
          // Sample the shoulder of the rounded capsule foot. A larger
          // collider can contact a ledge before its center reaches it.
          float r = uCapsuleRadius;
          vec2 x = vec2(0.8 * r, 0.0), z = x.yx;
          float rim = max(max(groundAt(uGroundXZ + x), groundAt(uGroundXZ - x)),
                          max(groundAt(uGroundXZ + z), groundAt(uGroundXZ - z)));
          h = max(h, rim - 0.4 * r);
          // Millimeter precision over a signed elevation range, no float framebuffer needed.
          float n = floor(clamp((h + 8192.0) * 1024.0, 0.0, 16777215.0));
          outColor = vec4(floor(n / 65536.0), floor(mod(n, 65536.0) / 256.0), mod(n, 256.0), 255.0) / 255.0;
        }
      `,
      glslVersion: THREE.GLSL3,
      depthTest: false,
      depthWrite: false,
      uniforms: { ...uniforms, uGroundXZ: { value: new THREE.Vector2() }, uCapsuleRadius: { value: 0.35 } },
    }));
    this.mesh.frustumCulled = false;
  }

  async sample(renderer: THREE.WebGLRenderer, camera: THREE.Camera, x: number, z: number, radius: number): Promise<number | null> {
    this.mesh.material.uniforms.uGroundXZ.value.set(x, z);
    this.mesh.material.uniforms.uCapsuleRadius.value = radius;
    const previous = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(this.target);
      renderer.render(this.mesh, camera);
    } finally {
      renderer.setRenderTarget(previous);
    }
    const pixel = new Uint8Array(4);
    await renderer.readRenderTargetPixelsAsync(this.target, 0, 0, 1, 1, pixel);
    return pixel[3] === 255 ? (pixel[0] * 65536 + pixel[1] * 256 + pixel[2]) / 1024 - 8192 : null;
  }

  dispose(): void {
    this.target.dispose();
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
