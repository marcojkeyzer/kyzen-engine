import * as THREE from 'three';

/** The resolved opaque frame, including SSDM, far LODs and the player. Water
 * uses it read-only, so it never reflects itself and needs no extra scene render. */
export class OpaqueReflectionSource {
  private target?: THREE.WebGLRenderTarget;
  private readonly material = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3, depthFunc: THREE.AlwaysDepth, depthWrite: true,
    uniforms: { uOpaqueColor: { value: null }, uOpaqueDepth: { value: null } },
    vertexShader: /* glsl */ `void main(){ gl_Position = vec4(position.xy, 0.0, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D uOpaqueColor;
      uniform highp sampler2D uOpaqueDepth;
      out vec4 outColor;
      void main(){
        ivec2 pixel = ivec2(gl_FragCoord.xy);
        gl_FragDepth = texelFetch(uOpaqueDepth, pixel, 0).r;
        outColor = linearToOutputTexel(vec4(texelFetch(uOpaqueColor, pixel, 0).rgb, 1.0));
      }
    `,
  });
  private readonly triangle: THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;

  constructor() {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
    this.triangle = new THREE.Mesh(geometry, this.material);
    this.triangle.frustumCulled = false;
  }

  acquire(width: number, height: number): THREE.WebGLRenderTarget {
    if (this.target?.width === width && this.target.height === height) return this.target;
    this.release();
    // Recreate both attachments together, including after dynamic scaling.
    return this.target = new THREE.WebGLRenderTarget(width, height, {
      depthTexture: new THREE.DepthTexture(width, height, THREE.UnsignedIntType),
      minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
    });
  }

  present(renderer: THREE.WebGLRenderer, camera: THREE.Camera, target: THREE.WebGLRenderTarget, output: THREE.WebGLRenderTarget | null = null): void {
    const u = this.material.uniforms;
    u.uOpaqueColor.value = target.texture;
    u.uOpaqueDepth.value = target.depthTexture;
    renderer.setRenderTarget(output);
    const autoClear = renderer.autoClear;
    renderer.autoClear = false;
    try { renderer.render(this.triangle, camera); }
    finally { renderer.autoClear = autoClear; }
  }

  release(): void {
    if (!this.target) return;
    this.target.dispose();
    this.target = undefined;
    this.material.uniforms.uOpaqueColor.value = this.material.uniforms.uOpaqueDepth.value = null;
  }

  dispose(): void {
    this.release();
    this.material.dispose();
    this.triangle.geometry.dispose();
  }
}
