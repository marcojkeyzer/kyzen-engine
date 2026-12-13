import assert from 'node:assert/strict';

export async function checkRenderBudget(page) {
  const result = await page.evaluate(() => {
    const { renderer, terrain, cam } = window.__kyzen;
    const { settings } = terrain;
    const saved = settings.snapshot(), pose = cam.getPose();
    const width = renderer.viewport.x, height = renderer.viewport.y;
    const gpu = renderer.renderer, gl = gpu.getContext();
    const grid = renderer.foliage.grid.visible, savedWindTime = renderer.foliage.fixedWindTime;
    const frame = () => { terrain.update(renderer.camera); renderer.render(); };
    const shot = () => {
      frame();
      const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    };
    const changed = (a, b) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 2) count++;
      }
      return count;
    };
    try {
      settings.apply({ autoRenderScale: 0, renderScale: 100, distantRenderScale: 100, terrainRange: 0.25, terrainHorizonProxy: 0,
        forestEnabled: 0, sunShadows: 0, sunShafts: 0, airborneParticles: 0, fogDensity: 0,
        biomesEnabled: 0, windSpeed: 0, terrainAmplitude: 0, mountainHeight: 0, snowCoverage: 0,
        grassHeight: 0, fescueAmount: 0, wildflowerAmount: 0, tallGrassAmount: 0,
        grassAmount: 1, grassDensity: 24, grassVariation: 0, snowHeight: 0, dirtHeight: 0, stoneHeight: 0,
        globalDistantRelief: 0, ssdmRange: 0 });
      renderer.resize(384, 240);
      renderer.foliage.grid.visible = true;
      cam.setView({ position: [0, 260, 0], target: [0, 0, -1600] });
      const noProxy = shot();
      settings.set('terrainHorizonProxy', 1, false);
      const withProxy = shot();
      const proxy = terrain.horizon;
      const detailEdge = terrain.elevationRings.at(-1);
      const sameBoundary = proxy.origin.x + proxy.hole.x * proxy.lod.edge === detailEdge.x &&
        proxy.origin.y + proxy.hole.y * proxy.lod.edge === detailEdge.y &&
        proxy.origin.x + proxy.hole.z * proxy.lod.edge === detailEdge.z &&
        proxy.origin.y + proxy.hole.w * proxy.lod.edge === detailEdge.w;
      const cover = proxy.mesh.geometry.instanceCount;
      let distinctTiles = cover > 0;
      for (let i = 0; i < cover; i++) {
        const x = proxy.tiles.array[i*2], y = proxy.tiles.array[i*2+1];
        distinctTiles &&= !(x >= proxy.hole.x && x < proxy.hole.z && y >= proxy.hole.y && y < proxy.hole.w);
      }
      const proxyPixels = changed(noProxy, withProxy);

      settings.set('terrainHorizonProxy', 0, false);
      cam.setView({ position: [0, 150, 0], target: [0, 0, -130] });
      const bare = shot();
      settings.set('grassHeight', 1.5, false);
      const unlimited = shot();
      settings.set('ssdmRange', 50, false);
      const limited = shot();
      renderer.foliage.grid.visible = false;
      const textureOnly = shot();
      renderer.foliage.grid.visible = true;
      const unlimitedRelief = changed(bare, unlimited), cutRelief = changed(textureOnly, limited);
      const distantTexture = changed(bare, textureOnly);

      const energy = (pixels) => {
        let total = 0;
        for (let i = 4; i < pixels.length; i += 4) if (i % (384 * 4) !== 0) total += Math.abs(pixels[i] - pixels[i - 4]);
        return total;
      };
      settings.apply({ terrainHorizonProxy: 1, fogDensity: 0.00022, distanceSoftness: 0, distanceSoftnessStart: 100 });
      cam.setView({ position: [0, 260, 0], target: [0, 0, -1600] });
      const sharp = shot();
      settings.set('distanceSoftness', 1, false);
      const soft = shot();
      const softerDistance = changed(sharp, soft);
      const smoothed = energy(soft) < energy(sharp);
      renderer.foliage.freezeWindAt(2.4);
      const stillHaze = changed(soft, shot());
      cam.setView({ position: [0, 5, 0], target: [0, 0, -2] });
      const near = shot();
      settings.set('distanceSoftness', 0, false);
      const sharpForeground = changed(near, shot()) === 0;

      const fullNear = shot();
      settings.apply({ distantRenderScale: 40, distantRenderStart: 400 });
      const unchangedNear = changed(fullNear, shot()) === 0;
      cam.setView({ position: [0, 260, 0], target: [0, 0, -1600] });
      const reduced = shot();
      const distant = renderer.foliage.distant;
      const reducedSize = [distant.width, distant.height];
      const samples = new Uint8Array(distant.width * distant.height * 4);
      gpu.readRenderTargetPixels(distant, 0, 0, distant.width, distant.height, samples);
      const renderedDistantPixels = samples.filter((value, i) => i % 4 === 3 && value > 0).length;
      settings.set('distantRenderScale', 70, false);
      shot();
      const intermediateSize = [renderer.foliage.distant.width, renderer.foliage.distant.height];
      settings.set('distantRenderScale', 100, false);
      const fullDistance = shot();
      const downscaledPixels = changed(reduced, fullDistance);
      const fullResolution = renderer.foliage.fbo.width === 384 && !renderer.foliage.blitMaterial.uniforms.uHasDistantLayer.value;

      settings.apply({ fogDensity: 0, airborneParticles: 1, particleDensity: 1 });
      renderer.atmosphere.update(1);
      cam.setView({ position: [0, 8, 0], target: [0, 8, -40] });
      shot();
      const particles = renderer.atmosphere.particles.geometry.drawRange.count;

      settings.set('renderScale', 60, false);
      frame();
      const scaled = [gl.drawingBufferWidth, gl.drawingBufferHeight, renderer.foliage.fbo.width, renderer.foliage.fbo.height];
      const sameAspect = renderer.camera.aspect === 384 / 240;
      settings.apply({ renderScale: 100, autoRenderScale: 1 });
      renderer.render({}); // normal game frames enable the budget controller
      for (let i = 0; i < 60; i++) renderer.budget.sample(40);
      renderer.render({});
      const adaptive = [gl.drawingBufferWidth, gl.drawingBufferHeight, renderer.foliage.fbo.width, renderer.foliage.fbo.height];
      return { sameBoundary, distinctTiles, proxyPixels, unlimitedRelief, cutRelief, distantTexture, softerDistance, smoothed, stillHaze, sharpForeground, unchangedNear, reducedSize, intermediateSize, renderedDistantPixels, downscaledPixels, fullResolution,
        particles, scaled, sameAspect, adaptive };
    } finally {
      settings.apply(saved);
      renderer.atmosphere.update(renderer.elapsed);
      cam.setPose(pose);
      renderer.foliage.grid.visible = grid;
      renderer.foliage.freezeWindAt(savedWindTime);
      renderer.resize(width, height);
      terrain.update(renderer.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.sameBoundary && result.distinctTiles && result.proxyPixels > 1000, `Expected a non-overlapping visible horizon proxy: ${report}`);
  assert.ok(result.unlimitedRelief > 100 && result.cutRelief === 0 && result.distantTexture > 100,
    `Expected a textured distant surface with no geometric relief: ${report}`);
  assert.ok(result.softerDistance > 100 && result.smoothed && result.stillHaze === 0 && result.sharpForeground,
    `Expected static distance filtering to soften the distance, not the foreground: ${report}`);
  assert.deepEqual(result.reducedSize, [154, 96]);
  assert.deepEqual(result.intermediateSize, [269, 168]);
  assert.ok(result.unchangedNear && result.renderedDistantPixels > 500 && result.downscaledPixels > 100 && result.fullResolution,
    `Expected real reduced-resolution distant rendering without changing the foreground: ${report}`);
  assert.equal(result.particles, 1700);
  assert.deepEqual(result.scaled, [230, 144, 230, 144]);
  assert.ok(result.sameAspect);
  assert.deepEqual(result.adaptive, [192, 120, 192, 120]);
  return report;
}
