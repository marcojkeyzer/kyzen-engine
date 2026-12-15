import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import puppeteer from 'puppeteer';

const port = 4187, url = `http://127.0.0.1:${port}`;
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', '--host', '127.0.0.1', '--port', String(port), '--strictPort'], { stdio: 'ignore' });
let browser;
try {
  for (let i = 0; i < 60; i++) {
    if ((await fetch(url).catch(() => null))?.ok) break;
    if (server.exitCode !== null) throw new Error('Vite failed to start');
    await sleep(200);
  }
  browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 320, height: 240, deviceScaleFactor: 2 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  // Test the real shaders without starting the very expensive production world.
  await page.setRequestInterception(true);
  page.on('request', request => {
    if (request.url() === `${url}/__presentation_test__`) void request.respond({ contentType: 'text/html', body: '<head><link rel="icon" href="data:,"><link rel="stylesheet" href="/src/app/style.css"></head><body style="margin:0"></body>' });
    else void request.continue();
  });
  await page.goto(`${url}/__presentation_test__`);
  const result = await page.evaluate(async () => {
    const THREE = await import('/node_modules/.vite/deps/three.js');
    const { FramePresentation } = await import('/src/engine/renderer/three/FramePresentation.ts');
    const { GroundProbe } = await import('/src/engine/world/GroundProbe.ts');
    const { FreeCamera } = await import('/src/engine/camera/FreeCamera.ts');
    const { ThreeRenderer } = await import('/src/engine/renderer/three/ThreeRenderer.ts');
    const { FoliagePass } = await import('/src/engine/renderer/ssdm/FoliagePass.ts');
    const { HAZE_GLSL } = await import('/src/engine/renderer/AtmosphereGLSL.ts');
    const { SettingsPanel } = await import('/src/engine/ui/SettingsPanel.ts');
    const { createSceneLibrary } = await import('/src/app/scenePresets.ts');
    const { Settings, DEFAULT_SETTINGS } = await import('/src/engine/settings/Settings.ts');
    const canvas = document.createElement('canvas'); document.body.append(canvas);
    const gl = canvas.getContext('webgl2', { desynchronized: true, preserveDrawingBuffer: true });
    const renderer = new THREE.WebGLRenderer({ canvas, context: gl, logarithmicDepthBuffer: true });
    renderer.setSize(320, 240);
    const pass = new FramePresentation(renderer); pass.resize(320, 240);
    const camera = new THREE.PerspectiveCamera(60, 4 / 3, .1, 1000);
    camera.position.z = 5;
    const scene = new THREE.Scene(); scene.background = new THREE.Color(.05, .1, .2);
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(1, 24, 16), new THREE.MeshBasicMaterial({ color: 0xe05020 }));
    scene.add(sphere);
    let heavy = 0, samples = 0;
    const draw = (cam, target) => { heavy++; renderer.setRenderTarget(target); renderer.render(scene, cam); };
    const latest = () => { samples++; camera.position.x += .01; return performance.now() - 2; };
    let deferredHeavySamples = true;
    const render = () => new Promise(resolve => {
      const before = samples;
      pass.render(camera, draw, latest, resolve);
      if (!pass.telemetry.generated) deferredHeavySamples &&= pass.busy && samples === before;
    });
    const cadence = [];
    for (let i = 0; i < 6; i++) { await render(); cadence.push(!pass.telemetry.generated); }
    gl.finish(); // Tests only; production never blocks.
    const pixel = new Uint8Array(4);
    gl.readPixels(160, 120, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
    const color = [...pixel];
    const current = pass.histories[pass.index];
    renderer.setRenderTarget(current);
    gl.readBuffer(gl.COLOR_ATTACHMENT1);
    const position = new Float32Array(4);
    gl.readPixels(160, 120, 1, 1, gl.RGBA, gl.FLOAT, position);
    gl.readBuffer(gl.COLOR_ATTACHMENT0);
    const heavyBeforeModes = heavy;
    for (const mode of [0, 1]) { pass.mode = mode; await render(); await render(); }
    const afterModes = heavy;
    pass.mode = 2; await render();
    pass.overscan = .25; await render();
    const invalidated = !pass.telemetry.generated;
    pass.resize(160, 120); await render();
    const resized = !pass.telemetry.generated && pass.world.width === 160 && pass.generated.width === 160;
    pass.mode = 3;
    pass.predictionStrength = .6;
    const tunedCadence = [], fractions = [];
    for (let i = 0; i < 6; i++) {
      await render();
      tunedCadence.push(!pass.telemetry.generated);
      if (pass.telemetry.generated) fractions.push(pass.interpolate.uniforms.uFraction.value);
    }
    await render(); // First heavy frame of the next 3x cycle.
    pass.predictionStrength = 0;
    await render();
    const warpReuse = pass.telemetry.generated && pass.warp.uniforms.uColor.value === pass.histories[pass.index].textures[0];
    const probe = new GroundProbe('float elevation(vec2 p){ return p.x*.125+p.y*.25; }', {});
    const ground = await probe.sample(renderer, camera, 2.25, 3.75, .35, 1);
    const cached = probe.sampleNow(2.25, 3.75, .35, 1);
    const unknown = probe.sampleNow(200, 200, .35, 1);
    const stale = probe.sampleNow(2.25, 3.75, .35, 2);
    const error = gl.getError();
    // Exercise high-frequency collision without any renderer or GPU readbacks.
    const controller = new FreeCamera(camera, canvas, async () => 0, undefined, undefined,
      (_x, z) => z < -1.5 ? 5 : 0);
    controller.setPose({ pos: [0, 1.65, 0], yaw: 0, pitch: 0, speed: 16, walking: true });
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    for (let i = 0; i < 240; i++) controller.update(1 / 240);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    const walkPosition = controller.playerPosition.toArray();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space' }));
    for (let i = 0; i < 60; i++) controller.update(1 / 240);
    const jumpY = controller.playerPosition.y;
    for (let i = 0; i < 240; i++) controller.update(1 / 240);
    const landedY = controller.playerPosition.y;
    // Coalesced events must all contribute once, including touch pointer input.
    controller.setPose({ pos: [0, 1.65, 0], yaw: 0, pitch: 0, speed: 16, walking: false });
    const capture = canvas.setPointerCapture; canvas.setPointerCapture = () => {};
    canvas.dispatchEvent(new PointerEvent('pointerdown', { clientX: 10, clientY: 10, pointerType: 'touch', pointerId: 1 }));
    const pointer = new PointerEvent('pointermove', { clientX: 14, clientY: 18, pointerType: 'touch' });
    Object.defineProperty(pointer, 'getCoalescedEvents', { value: () => [
      new PointerEvent('pointermove', { clientX: 11, clientY: 12 }),
      new PointerEvent('pointermove', { clientX: 14, clientY: 18 }),
    ] });
    window.dispatchEvent(pointer);
    window.dispatchEvent(new PointerEvent('pointerup'));
    canvas.setPointerCapture = capture;
    const coalesced = controller.getPose();
    controller.setPose({ pos: [0, 1.65, 0], yaw: 0, pitch: 0, speed: 16, walking: true });
    controller.startKinematics();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    await new Promise(resolve => setTimeout(resolve, 80));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    const independentZ = controller.playerPosition.z;
    const inputAge = pass.telemetry.inputAgeMs;
    let cancelledPresented = false;
    pass.invalidate();
    pass.render(camera, draw, latest, () => { cancelledPresented = true; });
    pass.resize(80, 60);
    await new Promise(resolve => setTimeout(resolve, 20));
    const cancelled = !cancelledPresented && !pass.busy;
    controller.dispose();
    renderer.setSize(80, 60);
    camera.position.set(0, 0, 5);
    camera.quaternion.identity();
    const staticFrame = () => new Promise(resolve => pass.render(camera, draw, undefined, resolve));
    const readOutput = () => {
      const pixels = new Uint8Array(80 * 60 * 4);
      gl.readPixels(0, 0, 80, 60, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    };
    pass.mode = 0;
    pass.overscan = .25;
    await staticFrame();
    const unwarpedFov = pass.frameCamera.fov;
    const unwarped = readOutput();
    pass.mode = 1;
    pass.overscan = 0;
    await staticFrame();
    const stationaryWarp = readOutput();
    const stationaryMatchesBase = unwarped.every((channel, i) => channel === stationaryWarp[i]);
    pass.mode = 32;
    const highCadenceBaseTicks = [];
    for (let i = 0; i <= 32; i++) {
      await staticFrame();
      if (!pass.telemetry.generated) highCadenceBaseTicks.push(i);
    }
    probe.dispose(); pass.dispose();
    sphere.geometry.dispose(); sphere.material.dispose(); renderer.dispose();
    const container = document.createElement('div');
    container.style.cssText = 'position:fixed;inset:0';
    document.body.append(container);
    const settings = new Settings(DEFAULT_SETTINGS(), () => {});
    settings.set('cloudsEnabled', 0);
    settings.set('renderScale', 50);
    const grain = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
    grain.needsUpdate = true;
    const foliage = new FoliagePass(settings, grain);
    const display = new ThreeRenderer(container, settings, foliage);
    display.domElement.style.cssText = 'width:100%;height:100%;display:block';
    const sceneCamera = new FreeCamera(display.camera, display.domElement, async () => 0);
    const library = createSceneLibrary(settings, sceneCamera);
    const panel = new SettingsPanel(settings, [], library);
    container.append(panel.el);
    panel.el.querySelector('[data-settings-tab="View"]').click();
    const mode = panel.el.querySelector('[name="presentationMode"]');
    const prediction = panel.el.querySelector('[name="frameGenPrediction"]');
    for (const [control, value] of [[mode, '3'], [prediction, '50']]) {
      control.value = value;
      control.dispatchEvent(new Event(control.type === 'range' ? 'input' : 'change', { bubbles: true }));
    }
    const present = async () => {
      display.render();
      while (!display.canSubmitFrame()) await new Promise(resolve => setTimeout(resolve, 5));
    };
    await present();
    const tuning = [display.presentation.mode, display.presentation.predictionStrength];
    mode.selectedIndex = mode.options.length - 1;
    mode.dispatchEvent(new Event('change'));
    await present();
    const highMode = display.presentation.mode;
    const dimensions = () => [display.domElement.width, display.domElement.height, panel.el.getBoundingClientRect().width];
    const halfScale = dimensions();
    settings.set('renderScale', 100);
    await present();
    const fullScale = dimensions();
    panel.el.querySelector('[data-scene-library]').open = true;
    panel.el.querySelector('[data-scene-action="add"]').click();
    const form = document.querySelector('[data-scene-editor] form');
    form.elements.namedItem('sceneName').value = 'Presentation test';
    form.requestSubmit();
    mode.value = '1'; mode.dispatchEvent(new Event('change'));
    panel.el.querySelector('[data-scene-action="save"]').click();
    mode.value = '0'; mode.dispatchEvent(new Event('change'));
    panel.el.querySelector('[data-scene-action="load"]').click();
    const sceneRoundTrip = [library.list(), settings.get('presentationMode'), panel.el.querySelector('[name="presentationMode"]').value];
    const clarityDefaults = ['distantRenderScale', 'horizonHaze'].map(key => Number(panel.el.querySelector(`[name="${key}"]`).value));
    const windTab = panel.el.querySelector('[data-settings-tab="Wind"]');
    windTab.click();
    const speed = panel.el.querySelector('#kyzen-panel-wind [name="windSpeed"]');
    const globalWindOnly = panel.el.querySelectorAll('[name$="windSpeed"]').length === 1 && !speed.closest('[hidden]');
    speed.value = '10'; speed.dispatchEvent(new Event('input'));
    settings.apply({ windDirection: 90, 'wetland.windSpeed': 28 });
    await present();
    const globalWind = foliage.material.uniforms.uWind.value.x;
    const readTravel = delta => {
      const pass = display.viewWind;
      pass.update(display.renderer, display.camera, delta);
      const packed = new Uint8Array(8);
      display.renderer.readRenderTargetPixels(pass.targets[pass.current], 0, 0, 2, 1, packed);
      return [0, 4].map(i => (packed[i] * 65536 + packed[i + 1] * 256 + packed[i + 2]) / 262144);
    };
    const beforeTravel = readTravel(0);
    const eastTravel = readTravel(1);
    display.camera.position.x += 5000;
    const afterMoveTravel = readTravel(0);
    const continuedTravel = readTravel(1);
    const travelDelta = (end, start) => (end - start + 64) % 64;
    const globalTravel = [travelDelta(eastTravel[0], beforeTravel[0]), travelDelta(continuedTravel[0], afterMoveTravel[0])];
    const continuousTravel = eastTravel.every((v, i) => v === afterMoveTravel[i]);
    // Render the shared haze shader over near and distant sightlines at the same fog density.
    const haze = new THREE.ShaderMaterial({ glslVersion: THREE.GLSL3,
      uniforms: { uFogDensity: { value: .0006 }, uFogRange: { value: 20000 }, uHorizonHaze: { value: 1 } },
      vertexShader: 'void main(){gl_Position=vec4(position.xy,0.,1.);}',
      fragmentShader: `${HAZE_GLSL}
        out vec4 outColor;
        void main(){float d=gl_FragCoord.x<1.?500.:10000.;outColor=vec4(vec3(hazeVisibility(vec3(d,0.,0.),50.)),1.);}`,
    });
    const hazeQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), haze);
    hazeQuad.frustumCulled = false;
    const hazeTarget = new THREE.WebGLRenderTarget(2, 1);
    const hazePixels = fraction => {
      haze.uniforms.uHorizonHaze.value = fraction;
      display.renderer.setRenderTarget(hazeTarget);
      display.renderer.render(hazeQuad, display.camera);
      const colors = new Uint8Array(8);
      display.renderer.readRenderTargetPixels(hazeTarget, 0, 0, 2, 1, colors);
      display.renderer.setRenderTarget(null);
      return [colors[0], colors[4]];
    };
    const hazeVisibility = [hazePixels(1), hazePixels(clarityDefaults[1] / 100)];
    hazeTarget.dispose(); hazeQuad.geometry.dispose(); haze.dispose();
    const displayError = display.gl.getError();
    sceneCamera.dispose(); display.dispose(); grain.dispose();
    return { cadence, tunedCadence, fractions, warpReuse, heavyBeforeModes, modeHeavyCount: afterModes - heavyBeforeModes,
      samples, color, position: [...position], invalidated, resized, halfScale, fullScale, tuning, highMode,
      unwarpedFov, stationaryMatchesBase, highCadenceBaseTicks, sceneRoundTrip, displayError,
      clarityDefaults, hazeVisibility, globalWindOnly, globalWind, globalTravel, continuousTravel,
      ground, cached, unknown, stale, error, walkPosition, jumpY, landedY, inputAge, coalesced, independentZ, deferredHeavySamples, cancelled, attrs: gl.getContextAttributes() };
  });
  assert.deepEqual(errors, [], errors.join('\n'));
  assert.deepEqual(result.cadence, [true, false, true, false, true, false]);
  assert.equal(result.heavyBeforeModes, 3);
  assert.equal(result.modeHeavyCount, 4);
  assert.equal(result.samples, 21);
  assert.deepEqual(result.tunedCadence, [true, false, false, true, false, false]);
  assert.deepEqual(result.fractions.map(f => Math.round(f * 100)), [20, 40, 20, 40]);
  assert(result.warpReuse, 'Zero prediction did not reuse the heavy history');
  assert.deepEqual(result.halfScale.slice(0, 2), [160, 120]);
  assert.deepEqual(result.fullScale.slice(0, 2), [320, 240]);
  assert(result.halfScale[2] > 0 && result.halfScale[2] === result.fullScale[2], 'DOM panel changed size with world resolution');
  assert.deepEqual(result.tuning, [3, .5]);
  assert.equal(result.highMode, 32);
  assert.deepEqual(result.highCadenceBaseTicks, [0, 32]);
  assert.equal(result.unwarpedFov, 60, 'Base mode should ignore warp overscan');
  assert(result.stationaryMatchesBase, 'Stationary warp altered the base image with no overscan');
  assert.deepEqual(result.sceneRoundTrip, [['Presentation test'], 1, '1']);
  assert.deepEqual(result.clarityDefaults, [100, 20]);
  assert.equal(result.hazeVisibility[0][0], result.hazeVisibility[1][0], 'Horizon haze changed nearby fog');
  assert(result.hazeVisibility[1][1] > result.hazeVisibility[0][1] + 40, 'Default horizon haze must preserve distant contrast');
  assert(result.globalWindOnly && result.globalWind === 10);
  assert(result.continuousTravel && result.globalTravel.every(v => Math.abs(v - 2.95) < .0001));
  assert.equal(result.displayError, 0);
  assert(result.deferredHeavySamples, 'Heavy frames latched input before yielding for GPU completion');
  assert(result.cancelled, 'Resize did not cancel a pending heavy presentation');
  assert(result.color[0] > result.color[1] * 1.5, `Foreground color missing: ${result.color}`);
  assert(Math.abs(result.position[2] + 4) < .1 && Math.abs(result.position[3] - 4) < .1, 'Final depth reconstruction failed');
  assert(result.invalidated && result.resized);
  assert.equal(result.ground, 1.21875); assert.equal(result.cached, result.ground);
  assert.equal(result.unknown, null); assert.equal(result.stale, null);
  assert.equal(result.error, 0);
  assert(result.walkPosition[2] >= -1.5 && result.walkPosition[2] < -1.4, 'CPU collision crossed a ledge');
  assert(result.jumpY > result.landedY + .5); assert(Math.abs(result.landedY - 1.65) < .001);
  assert(result.inputAge >= 2 && result.inputAge < 50);
  assert(Math.abs(result.coalesced.yaw + .012) < 1e-9 && Math.abs(result.coalesced.pitch + .024) < 1e-9);
  assert(result.independentZ < -.03, 'Kinematics did not advance without rendering');
  assert(result.attrs.desynchronized && result.attrs.preserveDrawingBuffer);
  console.log('Presentation checks passed:', JSON.stringify(result, null, 2));
} finally {
  await browser?.close(); server.kill();
}
