import assert from 'node:assert/strict';

export async function checkTerrainTiling(page) {
  const result = await page.evaluate(() => {
    const { renderer: { camera, renderer, scene, foliage }, terrain } = window.__kyzen;
    const { lodMeshes, settings } = terrain;
    // Check the full world layout separately from the visible instance list.
    const inspect = () => {
      const unit = lodMeshes[0].lod.edge;
      let submitted = 0, invalid = 0;
      const chunks = lodMeshes.flatMap(({ mesh, lod, origin, grid, hole, tiles }) => {
        const size = lod.edge / unit;
        const inHole = (col, row) => col >= hole.x && col < hole.z && row >= hole.y && row < hole.w;
        const band = [];
        for (let row = 0; row < grid.y; row++) {
          for (let col = 0; col < grid.x; col++) {
            if (!inHole(col, row)) band.push({ x: origin.x / unit + col * size, z: origin.y / unit + row * size, size });
          }
        }
        const count = mesh.geometry.instanceCount;
        submitted += count;
        const seen = new Set();
        for (let i = 0; i < count; i++) {
          const col = tiles.array[2 * i], row = tiles.array[2 * i + 1], id = row * grid.x + col;
          if (!(col < grid.x && row < grid.y) || inHole(col, row) || seen.has(id)) invalid++;
          seen.add(id);
        }
        return band;
      });
      const minX = Math.min(...chunks.map(({ x }) => x));
      const minZ = Math.min(...chunks.map(({ z }) => z));
      const width = Math.max(...chunks.map(({ x, size }) => x + size)) - minX;
      const rows = Math.max(...chunks.map(({ z, size }) => z + size)) - minZ;
      const counts = new Uint8Array(width * rows);
      for (const { x, z, size } of chunks) {
        for (let row = z; row < z + size; row++) {
          for (let col = x; col < x + size; col++) counts[(row - minZ) * width + col - minX]++;
        }
      }
      let gaps = 0, overlaps = 0;
      for (const count of counts) {
        if (count === 0) gaps++;
        if (count > 1) overlaps++;
      }
      return { chunks: chunks.length, gaps, overlaps, submitted, invalid };
    };
    terrain.update(camera);
    const before = inspect();
    const target = foliage.fbo;
    const capture = () => {
      const buffer = new Uint8Array(target.width * target.height * 4);
      const previous = renderer.getRenderTarget();
      try {
        renderer.setRenderTarget(target);
        renderer.clear(true, true, false);
        renderer.render(scene, camera);
        renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, buffer);
      } finally { renderer.setRenderTarget(previous); }
      return buffer;
    };
    const culled = capture();
    const intersectsBox = terrain.frustum.intersectsBox;
    let sameCapture;
    try {
      terrain.frustum.intersectsBox = () => true;
      terrain.cullDirty = true;
      terrain.update(camera);
      sameCapture = capture().every((value, i) => value === culled[i]);
    } finally {
      terrain.frustum.intersectsBox = intersectsBox;
      terrain.cullDirty = true;
      terrain.update(camera);
    }
    const versions = lodMeshes.map(({ tiles }) => tiles.version);
    terrain.update(camera);
    const idleReused = lodMeshes.every(({ tiles }, i) => versions[i] === tiles.version);
    const orientation = camera.quaternion.clone();
    camera.rotateOnWorldAxis(camera.up, Math.PI);
    terrain.update(camera);
    const turned = lodMeshes.some(({ tiles }, i) => versions[i] !== tiles.version);
    camera.quaternion.copy(orientation);
    const buffers = lodMeshes.map(({ mesh }) => {
      const geometry = mesh.geometry, position = geometry.attributes.position, index = geometry.index;
      return { geometry, position, index, tiles: geometry.attributes.aTile, posVersion: position.version, indexVersion: index.version };
    });
    settings.set('terrainRange', 4);
    camera.position.set(-96, 20, 160);
    terrain.update(camera);
    const origin = lodMeshes[0].origin.clone();
    camera.position.set(-128, 20, 224);
    terrain.update(camera);
    const moved = terrain.snapX === -128 && terrain.snapZ === 224 && !lodMeshes[0].origin.equals(origin);
    const large = inspect();
    settings.set('terrainRange', 0.25);
    terrain.update(camera);
    const after = inspect();
    const reused = lodMeshes.every(({ mesh }, i) => {
      const { geometry, position, index, tiles, posVersion, indexVersion } = buffers[i];
      return mesh.geometry === geometry && geometry.attributes.position === position && geometry.index === index &&
        geometry.attributes.aTile === tiles && position.version === posVersion && index.version === indexVersion;
    });
    return { before, large, after, moved, reused, idleReused, turned, sameCapture };
  });
  const report = JSON.stringify(result);
  assert.ok(result.moved && result.reused, `Flying at maximum range must reuse all tile buffers: ${report}`);
  assert.ok(result.large.chunks > result.before.chunks, `Maximum render range should extend the terrain: ${report}`);
  assert.ok(result.idleReused && result.turned, `Visibility should update on rotation, not on idle frames: ${report}`);
  assert.ok(result.sameCapture, `Frustum culling must leave the terrain capture unchanged: ${report}`);
  for (const layout of [result.before, result.large, result.after]) {
    assert.ok(layout.chunks > 0 && layout.gaps === 0 && layout.overlaps === 0,
      `Terrain bands must tile without gaps or overlaps: ${report}`);
    assert.ok(layout.submitted > 0 && layout.submitted < layout.chunks && layout.invalid === 0,
      `Submitted instances should be a valid subset of the terrain layout: ${report}`);
  }
  return report;
}

