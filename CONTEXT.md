# Kyzen Engine — Session Context

## Current task

Review custom biome placement and camera performance at maximum terrain range on
hardware-accelerated browsers.

## Status

- M1/M1.5 terrain tiling and M2/M2.1 displaced-grid SSDM: done (D1 and D3).
- Seeded terrain, separate material displacement, grass wind, and tabbed controls:
  implemented and checked in Chromium/SwiftShader.
- Distant SSDM uses one global height-only boost (0–200). M3 tiled classification is pending.
- Player and camera persistence across reloads: done. Named scenes capture every setting.

## Recently done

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

1. Fly low across LOD boundaries in a hardware-accelerated browser; review palette
   and grain near the ground and watch for remaining height pops at transitions.
2. Profile and classify empty tiles using the material attachment and depth.
   Skip displacement without pulling active tiles' shared edges out of the screen.

## Blockers

- Hardware GPU appearance and frame time not measured this session; SwiftShader is slow.

## Notes

- A screen-grid heightfield is still a continuous shell, not individual cutout blades.
  Close ups at tall settings can still read as tufts or show faceting. Fixed-scale
  detail may shimmer in motion at range. Temporal AA is not implemented.
- `scripts/check-ssdm.mjs` is the automated depth/ridge probe; `scripts/ridgecheck.mjs`
  and `scripts/shot_close_default.mjs` are manual diagnostics.
