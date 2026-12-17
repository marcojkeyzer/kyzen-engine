# Kyzen Native

Linux C++20 / Vulkan 1.3 engine. GPU-driven rendering aiming for realistic close-up detail and dense multi-kilometre horizons, at minimal frame cost (aspiration, not a photorealism guarantee).

## Dependencies & Build

C++20 compiler, GNU Make, `curl`, `tar`, GLFW 3, Vulkan loader, shaderc (Fedora: `glfw vulkan-loader shaderc`). Headers fetch into `native/build/deps/`; override `GLFW_LIB` / `VULKAN_LIB` / `SHADERC_LIB` if your distro names differ. Requires a Vulkan 1.3 driver.

```sh
make -C native -j
./native/build/kyzen-native
```

## Controls & Live Settings

Click the scene to capture the mouse. `Esc` releases it.

| Input | Action |
|---|---|
| `WASD` / mouse | Move / look (fly follows pitch) |
| `F` | Toggle walk / fly |
| `Shift` | Sprint / boost |
| `Space` / `Ctrl` | Jump or climb / descend |
| Scroll | Fly speed (5 m/s per notch, max 2,000 m/s) |
| `Tab` | Settings panel — ↑/↓ select, ←/→ adjust, `Tab`/`Esc` close |
| `F3` / `H` | Performance HUD |

Settings apply immediately, session only: **World** (seed, terrain LOD, mountains/foothills, materials, screen-space relief (SSDM), grass, forest, wind), **Scene** (haze, sun, clouds, weather, ocean), **Controls** (FOV 50–150°, HUD, speed).

## Rendering Pipeline

- **Terrain** — fixed, stitched quadtree chunks (0.5 m near grid) over a world-space height field; preloaded index patterns, no geometry uploads on movement. Four biome landforms — meadow, dry steppe/mesa, wetland fen, highland — each with its own world-space procedural palette (ground and rock).
- **Screen-space relief (SSDM)** — real geometric relief near the camera for grass/snow/rock/dirt. Relief tier only (`--set materials`, default on; `--set ssdm 0` to compare), fading ~18–45 m. Visual only, no physics mesh deformation; session-bounded walker stamps compress snow and influence grass.
- **Grass** — three compute-planted tiers on real terrain triangles, culled and compacted into one indirect draw; footprint-filtered meadow material to the horizon. Wind-bent, pushed by footsteps.
- **Baked 3D models** — optimized supplied mesh pack v2 (`assets/models.kzb`, preserving vertex colours and leaf cards): GPU-instanced near trees, shrubs/saplings, and ground plants, placed in the forest compute pass, drawn via multi-draw-indirect. See the asset notice — redistribution rights are unconfirmed.
- **Forest to the horizon** — clipped multi-kilometre LODs, not all foliage at full detail: near meshes (alpha-cutout sprays, independent leaves) → depth-corrected impostors (~520 m) → 40 m grove cards (1.56–3.44 km) → 100 m broad-grove tier (4–6 km) → raised canopy capped ≤10 km. Handoff by projected crown size.
- **Materials** — mipmapped photographic scans (grass, litter, rock, bark, needles), metric triplanar cliffs, relief bump; Simple / Textured / Relief via `--set materials`.
- **Weather, sky & water** — one shared wind field; signed rain/snow (`--set weather -100..100`) with wet sheen, settled + altitude snow, footprints; analytic sky, volumetric clouds with cloud-top compositing; ocean with carved seabed, beaches, analytic reflections (`--ocean`).

## CLI Flags

| Flag | Effect |
|---|---|
| `--set key value` | Live setting, e.g. `--set fov 60`, `--set lod 90`, `--set weather 100` |
| `--view x y z yaw pitch` | Start camera (metres, radians) |
| `--ocean` | Coast/islands, carved seabed, animated water |
| `--walk` | Start walking (capture: snap 1.7 m above terrain) |
| `--benchmark N` | N-frame benchmark: p50/p95 CPU + GPU times, GPU, present mode |
| `--profile` | Per-pass GPU intervals (placement, trees, terrain, Screen-space relief, impostors, canopy, grass/water, sky) |
| `--capture path.ppm` | Render one frame offscreen to PPM (`--footsteps` capture-only: deterministic walker stamps) |
| `--headless` | Fixed-view offscreen run, no window |
| `--seed N`, `--time S`, `--width/--height` | World seed / sim time / framebuffer size |
| `--gpu N`, `--vsync`, `--hud` | GPU index / FIFO present / HUD in benchmark |

```sh
./native/build/kyzen-native --headless --benchmark 100 --width 640 --height 360
./native/build/kyzen-native --capture out.ppm --ocean --view 3050 140 1750 0 -0.07
# Ground-level snow/SSDM walk (compare with `--set ssdm 0`):
./native/build/kyzen-native --walk --view 6 5 -34 .23 -.45 --set fov 65 --set weather 100
./native/build/kyzen-native --help
```

## Re-baking Models

Baked variants are checked in as `assets/models.kzb` and embedded by normal builds. Regenerate offline:

```sh
make -C native bake-models
```

## Verification

```sh
make -C native check         # terrain seams, settings/HUD/walk logic, shader packing
make -C native check-render  # offscreen lavapipe fixtures: terrain, grass, forest, weather, clouds, coast, walking, benchmark, profiler
```

Set `KYZEN_SOFTWARE_ICD` if the lavapipe manifest is non-standard.
