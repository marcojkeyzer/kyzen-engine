// Terrain.ts / MountainField.ts. A field is (height, d/dx, d/dz).
// Evaluate a value and its gradient using the same four lattice hashes.
vec3 noiseField(vec2 p) {
    vec2 i = floor(p), f = fract(p), w = f*f*(3.0-2.0*f);
    float a = hash(i), b = hash(i + vec2(1,0));
    float c = hash(i + vec2(0,1)), d = hash(i + vec2(1,1));
    return vec3(mix(mix(a,b,w.x), mix(c,d,w.x), w.y),
        6.0*f*(1.0-f)*vec2(mix(b-a,d-c,w.y), mix(c-a,d-b,w.x)));
}
vec3 band(vec2 p, float frequency, vec2 offset) {
    vec3 n = noiseField(p * frequency + offset);
    return vec3(n.x, n.yz * frequency);
}
vec3 fbmField(vec2 p, float frequency, float footprint, float valueFilter) {
    vec3 total = vec3(0.0);
    float a = 0.5;
    for (int i = 0; i < 5; ++i) {
        float valueWeight = 1.0-smoothstep(.28,.84,valueFilter*frequency);
        // On a distant grid unresolved octaves converge to their mean.
        // Keeping these terms past Nyquist aliases low-amplitude ripples
        // into jagged mountains, and wastes hash samples.
        vec3 n = vec3(.5,0,0);
        if (valueWeight > 0.0) {
            n = band(p,frequency,vec2(0));
            n.x = mix(.5,n.x,valueWeight);
            n.yz *= min(valueWeight,1.0-smoothstep(.15,.75,footprint*frequency));
        }
        total += a*n;
        frequency *= 2.0;
        a *= 0.5;
    }
    return total;
}
vec3 rampField(vec3 n, float lo, float hi) {
    float t = clamp((n.x - lo) / (hi - lo), 0.0, 1.0);
    return vec3(t*t*(3.0-2.0*t), n.yz * (6.0*t*(1.0-t)/(hi-lo)));
}
vec3 absField(vec3 n) {
    float v = sqrt(n.x*n.x + 0.001);
    return vec3(v, n.yz * n.x / v);
}
vec3 ridge(vec3 n, float roundness) {
    vec3 u = 2.0*n - vec3(1,0,0);
    float v = sqrt(u.x*u.x+roundness);
    return vec3(1.0-v,-u.yz*u.x/v);
}
// World-space band limit. The sample interval is a fixed property of the
// displacement field, not camera distance or clipmap level, so the same world
// XZ always evaluates the same height. Detail near two samples per wavelength
// fades to its mean before it can fold into visible ripples. With
// sampleInterval == 0 every weight is exactly one, preserving the unfiltered
// fixture formula.
float bandRetain(float frequency, float sampleInterval, float start, float end) {
    return 1.0 - smoothstep(start,end,max(0.0,sampleInterval)*frequency);
}
vec3 mountainProfile(vec2 xz, vec2 seedOffset, float valueFilter, float sampleInterval) {
    float fromStart = length(xz);
    if (fromStart <= 130.0) return vec3(0);
    vec2 p = (xz + seedOffset) / 760.0;
    vec3 wx = band(p, 0.83, vec2(17.6, 4.1));
    vec3 wz = band(p, 0.83, vec2(-8.3, 23.7));
    vec2 q = p + 0.70 * (vec2(wx.x,wz.x) - 0.5);
    float cutoff = mix(0.87, 0.16, 0.58);
    vec3 belt = rampField(band(q, 0.50, vec2(8.4, -11.2)), cutoff - 0.10, cutoff + 0.19);
    if (belt.x <= 0.0) return vec3(0);
    // Unlike adding higher-frequency height noise, widening unresolved
    // ridge crests avoids sharpening a single low-resolution triangle.
    float rounded = .001 + .036*smoothstep(0.0,19.0,valueFilter);
    // Calibrate each ridge against the fixed world reconstruction interval.
    // At the native 0.5 m scale every ridge octave is retained; the explicit
    // weights still let a coarser fixture fade unresolved octaves to their
    // mean rather than to zero, so ranges keep their height.
    vec3 ridgeMean = vec3(.51,0,0);
    float mainRetain = bandRetain(1.15/760.0,sampleInterval,.55,1.15);
    float midRetain = bandRetain(2.85/760.0,sampleInterval,.24,.52);
    float fineRetain = bandRetain(6.5/760.0,sampleInterval,.32,.68);
    vec3 crest = 0.76 * mix(ridgeMean,ridge(band(q, 1.15, vec2(5.7, 12.9)),rounded),mainRetain)
               + 0.18 * mix(ridgeMean,ridge(band(q, 2.85, vec2(-7.6, 3.2)),rounded),midRetain)
               + 0.06 * mix(ridgeMean,ridge(band(q, 6.5, vec2(18.2, -4.9)),rounded),fineRetain);
    float power = pow(max(crest.x, 0.001), 1.85 - 1.0);
    crest = vec3(crest.x * power, crest.yz * (1.85 * power));
    vec3 channel = absField(2.0 * band(q, 1.55, vec2(-5.9, -18.7)) - vec3(1,0,0));
    // The incision ramp is only ~0.28/1.55 of the drainage wavelength (about
    // 137 m), so use the same fixed reconstruction interval for its band
    // weight. A coarser fixture fades unresolved carving toward its mean
    // rather than letting the walls alias.
    float channelRetain = bandRetain((1.55/760.0)/0.28,sampleInterval,.35,.75);
    vec3 channelCarve = 0.50 * 0.45 * (vec3(1,0,0) - rampField(channel, 0.04, 0.32));
    crest -= mix(vec3(.04,0,0),channelCarve,channelRetain);
    if (crest.x <= 0.0) return vec3(0);
    vec2 g = belt.x * crest.yz + crest.x * belt.yz;
    g = (g + 0.70 * (wx.yz * g.x + wz.yz * g.y)) / 760.0;
    vec3 basin = rampField(vec3(fromStart, xz / fromStart), 130.0, 370.0);
    float h = belt.x * crest.x;
    return vec3(h * basin.x, basin.x * g + h * basin.yz);
}
vec3 terrainFieldFiltered(vec2 xz, vec2 seedOffset, float foothills, float mountains, float footprint, float valueFilter, float sampleInterval) {
    vec2 p = xz + seedOffset;
    vec3 base = band(p, 0.02 / 1.6, vec2(0)) * 2.0 - vec3(1,0,0);
    base += fbmField(p, 0.08 / 1.6, footprint,valueFilter) * 1.5;
    base += fbmField(p, 0.5, footprint,valueFilter) * (0.5 * 0.9);
    base *= 3.5 * foothills;
    if (mountains > 0.0) {
        vec3 m = mountainProfile(xz, seedOffset,valueFilter,sampleInterval);
        if (m.x > 0.0) {
            vec3 crags = vec3(1,0,0) + 0.18 * (band(p, 0.033, vec2(0)) - vec3(0.5,0,0));
            float retain = 1.0-smoothstep(.28,.84,valueFilter*.033);
            crags.x = mix(1.0,crags.x,retain);
            crags.yz *= min(retain,1.0-smoothstep(.15,.75,footprint*.033));
            base += mountains * vec3(m.x * crags.x, crags.x * m.yz + m.x * crags.yz);
        }
    }
    return base;
}
vec3 terrainField(vec2 xz, vec2 seedOffset, float foothills, float mountains, float footprint) {
    return terrainFieldFiltered(xz,seedOffset,foothills,mountains,footprint,0.0,0.0);
}
// Native-only world landform. The fixture functions above stay byte-for-byte
// compatible with the browser; only terrainWorldField below uses these.
// A rounded ridge keeps the same derivative formulation as ridge(), but
// normalizes the crest so broad, overlapping ranges add without raising the
// sharpness of an individual crest.
vec3 softRidgeField(vec3 n, float roundness) {
    vec3 u = 2.0*n - vec3(1,0,0);
    float v = sqrt(u.x*u.x + roundness);
    float span = sqrt(1.0 + roundness) - sqrt(roundness);
    float inv = 1.0 / span;
    return vec3((sqrt(1.0 + roundness) - v) * inv,
        -u.yz * u.x * inv / v);
}
// Coherent, world-scale rolling hills. Two low-frequency bands warp the hill
// lattice before three gentle bands are summed. The warp derivative is carried
// through explicitly, so the returned gradient stays exact.
vec3 rollingHillField(vec2 p) {
    vec3 wa = band(p, 0.00115, vec2(15.7, -6.3));
    vec3 wb = band(p, 0.00190, vec2(-9.4, 21.2));
    const float warp = 150.0;
    vec2 q = p + warp * (vec2(wa.x, wb.x) - 0.5);
    vec3 h1 = band(q, 0.00220, vec2(3.1, -12.7));
    vec3 h2 = band(q, 0.00700, vec2(-7.7, 5.9));
    vec3 h3 = band(q, 0.02000, vec2(18.4, 2.6));
    const float a1 = 24.0, a2 = 9.5, a3 = 3.0;
    float h = (h1.x - 0.5) * a1 + (h2.x - 0.5) * a2 + (h3.x - 0.5) * a3;
    vec2 g = h1.yz * a1 + h2.yz * a2 + h3.yz * a3;
    g += warp * (wa.yz * g.x + wb.yz * g.y);
    return vec3(h,g);
}
// Broad range belts are sampled in a slowly warped domain. A low body plus
// rounded main/secondary ridges gives contiguous massifs instead of isolated
// sharp peaks. Roughness is a single low-amplitude band, not a crag stack.
vec3 rollingMountainField(vec2 xz, vec2 p) {
    float fromStart = length(xz);
    if (fromStart <= 150.0) return vec3(0);
    vec3 wm = band(p, 0.00038, vec2(-13.2, 8.6));
    vec3 wn = band(p, 0.00071, vec2(7.7, -18.3));
    const float warp = 260.0;
    vec2 q = p + warp * (vec2(wm.x, wn.x) - 0.5);
    vec3 beltA = band(q, 0.00036, vec2(5.3, -7.8));
    vec3 beltB = band(q, 0.00064, vec2(-11.1, 3.4));
    vec3 beltC = band(q, 0.00118, vec2(13.7, -2.5));
    vec3 beltD = band(q, 0.00230, vec2(-4.9, 17.2));
    vec3 belt = vec3(0.46*beltA.x + 0.29*beltB.x + 0.17*beltC.x + 0.08*beltD.x,
        0.46*beltA.yz + 0.29*beltB.yz + 0.17*beltC.yz + 0.08*beltD.yz);
    vec3 mask = rampField(belt, 0.32, 0.76);
    if (mask.x <= 0.0) return vec3(0);
    vec3 c1 = softRidgeField(band(q, 0.00082, vec2(2.9, -6.1)), 0.018);
    vec3 c2 = softRidgeField(band(q, 0.00175, vec2(-8.4, 7.7)), 0.030);
    vec3 c3 = softRidgeField(band(q, 0.00340, vec2(14.1, 1.3)), 0.045);
    vec3 crest = 0.68*c1 + 0.24*c2 + 0.08*c3;
    // Continuous mass under the ridges. The floor keeps adjacent crests joined
    // into one range rather than a row of separate spikes.
    vec3 body = vec3(0.16 + 0.84*crest.x, 0.84*crest.yz);
    // One broad, shallow drainage notch. It is much wider and weaker than the
    // old channeling, so it reads as a valley without vertical walls.
    vec3 channel = absField(2.0*band(q, 0.00155, vec2(-5.9, -18.7)) - vec3(1,0,0));
    vec3 carve = 0.11 * (vec3(1,0,0) - rampField(channel, 0.04, 0.40));
    body -= carve;
    vec2 g = mask.x * body.yz + body.x * mask.yz;
    g += warp * (wm.yz * g.x + wn.yz * g.y);
    float basin = smoothstep(150.0, 620.0, fromStart);
    float basinSlope = 6.0 * clamp((fromStart - 150.0) / 470.0, 0.0, 1.0)
        * (1.0 - clamp((fromStart - 150.0) / 470.0, 0.0, 1.0)) / 470.0;
    vec2 basinG = basinSlope * xz / fromStart;
    float h = mask.x * body.x;
    g = basin * g + h * basinG;
    h *= basin;
    vec3 rough = band(p, 0.014, vec2(-4.2, 6.7));
    const float roughness = 0.028;
    float modulation = 1.0 + roughness * (rough.x - 0.5);
    return vec3(h * modulation, modulation * g + h * roughness * rough.yz);
}
// Fixed world-space reconstruction band. 0.5 m is the finest native clipmap
// spacing: filtering below it only removes detail the near ring cannot show.
// Every ring evaluates this same sample, so moving the eye or changing
// Terrain LOD cannot move a fixed world XZ. This is not a 0.5 m mesh over the
// full 10 km: coarse rings still reconstruct the fixed sample at their own
// spacing, so a band above a far ring's Nyquist can under-sample. That is a
// static LOD approximation, not a camera-dependent warp.
const float terrainSampleInterval = .5;
const float terrainFootprint = .5;
const float terrainValueFilter = .62;
vec3 terrainWorldField(vec2 p, vec2 seedOffset, float foothills, float mountains) {
    // Multiply before adding so foothills == 0 is exactly flat here, and keep
    // the mountain branch out of the arithmetic when mountains == 0.
    vec3 field = rollingHillField(p + seedOffset) * foothills;
    if (mountains > 0.0) {
        vec3 mountain = rollingMountainField(p, p + seedOffset);
        if (mountain.x != 0.0) field += mountain * mountains;
    }
    return field;
}
// Compatibility wrapper for callers that still carry an eye. The eye is
// deliberately ignored: displacement and its gradient are world-only.
vec3 terrainRenderedField(vec2 p, vec2 eye, vec2 seedOffset, float foothills, float mountains) {
    return terrainWorldField(p,seedOffset,foothills,mountains);
}
// Fixture helper for the unfiltered browser defaults.
float elevation(vec2 xz, vec2 seedOffset) { return terrainField(xz, seedOffset, 1.0, 420.0, 0.0).x; }

// The opt-in inland hydrology helper contract lives in inland-field.glsl. It
// is deliberately not included here: the browser fixture concatenates this
// file and cannot resolve a GLSL include, and the default runtime has no water
// surface stage. A future consumer should include it after height.glsl and
// call inlandCarveField() with amount > 0 only when rendering water at stage.
