# Kyzen Engine

A procedural, shader-driven 3D engine aiming for realistic visuals: high fidelity up close, and densely populated multi-kilometre horizons — at minimal frame cost. (An aspiration, not a photorealism guarantee.)

## Rendering Pipeline

- **GPU-driven vegetation** — compute placement and culling, compaction, multi-draw-indirect; zero per-frame CPU instance upload.
- **Quadtree terrain** — fixed, stitched chunks over a world-space height field; dense near detail, coarse far chunks, horizon to 10 km.
- **Near-to-horizon foliage** — baked 3D tree/shrub/ground-plant meshes up close (alpha-cutout leaves, branch sprays, wind, contact push), then clipped multi-kilometre LODs (depth-corrected impostors, grove cards, broad-grove tier, raised canopy capped ≤10 km) — not all foliage at full detail.
- **Procedural + photographic materials** — triplanar rock scans, relief bump, grass/litter/bark detail, mip-filtered by footprint so detail survives to the horizon. Four biome landforms (meadow, dry steppe/mesa, wetland fen, highland) with distinct world-space procedural palettes.
- **Screen-space relief (SSDM)** — near-camera geometric relief for grass/snow/rock/dirt (Relief tier only, default on; fade ~18–45 m; `--set ssdm 0` to compare). Visual only — no physics mesh deformation; session-bounded walker stamps compress snow and influence grass.
- **Atmosphere & weather** — analytic sky, volumetric clouds with cloud-top compositing, signed rain/snow, wet-ground sheen, settled snow, ocean with analytic sky reflections.
- **Grass** — compute-planted blades on actual terrain triangles, wind-bent, fading into footprint-filtered meadow material.

## Quick Start

```bash
# Native C++20 / Vulkan 1.3 — primary engine
make -C native -j
./native/build/kyzen-native

# Browser reference
npm install && npm run dev
```

## Controls

| Input | Action |
|---|---|
| `WASD` / mouse | Move / look |
| `F` | Toggle walk / fly |
| `Shift` | Sprint / boost |
| `Space` / `Ctrl` | Jump or climb / descend |
| Scroll | Fly speed |
| `Tab` | Live settings |
| `F3` / `H` | Performance HUD |
| `Esc` | Release cursor / close settings |

## Testing & Benchmarking

```bash
make -C native check
make -C native check-render
make -C native bake-models
./native/build/kyzen-native --headless --benchmark 100
./native/build/kyzen-native --benchmark 2000 --width 1280 --height 720
```

## Docs

- [Native engine](native/README.md)
- [Architecture](ARCHITECTURE.md)
- [Presentation (frame generation)](PRESENTATION.md)