export async function checkLargeWorldSsdm(page) {
  const result = await page.evaluate(() => {
    const { renderer: backend, terrain } = window.__kyzen;
    const { renderer, scene, foliage } = backend;
    const camera = backend.camera.clone();
    const settings = terrain.settings;
    const original = settings.snapshot();
    const roster = settings.biomes;
    const width = backend.domElement.width, height = backend.domElement.height;
    backend.resize(320, 200);
    camera.aspect = 320 / 200;
    camera.updateProjectionMatrix();
    camera.position.set(6, 1.65, 20);
    camera.lookAt(10, 0, 12);
    const walker = camera.position.clone();
    const gl = renderer.getContext();
    const pixels = (offset, relief, contact = false) => {
      camera.position.set(offset + 6, 1.65, 20 - offset);
      foliage.setWalker(null, -1);
      if (contact) foliage.setWalker(walker.set(offset + 7, 0, 18 - offset), 0);
      foliage.grid.visible = relief;
      terrain.update(camera);
      foliage.renderToScreen(renderer, scene, camera);
      const data = new Uint8Array(320 * 200 * 4);
      gl.readPixels(0, 0, 320, 200, gl.RGBA, gl.UNSIGNED_BYTE, data);
      return data;
    };
    const changed = (a, b) => {
      let count = 0;
      for (let i = 0; i < a.length; i += 4) {
        if (Math.abs(a[i] - b[i]) > 2 || Math.abs(a[i+1] - b[i+1]) > 2 || Math.abs(a[i+2] - b[i+2]) > 2) count++;
      }
      return count;
    };
    const oldGrid = foliage.grid.visible;
    try {
      const profile = { dirtExposure: 0, grassAmount: 1, grassHeight: 0.5, grassDensity: 32,
        grassContact: 1, grassRebound: 0, grassVariation: 0.29, windSpeed: 0,
        snowHeight: 0, stoneHeight: 0, dirtHeight: 0, fescueAmount: 0, tallGrassAmount: 0, wildflowerAmount: 0 };
      settings.apply({ ...profile, terrainSeed: 0, terrainAmplitude: 0, mountainHeight: 0, terrainRange: 0.25,
        biomesEnabled: 0, gridCell: 2 }, roster.map((slot, i) => ({ ...slot, active: i === 0 })));
      // This offset is a multiple of both the detail period and LOD ring
      // alignment. A float at this origin cannot represent every meter.
      const far = 2 ** 25;
      const bare = pixels(0, false), grass = pixels(0, true), pressed = pixels(0, true, true);
      const farBare = pixels(far, false), farGrass = pixels(far, true), farPressed = pixels(far, true, true);
      // The last custom slot used to index past the four-component varying.
      settings.apply(Object.fromEntries(Object.entries(profile).map(([key, value]) => [`custom-4.${key}`, value])),
        roster.map((slot, i) => ({ ...slot, active: i === 7 })));
      const customBare = pixels(far, false), customGrass = pixels(far, true);
      return { relief: changed(bare, grass), contact: changed(grass, pressed), bareDrift: changed(bare, farBare),
        reliefDrift: changed(grass, farGrass), contactDrift: changed(pressed, farPressed), customRelief: changed(customBare, customGrass) };
    } finally {
      foliage.setWalker(null, -1);
      foliage.grid.visible = oldGrid;
      settings.apply(original, roster);
      backend.resize(width, height);
      terrain.update(backend.camera);
    }
  });
  const report = JSON.stringify(result);
  assert.ok(result.relief > 1000 && result.contact > 100 && result.customRelief > 1000,
    `Default and custom profiles should still render grass, including contact: ${report}`);
  assert.ok(result.bareDrift < 100 && result.reliefDrift < 100 && result.contactDrift < 100,
    `Translating to a large origin should preserve capture, relief and contact: ${report}`);
  return report;
}

