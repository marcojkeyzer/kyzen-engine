# Low-latency WebGL2 presentation

## Controls

In **Kyzen → View → Presentation**, choose **Base unwarped**, **Warp only**, or
**2×, 3×, 4×, 6×, 8×, 12×, 16×, 24×, or 32× frame gen + warp** (default 2×).
An N× mode schedules up to N−1 intermediate frames per heavy frame; it does not
multiply display refresh. At 32× and 60 submitted FPS, the world may only refresh about
2 times per second. Camera cuts can force earlier refreshes. High modes can make
animation look stale and expose more reprojection artifacts.

**Frame gen prediction** scales motion extrapolation; 0% skips the gather and reprojects
the last heavy frame. The other sliders control a 0–25% tangent-FOV guard band (default
20%) and 0–30 ms rotational draw-ahead. For a soft horizon, compare **Base unwarped**
with **Warp only** at 0% overscan. Less overscan leaves more samples in the visible
viewport but can expose the edge of the captured frame during a fast turn. If the horizon
is soft even in the base mode, check **Render resolution (%)** and **Farthest render
scale (%)** in the View tab; both default to 100%. **Horizon haze (%)** separately
controls distance contrast past the first kilometre and defaults to 20%.

The toolbar and settings panel are native browser UI, independent of world render
resolution or reprojection. Built-in scenes and **Manage named scene presets** are in
the Kyzen panel. Existing named scenes use the same browser storage as before; Add,
Save, Load, and Remove work from the panel. Drag/touch to look, WASD to move, F to switch
fly/walk, Space to jump, and T for third person.

## Pipeline and resource ownership

- `ThreeRenderer` explicitly requests a WebGL2 context with `desynchronized: true`,
  `preserveDrawingBuffer: true`, no antialiasing, and an opaque drawing buffer.
  Desynchronization is a browser hint, not a scanout guarantee.
- `FreeCamera` processes every coalesced pointer sample, including touch pointers, and
  runs an independent 240 Hz fixed-step accumulator. It catches up again immediately
  before final reprojection. Tab suspension drops accumulated time; catch-up is capped
  at 100 ms. Event listeners and timers are disposed on HMR.
- `GroundProbe` asynchronously caches a 65×65 patch of integer heightfield vertices.
  The controller samples the exact one-meter terrain triangles and capsule shoulders
  **on the CPU** at each fixed step. Walking, ledge rejection, jump and gravity no
  longer require a GPU readback per step. Patches refresh 16 meters before their
  boundary. At an uncached boundary, teleport or settings revision, movement stops
  conservatively until a valid patch arrives. This remains heightfield collision,
  not collision against individual tree/rock meshes.
- `FramePresentation.frameCamera` is a snapshot, never the live input camera. Its
  expanded projection and optional bounded angular look-lead drive terrain culling,
  forest preparation, G-buffer capture, SSDM, water, clouds and world effects. The
  original camera retains the player's normal FOV. Projection overscan is rendered
  at the configured render resolution, trading some angular pixel density for coverage.
- On heavy ticks (1, 3, 5, … at the default 2× cadence), the heavy path writes an RGBA16F world color target
  with a logarithmic depth texture. A fullscreen MRT resolve reconstructs the **final
  post-SSDM** camera-relative position, and computes
  `velocity = NDC_current(P_displaced) - NDC_previous(P_displaced)`.
  Previous depth rejects occluded/unmatched history. All metadata uses NEAREST and
  texelFetch. Relative positions use RGBA32F to retain local precision and support
  the 140 km horizon; color and velocity use RGBA16F. EXT_color_buffer_float is required.
- On intermediate ticks (2, 4, 6, … at 2×), a fullscreen, two-iteration inverse
  motion gather runs when prediction is enabled. A 3×3 depth/confidence-weighted neighborhood selects source texels. Color,
  position and motion are written to a **separate** generated world target, never
  read/written in place. Heavy history is double-buffered and never overwritten by
  generated output. G-buffer, SSDM, forest preparation and world rasterization are skipped.
