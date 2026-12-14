// Run after npm run build. Add --software for SwiftShader or pass an ANGLE
// backend (e.g. --use-angle=gl) to test a specific hardware setup.
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';
import { preview } from 'vite';

const software = process.argv.includes('--software');
const server = await preview({ preview: { host: '127.0.0.1', port: 0 } });
let browser;
try {
  const angle = process.argv.find(arg => arg.startsWith('--use-angle='));
  browser = await puppeteer.launch({ protocolTimeout: 180000, args: ['--no-sandbox', ...(software
    ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
    : angle ? ['--use-gl=angle', angle] : [])] });
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.setViewport({ width: 960, height: 600, deviceScaleFactor: 1 });
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}`);
  await page.waitForFunction(() => window.__kyzen);
  const report = await page.evaluate(async (software) => {
    const { engine, renderer, terrain, forest } = window.__kyzen;
    engine.stop();
    const gpu = renderer.renderer, gl = gpu.getContext(), camera = renderer.camera;
    const timer = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const gpuName = gl.getParameter(debug ? debug.UNMASKED_RENDERER_WEBGL : gl.RENDERER);
    const { settings } = terrain;
    const width = software ? 480 : 960, height = software ? 300 : 600, distantFrom = 800;
    const repetitions = software ? 1 : 4, rounds = software ? 5 : 7;
    const target = new renderer.foliage.fbo.constructor(width, height, { depthBuffer: true });
    const previousTarget = gpu.getRenderTarget(), previousAuto = gpu.autoClear;
    const previousAlpha = gpu.getClearAlpha();
    const previousColor = gpu.getClearColor({ copy: color => color.clone() });
    const scratch = new Uint8Array(4);
    const drain = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, scratch);
    const median = (times) => times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
    const draw = (mesh) => { gpu.clear(true, true, false); if (mesh) gpu.render(mesh, camera); };
    const timed = async (mesh) => {
      const query = timer && gl.createQuery();
      drain();
      const start = performance.now();
      if (query) gl.beginQuery(timer.TIME_ELAPSED_EXT, query);
      for (let i = 0; i < repetitions; i++) draw(mesh);
      if (query) gl.endQuery(timer.TIME_ELAPSED_EXT);
      drain();
      const syncMs = (performance.now() - start) / repetitions;
      let gpuMs = null;
      if (query) {
        for (let i = 0; i < 100 && !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE); i++) {
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        if (gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE) && !gl.getParameter(timer.GPU_DISJOINT_EXT)) {
          gpuMs = gl.getQueryParameter(query, gl.QUERY_RESULT) / (repetitions * 1e6);
        }
        gl.deleteQuery(query);
      }
      return { gpuMs, syncMs };
    };
    const countLayers = (mesh) => {
      draw(mesh);
      const pixels = new Uint8Array(width * height * 4);
      gpu.readRenderTargetPixels(target, 0, 0, width, height, pixels);
      const stats = (quads) => {
        let coveredPixels = 0, overlappingPixels = 0, totalLayers = 0, maxLayers = 0;
        for (let p = 0; p < pixels.length; p += 4) {
          const count = pixels[p] + (quads ? pixels[p + 1] : 0);
          if (count > 0) coveredPixels++;
          if (count > 1) overlappingPixels++;
          totalLayers += count;
          maxLayers = Math.max(maxLayers, count);
        }
        return { coveredPixels, overlappingPixels, totalLayers, maxLayers };
      };
      return { cutouts: stats(false), quads: stats(true) };
    };
    const results = [];
    try {
      document.querySelector('[data-view-preset="jungle-overlook"]').click();
      settings.apply({ autoRenderScale: 0, renderScale: 100, distantRenderScale: 100,
        sunShadows: 0, airborneParticles: 0, terrainHorizonProxy: 1, forestDetailDistance: 1800 });
      await renderer.render();
      for (let i = 0; i < 120 && !(forest.batches?.[1]?.count > 0); i++) await new Promise(r => setTimeout(r, 10));
      renderer.resize(width, height);
      for (const range of [0.25, 1]) {
        gpu.setRenderTarget(previousTarget);
        settings.apply({ terrainRange: range });
        terrain.update(camera);
        renderer.render();
        const batch = forest.batches[1], source = batch.mesh;
        source.updateWorldMatrix(true, false);
        const cases = [], distant = [], half = [], halfFar = [], far = [];
        const make = (material = source.material, subset = null) => {
          const mesh = source.clone();
          mesh.material = material;
          mesh.matrix.copy(source.matrixWorld);
          mesh.matrixAutoUpdate = false;
          if (subset) {
            mesh.geometry = source.geometry.clone();
            for (const name of ['aTree', 'aFade']) {
              const attribute = source.geometry.getAttribute(name), size = attribute.itemSize;
              const array = new Float32Array(subset.length * size);
              subset.forEach((index, i) => array.set(attribute.array.subarray(index * size, (index + 1) * size), i * size));
              mesh.geometry.setAttribute(name, new attribute.constructor(array, size));
            }
            mesh.geometry.instanceCount = subset.length;
          }
          cases.push(mesh);
          return mesh;
        };
        for (let i = 0; i < batch.count; i++) {
          const x = batch.trees.array[4 * i] + forest.origin.x, z = batch.trees.array[4 * i + 1] + forest.origin.y;
          if (batch.fade.array[3 * i + 1] < -0.5) far.push(i);
          if (Math.hypot(x - forest.eye.x, z - forest.eye.z) >= distantFrom) {
            distant.push(i);
            // Use a separate roll; aFade already controls density at band seams.
            let roll = Math.imul(Math.round(x * 16), 0x9e3779b1) ^ Math.imul(Math.round(z * 16), 0x85ebca77);
            roll = Math.imul(roll ^ (roll >>> 16), 0x7feb352d);
            if ((roll ^ (roll >>> 15)) < 0) { half.push(i); halfFar.push(i); }
          } else half.push(i);
        }
        // Lock side atlas selection but preserve billboarding, overhead mode,
        // lighting and cutout. This isolates the visual 360° view selection.
        const locked = source.material.clone();
        locked.uniforms = source.material.uniforms;
        const main = locked.fragmentShader.lastIndexOf('void main(){');
        if (main < 0) throw new Error('Card shader changed; update profiling hook');
        locked.fragmentShader = locked.fragmentShader.slice(0, main) +
          locked.fragmentShader.slice(main).replace(/\bvCardView\b/g, '(vCardView >= 8.0 ? 8.0 : 0.0)');
        const nearest = source.material.clone();
        nearest.uniforms = source.material.uniforms;
        const blendCondition = 'vCardView < 8.0 && cardFootprint < TREE_VIEW_BLEND_END';
        if (!nearest.fragmentShader.includes(blendCondition)) throw new Error('Card blend changed; update profiling hook');
        nearest.fragmentShader = nearest.fragmentShader.replace(blendCondition, 'false');
        const oldBlend = source.material.clone();
        oldBlend.uniforms = source.material.uniforms;
        oldBlend.fragmentShader = oldBlend.fragmentShader.replace(blendCondition, 'vCardView < 8.0 && cardFootprint < 0.12')
          .replace('mix(0.50, 0.01, smoothstep(TREE_VIEW_BLEND_START, TREE_VIEW_BLEND_END, cardFootprint))',
            'mix(0.50, 0.04, smoothstep(0.055, 0.12, cardFootprint))');
        const fastShadow = source.material.clone();
        fastShadow.uniforms = source.material.uniforms;
        const shadowBranch = 'vCardFast > 0.5 ? sunVisibilityFast(shadowSample) : sunVisibility(shadowSample)';
        if (!fastShadow.fragmentShader.includes(shadowBranch)) throw new Error('Card shadow branch changed; update profiling hook');
        fastShadow.fragmentShader = fastShadow.fragmentShader.replace(shadowBranch, 'sunVisibilityFast(shadowSample)');
        const coverageMaterial = (material) => {
          const diagnostic = material.clone();
          diagnostic.uniforms = material.uniforms;
          diagnostic.depthTest = diagnostic.depthWrite = false;
          diagnostic.transparent = true;
          diagnostic.blending = 2; // THREE.AdditiveBlending; alpha=1 gives one count per red channel step
          const shaded = 'outColor = linearToOutputTexel(vec4(hazed, 1.0));';
          if (!diagnostic.fragmentShader.includes(shaded)) throw new Error('Card shader changed; update overlap hook');
          const cut = /if \(card\.a < (cutoff)\) discard;/;
          if (!cut.test(diagnostic.fragmentShader)) throw new Error('Card cutoff changed; update overlap hook');
          diagnostic.fragmentShader = diagnostic.fragmentShader
            .replace(cut, 'if (card.a < $1) { outColor = vec4(0.0, 1.0 / 255.0, 0.0, 1.0); return; }')
            .replace(shaded, 'outColor = vec4(1.0 / 255.0, 0.0, 0.0, 1.0);');
          return diagnostic;
        };
        const layers = coverageMaterial(source.material), fixedLayers = coverageMaterial(locked);
        gpu.setRenderTarget(target);
        gpu.setClearColor(0, 0);
        gpu.autoClear = false;
        const culled = make();
        culled.geometry = forest.visibleCards(camera, forest.batches[1], false, true);
        const culledSubmitted = culled.geometry.instanceCount;
        const originalDraw = make();
        const read = (mesh) => {
          draw(mesh);
          const pixels = new Uint8Array(width * height * 4);
          gpu.readRenderTargetPixels(target, 0, 0, width, height, pixels);
          return pixels;
        };
        const orientation = camera.quaternion.clone(), position = camera.position.clone();
        const matchingPixels = [[0, 0], [0.02, 3], [0.04, 12], [0.5, 0], [-0.5, 0], [Math.PI, 0]].every(([angle, shift]) => {
          camera.quaternion.copy(orientation);
          camera.position.copy(position);
          camera.position.x += shift;
          camera.rotateY(angle);
          camera.updateMatrixWorld(true);
          forest.visibleCards(camera, forest.batches[1], false, true);
          const reference = read(originalDraw), actual = read(culled);
          return reference.every((byte, i) => byte === actual[i]);
        });
        camera.position.copy(position);
        const cpuStart = performance.now();
        for (let i = 0; i < 40; i++) {
          camera.rotateY(0.008);
          camera.updateMatrixWorld(true);
          forest.visibleCards(camera, forest.batches[1], false, true);
        }
        const rotatingCullCpuMs = (performance.now() - cpuStart) / 40;
        camera.quaternion.copy(orientation);
        camera.updateMatrixWorld(true);
        forest.visibleCards(camera, forest.batches[1], false, true);
        const timedCases = { clearOnly: null, full: originalDraw, frustumCulled: culled, oldBlend: make(oldBlend),
          halfDistant: make(source.material, half), nearestView: make(nearest), fixedView: make(locked),
          fastShadow: make(fastShadow), farTier: make(source.material, far) };
        const samples = Object.fromEntries(Object.keys(timedCases).map(name => [name, []]));
        try {
          for (const mesh of Object.values(timedCases)) { draw(mesh); draw(mesh); }
          const order = Object.keys(timedCases);
          for (let round = 0; round < rounds; round++) for (let i = 0; i < order.length; i++) {
            const name = order[(i + round) % order.length];
            samples[name].push(await timed(timedCases[name]));
          }
          const timings = Object.fromEntries(Object.entries(samples).map(([name, rows]) => {
            const valid = rows.flatMap(({ gpuMs }) => gpuMs === null ? [] : [gpuMs]);
            return [name, { gpuMs: valid.length >= 4 ? median(valid) : null, syncMs: median(rows.map(row => row.syncMs)) }];
          }));
          const farCoverage = countLayers(make(layers, distant));
          results.push({ terrainRange: range, submitted: batch.count, distantSubmitted: distant.length, halfDistantSubmitted: half.length,
            farSubmitted: far.length, culledSubmitted, matchingPixels, rotatingCullCpuMs, timings, overlap: { allCutouts: countLayers(make(layers)).cutouts, distantCutouts: farCoverage.cutouts,
              halfDistantCutouts: countLayers(make(layers, halfFar)).cutouts, fixedViewCutouts: countLayers(make(fixedLayers)).cutouts,
              distantQuads: farCoverage.quads } });
        } finally {
          for (const mesh of cases) if (mesh.geometry !== source.geometry && mesh.geometry !== culled.geometry) mesh.geometry.dispose();
          for (const material of [locked, nearest, oldBlend, fastShadow, layers, fixedLayers]) material.dispose();
        }
      }
      return { gpuName, timerQuery: !!timer, width, height, distantFrom, results };
    } finally {
      gpu.setRenderTarget(previousTarget);
      gpu.autoClear = previousAuto;
      gpu.setClearColor(previousColor, previousAlpha);
      target.dispose();
    }
  }, software);
  console.log(JSON.stringify(report, null, 2));
  assert.deepEqual(errors, []);
  for (const row of report.results) {
    assert.ok(row.submitted > 0);
    assert.ok(row.culledSubmitted > 0 && row.culledSubmitted <= row.submitted && row.matchingPixels,
      'Frustum culling must reduce submissions without changing card pixels');
    assert.ok(row.overlap.allCutouts.coveredPixels > 0);
  }
} finally {
  await browser?.close();
  await new Promise(resolve => server.httpServer.close(resolve));
}