export async function checkSsdm(page) {
  // Odd sizes catch off-by-one capture/depth fetches.
  await page.setViewport({ width: 961, height: 601 });
  await page.waitForFunction(() => {
    const { domElement, foliage } = window.__kyzen.renderer;
    return domElement.width === 961 && domElement.height === 601 &&
      foliage.fbo.width === domElement.width && foliage.fbo.height === domElement.height;
  });
  const depth = await page.evaluate(() => {
    const { renderer: engine, terrain } = window.__kyzen;
    const { camera, scene, renderer, foliage } = engine;
    const { settings } = foliage;
    settings.apply({ terrainAmplitude: 7, mountainHeight: 0, grassAmount: 0.85, grassDensity: 24,
      biomesEnabled: 0, gridCell: 2, grassVariation: 0, fescueAmount: 0, tallGrassAmount: 0, wildflowerAmount: 0,
      globalDistantRelief: 0, distantWind: 0, ssdmRange: 0, distanceSoftness: 0, distantRenderScale: 100,
      snowHeight: 0, stoneHeight: 0, dirtHeight: 0, windSpeed: 0 });
    camera.position.set(6, 1.4, 20);
    camera.lookAt(10, 0, 12);
    terrain.update(camera);

    const { domElement: canvas } = renderer;
    const scratch = document.createElement('canvas');
    scratch.width = canvas.width;
    scratch.height = canvas.height;
    const ctx = scratch.getContext('2d', { willReadFrequently: true });
    const pixels = () => {
      ctx.drawImage(canvas, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    };

    // Draw a marker at an offset from captured terrain. The screen depth
    // test decides whether it draws. This measures actual displacement depth,
    // not just a change in color or lighting with the height slider.
    const probe = foliage.blitQuad.clone();
    const source = probe.material;
    probe.material = new source.constructor({
      glslVersion: source.glslVersion,
      vertexShader: source.vertexShader,
      fragmentShader: `
        uniform highp sampler2D uDepth;
        uniform sampler2D uMasks;
        uniform float uOffset;
        uniform float uSurveyAltitude;
        uniform float uLogRange;
        out vec4 fragColor;
        void main(){
          float depth = texelFetch(uDepth, ivec2(gl_FragCoord.xy), 0).r;
          if (uSurveyAltitude > 0.0) {
            float elevation = uSurveyAltitude - (exp2(depth*uLogRange)-1.0);
            gl_FragDepth = 0.0;
            vec4 mask = texelFetch(uMasks, ivec2(gl_FragCoord.xy), 0);
            bool valid = all(equal(mask, step(vec4(0.5), mask))) && dot(mask, vec4(1.0)) == (depth < 1.0 ? 1.0 : 0.0);
            float material = valid ? dot(mask, vec4(0.2, 0.4, 0.6, 0.8)) : 1.0;
            fragColor = vec4(step(200.0, elevation), mask.g, material, 1.0);
            return;
          }
          if (depth >= 1.0) discard;
          gl_FragDepth = depth + uOffset;
          fragColor = vec4(1.0, 0.0, 1.0, 1.0);
        }
      `,
      depthWrite: false,
      uniforms: {
        uDepth: { value: foliage.fbo.depthTexture }, uMasks: { value: foliage.fbo.textures[1] }, uOffset: { value: 0 },
        uSurveyAltitude: { value: 0 }, uLogRange: { value: Math.log2(camera.far + 1) },
      },
    });
    // An isolated ridge 2.5 km away. A narrow FOV makes the default grass
    // height measurable in a small canvas even when the blade detail is gone.
    const ridgeScene = new scene.constructor();
    ridgeScene.background = scene.background;
    const ridge = foliage.blitQuad.clone();
    ridge.rotation.x = -Math.PI / 2;
    ridge.position.z = -2000;
    ridge.scale.set(50, 500, 1);
    ridge.material = new source.constructor({
      glslVersion: source.glslVersion,
      vertexShader: `
        #include <common>
        #include <logdepthbuf_pars_vertex>
        void main(){
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          #include <logdepthbuf_vertex>
        }
      `,
      fragmentShader: `
        #include <logdepthbuf_pars_fragment>
        uniform vec4 uWeights;
        uniform float uFixtureBiome;
        layout(location = 0) out vec4 fragColor;
        layout(location = 1) out vec4 mask;
        layout(location = 2) out vec4 biome;
        void main(){
          #include <logdepthbuf_fragment>
          fragColor = vec4(0.14, 0.3, 0.05, 1.0);
          mask = uWeights;
          biome = vec4(uFixtureBiome / 255.0, 0.0, 0.0, 1.0);
        }
      `,
      uniforms: { uWeights: { value: [1, 0, 0, 0] }, uFixtureBiome: { value: 0 } },
    });
    ridgeScene.add(ridge);
    const ridgeCamera = camera.clone();
    ridgeCamera.fov = 0.8;
    ridgeCamera.position.set(0, 5, 0);
    ridgeCamera.lookAt(0, 5, -1);
    ridgeCamera.updateProjectionMatrix();

    const prevAutoClear = renderer.autoClear;
    const render = (height, capture = scene, view = camera) => {
      settings.set('grassHeight', height);
      foliage.renderToScreen(renderer, capture, view);
    };
    const countMarker = (offset) => {
      probe.material.uniforms.uOffset.value = offset;
      renderer.autoClear = false;
      renderer.render(probe, camera);
      renderer.autoClear = prevAutoClear;
      const frame = pixels();
      let count = 0;
      for (let i = 0; i < frame.length; i += 4) {
        if (frame[i] === 255 && frame[i + 1] === 0 && frame[i + 2] === 255) count++;
      }
      return count;
    };
    try {
      render(0);
      const behind = countMarker(0.001);
      render(0);
      const flat = countMarker(-0.0005);
      render(0.1);
      const short = countMarker(-0.0005);
      render(1.2);
      const tall = countMarker(-0.0005);

      render(0, ridgeScene, ridgeCamera);
      const ridgeFlat = pixels();
      const distantFlat = countMarker(-0.0005);
      render(0.35, ridgeScene, ridgeCamera);
      const ridgeGrass = pixels();
      const distantGrass = countMarker(-0.0005);
      const isSky = (frame, x, y) => {
        const i = (y * canvas.width + x) * 4;
        return frame[i] === ridgeFlat[0] && frame[i + 1] === ridgeFlat[1] && frame[i + 2] === ridgeFlat[2];
      };
      const measureRidge = (bare, grass) => {
        const { width, height } = canvas;
        let ridgeColumns = 0, extendedColumns = 0, detachedPixels = 0, minRise = Infinity, maxRise = 0;
        const ridgePixels = new Uint8Array(width * height);
        const connected = [];
        // Omit the first/last grid cells, where viewport clipping may affect
        // reprojection independently of grass height.
        for (let x = 8; x < width - 8; x++) {
          let edge = 0;
          while (edge < height && isSky(bare, x, edge)) edge++;
          if (edge === 0 || edge === height) continue;
          ridgeColumns++;
          let top = edge;
          for (let y = 0; y < edge; y++) {
            if (isSky(grass, x, y)) continue;
            top = Math.min(top, y);
            const i = y * width + x;
            ridgePixels[i] = 1;
            detachedPixels++;
            if (y === edge - 1 && !isSky(grass, x, edge)) {
              ridgePixels[i] = 2;
              connected.push(i);
            }
          }
          if (top < edge) extendedColumns++;
          minRise = Math.min(minRise, edge - top);
          maxRise = Math.max(maxRise, edge - top);
        }
        // A thin blade may connect sideways instead of straight down. Count
        // only pixels with no 8-connected path back to the terrain.
        for (let j = 0; j < connected.length; j++) {
          const i = connected[j];
          detachedPixels--;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const neighbor = i + dy * width + dx;
              if (ridgePixels[neighbor] !== 1) continue;
              ridgePixels[neighbor] = 2;
              connected.push(neighbor);
            }
          }
        }
        return { ridgeColumns, extendedColumns, detachedPixels, minRise, maxRise };
      };
      const distantRidge = measureRidge(ridgeFlat, ridgeGrass);
      const maxExpectedRise = Math.ceil(0.35 * canvas.height * ridgeCamera.projectionMatrix.elements[5] / (2 * 2500)) + 1;
      settings.set('globalDistantRelief', 2);
      render(0.35, ridgeScene, ridgeCamera);
      const boostedRidge = measureRidge(ridgeFlat, pixels());
      settings.set('globalDistantRelief', 20);
      render(0.35, ridgeScene, ridgeCamera);
      const extremeRidge = measureRidge(ridgeFlat, pixels());

      // Keep a meter of relief the same projected size on a nearer ridge,
      // but still past the old 200m plateau. Its boost should be smaller.
      const midDistance = 350;
      ridge.position.z = -midDistance * 0.8;
      ridge.scale.y = midDistance * 0.2;
      ridgeCamera.fov = Math.atan(Math.tan(0.4 * Math.PI / 180) * 2500 / midDistance) * 360 / Math.PI;
      ridgeCamera.updateProjectionMatrix();
      render(0, ridgeScene, ridgeCamera);
      const midFlat = pixels();
      render(0.35, ridgeScene, ridgeCamera);
      const midRidge = measureRidge(midFlat, pixels());
      settings.set('globalDistantRelief', 0);

      // On a level ridge, changes in the silhouette measure blade geometry,
      // not the ground texture or shading.
      ridge.position.z = -140;
      ridge.scale.set(100, 40, 1);
      ridgeCamera.fov = 12;
      ridgeCamera.position.set(0, 7, 0);
      ridgeCamera.lookAt(0, 7, -1);
      ridgeCamera.updateProjectionMatrix();
      render(0, ridgeScene, ridgeCamera);
      const levelRidge = pixels();
      render(0.35, ridgeScene, ridgeCamera);
      const defaultBlades = pixels();
      const bladeRidge = measureRidge(levelRidge, defaultBlades);
      settings.set('grassDensity', 60);
      render(0.35, ridgeScene, ridgeCamera);
      const denseBlades = pixels();
      settings.set('grassDensity', 24);
      let densitySilhouetteChanges = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 8; x < canvas.width - 8; x++) {
          if (isSky(levelRidge, x, y) && isSky(defaultBlades, x, y) !== isSky(denseBlades, x, y)) densitySilhouetteChanges++;
        }
      }
      // At a wide projected footprint, changing fine blade density must not
      // reshuffle the silhouette, but the broad canopy should still rise.
      ridge.position.z = -2500;
      ridge.scale.set(850, 300, 1);
      ridgeCamera.fov = 20;
      ridgeCamera.position.y = 45;
      ridgeCamera.updateProjectionMatrix();
      render(0, ridgeScene, ridgeCamera);
      const coarseBare = pixels();
      settings.set('globalDistantRelief', 80);
      render(0.35, ridgeScene, ridgeCamera);
      const coarseGrass = pixels();
      settings.set('grassDensity', 60);
      render(0.35, ridgeScene, ridgeCamera);
      const coarseDense = pixels();
      const coarseRidge = measureRidge(coarseBare, coarseGrass);
      let coarseDensityChanges = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          if (isSky(coarseBare, x, y) && isSky(coarseGrass, x, y) !== isSky(coarseDense, x, y)) coarseDensityChanges++;
        }
      }
      settings.apply({ grassDensity: 24, globalDistantRelief: 0 });

      // At normal FOV, look at a flat grass patch entirely beyond the old
      // 48 m shading fade. Measure contrast only inside the same surface in
      // both frames, so a moving silhouette cannot satisfy this check.
      ridge.position.z = -220;
      ridge.scale.set(280, 140, 1); // surface spans 80–360 m from the camera
      ridgeCamera.fov = 60;
      ridgeCamera.position.set(0, 20, 0);
      ridgeCamera.lookAt(0, 20, -1);
      ridgeCamera.updateProjectionMatrix();
      render(0, ridgeScene, ridgeCamera);
      const bareCanopy = pixels();
      render(0.35, ridgeScene, ridgeCamera);
      const shadedCanopy = pixels();
      let canopyPixels = 0, canopyContrast = 0;
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          if (isSky(bareCanopy, x, y) || isSky(shadedCanopy, x, y)) continue;
          const green = (y * canvas.width + x) * 4 + 1;
          canopyPixels++;
          if (Math.abs(bareCanopy[green] - shadedCanopy[green]) >= 4) canopyContrast++;
        }
      }
      const canopyChange = (a, b, signed = false) => {
        let total = 0;
        for (let y = 0; y < canvas.height; y++) {
          for (let x = 0; x < canvas.width; x++) {
            if (isSky(bareCanopy, x, y)) continue;
            const i = (y * canvas.width + x) * 4 + 1;
            const delta = b[i] - a[i];
            total += signed ? delta : Math.abs(delta);
          }
        }
        return total / canopyPixels;
      };
      settings.set('globalDistantRelief', 2);
      render(0.35, ridgeScene, ridgeCamera);
      const canopyBrightnessShift = canopyChange(shadedCanopy, pixels(), true);
      settings.set('globalDistantRelief', 0);
      settings.set('windSpeed', 10);
      const motionAt = (emphasis) => {
        settings.set('distantWind', emphasis);
        foliage.freezeWindAt(0);
        render(0.35, ridgeScene, ridgeCamera);
        const first = pixels();
        foliage.freezeWindAt(3.7);
        render(0.35, ridgeScene, ridgeCamera);
        return canopyChange(first, pixels());
      };
      const baseMotion = motionAt(0);
      const boostedMotion = motionAt(2);
      settings.apply({ windSpeed: 0, distantWind: 0 });

      // A deliberately steep coarse triangle with a valid material mask.
      // Its geometric normal must not override the terrain's grass decision.
      ridge.rotation.x = -Math.PI * 0.05;
      ridge.position.z = -200;
      ridge.scale.set(60, 60, 1);
      ridgeCamera.position.set(0, 0, 0);
      ridgeCamera.lookAt(0, 0, -1);
      render(0, ridgeScene, ridgeCamera);
      const facetFlat = countMarker(-0.000002);
      render(0.35, ridgeScene, ridgeCamera);
      const facetGrass = countMarker(-0.000002);

      // Pure material fixtures. With wind running and grass enabled globally,
      // neither the depth nor pixels of a static surface should animate.
      ridge.rotation.x = -Math.PI / 2;
      ridge.position.z = -5;
      ridge.scale.set(7, 4, 1);
      ridgeCamera.position.set(0, 2.6, 0);
      ridgeCamera.lookAt(0, 0, -5);
      settings.set('windSpeed', 13);
      const staticMaterials = {};
      const changed = (a, b) => {
        let count = 0;
        for (let i = 0; i < a.length; i += 4) {
          if (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2]) count++;
        }
        return count;
      };
      settings.apply({ windSpeed: 0, grassContact: 1, grassRebound: 0.5 });
      render(0.7, ridgeScene, ridgeCamera);
      const unpressed = pixels();
      foliage.setWalker(ridgeCamera.position.clone().set(0, 0, -5), 100);
      render(0.7, ridgeScene, ridgeCamera);
      const contactChange = changed(unpressed, pixels());
      foliage.setWalker(null, 101);
      render(0.7, ridgeScene, ridgeCamera);
      const slowRebound = changed(unpressed, pixels());
      settings.set('grassRebound', 12);
      render(0.7, ridgeScene, ridgeCamera);
      const fastRebound = changed(unpressed, pixels());
      const surfaceContact = {};
      for (const [name, slot] of [['snow', 1], ['dirt', 3]]) {
        const layerHeight = `${name}Height`, amount = `${name}Contact`, speed = `${name}Rebound`;
        settings.apply({ [layerHeight]: 0.7, [amount]: 1, [speed]: 0 });
        ridge.material.uniforms.uWeights.value = [0, 0, 0, 0];
        ridge.material.uniforms.uWeights.value[slot] = 1;
        foliage.setWalker(null, 0);
        render(0, ridgeScene, ridgeCamera);
        const clean = pixels();
        foliage.setWalker(ridgeCamera.position.clone().set(0, 0, -5), 1);
        render(0, ridgeScene, ridgeCamera);
        const footprint = pixels();
        foliage.setWalker(null, 400);
        ridgeCamera.position.x = 80;
        render(0, ridgeScene, ridgeCamera);
        ridgeCamera.position.x = 0;
        render(0, ridgeScene, ridgeCamera);
        const persisted = changed(footprint, pixels()) === 0;
        settings.set(speed, 0.001);
        render(0, ridgeScene, ridgeCamera);
        surfaceContact[name] = { pressed: changed(clean, footprint), persisted, fineRebound: changed(footprint, pixels()) };
        settings.set(layerHeight, 0);
      }
      foliage.setWalker(null, 0);
      settings.set('windSpeed', 13);
      for (const [i, key] of ['snowHeight', 'stoneHeight', 'dirtHeight'].entries()) {
        ridge.material.uniforms.uWeights.value = [0, 0, 0, 0];
        ridge.material.uniforms.uWeights.value[i + 1] = 1;
        render(0.7, ridgeScene, ridgeCamera);
        const noRelief = countMarker(-0.0005);
        settings.set(key, 0.35);
        foliage.freezeWindAt(0);
        render(0.7, ridgeScene, ridgeCamera);
        const first = pixels();
        const relief = countMarker(-0.0005);
        foliage.freezeWindAt(3.7);
        render(0.7, ridgeScene, ridgeCamera);
        const second = pixels();
        staticMaterials[key] = { occluded: noRelief - relief, changed: changed(first, second),
          depthChange: countMarker(-0.0005) - relief };
        settings.set(key, 0);
      }
      ridge.material.uniforms.uWeights.value = [1, 0, 0, 0];
      foliage.freezeWindAt(0);
      render(0.7, ridgeScene, ridgeCamera);
      const wind1 = pixels();
      const depth1 = countMarker(-0.005);
      foliage.freezeWindAt(3.7);
      render(0.7, ridgeScene, ridgeCamera);
      const windMotion = changed(wind1, pixels());
      const windDepth = Math.abs(countMarker(-0.005) - depth1);
      foliage.freezeWindAt(0);
      settings.apply({ globalDistantRelief: 200, distantWind: 2 });
      render(0.7, ridgeScene, ridgeCamera);
      const nearEmphasis = changed(wind1, pixels());
      settings.apply({ globalDistantRelief: 0, distantWind: 0, grassStiffness: 5 });
      render(0.7, ridgeScene, ridgeCamera);
      const grassStiffness = changed(wind1, pixels());
      settings.set('grassStiffness', 1);

      // Inspect real captured depth from above. Peaks must be present in
      // several world regions and moving the seed must change the ranges.
      const survey = camera.clone();
      survey.fov = 85;
      survey.position.set(0, 2200, 0);
      survey.up.set(0, 0, -1);
      survey.lookAt(0, 0, 0);
      survey.updateProjectionMatrix();
      const surveyAt = (seed) => {
        settings.apply({ terrainSeed: seed, mountainHeight: 670, mountainScale: 700, mountainDensity: 0.69,
          grassAmount: 0.6, dirtExposure: 0.3 });
        terrain.update(survey);
        render(0, scene, survey);
        probe.material.uniforms.uSurveyAltitude.value = survey.position.y;
        renderer.autoClear = false;
        renderer.render(probe, survey);
        renderer.autoClear = prevAutoClear;
        return pixels();
      };
      const a = surveyAt(3);
      const b = surveyAt(31);
      const regions = [0, 0, 0, 0];
      let alpineSnow = 0, invalidMasks = 0;
      const materialCounts = [0, 0, 0, 0];
      for (let y = 0; y < canvas.height; y++) {
        for (let x = 0; x < canvas.width; x++) {
          const i = (y*canvas.width + x)*4;
          if (a[i+2] === 255 || b[i+2] === 255) invalidMasks++;
          const material = Math.round(a[i+2] / 51) - 1;
          if (material >= 0 && material < materialCounts.length) materialCounts[material]++;
          if (a[i] > 127) {
            regions[(x >= canvas.width / 2 ? 1 : 0) + (y >= canvas.height / 2 ? 2 : 0)]++;
            if (a[i+1] > 127) alpineSnow++;
          }
        }
      }
      const seededPeakChange = changed(a, b);
      probe.material.uniforms.uSurveyAltitude.value = 0;

      // Look down on a flat outer ring and sample just inside its edge. The
      // old forced horizon fade painted this pixel sky blue even at zero fog.
      const beforeHaze = settings.snapshot();
      settings.apply({ terrainRange: 0.25, terrainAmplitude: 0, mountainHeight: 0, snowCoverage: 0 });
      survey.position.y = 700;
      survey.fov = 150;
      survey.updateProjectionMatrix();
      terrain.update(survey);
      const halfWidth = survey.position.y * survey.aspect * Math.tan(survey.fov * Math.PI / 360);
      const edgeX = Math.floor(canvas.width * 0.5 * (1 + 2036 / halfWidth));
      const edgePixel = (Math.floor(canvas.height / 2) * canvas.width + edgeX) * 4;
      const edgeColor = (density) => {
        settings.set('fogDensity', density);
        terrain.update(survey);
        render(0, scene, survey);
        return pixels().slice(edgePixel, edgePixel + 3);
      };
      const clearEdge = edgeColor(0);
      const lightEdge = edgeColor(0.000025);
      const hazyEdge = edgeColor(0.0006);
      terrain.group.visible = false;
      const skyColor = edgeColor(0);
      terrain.group.visible = true;
      const skyDifference = (color) => color.reduce((sum, channel, i) => sum + Math.abs(channel - skyColor[i]), 0);
      const horizonHaze = [clearEdge, lightEdge, hazyEdge].map(skyDifference);
      settings.apply({ ...beforeHaze, mountainHeight: 0, grassAmount: 1, dirtExposure: 0, windSpeed: 0 });
      const coverView = camera.clone();
      coverView.position.set(6, 2.7, 20);
      coverView.lookAt(10, 0.1, 12);
      terrain.update(coverView);
      render(0, scene, coverView);
      const bareMeadow = pixels();
      const defaultTint = settings.get('grassTint');
      settings.set('grassTint', 0x9245b6);
      terrain.update(coverView);
      render(0, scene, coverView);
      const tintedGrass = changed(bareMeadow, pixels());
      settings.set('grassTint', defaultTint);
      terrain.update(coverView);
      render(0, scene, coverView);
      const bareDepth = countMarker(-0.0005);
      const species = {};
      for (const prefix of ['fescue', 'tallGrass', 'wildflower']) {
        const amount = `${prefix}Amount`, variation = `${prefix}Variation`, stiffness = `${prefix}Stiffness`;
        settings.apply({ [amount]: 0.85, [variation]: 0 });
        render(0, scene, coverView);
        const uniform = pixels();
        const occluded = bareDepth - countMarker(-0.0005);
        settings.set(variation, 0.55);
        render(0, scene, coverView);
        const variationPixels = changed(uniform, pixels());
        settings.apply({ windSpeed: 11, [stiffness]: 0.2 });
        render(0, scene, coverView);
        const soft = pixels();
        settings.set(stiffness, 5);
        render(0, scene, coverView);
        species[prefix] = { visible: changed(bareMeadow, uniform), variation: variationPixels, occluded,
          stiffness: changed(soft, pixels()) };
        settings.apply({ [amount]: 0, windSpeed: 0 });
      }
      settings.set('dirtExposure', 1);
      terrain.update(coverView);
      render(0, scene, coverView);
      const bareDirt = pixels();
      settings.apply({ fescueAmount: 1, tallGrassAmount: 1, wildflowerAmount: 1 });
      render(0, scene, coverView);
      const coverOnDirt = changed(bareDirt, pixels());

      // Each type should respond to the same global distant height control.
      settings.apply({ fescueAmount: 0, tallGrassAmount: 0, wildflowerAmount: 0 });
      ridge.position.z = -350;
      ridge.scale.set(100, 100, 1);
      ridgeCamera.position.set(0, 8, 0);
      ridgeCamera.lookAt(0, 0, -360);
      ridgeCamera.fov = 12;
      ridgeCamera.updateProjectionMatrix();
      const speciesBoost = {};
      for (const prefix of ['fescue', 'tallGrass', 'wildflower']) {
        const amount = `${prefix}Amount`;
        settings.apply({ [amount]: 1, globalDistantRelief: 0 });
        render(0, ridgeScene, ridgeCamera);
        const unboosted = pixels();
        settings.set('globalDistantRelief', 20);
        render(0, ridgeScene, ridgeCamera);
        speciesBoost[prefix] = changed(unboosted, pixels());
        settings.apply({ [amount]: 0, globalDistantRelief: 0 });
      }
      // Check local profile sampling with two captures that differ only in biome ID.
      settings.apply({ biomesEnabled: 1, 'wetland.grassHeight': 1, 'wetland.fescueAmount': 0,
        'wetland.tallGrassAmount': 0, 'wetland.wildflowerAmount': 0, 'wetland.windSpeed': 0, globalDistantRelief: 0 });
      render(0, ridgeScene, ridgeCamera);
      const meadowOnly = pixels();
      ridge.material.uniforms.uFixtureBiome.value = 2;
      render(0, ridgeScene, ridgeCamera);
      const wetlandCalm = pixels();
      const localProfileChange = changed(meadowOnly, wetlandCalm);
      // The fixture is Wetland, but the eye is still in the starting Meadow.
      settings.set('wetland.windSpeed', 13);
      render(0, ridgeScene, ridgeCamera);
      const surfaceWindChange = changed(wetlandCalm, pixels());
      settings.set('windSpeed', 13);
      render(0, ridgeScene, ridgeCamera);
      const viewWindChange = changed(wetlandCalm, pixels());

      // Particle drift is integrated in the same GPU lookup, not reset when
      // the camera switches profiles. Read the two packed texels for a test.
      const windPass = foliage.viewWind;
      const windCamera = ridgeCamera.clone();
      const readWind = (seconds) => {
        windPass.update(renderer, windCamera, seconds);
        const packed = new Uint8Array(8);
        renderer.readRenderTargetPixels(windPass.targets[windPass.current], 0, 0, 2, 1, packed);
        const meters = (i) => (packed[i] * 65536 + packed[i + 1] * 256 + packed[i + 2]) / 262144;
        return { biome: packed[3], x: meters(0), z: meters(4) };
      };
      settings.apply({ windSpeed: 10, windDirection: 90 });
      const originWind = readWind(0);
      const meadowDrift = readWind(1);
      let crossed = meadowDrift;
      for (let i = 0; i < 25 && crossed.biome === 0; i++) {
        windCamera.position.set(550 + (i % 5) * 360, 8, 550 + Math.floor(i / 5) * 360);
        crossed = readWind(0);
      }
      const otherBiome = ['meadow', 'steppe', 'wetland', 'highland'][crossed.biome];
      if (crossed.biome > 0 && otherBiome) settings.apply({
        [`${otherBiome}.windSpeed`]: 15, [`${otherBiome}.windDirection`]: 0,
      });
      const crossedDrift = readWind(1);
      const travelDelta = (end, start) => (end - start + 64) % 64;
      const windTravel = { originWind, meadowDrift, crossed, crossedDrift,
        meadowX: travelDelta(meadowDrift.x, originWind.x), otherZ: travelDelta(crossedDrift.z, crossed.z) };

      // The global boost must also lift each non-foliage material.
      ridgeCamera.fov = 0.8;
      ridgeCamera.position.set(0, 5, 0);
      ridgeCamera.lookAt(0, 5, -1);
      ridgeCamera.updateProjectionMatrix();
      ridge.position.z = -2000;
      ridge.scale.set(50, 500, 1);
      const materialBoosts = {};
      for (const [i, name] of ['snow', 'stone', 'dirt'].entries()) {
        const height = `wetland.${name}Height`;
        ridge.material.uniforms.uWeights.value = [0, 0, 0, 0];
        ridge.material.uniforms.uWeights.value[i + 1] = 1;
        settings.set(height, 0.7);
        render(0, ridgeScene, ridgeCamera);
        const normal = pixels();
        settings.set('globalDistantRelief', 20);
        render(0, ridgeScene, ridgeCamera);
        materialBoosts[name] = changed(normal, pixels());
        settings.apply({ [height]: 0, globalDistantRelief: 0 });
      }

      // Read the biome-ID MRT directly from a full-world survey. Compare two seeds.
      const { width, height } = canvas;
      const gl = renderer.getContext();
      survey.position.set(0, 1650, 0);
      survey.fov = 92;
      survey.updateProjectionMatrix();
      const biomeIds = (seed) => {
        settings.apply({ terrainSeed: seed, terrainRange: 1, biomesEnabled: 1, biomeScale: 340 });
        terrain.update(survey);
        render(0, scene, survey);
        const ids = new Uint8Array(width * height * 4);
        renderer.setRenderTarget(foliage.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT2);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, ids);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        renderer.setRenderTarget(null);
        return ids;
      };
      const regionsA = biomeIds(3), regionsB = biomeIds(31);
      const biomeCounts = [0, 0, 0, 0];
      let seedBiomeChanges = 0, overlapPixels = 0, neighborPatches = 0;
      for (let i = 0; i < regionsA.length; i += 4) {
        if (!regionsA[i + 3]) continue;
        biomeCounts[regionsA[i]]++;
        if (regionsA[i] !== regionsB[i]) seedBiomeChanges++;
        if (regionsA[i + 1]) {
          overlapPixels++;
          if (regionsA[i] === regionsA[i + 2]) neighborPatches++;
        }
      }
      const added = settings.addBiome('Biome field fixture', 2);
      const extraRegions = biomeIds(3);
      if (added !== null) settings.removeBiome(added);
      const removedRegions = biomeIds(3);
      let addedBiomePixels = 0, removedBiomeDifferences = 0;
      for (let i = 0; i < extraRegions.length; i += 4) {
        if (extraRegions[i + 3] && extraRegions[i] === added) addedBiomePixels++;
        if (removedRegions[i] !== regionsA[i]) removedBiomeDifferences++;
      }
      settings.apply(beforeHaze);
      terrain.update(survey);
      return {
        behind, flat, short, tall, distantFlat, distantGrass, distantRidge, maxExpectedRise, boostedRidge, extremeRidge, midRidge,
        contactChange, slowRebound, fastRebound, surfaceContact,
        bladeRidge, densitySilhouetteChanges, coarseRidge, coarseDensityChanges, canopyPixels, canopyContrast, canopyBrightnessShift,
        baseMotion, boostedMotion, nearEmphasis, grassStiffness, facetFlat, facetGrass,
        staticMaterials, windMotion, windDepth, regions, alpineSnow, seededPeakChange, invalidMasks, materialCounts,
        horizonHaze, species, speciesBoost, coverOnDirt, localProfileChange, viewWindChange, surfaceWindChange, windTravel,
        materialBoosts, biomeCounts, seedBiomeChanges, overlapPixels, neighborPatches, tintedGrass, addedBiomePixels, removedBiomeDifferences,
      };
    } finally {
      terrain.group.visible = true;
      foliage.freezeWindAt(null);
      renderer.autoClear = prevAutoClear;
      probe.material.dispose();
      ridge.material.dispose();
    }
  });
  const result = JSON.stringify(depth);
  assert.equal(depth.behind, 0, `Blit must occlude the marker behind terrain: ${result}`);
  assert.ok(depth.flat > 1000, `Marker should draw in front of flat terrain: ${result}`);
  assert.ok(depth.flat - depth.short > 100, `Short grass should write nearer depth: ${result}`);
  assert.ok(depth.short - depth.tall > 100, `Tall grass should write nearer depth than short grass: ${result}`);
  assert.ok(depth.distantFlat - depth.distantGrass > 1000, `Grass must write displaced depth kilometers away: ${result}`);
  const { distantRidge, bladeRidge } = depth;
  assert.ok(distantRidge.ridgeColumns > 500, `The distant ridge fixture must be visible: ${result}`);
  assert.ok(distantRidge.extendedColumns > 0.95 * distantRidge.ridgeColumns, `Grass must visibly extend the distant ridge: ${result}`);
  assert.equal(distantRidge.detachedPixels, 0, `Grass must not create detached speckles above the ridge: ${result}`);
  assert.ok(distantRidge.maxRise <= depth.maxExpectedRise, `Unboosted grass must not exceed its projected height at the ridge: ${result}`);
  assert.ok(depth.boostedRidge.maxRise > distantRidge.maxRise && depth.boostedRidge.detachedPixels === 0,
    `Distant SSDM emphasis must strengthen the silhouette without detaching grass: ${result}`);
  assert.ok(depth.extremeRidge.maxRise > 2 * depth.boostedRidge.maxRise,
    `The upper end of distant SSDM must allow much taller silhouettes: ${result}`);
  assert.ok(depth.midRidge.maxRise > depth.boostedRidge.maxRise && depth.extremeRidge.maxRise > depth.midRidge.maxRise + 5,
    `The boost should keep growing past the mid-distance ridge: ${result}`);
  assert.ok(depth.coarseRidge.extendedColumns > 500 && depth.coarseRidge.detachedPixels === 0 && depth.coarseDensityChanges === 0,
    `An unresolved canopy should retain a connected silhouette without fine-grain aliasing: ${result}`);
  assert.ok(Math.abs(depth.canopyBrightnessShift) < 2,
    `Distant SSDM height boost must not noticeably change canopy brightness: ${result}`);
  assert.ok(depth.boostedMotion > depth.baseMotion * 1.10, `Distant wind must show stronger motion across the canopy: ${result}`);
  assert.equal(depth.nearEmphasis, 0, `Distance emphasis must leave close-up rendering alone: ${result}`);
  assert.ok(depth.grassStiffness > 1000, `Regular grass stiffness must change its wind response: ${result}`);
  assert.ok(depth.contactChange > 1000 && depth.slowRebound > depth.fastRebound + 100,
    `Foot contact must depress relief and the rebound control must affect recovery: ${result}`);
  for (const [material, { pressed, persisted, fineRebound }] of Object.entries(depth.surfaceContact)) {
    assert.ok(pressed > 100 && persisted && fineRebound > 100,
      `${material} should deform, retain footprints at zero rebound, and respond to a 0.001 rate: ${result}`);
  }
  assert.ok(bladeRidge.ridgeColumns > 500 && bladeRidge.minRise > 0 &&
    bladeRidge.maxRise - bladeRidge.minRise >= 2 && bladeRidge.detachedPixels === 0,
    `Distant blades must vary the ridge height without detached pixels: ${result}`);
  assert.ok(depth.densitySilhouetteChanges > 25, `Blade density must affect distant geometry, not just color: ${result}`);
  assert.ok(depth.canopyPixels > 10000 && depth.canopyContrast > 0.08 * depth.canopyPixels,
    `The distant grass canopy must retain visible contrast at normal FOV: ${result}`);
  assert.ok(depth.facetFlat - depth.facetGrass > 1000, `A coarse triangle must not suppress grass from the material mask: ${result}`);
  for (const [key, material] of Object.entries(depth.staticMaterials)) {
    assert.ok(material.occluded > 1000, `${key} must independently write displaced depth: ${result}`);
    assert.equal(material.changed, 0, `${key} should not move in the wind: ${result}`);
    assert.equal(material.depthChange, 0, `${key} depth must stay fixed in the wind: ${result}`);
  }
  assert.ok(depth.windMotion > 1000 && depth.windDepth > 100, `Wind must bend and change grass height: ${result}`);
  assert.ok(depth.regions.filter((count) => count > 1000).length >= 3 && depth.seededPeakChange > 10000,
    `Seeded mountains must occur in multiple world regions: ${result}`);
  assert.ok(depth.alpineSnow > 1000, `Procedural mountains must feed a snow mask to the SSDM pass: ${result}`);
  assert.equal(depth.invalidMasks, 0, `Each terrain pixel must have exactly one material; sky must have none: ${result}`);
  assert.ok(depth.materialCounts.every((count) => count > 1000), `The survey must cover all four materials: ${result}`);
  const [clear, light, hazy] = depth.horizonHaze;
  assert.ok(clear > 50 && clear > light && light > 50 && hazy <= 1,
    `Zero haze must reveal the outer terrain, while increasing haze fades it into the sky: ${result}`);
  for (const [name, { visible, variation, occluded, stiffness }] of Object.entries(depth.species)) {
    assert.ok(visible > 500 && variation > 0.05 * visible, `${name} must render and respond to height variation: ${result}`);
    assert.ok(occluded > 100, `${name} must write displaced depth with regular grass relief disabled: ${result}`);
    assert.ok(stiffness > 25, `${name} stiffness must change its own wind response: ${result}`);
  }
  for (const [name, boosted] of Object.entries(depth.speciesBoost)) {
    assert.ok(boosted > 100, `${name} must respond to the global distance height boost: ${result}`);
  }
  assert.equal(depth.coverOnDirt, 0, `Meadow plants should not grow on bare dirt: ${result}`);
  assert.ok(depth.localProfileChange > 1000, `The captured biome ID must select its own foliage preset: ${result}`);
  assert.ok(depth.viewWindChange > 1000 && depth.surfaceWindChange === 0,
    `Wind must use the camera's Meadow profile even over a Wetland surface: ${result}`);
  const { originWind, meadowDrift, crossed, meadowX, otherZ } = depth.windTravel;
  assert.ok(originWind.biome === 0 && Math.abs(meadowX - 2.95) < 0.0001 && crossed.biome !== 0 &&
    crossed.x === meadowDrift.x && crossed.z === meadowDrift.z && Math.abs(otherZ - 4.15) < 0.0001,
  `Particles should share the camera's wind and keep continuous travel across biomes: ${result}`);
  assert.ok(depth.overlapPixels > 1000 && depth.neighborPatches > 100,
    `Biome borders should include interleaved patches of neighboring profiles: ${result}`);
  assert.ok(depth.tintedGrass > 1000, `Grass tint must recolor the terrain capture: ${result}`);
  assert.ok(depth.addedBiomePixels > 1000 && depth.removedBiomeDifferences === 0,
    `Added biomes must occupy seeded regions and removal must restore the original distribution: ${result}`);
  assert.ok(depth.biomeCounts.every((count) => count > 1000) && depth.seedBiomeChanges > 10000,
    `World regions must be diverse and seeded: ${result}`);
  for (const [name, raised] of Object.entries(depth.materialBoosts)) {
    assert.ok(raised > 100, `${name} must respond to the global distance height boost: ${result}`);
  }
  return result;
}
