# Kyzen Engine — Session Context

## Current task

Impostor performance pass: distance-tiered card shading, relaxed normal cutoff,
camera-independent packing, and a cheaper shadow caster. Validate on hardware next.

## Status

- M1/M1.5 terrain tiling and M2/M2.1 displaced-grid SSDM: done (D1 and D3).
- Seeded terrain, separate material displacement, grass wind, and tabbed controls:
  implemented and checked in Chromium/SwiftShader.
- Distant SSDM uses one global height-only boost (0–200). M3 tiled classification is pending.
- Player and camera persistence across reloads: done. Named scenes capture every setting.

## Recently done

- Tree cards now carry a band tier: far cards skip baked normals/relief and use a
  one-tap shadow lookup. Normal/relief detail now fades out between 32 and 16 px.
  Shadow casters sample a coarser atlas mip. Card packing no longer depends on
  camera height or adaptive render scale.
- Meadow, Dry Steppe, Wetland, and Highland are seeded regions with neighbor buffers.
  Biomes interleave across warped edges. The camera's dominant biome drives wind for the whole view.
- Up to eight active biome slots support named additions and removals. Grass tint and
  particle color share a centered live-preview wheel, brightness, RGB, and hex editor.
- Terrain rings use immutable GPU-instanced tiles, so flying no longer rebuilds geometry.
- Player controls include walk/fly, jumping, a third-person capsule, and precise contact
  rebound for foliage, snow, and dirt. Zero rebound retains footprints in the session.
  Walking advances every frame and smooths terrain height independently of GPU readbacks.
- Uncapped frame submission is the default when idle; navigation uses display pacing.
- Replaced the one-off peaks with seeded, warped range belts, ridges, and valley
  incision. The existing stitched tile heights sample the same continuous field.
- SSDM capture now has separate grass/snow/stone/dirt masks. All four materials
  have depth-writing relief; only grass follows the analytic gust and bend model.
- Grass, fescue, tall grass, and wildflowers share one SSDM grid, with individual
  stiffness controls. Broad animated gusts emphasize motion at distance.
- Chromium verifies peaks in multiple world regions, seed changes, snow masks,
  mixed LOD tiling, and that snow/stone/dirt remain pixel- and depth-stable in wind.

## Next step

1. Measure the impostor pass on a hardware GPU with `scripts/profile-impostors.mjs`;
   compare far/near and shadow-on/off cases before changing thresholds again.
2. Split cards into per-band draws and add a depth/stencil prepass for overdraw.
3. Profile and classify empty tiles using the material attachment and depth.

## Blockers

- Hardware GPU appearance and frame time not measured this session; SwiftShader is slow.
- The full benchmark times out on the headless hardware path here; use `--software`
  for validation until a hardware profile run is available.

## Notes

- A screen-grid heightfield is still a continuous shell, not individual cutout blades.
  Close ups at tall settings can still read as tufts or show faceting. Fixed-scale
  detail may shimmer in motion at range. Temporal AA is not implemented.
- `scripts/check-ssdm.mjs` is the automated depth/ridge probe; `scripts/ridgecheck.mjs`
  and `scripts/shot_close_default.mjs` are manual diagnostics.
