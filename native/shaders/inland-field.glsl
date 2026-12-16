// Native inland hydrology helper contract. This file is deliberately a no-op
// unless a caller explicitly enables inland water (signed scene step < 0) and
// supplies the shared surface stage below. It is shared by terrain, placement,
// and the dedicated inland-water draw so the masks, beds, and stage cannot
// disagree.
//
// Requires world-noise.glsl and height.glsl (band/rampField helpers). It does
// not read the eye or view distance, so every mask and carve is camera
// independent and world-seeded through the caller's seedOffset.
#ifndef KYZEN_INLAND_FIELD_GLSL
#define KYZEN_INLAND_FIELD_GLSL

// A single level stage keeps the water draw to four vertices. It is below the
// ocean's 12 m seaLevel on purpose: inland reaches can never cover the ocean
// plane, even before the host adds the inland pipeline. Raise both this stage
// and the carving stage together if the host later exposes an inland level.
const float inlandStage = 0.0;
const float inlandRiverDepth = 4.0;
const float inlandLakeDepth = 11.0;
// Full carving is allowed in the lowland near the stage. The smooth fade
// reaches zero well below mountain relief, so a chance mask contour cannot
// trench a mountain. This is a cheap terrain gate, not a drainage simulation.
const float inlandLowlandStart = 10.0;
const float inlandLowlandEnd = 48.0;

bool inlandEnabled(float signedStep) { return signedStep < 0.0; }

// Distance to the n.x == 0.5 contour, faded over [lo,hi]. The returned
// (value, d/dx, d/dz) uses the same band gradient, so the carve derivative is
// finite even at the contour center.
vec3 inlandContourMask(vec3 n, float lo, float hi) {
    float d = abs(n.x - 0.5);
    float t = clamp((d - lo) / (hi - lo), 0.0, 1.0);
    float m = 1.0 - t*t*(3.0 - 2.0*t);
    float dm = -6.0*t*(1.0 - t) / (hi - lo);
    float side = n.x >= 0.5 ? 1.0 : -1.0;
    return vec3(m, dm * side * n.yz);
}

// Chain a q-space scalar field through q = p + warp*(wa.x, wb.x). The warp
// derivative is carried explicitly, so masks remain world-anchored and smooth.
vec3 inlandChain(vec3 fieldQ, vec3 wa, vec3 wb, float warp) {
    return vec3(fieldQ.x, fieldQ.yz + warp * (wa.yz * fieldQ.y + wb.yz * fieldQ.z));
}

// River and lake masks in the same slowly warped lowland domain. Rivers are
// narrow 0.5-contour bands, so they meander deterministically without a
// simulation. Lakes are broad threshold patches of a separate low-frequency
// basin field; they commonly meet a river but are not forced to.
void inlandMasks(vec2 xz, vec2 seedOffset, out vec3 river, out vec3 lake) {
    vec2 p = xz + seedOffset;
    vec3 wa = band(p, 0.00095, vec2(6.4, -15.1));
    vec3 wb = band(p, 0.00155, vec2(-12.3, 4.8));
    const float warp = 150.0;
    vec2 q = p + warp * (vec2(wa.x, wb.x) - 0.5);

    // Main reach plus a narrower tributary family. Their shared warp keeps
    // them continuous across every world tile and seed.
    vec3 riverA = inlandContourMask(band(q, 0.00120, vec2(10.1, -3.4)), 0.020, 0.095);
    vec3 riverB = inlandContourMask(band(q, 0.00255, vec2(-7.3, 13.6)), 0.012, 0.070);
    river = inlandChain(0.85*riverA + 0.45*riverB, wa, wb, warp);

    // The high threshold keeps the basins separate instead of flooding every
    // low point. A second band breaks the largest basin outlines so a lake has
    // an irregular shore, not a single noise plateau.
    vec3 basin = band(q, 0.00058, vec2(-9.2, 17.9));
    vec3 breakup = band(q, 0.00135, vec2(22.7, -8.3));
    vec3 lakeQ = rampField(vec3(basin.x + 0.10*(breakup.x - 0.5),
        basin.yz + 0.10*breakup.yz), 0.56, 0.82);
    lake = inlandChain(lakeQ, wa, wb, warp);
}

// Scalar water presence and lake share for the water shader. x is the union
// mask, y is the lake fraction used only for the inland palette.
vec2 inlandWaterMask(vec2 xz, vec2 seedOffset) {
    vec3 river, lake;
    inlandMasks(xz, seedOffset, river, lake);
    float raw = max(river.x, lake.x);
    float lakeShare = raw > 1e-5 ? lake.x / raw : 0.0;
    return vec2(clamp(raw, 0.0, 1.0), clamp(lakeShare, 0.0, 1.0));
}

// Water fragment helper: x = union mask, y = lake share, z = target bed depth.
// The bed depth is the same value the terrain carve aims for, not a second
// hydrology estimate.
vec4 inlandWaterSample(vec2 xz, vec2 seedOffset) {
    vec3 river, lake;
    inlandMasks(xz, seedOffset, river, lake);
    float raw = max(river.x, lake.x);
    float lakeShare = raw > 1e-5 ? lake.x / raw : 0.0;
    float bed = max(inlandRiverDepth*river.x, inlandLakeDepth*lake.x);
    return vec4(clamp(raw, 0.0, 1.0), clamp(lakeShare, 0.0, 1.0), max(bed, 0.0), 0.0);
}

// Lower the ground toward a bed below `stage` wherever a mask is present. The
// drop is limited to ground above that bed, so an already-deep basin is not
// lifted or over-carved. The lowland gate and mask fades make the banks
// continuous and keep high mountains untouched. amount == 0 is an exact no-op.
vec3 inlandCarveField(vec2 xz, vec2 seedOffset, vec3 field, float amount, float stage) {
    if (amount <= 0.0) return field;
    vec3 river, lake;
    inlandMasks(xz, seedOffset, river, lake);
    vec3 bed = inlandRiverDepth*river + inlandLakeDepth*lake;

    float lowU = clamp((field.x - (stage + inlandLowlandStart)) /
        (inlandLowlandEnd - inlandLowlandStart), 0.0, 1.0);
    float low = 1.0 - lowU*lowU*(3.0 - 2.0*lowU);
    float lowSlope = -6.0*lowU*(1.0 - lowU) /
        (inlandLowlandEnd - inlandLowlandStart);
    vec2 lowGradient = lowSlope * field.yz;

    float floorY = stage - bed.x;
    float drop = max(0.0, field.x - floorY);
    vec2 dropGradient = drop > 0.0 ? field.yz + bed.yz : vec2(0.0);
    float carve = amount * low * drop;
    vec2 carveGradient = amount * (low * dropGradient + drop * lowGradient);
    return vec3(field.x - carve, field.yz - carveGradient);
}
#endif
