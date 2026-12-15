import * as THREE from 'three';
import type { PresentationMode } from '../PresentationModes';
import { GpuFrameTimer } from './FrameBudget';

const fullscreen = `void main(){gl_Position=vec4(position.xy,0.,1.);}`;
const outputs = `layout(location=0) out vec4 colorOut;
layout(location=1) out vec4 positionOut;
layout(location=2) out vec4 velocityOut;`;
const sampling = `
uniform sampler2D uColor, uPosition, uVelocity;
ivec2 bounded(ivec2 p){return clamp(p,ivec2(0),textureSize(uColor,0)-1);}
`;

// Only pull or fill across a depth edge if translation could expose a gap there.
// A distant ridge against the sky has a huge depth ratio but very little parallax.
const parallax = `
uniform float uParallaxScale;
bool exposesGap(float nearDepth,float farDepth){
  return farDepth>nearDepth*1.25+1. && uParallaxScale*(1./max(.001,nearDepth)-1./farDepth)>1.;
}`;

function material(vertexShader: string, fragmentShader: string, uniforms: Record<string, THREE.IUniform>, depth = false) {
  return new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3, vertexShader, fragmentShader, uniforms,
    depthTest: depth, depthWrite: depth, side: THREE.DoubleSide, toneMapped: false });
}
function historyTarget() {
  const target = new THREE.WebGLRenderTarget(1, 1, { count: 3, type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
  // Camera-relative positions retain near-field precision and cover the 140 km horizon.
  target.textures[1].type = THREE.FloatType;
  return target;
}

/** Owns immutable heavy-frame history, a separate generated frame and final presentation.
 * All matrices multiply camera-relative points; no large absolute float positions reach GLSL.
 */
export class FramePresentation {
  mode: PresentationMode = 2;
  overscan = 0.2;
  drawAheadMs = 0;
  predictionStrength = 1;
  readonly telemetry = { baseMs: 0, warpMs: 0, inputAgeMs: 0, fps: 0, generated: false, gpuTiming: false };
  readonly world = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType,
    minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    depthTexture: new THREE.DepthTexture(1, 1, THREE.UnsignedIntType) });
  readonly frameCamera = new THREE.PerspectiveCamera();
  private readonly histories = [historyTarget(), historyTarget()];
  private readonly generated = historyTarget();
  private index = 0;
  private valid = false;
  private baseFence: WebGLSync | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  get busy(): boolean { return this.baseFence !== null; }
  private generatedSinceBase = 0;
  private revision = '';
  private lastOutput = 0;
  private fpsElapsed = 0;
  private fpsFrames = 0;
  private lastBase = 0;
  private previousBaseInterval = 33;
  private readonly origin = new THREE.Vector3();
  private readonly previousOrigin = new THREE.Vector3();
  private readonly previousVP = new THREE.Matrix4();
  private readonly previousQ = new THREE.Quaternion();
  private readonly nowRotation = new THREE.Matrix4();
  private readonly quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private grid: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  private readonly baseTimer: GpuFrameTimer;
  private readonly warpTimer: GpuFrameTimer;
  private readonly resolve = material(fullscreen, `
    uniform sampler2D uColor, uDepth, uPreviousPosition;
    uniform mat4 uInverseProjection, uRotation, uCurrentVP, uPreviousVP;
    uniform vec3 uOriginDelta;
    uniform float uLogFar;
    uniform bool uHistory;
    ${outputs}
    void main(){
      ivec2 p=ivec2(gl_FragCoord.xy);
      vec2 uv=(vec2(p)+.5)/vec2(textureSize(uColor,0));
      float z=texelFetch(uDepth,p,0).r;
      float eye=exp2(z*uLogFar)-1.;
      vec3 ray=(uInverseProjection*vec4(uv*2.-1.,1.,1.)).xyz;
      vec3 rel=mat3(uRotation)*(ray/(-ray.z)*eye);
      vec4 curr=uCurrentVP*vec4(rel,1.);
      vec4 prev=uPreviousVP*vec4(rel+uOriginDelta,1.);
      vec2 velocity=uHistory && prev.w>0. ? curr.xy/curr.w-prev.xy/prev.w : vec2(0.);
      colorOut=texelFetch(uColor,p,0);
      positionOut=vec4(rel,eye);
      // z marks sky, w marks usable temporal history. Final SSDM depth is used,
      // never the base-mesh capture. This is camera/static-world velocity.
      float confidence=0.;
      if(uHistory && prev.w>0.){
        vec2 previousUV=prev.xy/prev.w*.5+.5;
        ivec2 size=textureSize(uPreviousPosition,0);
        ivec2 previousPixel=clamp(ivec2(previousUV*vec2(size)),ivec2(0),size-1);
        float previousEye=texelFetch(uPreviousPosition,previousPixel,0).w;
        float relativeError=abs(previousEye-prev.w)/max(1.,prev.w);
        confidence=1.-smoothstep(.025,.15,relativeError);
        if(any(lessThan(previousUV,vec2(0.))) || any(greaterThan(previousUV,vec2(1.)))) confidence=0.;
      }
      velocityOut=vec4(velocity,z>=.999999?1.:0.,confidence);
    }`, {
      uColor: { value: null }, uDepth: { value: null }, uPreviousPosition: { value: null }, uInverseProjection: { value: new THREE.Matrix4() },
      uRotation: { value: new THREE.Matrix4() }, uCurrentVP: { value: new THREE.Matrix4() },
      uPreviousVP: { value: new THREE.Matrix4() }, uOriginDelta: { value: new THREE.Vector3() },
      uLogFar: { value: 1 }, uHistory: { value: false },
    });
  private readonly interpolate = material(fullscreen, `
    ${sampling}
    uniform float uFraction;
    ${outputs}
    void main(){
      vec2 size=vec2(textureSize(uColor,0));
      vec2 dest=gl_FragCoord.xy;
      ivec2 center=bounded(ivec2(dest));
      vec2 estimate=dest;
      // Invert the forward motion field (NDC motion -> pixel motion).
      for(int i=0;i<2;i++){
        vec4 v=texelFetch(uVelocity,bounded(ivec2(estimate)),0);
        estimate=dest-v.xy*size*.5*uFraction;
      }
      ivec2 best=bounded(ivec2(estimate));
      float score=1e20;
      float centerDepth=texelFetch(uPosition,center,0).w;
      // Depth-weighted gather: reject foreground motion bleeding onto distant
      // pixels and prefer the farther candidate in newly exposed gaps.
      for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
        ivec2 p=bounded(ivec2(estimate)+ivec2(x,y));
        vec4 v=texelFetch(uVelocity,p,0);
        float d=texelFetch(uPosition,p,0).w;
        vec2 landing=vec2(p)+.5+v.xy*size*.5*uFraction;
        float s=length(landing-dest);
        if(d<centerDepth*.8) s+=4.;
        s+=(1.-v.w)*1.5;
        if(s<score){score=s;best=p;}
      }
      colorOut=texelFetch(uColor,best,0);
      positionOut=texelFetch(uPosition,best,0);
      velocityOut=texelFetch(uVelocity,best,0);
    }`, { uColor: { value: null }, uPosition: { value: null }, uVelocity: { value: null }, uFraction: { value: .5 } });
  // Full-resolution rotation reprojection, and a fallback under the translation grid.
  // Base mode uses the same pass as a direct, unwarped copy.
  private readonly background = material(fullscreen, `
    ${sampling}
    uniform mat4 uInverseNowProjection, uNowRotation, uFrameView, uFrameProjection;
    uniform vec2 uOutputSize;
    uniform bool uUnwarped;
    ${parallax}
    out vec4 outColor;
    void main(){
      vec2 uv=gl_FragCoord.xy/uOutputSize;
      vec2 source=uv;
      if(!uUnwarped){
        vec3 ray=(uInverseNowProjection*vec4(uv*2.-1.,1.,1.)).xyz;
        vec3 oldRay=mat3(uFrameView)*mat3(uNowRotation)*ray;
        vec4 clip=uFrameProjection*vec4(oldRay,0.);
        source=clip.xy/max(.00001,clip.w)*.5+.5;
      }
      ivec2 p=bounded(ivec2(source*vec2(textureSize(uColor,0))));
      ivec2 best=p;
      if(uParallaxScale>0.){
        float farDepth=texelFetch(uPosition,p,0).w;
        for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){
          ivec2 q=bounded(p+ivec2(x,y)*6);
          float d=texelFetch(uPosition,q,0).w;
          if(exposesGap(farDepth,d)){farDepth=d;best=q;}
        }
      }
      outColor=linearToOutputTexel(vec4(texelFetch(uColor,best,0).rgb,1.));
    }`, { uColor: { value: null }, uPosition: { value: null }, uVelocity: { value: null },
      uInverseNowProjection: { value: new THREE.Matrix4() }, uNowRotation: { value: new THREE.Matrix4() },
      uFrameView: { value: new THREE.Matrix4() }, uFrameProjection: { value: new THREE.Matrix4() },
      uOutputSize: { value: new THREE.Vector2() }, uUnwarped: { value: false }, uParallaxScale: { value: 0 } });
  private readonly warp = material(`
    ${sampling}
    uniform mat4 uNowVP;
    uniform vec3 uOriginDelta;
    uniform vec2 uGridStep;
    ${parallax}
    out vec2 vUv;
    void main(){
      ivec2 size=textureSize(uColor,0);
      ivec2 p=bounded(ivec2(uv*vec2(size)));
      vec4 point=texelFetch(uPosition,p,0);
      // Do not bridge a silhouette with a foreground vertex. Pull the edge
      // toward the farther layer; the z buffer keeps actual foreground solid.
      ivec2 stepPx=max(ivec2(1),ivec2(uGridStep));
      for(int i=0;i<4;i++){
        ivec2 off=i==0?ivec2(stepPx.x,0):i==1?ivec2(-stepPx.x,0):i==2?ivec2(0,stepPx.y):ivec2(0,-stepPx.y);
        ivec2 q=bounded(p+off);
        vec4 neighbor=texelFetch(uPosition,q,0);
        if(exposesGap(point.w,neighbor.w)){p=q;point=neighbor;}
      }
      vec4 motion=texelFetch(uVelocity,p,0);
      vUv=(vec2(p)+.5)/vec2(size);
      // Generated pixels retain their 3-D position, avoiding double advection.
      gl_Position=uNowVP*vec4(point.xyz+uOriginDelta*(1.-motion.z),1.);
      if(motion.z>.5) gl_Position.z=gl_Position.w*.999999;
    }`, `
    uniform sampler2D uColor;
    in vec2 vUv;
    out vec4 outColor;
    void main(){
      ivec2 size=textureSize(uColor,0);
      ivec2 p=clamp(ivec2(vUv*vec2(size)),ivec2(0),size-1);
      outColor=linearToOutputTexel(vec4(texelFetch(uColor,p,0).rgb,1.));
    }`, {
      uColor: { value: null }, uPosition: { value: null }, uVelocity: { value: null },
      uNowVP: { value: new THREE.Matrix4() }, uOriginDelta: { value: new THREE.Vector3() },
      uGridStep: { value: new THREE.Vector2(4, 4) }, uParallaxScale: { value: 0 },
    }, true);

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    const gl = renderer.getContext() as WebGL2RenderingContext;
    if (!gl.getExtension('EXT_color_buffer_float')) throw new Error('Frame presentation requires EXT_color_buffer_float');
    this.baseTimer = new GpuFrameTimer(gl);
    this.warpTimer = new GpuFrameTimer(gl);
    this.telemetry.gpuTiming = this.baseTimer.available;
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.resolve);
    this.quad.frustumCulled = false;
    this.grid = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.warp);
    this.grid.frustumCulled = false;
  }

  invalidate(): void { this.cancelPending(); this.valid = false; this.generatedSinceBase = 0; }

  private cancelPending(): void {
    if (this.pollTimer !== null) clearTimeout(this.pollTimer);
    if (this.baseFence) (this.renderer.getContext() as WebGL2RenderingContext).deleteSync(this.baseFence);
    this.pollTimer = null; this.baseFence = null;
  }

  private afterHeavy(complete: () => void): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    this.baseFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!this.baseFence) { this.invalidate(); return; }
    gl.flush();
    const poll = () => {
      this.pollTimer = null;
      if (!this.baseFence) return;
      if (document.hidden || gl.isContextLost()) { this.invalidate(); return; }
      const status = gl.clientWaitSync(this.baseFence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) { this.pollTimer = setTimeout(poll, 1); return; }
      if (status === gl.WAIT_FAILED) { this.invalidate(); return; }
      this.cancelPending();
      complete();
    };
    // Yield even when the GPU finishes quickly: queued pointer/keyboard events
    // must have an opportunity to run before latching the final pose.
    this.pollTimer = setTimeout(poll, 0);
  }

  resize(width: number, height: number): void {
    const w = Math.max(1, Math.round(width)), h = Math.max(1, Math.round(height));
    this.world.setSize(w, h);
    for (const t of [...this.histories, this.generated]) t.setSize(w, h);
    this.grid.geometry.dispose();
    this.grid.geometry = new THREE.PlaneGeometry(2, 2, Math.ceil(w / 4), Math.ceil(h / 4));
    this.invalidate();
  }

  /** Called once per submitted tick. Heavy presentation resumes after its GPU fence. */
  render(camera: THREE.PerspectiveCamera, draw: (camera: THREE.PerspectiveCamera, target: THREE.WebGLRenderTarget) => void,
    sampleLatest?: () => number, afterPresent?: () => void): void {
    if (this.busy) return;
    this.baseTimer.poll(ms => { this.telemetry.baseMs = ms; });
    this.warpTimer.poll(ms => { this.telemetry.warpMs = ms; });
    const revision = `${this.mode}/${this.overscan}/${this.drawAheadMs}/${camera.fov}/${camera.aspect}`;
    if (revision !== this.revision) { this.revision = revision; this.invalidate(); }
    const now = performance.now();
    // Cuts/teleports cannot reuse old visibility or velocities.
    if (this.valid && (camera.position.distanceTo(this.origin) > 10 || camera.quaternion.angleTo(this.previousQ) > .8)) this.invalidate();
    const cadence = Math.max(1, this.mode);
    const heavy = !this.valid || this.generatedSinceBase >= cadence - 1;
    this.telemetry.generated = !heavy;
    if (heavy) {
      this.generatedSinceBase = 0;
      const start = performance.now();
      this.frameCamera.copy(camera);
      if (this.mode !== 0 && this.overscan !== 0) {
        this.frameCamera.fov = THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * (1 + this.overscan)));
      }
      if (this.mode !== 0 && this.valid && this.drawAheadMs > 0) {
        const delta = this.previousQ.clone().invert().multiply(camera.quaternion);
        const lead = Math.min(.75, this.drawAheadMs / this.previousBaseInterval);
        this.frameCamera.quaternion.multiply(new THREE.Quaternion().slerp(delta, lead));
      }
      this.frameCamera.updateProjectionMatrix();
      this.frameCamera.updateMatrixWorld(true);
      this.baseTimer.begin();
      try { draw(this.frameCamera, this.world); }
      finally { this.baseTimer.end(); }
      if (!this.baseTimer.available) this.telemetry.baseMs = performance.now() - start;
      this.previousOrigin.copy(this.origin);
      this.origin.copy(this.frameCamera.position);
      const u = this.resolve.uniforms;
      u.uColor.value = this.world.texture;
      u.uDepth.value = this.world.depthTexture;
      u.uPreviousPosition.value = this.histories[this.index].textures[1];
      u.uInverseProjection.value.copy(this.frameCamera.projectionMatrixInverse);
      u.uRotation.value.copy(this.frameCamera.matrixWorld);
      const rotationView = this.frameCamera.matrixWorldInverse.clone().setPosition(0, 0, 0);
      u.uCurrentVP.value.multiplyMatrices(this.frameCamera.projectionMatrix, rotationView);
      u.uPreviousVP.value.copy(this.previousVP);
      u.uOriginDelta.value.subVectors(this.origin, this.previousOrigin);
      u.uLogFar.value = Math.log2(camera.far + 1);
      u.uHistory.value = this.valid;
      this.index = 1 - this.index;
      this.fullscreen(this.resolve, this.histories[this.index]);
      this.previousVP.copy(u.uCurrentVP.value);
      this.previousQ.copy(camera.quaternion);
      this.previousBaseInterval = this.lastBase ? now - this.lastBase : 33;
      this.lastBase = now;
      this.valid = true;
      this.afterHeavy(() => { this.present(camera, 0, sampleLatest); afterPresent?.(); });
      return;
    }
    const fraction = ++this.generatedSinceBase / cadence * THREE.MathUtils.clamp(this.predictionStrength, 0, 1);
    this.present(camera, fraction, sampleLatest);
    afterPresent?.();
  }

  private present(camera: THREE.PerspectiveCamera, fraction: number, sampleLatest?: () => number): void {
    const r = this.renderer;
    const now = performance.now();
    if (this.lastOutput) {
      this.fpsElapsed += now - this.lastOutput;
      this.fpsFrames++;
      if (this.fpsElapsed >= 500) {
        this.telemetry.fps = this.fpsFrames * 1000 / this.fpsElapsed;
        this.fpsElapsed = this.fpsFrames = 0;
      }
    }
    this.lastOutput = now;
    // The heavy GPU work has completed and JS yielded before latching the view.
    const inputTime = sampleLatest?.() ?? performance.now();
    camera.updateMatrixWorld(true);
    const u = this.warp.uniforms;
    u.uOriginDelta.value.subVectors(this.origin, camera.position);
    const translate = this.mode !== 0 && u.uOriginDelta.value.lengthSq() > 1e-12;
    let source = this.histories[this.index];
    // Pure rotation needs only the exact ray mapping, not a gather or depth grid.
    if (translate && fraction > 0) {
      this.bind(this.interpolate, source);
      this.interpolate.uniforms.uFraction.value = fraction;
      this.fullscreen(this.interpolate, this.generated);
      source = this.generated;
    }
    this.telemetry.inputAgeMs = Math.max(0, performance.now() - inputTime);
    const start = performance.now();
    this.warpTimer.begin();
    try {
      r.setRenderTarget(null);
      r.setClearColor(0xbcd2e6, 1);
      r.clear(true, true, false);
      const auto = r.autoClear;
      r.autoClear = false;
      try {
        this.bind(this.background, source);
        const b = this.background.uniforms;
        r.getDrawingBufferSize(b.uOutputSize.value);
        b.uUnwarped.value = this.mode === 0;
        b.uParallaxScale.value = translate ? u.uOriginDelta.value.length() * b.uOutputSize.value.y * camera.projectionMatrix.elements[5] * .5 : 0;
        b.uInverseNowProjection.value.copy(camera.projectionMatrixInverse);
        b.uNowRotation.value.copy(camera.matrixWorld);
        b.uFrameView.value.copy(this.frameCamera.matrixWorldInverse);
        b.uFrameProjection.value.copy(this.frameCamera.projectionMatrix);
        this.quad.material = this.background;
        r.render(this.quad, camera);
        if (translate) {
          this.bind(this.warp, source);
          this.nowRotation.copy(camera.matrixWorldInverse).setPosition(0, 0, 0);
          u.uNowVP.value.multiplyMatrices(camera.projectionMatrix, this.nowRotation);
          u.uParallaxScale.value = b.uParallaxScale.value;
          r.render(this.grid, camera);
        }
      } finally { r.autoClear = auto; }
    } finally { this.warpTimer.end(); }
    if (!this.warpTimer.available) this.telemetry.warpMs = performance.now() - start;
  }

  private bind(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget): void {
    mat.uniforms.uColor.value = target.textures[0];
    mat.uniforms.uPosition.value = target.textures[1];
    mat.uniforms.uVelocity.value = target.textures[2];
  }
  private fullscreen(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget): void {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quad, this.frameCamera);
  }
  dispose(): void {
    this.cancelPending();
    this.world.dispose();
    for (const t of [...this.histories, this.generated]) t.dispose();
    this.resolve.dispose(); this.interpolate.dispose(); this.warp.dispose(); this.background.dispose();
    this.quad.geometry.dispose(); this.grid.geometry.dispose();
    this.baseTimer.dispose(); this.warpTimer.dispose();
  }
}
