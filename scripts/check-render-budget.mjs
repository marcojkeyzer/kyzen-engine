import assert from 'node:assert/strict';

export async function checkRenderBudget(page) {
  const result = await page.evaluate(() => {
    const { renderer, terrain, cam, forest } = window.__kyzen;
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
      settings.apply({ autoRenderScale: 0, renderScale: 100, distantRenderScale: 100, terrainRange: 0.25, terrainHorizonProxy: 0, terrainHorizonDistance: 16,
        forestEnabled: 0, cloudsEnabled: 0, waterEnabled: 0, sunShadows: 0, sunShafts: 0, airborneParticles: 0, fogDensity: 0,
        biomesEnabled: 0, windSpeed: 0, terrainAmplitude: 0, mountainHeight: 0, snowCoverage: 0,
        grassHeight: 0, fescueAmount: 0, wildflowerAmount: 0, tallGrassAmount: 0,
        grassAmount: 1, grassDensity: 24, grassVariation: 0, snowHeight: 0, dirtHeight: 0, stoneHeight: 0,
        globalDistantRelief: 0, ssdmRange: 3000 });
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
      const nearBounds = detailEdge.clone();
      cam.setView({ position: [0, 8000, 0], target: [0, 0, -60000] });
      const shortHorizon = shot();
      settings.apply({ terrainHorizonDistance: 96, distantRenderScale: 40 });
      const longHorizon = shot();
      const longHorizonPixels = changed(shortHorizon, longHorizon);
      // Near the center of this view the flat ground is ~60 km away. Make
      // sure changing the SSDM material affects actual outer-proxy pixels.
      const center = (pixels) => pixels.subarray(116 * 384 * 4, 124 * 384 * 4);
      settings.apply({ grassHeight: 1.5 });
      const texturedHorizon = shot();
      const outerReliefPixels = changed(center(longHorizon), center(texturedHorizon));
      const proxyReliefRange = terrain.material.uniforms.uSsdmRange.value;
      settings.apply({ grassHeight: 0 });
      const outer = terrain.outerHorizon;
      const proxyRight = proxy.origin.x + proxy.grid.x * proxy.lod.edge;
      const proxyBack = proxy.origin.y + proxy.grid.y * proxy.lod.edge;
      const stitchedOuter = proxy.stitchFactor * proxy.lod.spacing === outer.lod.spacing &&
        outer.origin.x + outer.hole.x * outer.lod.edge === proxy.origin.x &&
        outer.origin.y + outer.hole.y * outer.lod.edge === proxy.origin.y &&
        outer.origin.x + outer.hole.z * outer.lod.edge === proxyRight &&
        outer.origin.y + outer.hole.w * outer.lod.edge === proxyBack;
      const extendedHorizon = outer.grid.x * outer.lod.edge >= 192000 && longHorizonPixels > 1000 &&
        renderer.camera.far > Math.hypot(96000, 96000) && nearBounds.equals(detailEdge) &&
        outer.mesh.geometry.instanceCount > 0;
      const candidateTiles = ({ grid, hole }) => grid.x * grid.y - (hole.z - hole.x) * (hole.w - hole.y);
      const proxyTiles = candidateTiles(proxy) + candidateTiles(outer);
      const oldTiles = (2 * Math.ceil(96000 / proxy.lod.edge)) ** 2 - (proxy.hole.z - proxy.hole.x) * (proxy.hole.w - proxy.hole.y);
      // Compare the row/plane culler against the old per-tile AABB test.
      // This scene is flat, so the exact height bound is the rounding pad.
      const bounds = terrain.tileBounds.clone();
      const cullMatches = [...terrain.lodMeshes, proxy, outer].every(({ origin, grid, hole, lod, tiles, mesh }) => {
        let count = 0;
        for (let row = 0; row < grid.y; row++) for (let col = 0; col < grid.x; col++) {
          if (col >= hole.x && col < hole.z && row >= hole.y && row < hole.w) continue;
          const x = origin.x + col * lod.edge, z = origin.y + row * lod.edge;
          bounds.min.set(x - 0.05, -0.05, z - 0.05);
          bounds.max.set(x + lod.edge + 0.05, 0.05, z + lod.edge + 0.05);
          if (!terrain.frustum.intersectsBox(bounds)) continue;
          if (tiles.array[count * 2] !== col || tiles.array[count * 2 + 1] !== row) return false;
          count++;
        }
        return count === mesh.geometry.instanceCount;
      });

      // The center of this view is ~60 km away, well outside both the
      // detailed terrain and the inner proxy. Exercise the live tree bake
      // through the actual reduced-resolution outer canopy pass.
      const treeFixture = (color) => Object.fromEntries(settings.defs.flatMap(({ key, biome, value }) => {
        const field = key.split('.').at(-1);
        if (biome !== settings.fallbackBiome) return [];
        if (field === 'treeBroadleafFoliageColor') return [[key, color]];
        if (field === 'forestDensity') return [[key, 1]];
        if (/^forest|^treeBroadleaf/.test(field)) return [[key, value]];
        if (/^tree.*Enabled$/.test(field)) return [[key, 0]];
        return [];
      }));
      const forestOff = shot();
      settings.apply({ ...treeFixture(0x36a339), forestEnabled: 1, terrainHorizonProxy: 0 });
      const greenCanopy = shot();
      const automaticForestProxy = outer.mesh.visible && outer.mesh.material.defines.OUTER_HORIZON === 1 && !outer.canopy &&
        terrain.material.uniforms.uFogRange.value === 96000 && renderer.foliage.material.uniforms.uFogRange.value === 96000;
      const outerCanopyPixels = changed(center(forestOff), center(greenCanopy));
      settings.apply(treeFixture(0xdb2d26));
      const redCanopy = shot();
      const liveCanopyColor = changed(center(greenCanopy), center(redCanopy));
      settings.apply({ terrainRange: 0.5, forestDetailDistance: 3500 });
      const canopyRangeStable = changed(center(redCanopy), center(shot())) === 0;
      settings.apply({ fogDensity: 0.0003, horizonHaze: 100 });
      const hazedCanopy = shot();
      settings.set('horizonHaze', 5, false);
      const clearerCanopy = changed(center(hazedCanopy), center(shot()));
      settings.apply({ fogDensity: 0, horizonHaze: 100, distantRenderScale: 100, ...treeFixture(0x36a339) });
      cam.setView({ position: [0, 1100, 0], target: [0, 0, -4400] });
      const snapshotCanopy = shot();
      const groves = terrain.material.uniforms.uGroveLayer.value;
      const biome = settings.fallbackBiome, layer = groves[biome];
      const { data, width: patchWidth, height: patchHeight } = forest.groveAtlases[0].mipmaps[0];
      const patchBytes = patchWidth * patchHeight * 4;
      const patch = data.subarray(layer * patchBytes, (layer + 1) * patchBytes);
      const distinctGroveBakes = layer >= 0 && patch.some((v, i) => v !== data[(layer + 1) * patchBytes + i]) &&
        patch.some((v, i) => i % 4 === 3 && v < 32) && patch.some((v, i) => i % 4 === 3 && v > 240);
      groves[biome] = -1;
      const snapshotCanopyPixels = changed(center(snapshotCanopy), center(shot()));
      groves[biome] = layer;
      // Look at a flat proxy surface just inside the requested 10 km limit.
      // Compare baked grove sampling against the aggregate forest color, not
      // just forest on/off: the latter could pass with smooth green terrain.
      settings.apply({ terrainRange: 0.25, terrainHorizonDistance: 10, distantRenderScale: 100 });
      renderer.resize(640, 400);
      cam.setView({ position: [0, 2400, 0], target: [0, 0, -9650] });
      const farGroveBand = (pixels) => pixels.subarray(197 * 640 * 4, 203 * 640 * 4);
      const tenKmGroves = shot();
      const tenKmPinned = !proxy.canopy && !outer.mesh.visible && terrain.material.uniforms.uFogRange.value === 10000;
      groves[biome] = -1;
      const tenKmCrownPixels = changed(farGroveBand(tenKmGroves), farGroveBand(shot()));
      groves[biome] = layer;
      renderer.resize(384, 240);
      settings.apply({ terrainRange: 0.5, terrainHorizonDistance: 96, distantRenderScale: 40 });
      frame();
      const cardReach = () => {
        const { count, trees } = forest.batches[1];
        let farthest = 0;
        for (let i = 0; i < count; i++) farthest = Math.max(farthest, Math.hypot(
          trees.array[4 * i] + forest.origin.x - forest.lodEye.x, trees.array[4 * i + 1] + forest.origin.y - forest.lodEye.y));
        return farthest;
      };
      const farthestCard = cardReach();
      settings.apply({ forestDetailDistance: 1200 });
      frame();
      const shortenedCards = cardReach();
      // Use a viewport tall enough that the previous internal-pixel LOD
      // crossed a density band when renderScale was reduced.
      cam.setView({ position: [0, 100, 0], target: [0, 0, -720] });
      renderer.resize(640, 720);
      settings.apply({ renderScale: 100, distantRenderScale: 100 });
      frame();
      const forestState = () => {
        const [meshes, cards] = forest.batches;
        return {
          roots: forest.layoutKey, meshes: meshes.count, cards: cards.count,
          visible: forest.visibleCards(renderer.camera)?.instanceCount ?? cards.count,
          meshScale: forest.uniforms.uTreeLodScale.value, canopyFactor: forest.uniforms.uCanopyPixelFactor.value,
          refreshes: forest.cache.fullRefreshes + forest.cache.incrementalRefreshes,
          slots: cards.fade.array.slice(0, 3 * cards.count),
        };
      };
      const stableForest = forestState();
      const heightBeforeResize = gl.drawingBufferHeight;
      const rasterBeforeResize = forest.uniforms.uCanopyRasterFactor.value;
      settings.apply({ renderScale: 50, distantRenderScale: 40 });
      frame();
      const scaledForest = forestState();
      const stableTreeResolution = stableForest.meshes > 0 && stableForest.cards > 1000 &&
        heightBeforeResize === 720 && gl.drawingBufferHeight === 360 &&
        forest.uniforms.uCanopyRasterFactor.value > rasterBeforeResize &&
        scaledForest.meshes < stableForest.meshes && scaledForest.meshScale < stableForest.meshScale &&
        Object.keys(stableForest).filter(key => key !== 'meshes' && key !== 'meshScale').every(key => key === 'slots'
          ? stableForest.slots.length === scaledForest.slots.length && stableForest.slots.every((v, i) => i % 3 === 1 || v === scaledForest.slots[i])
          : stableForest[key] === scaledForest[key]);
      renderer.resize(384, 240);
      settings.apply({ forestEnabled: 0, terrainHorizonProxy: 1, terrainRange: 0.25, renderScale: 100 });

      cam.setView({ position: [0, 800, 0], target: [0, 0, -4000] });
      settings.apply({ grassHeight: 1.5, ssdmRange: 0 });
      const withUnlimitedGrid = shot();
      const readLayer = (target) => {
        const pixels = new Uint8Array(target.width * target.height * 4);
        gpu.readRenderTargetPixels(target, 0, 0, target.width, target.height, pixels);
        return pixels;
      };
      const foliage = renderer.foliage;
      const farWithRelief = readLayer(foliage.distant);
      const noFade = foliage.material.uniforms.uSsdmRange.value === 0 &&
        foliage.material.uniforms.uSsdmCutoffDepth.value === 1 && foliage.blitMaterial.uniforms.uHasDistantLayer.value &&
        foliage.middleCapture.width === foliage.middle.width && foliage.distantCapture.width === foliage.distant.width;
      renderer.foliage.grid.visible = false;
      const reliefPastDetail = changed(center(withUnlimitedGrid), center(shot()));
      const farLayerRelief = changed(farWithRelief, readLayer(foliage.distant));
      renderer.foliage.grid.visible = true;
      settings.set('distantRenderScale', 70, false);
      const noFadeScaleChange = changed(withUnlimitedGrid, shot());
      const noFadeResized = foliage.distantCapture.width === 269 && foliage.middleCapture.width === 321;
      settings.set('distantRenderScale', 100, false);

      settings.apply({ terrainHorizonProxy: 0, terrainHorizonDistance: 16, grassHeight: 0 });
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

      settings.apply({ terrainHorizonProxy: 1, fogDensity: 0.00022 });
      cam.setView({ position: [0, 260, 0], target: [0, 0, -1600] });
      const hazed = shot();
      renderer.foliage.freezeWindAt(2.4);
      const stillHaze = changed(hazed, shot());
      const noSoftnessSettings = !document.querySelector('[name="distanceSoftness"], [name="distanceSoftnessStart"]');
      cam.setView({ position: [0, 5, 0], target: [0, 0, -2] });

      const fullNear = shot();
      settings.apply({ distantRenderScale: 40, distantRenderStart: 400, distantRenderEnd: 2400 });
      const unchangedNear = changed(fullNear, shot()) === 0;
      cam.setView({ position: [0, 260, 0], target: [0, 0, -1600] });
      const reduced = shot();
      const { distant, middle } = renderer.foliage;
      const reducedSize = [distant.width, distant.height];
      const middleSize = [middle.width, middle.height];
      const occupied = (target) => {
        const samples = new Uint8Array(target.width * target.height * 4);
        gpu.readRenderTargetPixels(target, 0, 0, target.width, target.height, samples);
        return samples.filter((value, i) => i % 4 === 3 && value > 0).length;
      };
      const renderedDistantPixels = occupied(distant), renderedMiddlePixels = occupied(middle);
      settings.set('distantRenderEnd', 4800, false);
      const laterTransition = changed(reduced, shot());
      settings.set('distantRenderEnd', 2400, false);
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
      return { sameBoundary, distinctTiles, proxyPixels, extendedHorizon, stitchedOuter, proxyTiles, oldTiles, cullMatches, longHorizonPixels, outerReliefPixels, outerCanopyPixels, liveCanopyColor, canopyRangeStable, automaticForestProxy, clearerCanopy, distinctGroveBakes, snapshotCanopyPixels, tenKmPinned, tenKmCrownPixels, farthestCard, shortenedCards, stableTreeResolution, proxyReliefRange, noFade, reliefPastDetail, farLayerRelief, noFadeScaleChange, noFadeResized, unlimitedRelief, cutRelief, distantTexture, noSoftnessSettings, stillHaze, unchangedNear, reducedSize, middleSize, intermediateSize, renderedMiddlePixels, renderedDistantPixels, laterTransition, downscaledPixels, fullResolution,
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
  assert.ok(result.sameBoundary && result.distinctTiles && result.proxyPixels > 1000 && result.extendedHorizon,
    `Expected an extendable, non-overlapping horizon proxy: ${report}`);
  assert.ok(result.stitchedOuter && result.proxyTiles < result.oldTiles * 0.2 && result.cullMatches,
    `Expected nested coarser terrain and equivalent frustum culling: ${report}`);
  assert.ok(result.outerReliefPixels > 200 && result.proxyReliefRange === 2048,
    `Expected SSDM material at ~60 km with budgeted displacement confined to the 0.25 detail range: ${report}`);
  assert.ok(result.outerCanopyPixels > 200 && result.liveCanopyColor > 200 && result.canopyRangeStable && result.automaticForestProxy && result.clearerCanopy > 200,
    `Expected the live tree canopy at ~60 km, independent of detail range: ${report}`);
  assert.ok(result.distinctGroveBakes && result.snapshotCanopyPixels > 200 && result.farthestCard > 2000 && result.farthestCard <= 3500.01 && result.shortenedCards > 1000 && result.shortenedCards <= 1200.01,
    `Expected contrasting whole-stand bakes on the canopy after retiring the outer tree-card bands: ${report}`);
  assert.ok(result.tenKmPinned && result.tenKmCrownPixels > 60, `Expected recognizable baked grove detail near 10 km on the low-range proxy: ${report}`);
  assert.ok(result.stableTreeResolution, `Changing render resolution must reduce mesh work without changing forest roots or canopy coverage: ${report}`);
  assert.ok(result.noFade && result.reliefPastDetail > 200 && result.farLayerRelief > 200 && result.noFadeScaleChange > 200 && result.noFadeResized,
    `Expected unlimited geometric SSDM to draw at reduced resolution on the terrain proxy and respond to scale changes: ${report}`);
  assert.ok(result.unlimitedRelief > 100 && result.cutRelief === 0 && result.distantTexture > 100,
    `Expected a textured distant surface with no geometric relief: ${report}`);
  assert.ok(result.noSoftnessSettings && result.stillHaze === 0,
    `Expected static haze and no separate softness controls: ${report}`);
  assert.deepEqual(result.reducedSize, [154, 96]);
  assert.deepEqual(result.middleSize, [243, 152]);
  assert.deepEqual(result.intermediateSize, [269, 168]);
  assert.ok(result.unchangedNear && result.renderedMiddlePixels > 500 && result.renderedDistantPixels > 500 &&
    result.laterTransition > 100 && result.downscaledPixels > 100 && result.fullResolution,
    `Expected real reduced-resolution distant rendering without changing the foreground: ${report}`);
  assert.equal(result.particles, 1700);
  assert.deepEqual(result.scaled, [230, 144, 230, 144]);
  assert.ok(result.sameAspect);
  assert.deepEqual(result.adaptive, [192, 120, 192, 120]);
  return report;
}
