import assert from 'node:assert/strict';

export async function checkTreeProfiles(page) {
  const result = await page.evaluate(() => {
    const { cam, renderer, terrain, forest } = window.__kyzen;
    const { settings } = terrain;
    const original = settings.snapshot(), roster = settings.biomes.map((slot) => ({ ...slot }));
    const labels = settings.treeLabels.map((row) => [...row]);
    const unassigned = settings.unassignedTrees;
    const pose = cam.getPose();
    const frame = () => { terrain.update(renderer.camera); renderer.render(); };
    const checkSizeLod = () => {
      // Draw the same planted root alone in each pass. Changing its profile
      // dimensions should switch representations without moving the camera.
      const gpu = renderer.renderer;
      const [near, cards] = forest.batches;
      const ground = forest.cache.target;
      const bytes = new Uint8Array(ground.width * ground.height * 4);
      gpu.readRenderTargetPixels(ground, 0, 0, ground.width, ground.height, bytes);
      const sizes = forest.uniforms.uTreeSize.value;
      const extents = forest.uniforms.uTreeMeshExtent.value;
      let index = 0;
      for (; index < near.count; index++) {
        const id = near.fade.array[index * 3 + 2];
        if (bytes[id * 4 + 3] > 0 && bytes[id * 4] < 129) break;
      }
      if (index === near.count) return false;
      const instance = near.trees.array.slice(index * 4, index * 4 + 4);
      const id = near.fade.array[index * 3 + 2];
      const tag = bytes[id * 4 + 3] - 1;
      const floor = (bytes[id * 4] * 65536 + bytes[id * 4 + 1] * 256 + bytes[id * 4 + 2]) / 1024 - 8192;
      const size = sizes[tag], originalSize = size.clone(), eye = forest.eye.clone();
      const { mesh: tree, capture } = forest.nearBatches[size.z], card = cards.mesh;
      const extent = extents[size.z];
      const [x, z, h, w] = instance;
      const height = h * extent.x;
      const distance = 40 * forest.uniforms.uTreeLodScale.value * Math.min(height * 2.5, w * extent.y * 2);
      const worldX = x + forest.origin.x, worldZ = z + forest.origin.y;
      const camera = renderer.camera.clone();
      camera.aspect = 16 / 9;
      camera.updateProjectionMatrix();
      camera.position.set(worldX + distance, floor + height * 0.65, worldZ);
      camera.lookAt(worldX, floor + height * 0.5, worldZ);
      camera.updateMatrixWorld(true);
      const target = ground.clone();
      target.setSize(192, 108);
      const prevTarget = gpu.getRenderTarget(), prevClear = gpu.getClearAlpha(), prevAuto = gpu.autoClear;
      const restore = [];
      const setFirst = (attribute, data) => {
        const original = attribute.array.slice(0, data.length);
        const write = (values) => {
          attribute.array.set(values);
          attribute.clearUpdateRanges();
          attribute.addUpdateRange(0, values.length);
          attribute.needsUpdate = true;
        };
        write(data);
        restore.push(() => write(original));
      };
      const drawPixels = (mesh) => {
        gpu.clear(true, true, false);
        mesh.material.uniformsNeedUpdate = true;
        gpu.render(mesh, camera);
        const pixels = new Uint8Array(192 * 108 * 4);
        gpu.readRenderTargetPixels(target, 0, 0, 192, 108, pixels);
        return pixels;
      };
      const draw = (mesh) => drawPixels(mesh).some((byte, j) => j % 4 === 3 && byte > 0);
      try {
        forest.eye.copy(camera.position);
        for (const [mesh, batch] of [[tree, near], [card, cards]]) {
          const count = mesh.geometry.instanceCount, visible = mesh.visible;
          restore.push(() => { mesh.geometry.instanceCount = count; mesh.visible = visible; });
          mesh.geometry.instanceCount = 1;
          mesh.visible = true;
          setFirst(batch.trees, instance);
          setFirst(batch.fade, [0.5, 1, id]);
        }
        gpu.setRenderTarget(target);
        gpu.setClearAlpha(0);
        gpu.autoClear = false;
        size.x = size.y = 0.25;
        const small = draw(card) && !draw(tree);
        size.x = 2.5;
        const tall = draw(tree) && !draw(card);
        size.x = 0.25;
        size.y = 2;
        const wide = draw(tree) && !draw(card);
        // Keep the render camera fixed so changes come only from LOD. Probe
        // both sides of the midpoint (the old pixel fade drew both here).
        size.x = size.y = 1;
        const span = Math.max(height, w * extent.y) * forest.uniforms.uTreeLodScale.value;
        forest.eye.set(worldX + 62 * span, floor + height * 0.5, worldZ);
        const beforeSwitch = draw(tree) && !draw(card);
        forest.eye.x = worldX + 64 * span;
        const afterSwitch = draw(card) && !draw(tree);
        // Use this same root as the only surface in the SSDM capture. With
        // no terrain or other plants, changed pixels must come from the tree.
        size.copy(originalSize);
        camera.position.set(worldX + 8, floor + height * 0.64, worldZ);
        camera.lookAt(worldX, floor + height * 0.55, worldZ);
        camera.updateMatrixWorld(true);
        forest.eye.copy(camera.position);
        const foliage = renderer.foliage;
        const profile = forest.reliefUniforms.uTreeRelief.value[tag];
        const savedProfile = profile.clone(), gridVisible = foliage.grid.visible, captureVisible = capture.visible;
        restore.push(() => { profile.copy(savedProfile); foliage.grid.visible = gridVisible; capture.visible = captureVisible; });
        foliage.grid.visible = capture.visible = true;
        const scene = new renderer.scene.constructor();
        const probe = { hasSsdmCapture: true, hasSsdmRelief: true, reliefUniforms: forest.reliefUniforms,
          treeWind: forest.treeWind, renderCapture: () => gpu.render(capture, camera) };
        const shot = () => {
          foliage.renderToScreen(gpu, scene, camera, 0, probe);
          const gl = gpu.getContext(), w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
          const pixels = new Uint8Array(w * h * 4);
          gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          return pixels;
        };
        profile.set(0, 0, 4, 2);
        const flat = shot();
        profile.set(0.65, 0, 7, 1.2);
        const leaf = shot();
        profile.w = 0;
        const leafGeometryOnly = shot();
        // Aim closer to the trunk for the bark material; keep its displacement
        // fixed while changing shading to exercise the high-frequency texture.
        camera.position.set(worldX + 5, floor + height * 0.23, worldZ);
        camera.lookAt(worldX, floor + height * 0.23, worldZ);
        camera.updateMatrixWorld(true);
        profile.set(0, 0.2, 7, 0);
        const barkGeometryOnly = shot();
        profile.w = 1.2;
        const bark = shot();
        const changed = (a, b) => {
          let pixels = 0;
          for (let j = 0; j < a.length; j += 4) {
            if (Math.max(Math.abs(a[j] - b[j]), Math.abs(a[j+1] - b[j+1]), Math.abs(a[j+2] - b[j+2])) > 3) pixels++;
          }
          return pixels;
        };
        // Apply a known bend to every capture vertex and move the camera by
        // the same amount. The visible material should not slide over the tree.
        const biome = Math.floor(tag / (sizes.length / settings.biomes.length));
        const wind = forest.treeWind[biome], motion = forest.uniforms.uTreeWindMotion.value[biome];
        const savedWind = wind.clone(), savedMotion = motion.clone();
        const shader = capture.material.vertexShader;
        restore.push(() => {
          wind.copy(savedWind); motion.copy(savedMotion);
          capture.material.vertexShader = shader; capture.material.needsUpdate = true;
        });
        wind.set(1, 0, 0, 0);
        motion.set(0, 0);
        profile.set(0.65, 0.2, 7, 1.2);
        const rest = shot();
        const hook = 'float meshBend = swayAmount * bendHeight * bendHeight;';
        if (!shader.includes(hook)) throw new Error('Tree bend capture shader changed');
        capture.material.vertexShader = shader.replace(hook, `${hook} meshBend += 0.25;`);
        capture.material.needsUpdate = true;
        camera.position.x += 0.25;
        camera.updateMatrixWorld(true);
        const compensated = shot();
        probe.treeWind = forest.treeWind.map(direction => direction.clone().set(0, 0, 0, 0));
        const uncompensated = shot();
        const stable = changed(rest, compensated), slid = changed(rest, uncompensated);
        capture.material.vertexShader = shader;
        capture.material.needsUpdate = true;
        probe.treeWind = forest.treeWind;
        camera.position.x -= 0.25;
        camera.updateMatrixWorld(true);
        foliage.grid.visible = false;
        const silhouetteReference = shot();
        foliage.grid.visible = true;
        const silhouetteWithRelief = shot();
        const captureIds = new Uint8Array(silhouetteWithRelief.length);
        const gl = gpu.getContext();
        gpu.setRenderTarget(foliage.fbo);
        gl.readBuffer(gl.COLOR_ATTACHMENT2);
        gl.readPixels(0, 0, foliage.fbo.width, foliage.fbo.height, gl.RGBA, gl.UNSIGNED_BYTE, captureIds);
        gl.readBuffer(gl.COLOR_ATTACHMENT0);
        gpu.setRenderTarget(null);
        const cleanSilhouette = !silhouetteWithRelief.some((value, i) => {
          const code = captureIds[i - (i % 4) + 3];
          return code !== 64 && code !== 128 && value !== silhouetteReference[i];
        });
        // Test the distant material independently of the displacement grid.
        const medium = Math.max(40, Math.max(height * size.x, w * extent.y * size.y) * forest.uniforms.uTreeLodScale.value * 44);
        camera.position.set(worldX + medium, floor + height * 0.55, worldZ);
        camera.lookAt(worldX, floor + height * 0.52, worldZ);
        camera.updateMatrixWorld(true);
        // Keep the mesh selected while probing its material. Low raster
        // scales can legitimately make this tree a card at the test distance.
        forest.eye.set(worldX, camera.position.y, worldZ);
        foliage.grid.visible = false;
        profile.set(0.65, 0.2, 7, 0);
        const remotePlain = shot();
        profile.w = 1.2;
        const remoteTextured = shot();
        // Force the same tree across the representation handoff without
        // changing screen size, so we can isolate its impostor materials.
        forest.eye.x = worldX + Math.max(120, medium * 4);
        gpu.setRenderTarget(target);
        profile.set(0, 0, 7, 1.2);
        const plainCard = drawPixels(card);
        profile.x = 0.65;
        const leafCard = drawPixels(card);
        profile.set(0, 0.2, 7, 1.2);
        const barkCard = drawPixels(card);
        const texturedImpostor = changed(plainCard, leafCard) > 20 && changed(plainCard, barkCard) > 5 &&
          plainCard.every((value, i) => i % 4 !== 3 || (value === leafCard[i] && value === barkCard[i]));
        camera.position.set(worldX + height * 350, floor + height * 0.55, worldZ);
        camera.lookAt(worldX, floor + height * 0.5, worldZ);
        camera.updateMatrixWorld(true);
        forest.eye.copy(camera.position);
        const noSubpixelSpecks = !draw(card);
        return { sizeBasedLod: small && tall && wide, cleanHandoff: beforeSwitch && afterSwitch,
          treeSsdm: changed(flat, leafGeometryOnly) > 30, leafTexture: changed(leaf, leafGeometryOnly) > 30,
          barkTexture: changed(bark, barkGeometryOnly) > 30, anchoredTextures: slid > 100 && stable < slid * 0.25,
          distantTreeMaterial: changed(remotePlain, remoteTextured) > 40, cleanSilhouette, texturedImpostor, noSubpixelSpecks };
      } finally {
        size.copy(originalSize);
        forest.eye.copy(eye);
        for (const fn of restore.reverse()) fn();
        gpu.setRenderTarget(prevTarget);
        gpu.setClearAlpha(prevClear);
        gpu.autoClear = prevAuto;
        target.dispose();
      }
    };
    try {
      document.querySelector('[data-view-preset="jungle-ground"]').click();
      if (!settings.biomes[0].active || !settings.biomes[1].active) throw new Error('Expected Meadow and Dry Steppe');
      settings.set('forestEnabled', 1, false);
      settings.set('sunShadows', 0, false);
      frame();
      const { sizeBasedLod = false, cleanHandoff = false, treeSsdm = false, leafTexture = false, barkTexture = false, anchoredTextures = false, distantTreeMaterial = false, cleanSilhouette = false, texturedImpostor = false, noSubpixelSpecks = false } = checkSizeLod() || {};
      document.querySelector('[data-settings-tab="Trees"]').click();
      const group = document.querySelector('#kyzen-panel-trees');
      group.querySelector('[data-add-tree]').click();
      let tree = group.querySelector('[data-tree-profile][open]');
      const name = tree.querySelector('[data-tree-name]');
      name.value = 'Bent fan oak';
      name.dispatchEvent(new Event('change'));
      const row = (name = 'Bent fan oak') => group.querySelector(`[data-tree-profile="${name}"]`);
      const assign = (biome, name) => row(name).querySelector(`[data-tree-biome="${biome}"]`).click();
      assign(0);
      tree = row();
      const slot = settings.treeLabels[0].indexOf('Bent fan oak');
      const setControl = (field, value, name) => {
        const input = row(name).querySelector(`[data-tree-field="${field}"] input, [data-tree-field="${field}"] select`);
        input.value = String(value);
        input.dispatchEvent(new Event(field.endsWith('Scale') ? 'input' : 'change'));
      };
      const sizes = forest.uniforms.uTreeSize.value;
      const slotCount = sizes.length / settings.biomes.length;
      const layer = (tag) => sizes[tag].z;
      const asset = (tag) => [...forest.treeAssets.values()][layer(tag)];
      const frameSize = () => asset(slot).tree.index.count;
      frame();
      const oldCount = frameSize(), oldAtlas = forest.atlas, oldAsset = asset(slot);
      setControl('Branches', 11);
      setControl('Bend', 1.8);
      setControl('Leaves', 4);
      setControl('Thickness', 1.7);
      setControl('BranchStart', 0.28);
      setControl('CrownTaper', 0.8);
      setControl('HeightScale', 1.5);
      setControl('CrownScale', 1.25);
      frame();
      const rebaked = forest.atlas !== oldAtlas && asset(slot) !== oldAsset && frameSize() > oldCount;
      const dimensions = sizes[slot].toArray().slice(0, 2);
      const atlasBeforeRelief = forest.atlas;
      const leafRelief = tree.querySelector('[data-tree-relief] [name$="LeafRelief"]');
      leafRelief.value = '0.38';
      leafRelief.dispatchEvent(new Event('input'));
      frame();
      const reliefIsLive = forest.atlas === atlasBeforeRelief && forest.reliefUniforms.uTreeRelief.value[slot].x === 0.38;
      const previousTarget = settings.treeShape(1, 0);
      assign(1);
      frame();
      const copySlot = settings.treeLabels[1].indexOf('Bent fan oak');
      const copyShape = settings.treeShape(1, copySlot);
      const sharedBake = layer(slot) === layer(slotCount + copySlot);
      const copied = copySlot > 0 && copyShape.branches === 11 && copyShape.leaves === 4 && copyShape.bend === 1.8 &&
        copyShape.thickness === 1.7 && copyShape.branchStart === 0.28 && copyShape.crownTaper === 0.8 && settings.treeValue(1, copySlot, 'HeightScale') === 1.5 &&
        JSON.stringify(settings.treeShape(1, 0)) === JSON.stringify(previousTarget);
      const saved = JSON.parse(localStorage.getItem('kyzen.engine.settings.v1'));
      const persisted = saved.treeLabels[1][copySlot] === 'Bent fan oak' && saved['steppe.treeCustom1Branches'] === 11 && saved['steppe.treeCustom1LeafRelief'] === 0.38;
      row().querySelector('[data-duplicate-tree]').click();
      const copyName = 'Bent fan oak copy';
      assign(1, copyName);
      const duplicate = settings.treeLabels[1].indexOf(copyName);
      setControl('Branches', 8, copyName);
      setControl('HeightScale', 1.7);
      const linked = settings.treeShape(0, slot).branches === 11 && settings.treeShape(1, copySlot).branches === 11 &&
        settings.treeValue(0, slot, 'HeightScale') === 1.7 && settings.treeValue(1, copySlot, 'HeightScale') === 1.7 &&
        settings.treeValue(1, duplicate, 'HeightScale') === 1.5 && row().querySelectorAll('[data-tree-biome]:checked').length === 2;
      assign(0);
      const independent = !settings.treeValue(0, slot, 'Enabled') && settings.treeValue(1, copySlot, 'Enabled') === 1 &&
        settings.treeShape(1, duplicate).branches === 8 && settings.treeShape(1, copySlot).branches === 11;
      assign(1);
      const parked = JSON.parse(localStorage.getItem('kyzen.engine.settings.v1')).parkedTrees.some(({ name }) => name === 'Bent fan oak');
      const noInlineBiomeSelector = !document.querySelector('[data-biome-section] [data-tree-biome]');
      const migrated = settings.parseSnapshot({ treeCustom1Template: 1, treeCustom1HeightScale: 1.5, treeCustom1Leaves: 0 });
      const noTemplates = !tree.querySelector('[name$="Template"]') && !group.querySelector('select[aria-label*="template"]') &&
        migrated.treeCustom1HeightScale === 1.5 * 1.18 && migrated.treeCustom1Leaves === 3 && migrated.treeCustom1CrownTaper === 0.88;
      return { rebaked, dimensions, copied, sharedBake, persisted, independent, linked, parked, noInlineBiomeSelector, noTemplates, sizeBasedLod, cleanHandoff, treeSsdm, leafTexture, barkTexture, anchoredTextures, distantTreeMaterial, cleanSilhouette, texturedImpostor, noSubpixelSpecks, reliefIsLive };
    } finally {
      settings.apply(original, roster, labels, unassigned);
      cam.setPose(pose);
      frame();
    }
  });
  assert.deepEqual(result, { rebaked: true, dimensions: [1.5, 1.25], copied: true, sharedBake: true,
    persisted: true, independent: true, linked: true, parked: true, noInlineBiomeSelector: true, noTemplates: true, sizeBasedLod: true, cleanHandoff: true, treeSsdm: true, leafTexture: true, barkTexture: true, anchoredTextures: true, distantTreeMaterial: true, cleanSilhouette: true, texturedImpostor: true, noSubpixelSpecks: true, reliefIsLive: true });
  return JSON.stringify(result);
}
