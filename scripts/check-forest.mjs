import assert from 'node:assert/strict';

export async function checkForest(page) {
  const result = await page.evaluate(() => {
    const { cam, renderer, terrain, forest } = window.__kyzen;
    const { settings } = terrain;
    const pose = cam.getPose(), original = settings.snapshot(), roster = settings.biomes;
    const labels = settings.treeLabels.map(row => [...row]);
    const { width, height } = renderer.domElement;
    const gridVisible = renderer.foliage.grid.visible, fixedWind = renderer.foliage.fixedWindTime;
    const gl = renderer.renderer.getContext();
    const w = 480, h = 300;
    const frame = () => { terrain.update(renderer.camera); renderer.render(); };
    const pixels = () => {
      frame();
      const data = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return data;
    };
    const changed = (a, b) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i+1] - b[i+1]), Math.abs(a[i+2] - b[i+2])) > 3) count++;
      }
      return count;
    };
    const shellCoverage = () => {
      const gpu = renderer.renderer;
      const target = forest.cache.target.clone();
      const previous = gpu.getRenderTarget(), clear = gpu.getClearAlpha(), auto = gpu.autoClear;
      target.setSize(w, h);
      try {
        gpu.setRenderTarget(target);
        gpu.setClearAlpha(0);
        gpu.autoClear = false;
        gpu.clear(true, true, false);
        gpu.render(terrain.canopy, renderer.camera);
        const bytes = new Uint8Array(w * h * 4);
        gpu.readRenderTargetPixels(target, 0, 0, w, h, bytes);
        let alpha = 0;
        for (let i = 3; i < bytes.length; i += 4) alpha += bytes[i];
        return alpha;
      } finally {
        gpu.setRenderTarget(previous);
        gpu.setClearAlpha(clear);
        gpu.autoClear = auto;
        target.dispose();
      }
    };
    const move = (x, z) => {
      cam.setView({ position: [x, 440, z], target: [x + 90, 100, z - 210], speed: 28 });
      frame();
    };
    const roots = () => {
      const { target } = forest.cache;
      const data = new Uint8Array(target.width * target.height * 4);
      renderer.renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, data);
      const positions = [], slots = [];
      let far = 0, high = 0;
      const slotCount = forest.uniforms.uTreeRules.value.length / settings.biomes.length;
      const types = [0, 0, 0], farTypes = [0, 0, 0];
      // The card batch lists every root. The mesh batch is an overlapping
      // candidate subset; the vertex shader chooses exactly one representation.
      const batch = forest.batches[1];
      for (let i = 0; i < batch.count; i++) {
        const id = batch.fade.array[i * batch.fade.itemSize + 2];
        if (!data[4 * id + 3]) continue;
        const x = batch.trees.array[4 * i] + forest.origin.x;
        const z = batch.trees.array[4 * i + 1] + forest.origin.y;
        positions.push(`${x}:${z}:${data.subarray(4 * id, 4 * id + 4)}`);
        slots.push(id);
        const tag = data[4 * id + 3] - 1;
        const type = tag % slotCount; // this fixture plants only the three starter slots
        types[type]++;
        if (Math.hypot(x - forest.eye.x, z - forest.eye.z) > 1600) { far++; farTypes[type]++; }
        const height = (data[4 * id] * 65536 + data[4 * id + 1] * 256 + data[4 * id + 2]) / 1024 - 8192;
        if (height > 700) high++;
      }
      return { positions: positions.sort(), slots: slots.sort((a, b) => a - b), far, high, types, farTypes };
    };
    try {
      renderer.resize(w, h);
      renderer.foliage.grid.visible = false;
      document.querySelector('[data-view-preset="jungle-overlook"]').click();
      settings.set('airborneParticles', 0, false);
      settings.set('forestEnabled', 1, false);
      settings.set('sunShadows', 0, false);
      move(1984, 2560);
      const before = roots();
      for (const [x, z] of [[2112, 2560], [2752, 2720], [4224, 2864], [3264, 2752], [2112, 2560]]) move(x, z);
      move(1984, 2560);
      const after = roots();
      const pinetypes = Object.fromEntries(settings.defs.filter(({ key }) => /(^|\.)tree(Broadleaf|Pine|Birch)$/.test(key))
        .map(({ key }) => [key, key.endsWith('Pine') ? 100 : 0]));
      settings.apply(pinetypes);
      frame();
      const pines = roots();
      document.querySelector('[data-view-preset="jungle-overlook"]').click();
      move(1984, 2560);
      const ring = terrain.elevationRevision, partials = forest.cache.incrementalRefreshes;
      move(2002, 2560); // Cross a terrain snap boundary but not a forest one.
      const updatedGround = terrain.elevationRevision > ring && forest.cacheElevationRevision === terrain.elevationRevision;
      const reusedGround = forest.cache.incrementalRefreshes === partials + 1;
      const incrementalRoots = roots().positions;
      forest.cache.refresh(renderer.renderer, true);
      const exactGround = incrementalRoots.join() === roots().positions.join();
      const hasDensitySlider = !!document.querySelector('input[name="forestHorizonDensity"]');
      const density = Object.fromEntries(settings.defs.filter(({ key }) => /(^|\.)forestDensity$/.test(key)).map(({ key }) => [key, 0.35]));
      const denseCanopy = shellCoverage();
      settings.apply(density);
      frame();
      const thinnedFar = roots().far;
      const sparseCanopy = shellCoverage();
      const widths = Object.fromEntries(settings.defs.filter(({ key }) => /tree\w+CrownScale$/.test(key)).map(({ key, value }) => [key, value]));
      settings.apply(Object.fromEntries(Object.keys(widths).map((key) => [key, 0.35])));
      frame();
      const narrowCanopy = shellCoverage();
      settings.apply(widths);
      settings.apply({ biomesEnabled: 0, forestDensity: 1, forestTreeline: 5500, forestMaxSlope: 75,
        rockSlope: 90, snowCoverage: 0, mountainHeight: 2600, terrainAmplitude: 160, terrainRange: 0.25, alpineRock: 0 });
      frame();
      const highForest = roots().high;
      settings.set('alpineRock', 1, false);
      frame();
      const alpineForest = roots().high;
      const { data, width: cardWidth, height: cardHeight } = forest.atlas.mipmaps[0];
      const layerSize = cardWidth * cardHeight * 4;
      const different = (a, b) => data.subarray(a * layerSize, (a + 1) * layerSize).some((v, i) => v !== data[b * layerSize + i]);
      const mips = forest.atlas.mipmaps.length;
      const distinctViews = forest.atlas.image.depth === 15 && different(0, 1) && different(0, 5) && different(5, 10);
      const distinctOverhead = different(0, 4) && different(5, 9) && different(10, 14);
      const [diagonal, normals, diagonalNormals] = forest.extraAtlases;
      const matchedBakes = diagonal.image.depth === 12 && normals.image.depth === 15 && diagonalNormals.image.depth === 12 &&
        normals.mipmaps[0].data.some((value, i) => i % 4 !== 3 && value !== data[i]) &&
        forest.uniforms.uTreeCrown.value.slice(0, 3).every(({ x, y }) => x > 0 && y > 0);
      const fits = forest.batches.every(({ count, trees, fade }) => count <= trees.count && count <= fade.count);

      document.querySelector('[data-view-preset="jungle-ground"]').click();
      settings.set('airborneParticles', 0, false);
      document.querySelector('[data-sun-preset="sunset"]').click();
      const sunset = [settings.get('sunAzimuth'), settings.get('sunElevation')];
      cam.setView({ position: [-15, 11.4, 49], target: [-115, 23, 49] });
      settings.set('sunShadows', 0, false);
      settings.set('sunShafts', 0, false);
      const wind = Object.fromEntries(settings.defs.filter(({ key }) => /(^|\.)wind(Speed|Direction)$/.test(key)).map(({ key, value }) => [key, value]));
      const changeWind = (speed) => settings.apply(Object.fromEntries(Object.keys(wind).map((key) => [key, key.endsWith('Speed') ? speed : 0])));
      const at = (time) => { renderer.foliage.freezeWindAt(time); return pixels(); };
      changeWind(0);
      const still = at(0);
      const plantingRefreshes = forest.cache.fullRefreshes;
      const stillTrees = changed(still, at(1.3));
      changeWind(24);
      const movingTrees = changed(at(0), at(1.3));
      const windKeepsPlanting = forest.cache.fullRefreshes === plantingRefreshes;
      settings.apply(wind);
      renderer.foliage.freezeWindAt(0);
      const unshadowed = pixels();
      settings.set('sunShadows', 1, false);
      settings.set('sunShadowStrength', 100, false);
      const shaded = pixels();
      settings.set('sunShadowStrength', 200, false);
      const deepShade = pixels();
      const darker = deepShade.reduce((sum, v, i) => i % 4 === 3 ? sum : sum + shaded[i] - v, 0);
      const shadowKey = renderer.sunlight.near.key;
      settings.set('sunShafts', 1, false);
      const shafts = pixels();
      const cachedShadow = shadowKey === renderer.sunlight.near.key;
      const balancedSize = renderer.sunlight.near.target.width;
      settings.apply({ sunShadowQuality: 0, sunShadowRange: 150, sunShadowTerrain: 0, sunShadowTrees: 0, sunShadowStrength: 50 });
      frame();
      const economy = { size: renderer.sunlight.near.target.width, reach: renderer.sunlight.near.camera.right,
        filtered: renderer.sunlight.uniforms.uShadowFiltered.value, far: renderer.sunlight.uniforms.uShadowFarEnabled.value,
        strength: renderer.sunlight.uniforms.uShadowStrength.value };
      return { before: before.positions.length, sameRoots: before.positions.join() === after.positions.join(),
        recycledSlots: before.slots.join() !== after.slots.join(), updatedGround, reusedGround, exactGround, stillTrees, movingTrees, windKeepsPlanting,
        far: after.far, thinnedFar, denseCanopy, sparseCanopy, narrowCanopy, hasDensitySlider, highForest, alpineForest, mips, distinctViews, distinctOverhead, matchedBakes, fits, sunset,
        cachedShadow, balancedSize, economy,
        shadowPixels: changed(unshadowed, shaded), shaftPixels: changed(deepShade, shafts), darker, pines: pines.types, pineFar: pines.farTypes, mixedFar: after.farTypes };
    } finally {
      settings.apply(original, roster, labels);
      cam.setPose(pose);
      renderer.foliage.grid.visible = gridVisible;
      renderer.foliage.freezeWindAt(fixedWind);
      renderer.resize(width, height);
      terrain.update(renderer.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.before > 1000 && result.sameRoots && result.recycledSlots && result.updatedGround && result.reusedGround && result.exactGround,
    `Expected path-independent trees after recycling root slots and shifting terrain rings: ${report}`);
  assert.ok(result.stillTrees === 0 && result.movingTrees > 100 && result.windKeepsPlanting,
    `Tree gusts should move crowns without invalidating terrain or roots: ${report}`);
  assert.ok(result.far > 100 && result.thinnedFar > 0 && result.thinnedFar < result.far && !result.hasDensitySlider &&
    result.mips > 1 && result.distinctViews && result.distinctOverhead && result.matchedBakes && result.fits,
    `Expected distant mipmapped tree impostors to follow biome planting density: ${report}`);
  assert.ok(result.denseCanopy > result.sparseCanopy && result.sparseCanopy > result.narrowCanopy && result.narrowCanopy > 0,
    `Canopy alpha should thin with planted density and measured crown width: ${report}`);
  assert.deepEqual(result.pines, [0, result.before, 0], `Changing only the species mix should not remove trees: ${report}`);
  assert.deepEqual(result.pineFar, [0, result.far, 0]);
  assert.ok(result.mixedFar.filter(n => n > 0).length > 1 && result.darker > 1000, `Expected varied distant species and darker strong shadows: ${report}`);
  assert.ok(result.highForest > 100 && result.alpineForest < result.highForest,
    `Expected high terrain to keep biome planting unless alpine rock is enabled: ${report}`);
  assert.ok(result.cachedShadow && result.economy.size < result.balancedSize, `Expected cheaper and reusable shadow maps: ${report}`);
  assert.deepEqual(result.economy, { size: 512, reach: 150, filtered: false, far: false, strength: 0.5 });
  assert.deepEqual(result.sunset, [270, 7]);
  assert.ok(result.shadowPixels > 100 && result.shaftPixels > 100, `Expected shadow and light-shaft contributions: ${report}`);
  return report;
}
