// Compare the native value-only GLSL to browser GLSL on the SAME driver.
// This is a formula/fixture check, not a cross-driver or Vulkan image comparison.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer';

const read = path => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
function glsl(file, name) {
  const source = read(`src/engine/world/${file}.ts`);
  const match = source.match(new RegExp(`${name} = /\\* glsl \\*/ \\x60([^\\x60]+)\\x60`));
  assert(match, `${name} not found in ${file}`);
  return match[1];
}
const browserWater = glsl('WaterField', 'WATER_FIELD_GLSL')
  .replaceAll('${TIDE_END}', '-0.63').replaceAll('${LAKE_START - TIDE_END}', '0.39')
  .replaceAll('${LAKE_END}', '0.59').replaceAll('${LAND_FILL}', '3');
const browserField = glsl('Terrain', 'TERRAIN_FIELD_GLSL')
  .replace('${NOISE_GLSL}', glsl('Terrain', 'NOISE_GLSL'))
  .replace('${MOUNTAIN_FIELD_GLSL}', glsl('MountainField', 'MOUNTAIN_FIELD_GLSL'))
  .replace('${WATER_FIELD_GLSL}', browserWater);
const browserBiome = glsl('BiomeField', 'BIOME_GLSL').replaceAll('${BIOMES.length}', '8');
const nativeField = ['world-noise', 'biome', 'height', 'ocean-field'].map(n => read(`native/shaders/${n}.glsl`)).join('\n');
const nativeView = read('native/shaders/view.glsl');
const nativeChunks = read('native/shaders/terrain-chunks.glsl');
const nativeMesh = read('native/shaders/clipmap-surface.glsl')
  .replace('#include "terrain-chunks.glsl"', nativeChunks);
const points = [];
for (let z = -16; z <= 16; z++) for (let x = -16; x <= 16; x++) points.push(x * 73.25 + 3, z * 63.5 - 7);
for (let i = 0; i < 450; i++) points.push(-122.5 + 0.5 * i, 31.25); // meadow transition
for (let i = 0; i < 512; i++) points.push(847.75 + 2.25 * i, -479.5); // regional contacts
for (let i = 1000; i <= 26000; i += 73) points.push(i * 0.4375, -i); // distant ranges
for (let i = 0; i <= 800; ++i) points.push(3050 + i * 0.37, 1720 + 2.25 * i); // sea, beach, interior
// Fixed-field regression points. One capture proves terrainWorldField stays
// exactly camera-independent. A second calls renderedTerrain at the same XZ
// through a std140 View block and reports the selected-chunk residual:
// each chunk reconstructs the fixed field at its own discrete spacing.
const worldPoints = [
  0, 0, 3, -7,
  -122.5, 31.25,        // meadow transition
  847.75, -479.5,       // regional contact
  1997.5, -479.5,       // regional contact
  3050, 1720,           // ocean fixture
  3353.7, 3542.5,       // ocean shelf/beach fixture
  10220, -1000,         // distant range
  -12000, 9000,         // far basin
];
const eyes = [[0, 0], [512, -384], [-640, 256], [3050, 1720], [12000, -9000]];
// A radial transect through the chunk LOD thresholds plus the feature points.
// Small eye moves hold the same selected chunk; larger moves cross discrete
// spacing changes. Fixed-field captures stay identical for every move.
const movementPoints = [...worldPoints];
for (const d of [0, 1, 2, 4, 8, 16, 24, 30, 32, 40, 47, 48, 56, 64, 80, 96,
  128, 192, 256, 384, 512, 768, 1024, 1536, 2048, 3072, 4096, 6144, 8192, 10240])
  movementPoints.push(d + 0.37, 0.11 - 0.61 * d);
const movements = [0.25, 0.5, 1, 10, 1000];
const fogEye = [0, 100, 0];
const fogSamples = [];
for (const d of [0, 10, 24, 25, 100, 500, 999, 1000, 1001, 2000, 5000, 12000, 26000])
  for (const slope of [-0.10, -0.02, 0, 0.02, 0.10])
    fogSamples.push(d * Math.sqrt(1 - slope * slope), d * slope, 0);
