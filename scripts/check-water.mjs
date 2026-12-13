import assert from 'node:assert/strict';

export async function checkWater(page) {
  const result = await page.evaluate(async () => {
    const { renderer, terrain, cam } = window.__kyzen;
    const { settings, water } = terrain;
    const saved = settings.snapshot(), pose = cam.getPose();
    const width = renderer.viewport.x, height = renderer.viewport.y;
    const gpu = renderer.renderer, gl = gpu.getContext(), drawWater = water.render;
    const { foliage } = renderer;
    const wind = foliage.fixedWindTime, grid = foliage.grid.visible;
    const shot = () => {
      terrain.update(renderer.camera);
      renderer.render();
      const pixels = new Uint8Array(gl.drawingBufferWidth * gl.drawingBufferHeight * 4);
      gl.readPixels(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      return pixels;
    };
    const changed = (a, b, tolerance = 6) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.max(Math.abs(a[i] - b[i]), Math.abs(a[i + 1] - b[i + 1]), Math.abs(a[i + 2] - b[i + 2])) > tolerance) ++count;
      }
      return count;
    };
    const ground = ([x, z]) => renderer.sampleGround(terrain, x, z, 0.2);
    const view = ([x, z], y = 135, offset = 38) => cam.setView({ position: [x, y, z + offset], target: [x, 12, z] });
    const noWater = (fn) => {
      water.render = () => {};
      try { return fn(); }
      finally { water.render = drawWater; }
    };
    const visibleWater = () => { const wet = shot(); return changed(wet, noWater(shot)); };
    const varySand = (key, color) => noWater(() => {
      const before = shot();
      settings.set(key, color, false);
      return changed(before, shot());
    });
    const sandGeometry = (point, bed, key) => noWater(() => {
      view(point, bed + 5.1, 2.4);
      settings.set(key, 0.13, false);
      foliage.grid.visible = true;
      const displaced = shot();
      foliage.grid.visible = false;
      const surfaceOnly = shot();
      foliage.grid.visible = true;
      settings.set(key, 0, false);
      const flat = shot();
      foliage.grid.visible = false;
      const flatWithoutGrid = shot();
      foliage.grid.visible = true;
      return [changed(displaced, surfaceOnly, 2), changed(flat, flatWithoutGrid, 2)];
    });
    // Seed 3, 7.2 km cells, 94% island fullness. Probe the east beach, the
    // main reach, a tributary and the lake in distinct parts of the island.
    const cx = 3600.9176845550533, cz = 3809.458285331726;
    const radius = 2098.196454734802, phase = 0.15678757429122925, variant = 0.833476722240448;
    const angle = phase * 2 * Math.PI, c = Math.cos(angle), s = Math.sin(angle);
    const point = (across, along) => [cx + radius * (across * c - along * s), cz + radius * (across * s + along * c)];
    const path = (z) => (0.097 + 0.089 * variant) * Math.sin(6.7 * z + angle) + 0.046 * Math.sin(16 * z - angle);
    const coast = (1 + 0.04 * s + 0.038 * Math.sin(0.8 * angle)) * (0.71 + 0.29 * phase);
    const beachPoint = point(coast - 13 / radius, 0);
    const riverQ = -0.47, riverPoint = point(path(riverQ), riverQ);
    const riverHalfWidth = 70 * (0.59 + 0.46 * variant) * (0.82 + 0.19 * Math.sin(12 * riverQ + angle));
    const bankPoint = point(path(riverQ) + (riverHalfWidth + 10) / radius, riverQ);
    const lakeQ = 0.12 + 0.11 * phase, lakePoint = point(path(lakeQ) + 165 / radius, lakeQ);
    const branchQ = 0.39, fork = branchQ + 0.29;
    const branchPoint = point(path(branchQ) - (0.56 * fork + 0.055 * Math.sin(11 * fork)), branchQ);
    try {
      renderer.resize(320, 200);
      foliage.freezeWindAt(0);
      foliage.grid.visible = true;
      const waterTab = document.querySelector('[data-settings-tab="Water"]');
      waterTab?.click();
      const controls = !!waterTab && ['waterEnabled', 'waterBeachSand', 'waterRiverSand'].every(key =>
        document.querySelector(`#kyzen-panel-water input[name="${key}"]`));
      document.querySelector('[data-settings-tab="Terrain"]')?.click();
      settings.apply({ autoRenderScale: 0, renderScale: 100, distantRenderScale: 40, terrainRange: 0.25, terrainSeed: 3,
        mountainHeight: 0, terrainAmplitude: 25, forestEnabled: 0, sunShadows: 0, sunShafts: 0, airborneParticles: 0,
        fogDensity: 0, waterEnabled: 1, waterLevel: 12, waterIslandSpacing: 7.2, waterLandScale: 94,
        waterOcean: 1, waterRivers: 1, waterLakes: 1, waterRiverWidth: 140, waterLakeRadius: 390, waterGrade: 0.4,
        waterBeachWidth: 42, waterBankWidth: 20, waterWaves: 0, waterBeachGrain: 0.7, waterRiverGrain: 0.7,
        biomesEnabled: 0, snowHeight: 0, dirtHeight: 0, stoneHeight: 0, grassHeight: 0,
        fescueAmount: 0, tallGrassAmount: 0, wildflowerAmount: 0, ssdmRange: 0 });
      view([0, 0]);
      const ocean = visibleWater(), oceanBed = await ground([0, 0]);
      view([7200, 7200]);
      const oceanOtherSide = visibleWater(), secondSeaBed = await ground([7200, 7200]);
      settings.set('waterOcean', 0, false);
      const dryOcean = visibleWater();
      settings.set('waterOcean', 1, false);
      view(beachPoint, 95);
      const beachColor = varySand('waterBeachSand', 0xf2a84b);
      const beachBed = await ground(beachPoint);
      const beachGeometry = sandGeometry(beachPoint, beachBed, 'waterBeachRelief');
      const bankBed = await ground(bankPoint);
      const riverGeometry = sandGeometry(bankPoint, bankBed, 'waterRiverRelief');
      view(riverPoint, 95);
      const river = visibleWater(), riverBed = await ground(riverPoint);
      const riverColor = varySand('waterRiverSand', 0xc3ac6c);
      view(branchPoint, 42, 12);
      const tributary = visibleWater();
      settings.set('waterRivers', 0, false);
      view(riverPoint, 95);
      const dryRiver = visibleWater();
      view(lakePoint);
      const lake = visibleWater(), lakeBed = await ground(lakePoint);
      settings.set('waterLakes', 0, false);
      const dryLake = visibleWater();
      const join = [3835, 0]; // border between two neighboring island cells
      view(join);
      const openChannel = visibleWater();
      settings.set('waterLandScale', 210, false);
      const closedChannel = visibleWater();
      const joinedBanks = [await ground([3835, -65]), await ground([3835, 65])];
      settings.set('waterLandScale', 300, false);
      view([7200, 7200]);
      const fullLandWater = visibleWater(), filledBed = await ground([7200, 7200]);
      settings.set('waterLakes', 1, false);
      view(lakePoint);
      const continentalLake = visibleWater();
      settings.apply({ waterEnabled: 0, waterOcean: 1, waterRivers: 1, waterLakes: 1 });
      view(riverPoint, 95);
      const disabled = visibleWater(), uncarved = await ground(riverPoint);
      return { controls, ocean, oceanOtherSide, river, tributary, lake, dryOcean, dryRiver, dryLake, disabled,
        oceanBed, secondSeaBed, riverBed, lakeBed, beachBed, bankBed, uncarved, beachColor, riverColor,
        beachGeometry, riverGeometry, openChannel, closedChannel, joinedBanks, fullLandWater, filledBed, continentalLake,
        glError: gl.getError() };
    } finally {
      water.render = drawWater;
      foliage.freezeWindAt(wind);
      foliage.grid.visible = grid;
      settings.apply(saved);
      cam.setPose(pose);
      renderer.resize(width, height);
      terrain.update(renderer.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.controls, `Expected water and independent sand controls: ${report}`);
  assert.ok(result.ocean > 3000 && result.oceanOtherSide > 3000 && result.river > 3000 && result.tributary > 3000 && result.lake > 3000,
    `Expected ocean on both sides, a river with a tributary, and a lake: ${report}`);
  assert.equal(result.dryOcean + result.dryRiver + result.dryLake + result.disabled, 0, report);
  assert.ok(result.oceanBed !== null && result.oceanBed < 8 && result.secondSeaBed !== null && result.secondSeaBed < 8 &&
    result.riverBed !== null && result.riverBed < 10 && result.lakeBed !== null && result.lakeBed < 15 &&
    result.uncarved !== null && result.uncarved - result.riverBed > 3, `Expected collision to follow the carved terrain: ${report}`);
  assert.ok(result.beachColor > 250 && result.riverColor > 250, `Expected independently shaded shore sand: ${report}`);
  assert.ok(result.beachGeometry[0] > 250 && result.riverGeometry[0] > 250 && result.beachGeometry[1] === 0 && result.riverGeometry[1] === 0,
    `Expected real independent sand SSDM geometry: ${report}`);
  assert.ok(result.openChannel > 3000 && result.closedChannel === 0 && result.joinedBanks.every(height => height > 12),
    `Expected expanding islands to merge across cell borders: ${report}`);
  assert.ok(result.fullLandWater === 0 && result.filledBed > 12 && result.continentalLake > 3000,
    `Expected continuous land at maximum fullness without removing inland lakes: ${report}`);
  assert.equal(result.glError, 0, report);
  return report;
}