- Heavy rendering and metadata resolve end with a flushed GPU fence. A nonblocking
  timer polls it and yields to browser input/kinematic tasks. Only **after GPU
  completion**, rather than merely after issuing the draw calls, does presentation
  sample the controller and construct the newest VP. Intermediate ticks latch before
  selecting the gather and warp path. Pure rotation uses full-screen ray reprojection
  without a depth grid. With translation, the rotation pass fills small holes beneath
  an indexed four-pixel grid of stored 3-D positions. DoubleSide disables culling; depth
  testing resolves visibility. The grid and underlay only favor farther samples across
  depth jumps when estimated translation parallax exceeds one pixel, avoiding unnecessary
  pulls at distant silhouettes. Generated samples retain their gathered 3-D position so
  camera motion is not applied twice during warp. Base mode directly displays world color
  without overscan, draw-ahead, or a grid.
- The player/debug capsule renders afterward using the newest camera, outside all
  temporal history, with its own cleared depth range.
  The toolbar and settings panel are composited separately by the browser.
- A second nonblocking GPU fence bounds submitted work to one presentation at a time in
  both paced and uncapped engine loops. While busy, rAF skips GPU submission, not
  kinematics. Resize, mode/projection/overscan changes, context restore and large
  camera cuts invalidate temporal history.

## Timing and limits

Base and warp times are asynchronous EXT_disjoint_timer_query_webgl2 GPU measurements.
Disjoint results are discarded. Where unsupported the Presentation panel labels these
as **CPU submit** times, which do not measure GPU execution. Warp time includes the
background underlay and grid but excludes near geometry. Base time covers the heavy
world callback, excluding the metadata resolve. Output FPS is submitted presentations
per elapsed wall time, not an OS scanout measurement. Input-to-warp age is the time since
the latest consumed input event at the CPU warp boundary; it grows while idle and does
not include unknown driver/compositor/scanout latency.

This is an experimental WebGL presentation path, not NVIDIA Reflex integration. It
cannot promise a sub-1 ms warp or a 2× speedup: GPU bandwidth, base cost, display refresh,
CPU stalls, fence pacing and browser scheduling all affect the result. Heavy-completion
polling can incur the browser's nested-timer clamp (typically up to a few milliseconds);
there is no WebGL pre-scanout callback. JS event handlers
and the timer cannot execute while a heavy main-thread JS task is running. A dedicated
worker renderer/input transport would be needed to remove that CPU restriction. No
synchronous waits or framebuffer readbacks are used in the production presentation path.

With no future frame buffered, advection is **forward prediction**, not bidirectional
interpolation. At 100% prediction, the intermediate tick samples at `t=i/N` of the
preceding heavy-frame interval (`i=1…N−1` for an N× cadence). Motion
is camera/static-world motion computed from final
displaced positions; it does **not** track a material point's previous wind/deformation
position or independently animated rigid objects. Those need per-object/deformation
history in their own materials before accurate animation frame generation is possible.
The current frame generator holds such animation at the last heavy sample. Reprojection
still updates the visible camera pose every submitted tick.

Newly revealed surfaces cannot be reconstructed if absent from both retained frames.
Far-neighbor selection, the underlay and overscan reduce foreground streaks and uncovered
borders but are heuristic, especially for thin silhouettes, large translations, and
camera turns outside the guard band. Transparent effects are carried with the resolved
depth underneath them rather than having independent multilayer motion/depth.

## Validation

```sh
npm run typecheck
npm run build
npm run test:presentation
```

The presentation test launches Chromium/SwiftShader against an isolated synthetic scene.
It checks real shader compilation, MRT/depth reconstruction, heavy/generated cadence,
mode switching, late camera sampling, resize/history invalidation, CPU triangle-cache
collision, ledge rejection, jump/landing, coalesced touch input, independent kinematic
progress without rendering, WebGL errors, tuning controls, panel sizing independent of
render scale, and named scene save/load. It also checks the 32× cadence and that the
stationary no-overscan warp matches the unwarped output. SwiftShader timing is not a
hardware performance benchmark. Validate
GPU times, fast strafes past trees, rapid turns, and sustained output cadence on target
desktop/mobile GPUs before claiming speedups.