const settings = {
  uAmplitude: 7, uFeatureScale: 1.6, uDetailAmount: 0.9,
  uMountainHeight: 420, uMountainScale: 760, uMountainDensity: 0.58, uRidgeSharpness: 1.85,
  uTerrainWarp: 0.7, uValleyDepth: 0.45, uCragStrength: 0.18, uBiomeScale: 340,
};
// Native terrainWorldField continuity cases. The float32 sin hash behind
// regionalBiome is driver-sensitive (a JS double-precision replica picks
// unrelated labels), so the in-page fixture scans a fixed world square on
// the same driver for the points whose smallest climate weight is largest
// -- genuine 2x2 corners where all four labels meet, including both
// diagonal pairs, exactly where the legacy nearest-edge classifier flipped
// its secondary at overlap ~0.5. It then builds dense 0.25 m transects
// (FD centres every 4 m, Richardson-extrapolated centred FD at 0.25/0.5 m)
// plus radial lines through the
// 64-118 m spawn feather.
const transitionCases = [0, 27].map(seed => ({seed}));
const browser = await puppeteer.launch({headless: true,
  args: ['--no-sandbox', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']});
try {
  const page = await browser.newPage();
  const {reports, worldReports, movementReports, chunkReports, fogReports, transitionReports} = await page.evaluate(({browserField, browserBiome, nativeField,
    nativeView, nativeChunks, nativeMesh, points, settings, worldPoints, eyes, movementPoints, movements, fogSamples, fogEye, transitionCases}) => {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) throw new Error('WebGL2 required');
    function shader(type, source) {
      const s = gl.createShader(type);
      gl.shaderSource(s, `#version 300 es\nprecision highp float;\nprecision highp int;\n${source}`);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    }
    function program(source, seedArgs) {
      const p = gl.createProgram();
      gl.attachShader(p, shader(gl.VERTEX_SHADER, `
        layout(location=0) in vec2 xz;
        out vec4 result;
        uniform bool uFixtureOcean;
        ${source}
        void main() {
          BiomeZone b = worldBiomeZone(xz${seedArgs ? ', uBiomeSeed' : ''});
          ${seedArgs ? `
            float coast = uFixtureOcean ? oceanCoast(xz, uint(uBiomeSeed)) : 0.0;
            float y = uFixtureOcean && coast <= 0.0 ? 0.0 : elevation(xz, uSeedOffset);
            if (uFixtureOcean) y = carveOcean(coast, y);
          ` : `
            float coast = uFixtureOcean ? waterField(xz).x : 0.0;
            float y = elevation(xz);
          `}
          result = vec4(y, b.primary, uFixtureOcean ? coast : b.overlap,
                        worldBiome(xz${seedArgs ? ', uBiomeSeed' : ''}));
          gl_Position = vec4(0.0);
        }
      `));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'out vec4 color; void main() { color = vec4(0.0); }'));
      gl.transformFeedbackVaryings(p, ['result'], gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    }
    const count = points.length / 2;
    const ref = program(browserField + browserBiome, false);
    const port = program('uniform float uBiomeSeed; uniform vec2 uSeedOffset;\n' + nativeField, true);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const output = gl.createBuffer();
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, output);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, count * 16, gl.STREAM_READ);
    gl.enable(gl.RASTERIZER_DISCARD);
    function capture(p, seed, ocean) {
      gl.useProgram(p);
      const loc = key => gl.getUniformLocation(p, key);
      for (const [key, value] of Object.entries(settings)) gl.uniform1f(loc(key), value);
      gl.uniform1i(loc('uFixtureOcean'), Number(ocean));
      gl.uniform4f(loc('uWaterLayout'), Number(ocean), 12, 7200, seed);
      gl.uniform4f(loc('uWaterShape'), 65, 360, 0.004, 0.94);
      gl.uniform4f(loc('uWaterTypes'), 1, 0, 0, 0);
      gl.uniform1f(loc('uBiomeSeed'), seed);
      gl.uniform2f(loc('uSeedOffset'), 73.173 * seed, -37.819 * seed);
      gl.uniform4i(loc('uBiomeClimateMasks'), 1, 2, 4, 8);
      gl.uniform1i(loc('uFallbackBiome'), 0);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, output);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, count);
      gl.endTransformFeedback();
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, output);
      const data = new Float32Array(count * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL fixture readback failed');
      return data;
    }
    const reports = [0, 27].flatMap(seed => [false, true].map(ocean => {
      const a = capture(ref, seed, ocean), b = capture(port, seed, ocean);
      let heightError = 0, fieldError = 0, mismatches = 0, min = Infinity, max = -Infinity, beach = 0;
      const climates = new Set();
      for (let i = 0; i < a.length; i += 4) {
        heightError = Math.max(heightError, Math.abs(a[i] - b[i]));
        fieldError = Math.max(fieldError, Math.abs(a[i+2] - b[i+2]));
        if (ocean && a[i+2] > 0 && a[i+2] <= 30) ++beach;
        if (ocean ? ((a[i+2] <= 0) !== (b[i+2] <= 0)) : (a[i+1] !== b[i+1] || a[i+3] !== b[i+3])) ++mismatches;
        min = Math.min(min, a[i]); max = Math.max(max, a[i]);
        climates.add(a[i+3]);
      }
      return {seed, ocean, count, heightError, fieldError, mismatches, beach, climates: climates.size, span: max - min};
    }));

    function viewArray({eye, seed, ocean, haze = 0.2, lod = 55, smoothness = 100, terrain = [1, 420]}) {
      const detail = lod < 25 ? 0 : lod < 75 ? 1 : 2;
      const spacing = 2 / (1 << detail);
      const levels = 11 + detail;
      const angle = 42 * Math.PI / 180;
      const horizontal = Math.cos(angle);
      return new Float32Array([
        eye[0], eye[1], eye[2], haze,
        1, 0, 0, 1,
        0, 1, 0, 1,
        0, 0, 1, 0.25,
        seed, 73.173 * seed, -37.819 * seed, spacing,
        0, spacing * (1 << (levels - 1)), 0, 0,
        terrain[0], terrain[1], 128 * lod + smoothness, 1,
        0.480 * horizontal, Math.sin(angle), -0.8773 * horizontal, ocean ? 1 : -1,
      ]);
    }
    const viewBuffer = gl.createBuffer();
    gl.bindBuffer(gl.UNIFORM_BUFFER, viewBuffer);
    gl.bufferData(gl.UNIFORM_BUFFER, 128, gl.DYNAMIC_DRAW);
    function bindView(program, data) {
      const block = gl.getUniformBlockIndex(program, 'View');
      if (block === gl.INVALID_INDEX) throw new Error('View uniform block missing');
      gl.uniformBlockBinding(program, block, 0);
      gl.bindBuffer(gl.UNIFORM_BUFFER, viewBuffer);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, data);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, 0, viewBuffer);
    }

    function worldProgram() {
      const p = gl.createProgram();
      gl.attachShader(p, shader(gl.VERTEX_SHADER, `
        layout(location=0) in vec2 xz;
        out vec4 result;
        uniform bool uFixtureMesh;
        ${nativeField}
        #define KYZEN_VIEW_STD140
        ${nativeView}
        ${nativeMesh}
        void main() {
          vec3 field = uFixtureMesh
            ? renderedTerrain(xz, uint(view.world.x))
            : terrainWorldField(xz, view.world.yz, view.terrain.x, view.terrain.y);
          if (view.sun.w > 0.5 && !uFixtureMesh)
            field.x = carveOcean(oceanCoast(xz, uint(view.world.x)), field.x);
          result = vec4(field, length(field.yz));
          gl_Position = vec4(0.0);
        }
      `));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'out vec4 color; void main() { color = vec4(0.0); }'));
      gl.transformFeedbackVaryings(p, ['result'], gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    }
    const worldCount = worldPoints.length / 2;
    const worldOutput = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(worldPoints), gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, worldOutput);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, worldCount * 16, gl.STREAM_READ);
    const worldPort = worldProgram();
    function captureWorld(mesh, seed, ocean, eye) {
      gl.useProgram(worldPort);
      bindView(worldPort, viewArray({eye: [eye[0], 200, eye[1]], seed, ocean, lod: 55}));
      gl.uniform1i(gl.getUniformLocation(worldPort, 'uFixtureMesh'), Number(mesh));
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, worldOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, worldCount);
      gl.endTransformFeedback();
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, worldOutput);
      const data = new Float32Array(worldCount * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL world fixture readback failed');
      return data;
    }
    const worldReports = [0, 27].flatMap(seed => [false, true].map(ocean => {
      const world = captureWorld(false, seed, ocean, eyes[0]);
      const fixed = eyes.map(eye => captureWorld(false, seed, ocean, eye));
      const mesh = eyes.map(eye => captureWorld(true, seed, ocean, eye));
      let heightMismatches = 0, gradientMismatches = 0, exactMismatches = 0, nonFinite = 0, maxSlope = 0;
      let meshResidualPoints = 0, meshResidualMax = 0, meshResidualSum = 0;
      let meshEyeHeightChanges = 0, meshEyeMaxDelta = 0, meshEyeDeltaSum = 0;
      let meshGradientMismatches = 0, meshNonFinite = 0;
      for (let i = 0; i < world.length; i += 4) {
        for (const field of fixed) {
          if (!Object.is(field[i], world[i])) ++heightMismatches;
          if (!Object.is(field[i+1], world[i+1]) || !Object.is(field[i+2], world[i+2])) ++gradientMismatches;
          if (!Object.is(field[i], world[i]) || !Object.is(field[i+1], world[i+1]) ||
              !Object.is(field[i+2], world[i+2]) || !Object.is(field[i+3], world[i+3])) ++exactMismatches;
          if (![field[i], field[i+1], field[i+2], field[i+3],
                world[i], world[i+1], world[i+2], world[i+3]].every(Number.isFinite)) ++nonFinite;
        }
        let changed = false, gradientChanged = false, minHeight = Infinity, maxHeight = -Infinity;
        for (const field of mesh) {
          const residual = Math.abs(field[i] - world[i]);
          meshResidualMax = Math.max(meshResidualMax, residual);
          meshResidualSum += residual;
          if (!Object.is(field[i], world[i])) changed = true;
          if (!Object.is(field[i+1], world[i+1]) || !Object.is(field[i+2], world[i+2])) gradientChanged = true;
          if (![field[i], field[i+1], field[i+2], field[i+3]].every(Number.isFinite)) ++meshNonFinite;
          minHeight = Math.min(minHeight, field[i]);
          maxHeight = Math.max(maxHeight, field[i]);
        }
        if (changed) ++meshResidualPoints;
        if (gradientChanged) ++meshGradientMismatches;
        const delta = maxHeight - minHeight;
        if (!Object.is(minHeight, maxHeight)) ++meshEyeHeightChanges;
        meshEyeMaxDelta = Math.max(meshEyeMaxDelta, delta);
        meshEyeDeltaSum += delta;
        maxSlope = Math.max(maxSlope, Math.hypot(world[i+1], world[i+2]));
      }
      return {seed, ocean, points: worldCount, eyes: eyes.length,
        heightMismatches, gradientMismatches, exactMismatches, nonFinite, maxSlope,
        // meshResidual* is renderedTerrain minus the fixed world field.
        // meshEye* is the spread of renderedTerrain at one XZ across eyes.
        // These are diagnostics, not a zero-residual claim: a chunk reconstructs
        // the fixed field at its own spacing and switches only at leaf changes.
        meshResidualPoints, meshResidualMax, meshResidualMean: meshResidualSum / (worldCount * eyes.length),
        meshEyeHeightChanges, meshEyeMaxDelta, meshEyeMeanDelta: meshEyeDeltaSum / worldCount,
        meshGradientMismatches, meshNonFinite};
    }));

    const movementCount = movementPoints.length / 2;
    const movementInput = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, movementInput);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(movementPoints), gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const movementOutput = gl.createBuffer();
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, movementOutput);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, movementCount * 16, gl.STREAM_READ);
    function captureMovement(mesh, seed, ocean, eye) {
      gl.useProgram(worldPort);
      bindView(worldPort, viewArray({eye: [eye[0], 200, eye[1]], seed, ocean, lod: 55}));
      gl.uniform1i(gl.getUniformLocation(worldPort, 'uFixtureMesh'), Number(mesh));
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, movementOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, movementCount);
      gl.endTransformFeedback();
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, movementOutput);
      const data = new Float32Array(movementCount * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL movement fixture readback failed');
      return data;
    }
    const movementReports = [0, 27].flatMap(seed => [false, true].flatMap(ocean => {
      const fixed = captureMovement(false, seed, ocean, [0, 0]);
      const base = captureMovement(true, seed, ocean, [0, 0]);
      return movements.map(movedBy => {
        const moved = captureMovement(true, seed, ocean, [movedBy, 0]);
        const fixedMoved = captureMovement(false, seed, ocean, [movedBy, 0]);
        let baseResidualMax = 0, baseResidualSum = 0;
        let movedResidualMax = 0, movedResidualSum = 0;
        let motionMax = 0, motionSum = 0, motionPoints = 0;
        let fieldMismatches = 0, nonFinite = 0;
        let worstResidualPoint = null, worstMotionPoint = null;
        for (let i = 0; i < fixed.length; i += 4) {
          const baseResidual = Math.abs(base[i] - fixed[i]);
          const movedResidual = Math.abs(moved[i] - fixed[i]);
          const motion = Math.abs(moved[i] - base[i]);
          baseResidualMax = Math.max(baseResidualMax, baseResidual);
          baseResidualSum += baseResidual;
          movedResidualMax = Math.max(movedResidualMax, movedResidual);
          movedResidualSum += movedResidual;
          if (motion > 0) {
            ++motionPoints;
            motionMax = Math.max(motionMax, motion);
            motionSum += motion;
            if (!worstMotionPoint || motion > worstMotionPoint[2])
              worstMotionPoint = [movementPoints[(i >> 2) * 2], movementPoints[(i >> 2) * 2 + 1], motion];
          }
          if (!worstResidualPoint || movedResidual > worstResidualPoint[2])
            worstResidualPoint = [movementPoints[(i >> 2) * 2], movementPoints[(i >> 2) * 2 + 1], movedResidual];
          if (!Object.is(fixedMoved[i], fixed[i]) || !Object.is(fixedMoved[i + 1], fixed[i + 1]) ||
              !Object.is(fixedMoved[i + 2], fixed[i + 2]) || !Object.is(fixedMoved[i + 3], fixed[i + 3]))
            ++fieldMismatches;
          if (![base[i], moved[i], fixed[i], fixedMoved[i], base[i + 1], moved[i + 1],
                fixed[i + 1], fixedMoved[i + 1], base[i + 2], moved[i + 2],
                fixed[i + 2], fixedMoved[i + 2]].every(Number.isFinite)) ++nonFinite;
        }
        return {seed, ocean, movedBy, points: movementCount,
          baseResidualMax, baseResidualMean: baseResidualSum / movementCount,
          movedResidualMax, movedResidualMean: movedResidualSum / movementCount,
          motionPoints, motionMax, motionMean: motionSum / movementCount,
          fieldMismatches, nonFinite, worstResidualPoint, worstMotionPoint};
      });
    }));


    function chunkProgram() {
      const p = gl.createProgram();
      gl.attachShader(p, shader(gl.VERTEX_SHADER, `
        layout(location=0) in vec2 xz;
        out vec4 result;
        #define KYZEN_VIEW_STD140
        ${nativeView}
        ${nativeChunks}
        void main() {
          TerrainChunk c = terrainChunkAt(xz);
          result = vec4(c.origin, c.step, float(c.level));
          gl_Position = vec4(0.0);
        }
      `));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'out vec4 color; void main() { color = vec4(0.0); }'));
      gl.transformFeedbackVaryings(p, ['result'], gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    }
    const chunkOutput = gl.createBuffer();
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, chunkOutput);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, movementCount * 16, gl.STREAM_READ);
    const chunkPort = chunkProgram();
    function captureChunk(eye) {
      gl.useProgram(chunkPort);
      bindView(chunkPort, viewArray({eye: [eye[0], 200, eye[1]], seed: 0, ocean: false, lod: 55}));
      gl.bindBuffer(gl.ARRAY_BUFFER, movementInput);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, chunkOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, movementCount);
      gl.endTransformFeedback();
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, chunkOutput);
      const data = new Float32Array(movementCount * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL chunk fixture readback failed');
      return data;
    }
    function powerRatio(a, b) {
      const ratio = Math.max(a, b) / Math.min(a, b);
      const log = Math.log2(ratio);
      return Math.abs(log - Math.round(log)) < 1e-5;
    }
    const chunkReports = [0, 27].flatMap(seed => [false, true].flatMap(ocean => {
      const baseChunk = captureChunk([0, 0]);
      const base = captureMovement(true, seed, ocean, [0, 0]);
      return movements.map(movedBy => {
        const movedChunk = captureChunk([movedBy, 0]);
        const moved = captureMovement(true, seed, ocean, [movedBy, 0]);
        let sameChunkPoints = 0, sameChunkHeightChanges = 0, chunkChanges = 0;
        let levelChanges = 0, stepRatioMismatches = 0, nonFinite = 0;
        for (let i = 0; i < baseChunk.length; i += 4) {
          const same = Object.is(baseChunk[i], movedChunk[i]) &&
            Object.is(baseChunk[i+1], movedChunk[i+1]) &&
            Object.is(baseChunk[i+2], movedChunk[i+2]) &&
            Object.is(baseChunk[i+3], movedChunk[i+3]);
          if (same) {
            ++sameChunkPoints;
            if (!Object.is(base[i], moved[i])) ++sameChunkHeightChanges;
          } else {
            ++chunkChanges;
            if (!Object.is(baseChunk[i+3], movedChunk[i+3])) ++levelChanges;
            if (!powerRatio(baseChunk[i+2], movedChunk[i+2])) ++stepRatioMismatches;
          }
          if (![baseChunk[i], movedChunk[i], base[i], moved[i]].every(Number.isFinite)) ++nonFinite;
        }
        return {seed, ocean, movedBy, points: movementCount, sameChunkPoints,
          sameChunkHeightChanges, chunkChanges, levelChanges, stepRatioMismatches, nonFinite};
      });
    }));

    function fogProgram() {
      const p = gl.createProgram();
      gl.attachShader(p, shader(gl.VERTEX_SHADER, `
        layout(location=0) in vec3 ray;
        out vec4 result;
        #define KYZEN_VIEW_STD140
        ${nativeView}
        void main() {
          result = vec4(hazeTerms(ray).a, length(ray), view.eye.w, 0.0);
          gl_Position = vec4(0.0);
        }
      `));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'out vec4 color; void main() { color = vec4(0.0); }'));
      gl.transformFeedbackVaryings(p, ['result'], gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    }
    const fogCount = fogSamples.length / 3;
    const fogInput = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, fogInput);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(fogSamples), gl.STATIC_DRAW);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    const fogOutput = gl.createBuffer();
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, fogOutput);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, fogCount * 16, gl.STREAM_READ);
    const fogPort = fogProgram();
    function captureFog(haze) {
      gl.useProgram(fogPort);
      bindView(fogPort, viewArray({eye: fogEye, seed: 0, ocean: false, haze, lod: 55}));
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, fogOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, fogCount);
      gl.endTransformFeedback();
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, null);
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, fogOutput);
      const data = new Float32Array(fogCount * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL fog fixture readback failed');
      return data;
    }
    function legacyVisibility(d, rayY, haze) {
      const nearTravel = Math.max(0, Math.min(d, 1000) - 25);
      const travel = nearTravel + haze * Math.max(d - 1000, 0);
      const lowAir = Math.exp(-Math.max(0, fogEye[1] + 0.5 * rayY) / 85);
      return Math.exp(-0.00045 * travel * (0.52 + 0.72 * lowAir));
    }
    function linkedVisibility(d, rayY, haze) {
      const nearTravel = Math.max(0, Math.min(d, 1000) - 25);
      const farTravel = Math.max(d - 1000, 0);
      const travel = (Math.max(haze, 0) / 0.2) * (nearTravel + 0.2 * farTravel);
      const lowAir = Math.exp(-Math.max(0, fogEye[1] + 0.5 * rayY) / 85);
      return Math.exp(-0.00045 * travel * (0.52 + 0.72 * lowAir));
    }
    const fogReports = [0, 0.1, 0.2, 0.4, 1].map(haze => {
      const field = captureFog(haze);
      let expectedError = 0, legacyError = 0, zeroMismatches = 0, nearZeroMismatches = 0;
      let min = Infinity, max = -Infinity, minDistance = Infinity, maxDistance = -Infinity;
      for (let i = 0; i < field.length; i += 4) {
        const d = field[i+1], rayY = fogSamples[(i >> 2) * 3 + 1], visibility = field[i];
        expectedError = Math.max(expectedError, Math.abs(visibility - linkedVisibility(d, rayY, haze)));
        if (haze === 0.2) legacyError = Math.max(legacyError, Math.abs(visibility - legacyVisibility(d, rayY, 0.2)));
        if (haze === 0) {
          if (!Object.is(visibility, 1)) ++zeroMismatches;
          if (d < 1000 && !Object.is(visibility, 1)) ++nearZeroMismatches;
        }
        min = Math.min(min, visibility);
        max = Math.max(max, visibility);
        minDistance = Math.min(minDistance, d);
        maxDistance = Math.max(maxDistance, d);
      }
      return {haze, samples: fogCount, min, max, minDistance, maxDistance,
        expectedError, legacyError, zeroMismatches, nearZeroMismatches};
    });
    // Dense same-driver continuity/gradient checks on terrainWorldField.
    // Jump bound uses the analytic endpoint gradients (not a small-slope
    // assumption): |dh| <= step/2*(|ga.dir|+|gb.dir|) + allowance, where the
    // allowance covers FP32 height rounding plus curvature over 0.25 m.
    // FD gradient tolerance is likewise scaled by |analytic gradient|.
    const transitionInput = gl.createBuffer();
    const transitionOutput = gl.createBuffer();
    const transitionMax = 30000; // refined-corner transect sets plus FD neighbours
    gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, transitionOutput);
    gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, transitionMax * 16, gl.STREAM_READ);
    function captureTransition(testCase, terrain = [1, 420]) {
      const count = testCase.points.length / 2;
      gl.useProgram(worldPort);
      bindView(worldPort, viewArray({eye: [0, 200, 0], seed: testCase.seed, ocean: false, lod: 55, terrain}));
      gl.uniform1i(gl.getUniformLocation(worldPort, 'uFixtureMesh'), 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, transitionInput);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(testCase.points), gl.STREAM_DRAW);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, transitionOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, count);
      gl.endTransformFeedback();
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, transitionOutput);
      const data = new Float32Array(count * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL transition fixture readback failed');
      return data;
    }
    function weightProgram() {
      const p = gl.createProgram();
      gl.attachShader(p, shader(gl.VERTEX_SHADER, `
        layout(location=0) in vec2 xz;
        out vec4 result;
        uniform vec2 uSeedOffsetW;
        ${nativeField}
        void main() {
          float seed = floor(uSeedOffsetW.x * 0.01366624301313326 + 0.5);
          result = vec4(nativeClimateWeights(xz, seed).w);
          gl_Position = vec4(0.0);
        }
      `));
      gl.attachShader(p, shader(gl.FRAGMENT_SHADER, 'out vec4 color; void main() { color = vec4(0.0); }'));
      gl.transformFeedbackVaryings(p, ['result'], gl.INTERLEAVED_ATTRIBS);
      gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      return p;
    }
    const weightPort = weightProgram();
    function captureWeights(points, seed) {
      const count = points.length / 2;
      gl.useProgram(weightPort);
      gl.uniform2f(gl.getUniformLocation(weightPort, 'uSeedOffsetW'), 73.173 * seed, -37.819 * seed);
      gl.bindBuffer(gl.ARRAY_BUFFER, transitionInput);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STREAM_DRAW);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, transitionOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, count);
      gl.endTransformFeedback();
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, transitionOutput);
      const data = new Float32Array(count * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, data);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL climate-weight fixture readback failed');
      return data;
    }
    // Scan a fixed square on this driver for the strongest four-climate
    // corners (largest smallest-weight, mutually separated), refine each
    // by maximising that minimum, then build the transect/FD set in-page.
    for (const testCase of transitionCases) {
      const scanPoints = [];
      for (let x = -2380; x <= 2380; x += 34)
        for (let z = -2380; z <= 2380; z += 34) scanPoints.push(x, z);
      const scanWeights = captureWeights(scanPoints, testCase.seed);
      const candidates = [];
      for (let i = 0; i < scanPoints.length / 2; ++i) {
        const x = scanPoints[i*2], z = scanPoints[i*2+1];
        if (Math.hypot(x, z) < 300) continue;
        const min = Math.min(scanWeights[i*4], scanWeights[i*4+1], scanWeights[i*4+2], scanWeights[i*4+3]);
        candidates.push({x, z, min});
      }
      candidates.sort((a, b) => b.min - a.min);
      const picked = [];
      for (const cand of candidates) {
        if (picked.length >= 3) break;
        if (picked.every(p => Math.hypot(p[0] - cand.x, p[1] - cand.z) > 600)) picked.push([cand.x, cand.z]);
      }
      if (picked.length < 3) throw new Error('climate-weight scan found fewer than three mixed corners');
      const refined = [];
      for (const [acx, acz] of picked) {
        let centre = [acx, acz];
        for (const [range, step] of [[34, 8.5], [8.5, 2.125]]) {
          const scan = [], coords = [];
          for (let dx = -range; dx <= range + 1e-6; dx += step)
            for (let dz = -range; dz <= range + 1e-6; dz += step) {
              scan.push(centre[0] + dx, centre[1] + dz); coords.push([centre[0] + dx, centre[1] + dz]);
            }
          const w = captureWeights(scan, testCase.seed);
          let best = -Infinity;
          for (let i = 0; i < coords.length; ++i) {
            const sorted = [w[i*4], w[i*4+1], w[i*4+2], w[i*4+3]].sort((a, b) => a - b);
            const score = sorted[0] * 10 + sorted[1] + 0.1 * sorted[2];
            if (score > best) { best = score; centre = coords[i]; }
          }
        }
        refined.push(centre);
      }
      testCase.corners = refined;
      const points = [], fd = [], lines = [];
      const addPoint = (x, z) => { points.push(x, z); return points.length / 2 - 1; };
      const dirs = [[1, 0], [0, 1], [Math.SQRT1_2, Math.SQRT1_2], [Math.SQRT1_2, -Math.SQRT1_2]];
      const addLine = (cx, cz, dx, dz, half) => {
        const idx = [], n = Math.round(2 * half / 0.25);
        for (let i = 0; i <= n; ++i) {
          const t = -half + i * 0.25;
          idx.push(addPoint(cx + dx * t, cz + dz * t));
        }
        lines.push(idx);
        for (let i = 0; i <= n; i += 16) { // every 4 m is an FD centre
          const t = -half + i * 0.25, x = cx + dx * t, z = cz + dz * t;
          fd.push([idx[i], addPoint(x + 0.25, z), addPoint(x - 0.25, z),
                   addPoint(x, z + 0.25), addPoint(x, z - 0.25),
                   addPoint(x + 0.5, z), addPoint(x - 0.5, z),
                   addPoint(x, z + 0.5), addPoint(x, z - 0.5)]);
        }
      };
      for (const [cx, cz] of refined)
        for (const [dx, dz] of dirs) addLine(cx, cz, dx, dz, 136);
      for (const [dx, dz] of dirs) addLine(0, 0, dx, dz, 144); // spawn feather, both rays
      testCase.points = points; testCase.fd = fd; testCase.lines = lines;
    }
    const transitionReports = transitionCases.map(testCase => {
      const data = captureTransition(testCase);
      const count = testCase.points.length / 2;
      let nonFinite = 0, minH = Infinity, maxH = -Infinity;
      for (let i = 0; i < data.length; i += 4) {
        if (![data[i], data[i+1], data[i+2], data[i+3]].every(Number.isFinite)) ++nonFinite;
        minH = Math.min(minH, data[i]); maxH = Math.max(maxH, data[i]);
      }
      let maxJumpExcess = -Infinity, jumpSteps = 0, worstJump = null;
      for (const line of testCase.lines) {
        for (let s = 0; s + 1 < line.length; ++s) {
          const a = line[s] * 4, b = line[s+1] * 4;
          const pa = line[s] * 2, pb = line[s+1] * 2;
          let dx = testCase.points[pb] - testCase.points[pa], dz = testCase.points[pb+1] - testCase.points[pa+1];
          const len = Math.hypot(dx, dz); dx /= len; dz /= len;
          const bound = 0.5 * len * (Math.abs(data[a+1] * dx + data[a+2] * dz) +
                                     Math.abs(data[b+1] * dx + data[b+2] * dz));
          const excess = Math.abs(data[b] - data[a]) - bound - 0.02;
          ++jumpSteps;
          if (excess > maxJumpExcess) {
            maxJumpExcess = excess;
            worstJump = [testCase.points[pa], testCase.points[pa+1], data[b] - data[a], bound];
          }
        }
      }
      // Richardson extrapolation of centred FDs at 0.25/0.5 m cancels the
      // leading O(h^2) truncation; both steps stay above float32 warped-
      // coordinate quantization (centimetres at seed 27, where a 0.125 m FD
      // reads a spurious zero weight slope) and below profile wavelengths.
      let maxFdErr = 0, maxFdNorm = 0, spawnFdCentres = 0, worstFd = null;
      for (const [c, xp, xm, zp, zm, xp2, xm2, zp2, zm2] of testCase.fd) {
        const ci = c * 4, ax = data[ci+1], az = data[ci+2];
        const fd25X = (data[xp*4] - data[xm*4]) / 0.5, fd5X = (data[xp2*4] - data[xm2*4]) / 1.0;
        const fd25Z = (data[zp*4] - data[zm*4]) / 0.5, fd5Z = (data[zp2*4] - data[zm2*4]) / 1.0;
        const ex = (4 * fd25X - fd5X) / 3 - ax;
        const ez = (4 * fd25Z - fd5Z) / 3 - az;
        const mag = Math.hypot(ax, az);
        // Tolerance: FP32 base, 6% of |grad| for truncation across steep
        // (~2 m wide) terrace risers at |grad| ~ 1.7 (observed 4.6% there),
        // plus the step-doubling difference |FD(0.25)-FD(0.5)| as a local
        // truncation estimate at kinks (terrace edges, hummock lattice).
        // The old discrete classifier missed weight-gradient terms of
        // order 1-3 slope units and jumped metres per 0.25 m step, far
        // outside this bound even with the step-doubling allowance.
        const tolX = 0.02 + 0.02 * Math.abs(ax) + 0.06 * mag + Math.abs(fd25X - fd5X);
        const tolZ = 0.02 + 0.02 * Math.abs(az) + 0.06 * mag + Math.abs(fd25Z - fd5Z);
        const norm = Math.max(Math.abs(ex) / tolX, Math.abs(ez) / tolZ);
        const err = Math.hypot(ex, ez);
        if (Math.hypot(testCase.points[c*2], testCase.points[c*2+1]) > 48 &&
            Math.hypot(testCase.points[c*2], testCase.points[c*2+1]) < 134) ++spawnFdCentres;
        if (err > maxFdErr) maxFdErr = err;
        if (norm > maxFdNorm) {
          maxFdNorm = norm;
          worstFd = [testCase.points[c*2], testCase.points[c*2+1], ex, ez, ax, az];
        }
      }
      // Exact flat control (foothills=mountains=0) at corners and spawn.
      const flatPoints = [...testCase.corners.flat(), 0, 0, 91, 0, 64, -118, 500, -300];
      const flat = captureTransition({seed: testCase.seed, points: flatPoints}, [0, 0]);
      let flatNonZero = 0;
      for (let i = 0; i < flat.length; i += 4)
        if (flat[i] !== 0 || flat[i+1] !== 0 || flat[i+2] !== 0) ++flatNonZero;
      // Weight coverage: every corner must be genuinely mixed across all
      // four labels, and weights must sum to one at corners plus r=91 ring.
      const ring = [];
      for (let k = 0; k < 8; ++k) ring.push(91 * Math.cos(k * Math.PI / 4), 91 * Math.sin(k * Math.PI / 4));
      const weightPoints = [...testCase.corners.flat(), ...ring];
      gl.useProgram(weightPort);
      gl.uniform2f(gl.getUniformLocation(weightPort, 'uSeedOffsetW'), 73.173 * testCase.seed, -37.819 * testCase.seed);
      gl.bindBuffer(gl.ARRAY_BUFFER, transitionInput);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(weightPoints), gl.STREAM_DRAW);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, transitionOutput);
      gl.beginTransformFeedback(gl.POINTS);
      gl.drawArrays(gl.POINTS, 0, weightPoints.length / 2);
      gl.endTransformFeedback();
      gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, transitionOutput);
      const weights = new Float32Array(weightPoints.length / 2 * 4);
      gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, weights);
      if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL climate-weight fixture readback failed');
      let cornerMinWeight = Infinity, weightSumError = 0, ringMeadowMin = Infinity;
      for (let i = 0; i < weights.length; i += 4) {
        weightSumError = Math.max(weightSumError, Math.abs(weights[i] + weights[i+1] + weights[i+2] + weights[i+3] - 1));
        if (i / 4 < testCase.corners.length)
          cornerMinWeight = Math.min(cornerMinWeight, weights[i], weights[i+1], weights[i+2], weights[i+3]);
        else ringMeadowMin = Math.min(ringMeadowMin, weights[i]);
      }
      return {seed: testCase.seed, refinedCorners: testCase.corners, points: count, fdCentres: testCase.fd.length, lines: testCase.lines.length,
        jumpSteps, maxJumpExcess, worstJump, maxFdErr, maxFdNorm, worstFd, spawnFdCentres,
        heightRange: maxH - minH, nonFinite, flatNonZero, cornerMinWeight, ringMeadowMin, weightSumError};
    });
    return {reports, worldReports, movementReports, chunkReports, fogReports, transitionReports};
  }, {browserField, browserBiome, nativeField, nativeView, nativeChunks, nativeMesh, points, settings,
    worldPoints, eyes, movementPoints, movements, fogSamples, fogEye, transitionCases});
  for (const report of reports) {
    console.log(report);
    assert(report.span > 180 && report.climates === 4, 'fixture does not cover the world fields');
    assert(report.heightError < 0.025, 'height differs by more than 2.5 cm on the same driver');
    if (report.ocean) {
      assert(report.beach > 5, 'fixture does not cover the beach');
      assert(report.fieldError < 0.06 && report.mismatches === 0, 'ocean coast fixture mismatch');
    } else assert(report.fieldError < 0.002 && report.mismatches === 0, 'biome fixture mismatch');
  }
  assert.equal(worldReports.length, 4, 'world fixture must cover both seeds with and without ocean');
  for (const report of worldReports) {
    console.log('world', report);
    assert.equal(report.heightMismatches, 0,
      `terrainWorldField height changed with the eye (seed ${report.seed}, ocean ${report.ocean})`);
    assert.equal(report.gradientMismatches, 0,
      `terrainWorldField gradient changed with the eye (seed ${report.seed}, ocean ${report.ocean})`);
    assert.equal(report.exactMismatches, 0,
      `terrainWorldField output is not exactly camera-independent (seed ${report.seed}, ocean ${report.ocean})`);
    assert.equal(report.nonFinite, 0, 'terrainWorldField height or gradient is not finite');
    assert(Number.isFinite(report.maxSlope), 'terrainWorldField slope is not finite');
    assert.equal(report.meshNonFinite, 0, 'renderedTerrain height or gradient is not finite');
    assert(report.meshResidualPoints > 0, 'fixture exercised no rendered mesh residual');
    assert(report.meshEyeHeightChanges > 0, 'fixture never moved the rendered mesh with the eye');
    assert(Number.isFinite(report.meshResidualMax) && Number.isFinite(report.meshEyeMaxDelta),
      'renderedTerrain residual is not finite');
  }
  assert.equal(movementReports.length, 20,
    'movement fixture must cover both seeds, both oceans, and 0.25/0.5/1 m/10 m/1 km');
  assert.equal(chunkReports.length, 20,
    'chunk fixture must cover both seeds, both oceans, and 0.25/0.5/1 m/10 m/1 km');
  for (const report of movementReports) {
    console.log('movement', report);
    assert.equal(report.fieldMismatches, 0,
      `fixed field changed with a ${report.movedBy} m eye move (seed ${report.seed}, ocean ${report.ocean})`);
    assert.equal(report.nonFinite, 0, 'movement fixture height is not finite');
    assert(Number.isFinite(report.baseResidualMax) && Number.isFinite(report.movedResidualMax) &&
      Number.isFinite(report.motionMax),
      'movement fixture residual is not finite');
  }
  for (const report of chunkReports) {
    console.log('chunk', report);
    assert.equal(report.sameChunkHeightChanges, 0,
      `same selected chunk changed height under a ${report.movedBy} m eye translation ` +
      `(seed ${report.seed}, ocean ${report.ocean})`);
    assert.equal(report.stepRatioMismatches, 0,
      'a changed chunk did not use a discrete power-of-two spacing step');
    assert.equal(report.nonFinite, 0, 'chunk fixture output is not finite');
    if (report.movedBy <= 0.5)
      assert(report.sameChunkPoints > 0,
        'small eye translations did not retain any sampled chunk');
    if (report.movedBy >= 1000)
      assert(report.chunkChanges > 0,
        'a large eye translation did not select a different chunk');
  }
  assert.equal(fogReports.length, 5, 'fog fixture must cover zero, default, and scaled haze');
  for (const report of fogReports) {
    console.log('fog', report);
    assert(report.maxDistance > 1000 && report.minDistance < 1000,
      'fog fixture must cover both the near kilometre and the distant range');
    assert(report.expectedError < 1e-5, 'fog travel is not linked to the single haze control');
    if (report.haze === 0) {
      assert.equal(report.zeroMismatches, 0, 'haze 0 must leave every distance exactly unfogged');
      assert.equal(report.nearZeroMismatches, 0, 'haze 0 still applies an independent near fog');
    }
    if (report.haze === 0.2) {
      assert(report.legacyError < 1e-5, 'haze 20 no longer matches the previous near/distant profile');
    }
  }
  assert.equal(transitionReports.length, 2, 'transition fixture must cover seeds 0 and 27');
  for (const report of transitionReports) {
    console.log('transition', report);
    assert.equal(report.nonFinite, 0, 'transition field is not finite');
    assert(report.jumpSteps > 10000 && report.fdCentres > 1000,
      'transition fixture did not sample dense transects/FD centres');
    assert(report.heightRange > 5, 'transition fixture never left the flat hills');
    assert(report.cornerMinWeight > 0.08,
      `corner is not genuinely four-climate mixed (min weight ${report.cornerMinWeight})`);
    assert(report.ringMeadowMin > 0.4, 'spawn ring is not meadow-weighted');
    assert(report.weightSumError < 1e-3, 'climate weights do not sum to one');
    assert(report.spawnFdCentres > 100, 'spawn feather has too few FD centres');
    assert.equal(report.flatNonZero, 0, 'foothills=mountains=0 is not exactly flat');
    // Empirical bounds calibrated from the fixed 0.5 m reconstruction
    // field on this driver: continuous code stays at centimetre level;
    // the previous discrete classifier jumped by metres-to-tens-of-metres
    // in one 0.25 m step and missed weight-gradient terms by >>1 slope.
    assert(report.maxJumpExcess < 0.05,
      `abrupt terrain jump beyond analytic-gradient bound (seed ${report.seed})`);
    assert(report.maxFdNorm < 1,
      `analytic gradient disagrees with centred FD (seed ${report.seed})`);
  }
} finally {
  await browser.close();
}
