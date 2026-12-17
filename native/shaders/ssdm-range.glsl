// Shared SSDM near-range gate. Terrain capture (terrain.frag) and the SSDM
// grid (ssdm.vert/ssdm.frag) must agree on where displaced relief exists:
// full amplitude within ~18 m of the eye, faded out by ~45 m. Beyond that
// the copy pass alone shows the base terrain, and neither shader pays for
// procedural relief at far geometry.
//
// The fade is applied EXACTLY ONCE, in ssdm.vert (disp and height are
// scaled by ssdmRangeWeight there). The terrain capture therefore emits
// real weights inside the far cutoff and hard zero at/beyond it (see
// ssdmInRange) -- multiplying the capture by the smooth weight as well
// double-faded relief through the mid range and shrank the weight sums
// the relief height is built from. ssdm.frag does not re-apply the
// weight either; it validates against interpolated vertex outputs.
#ifndef SSDM_RANGE_GLSL
#define SSDM_RANGE_GLSL

const float ssdmRangeFull = 18.0;
const float ssdmRangeFar = 45.0;

float ssdmRangeWeight(float eyeDistance) {
    if (!(eyeDistance > 0.0)) return 0.0;
    return 1.0 - smoothstep(ssdmRangeFull, ssdmRangeFar, eyeDistance);
}

// Capture-side gate: real weights inside the far cutoff, zero outside.
// The smooth visual fade is the vertex stage's job (above).
bool ssdmInRange(float eyeDistance) {
    return eyeDistance > 0.0 && eyeDistance < ssdmRangeFar;
}

#endif
