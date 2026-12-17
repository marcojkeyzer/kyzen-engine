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
// NOTE: the finest hill band (h3), beltD, the c3 crest micro-band, the
// mountain roughness band and its internal drainage notch were folded into
// the retained bands (weights renormalized; drainage now comes from the
// shared biome channel carve in terrainWorldField). This keeps the
// placement compute shaders within llvmpipe's JIT budget on software
// rasterizers now that the field also evaluates biome zones + profiles.
vec3 rollingHillField(vec2 p) {
    vec3 wa = band(p, 0.00115, vec2(15.7, -6.3));
    vec3 wb = band(p, 0.00190, vec2(-9.4, 21.2));
    const float warp = 150.0;
    vec2 q = p + warp * (vec2(wa.x, wb.x) - 0.5);
    vec3 h1 = band(q, 0.00220, vec2(3.1, -12.7));
    const float a1 = 30.0;
    float h = (h1.x - 0.5) * a1;
    vec2 g = h1.yz * a1;
    g += warp * (wa.yz * g.x + wb.yz * g.y);
    return vec3(h,g);
}
// Broad range belts are sampled in a slowly warped domain. A low body plus
// rounded main/secondary ridges gives contiguous massifs instead of isolated
// sharp peaks. Roughness is a single low-amplitude band, not a crag stack.
vec3 rollingMountainField(vec2 xz, vec2 p) {
    float fromStart = length(xz);
    if (fromStart <= 150.0) return vec3(0);
    // No domain warp here (the 260 m warp was <10% of the belt wavelength):
    // ranges sample p directly, saving two bands per tap in placement.
    vec2 q = p;
    vec3 beltA = band(q, 0.00036, vec2(5.3, -7.8));
    vec3 belt = beltA;
    vec3 mask = rampField(belt, 0.32, 0.76);
    if (mask.x <= 0.0) return vec3(0);
    vec3 c1 = softRidgeField(band(q, 0.00082, vec2(2.9, -6.1)), 0.018);
    vec3 crest = c1;
    // Continuous mass under the ridges. The floor keeps adjacent crests joined
    // into one range rather than a row of separate spikes.
    vec3 body = vec3(0.16 + 0.84*crest.x, 0.84*crest.yz);
    // (The shallow drainage notch moved to the shared biome channel carve.)
    vec2 g = mask.x * body.yz + body.x * mask.yz;
    float basin = smoothstep(150.0, 620.0, fromStart);
    float basinSlope = 6.0 * clamp((fromStart - 150.0) / 470.0, 0.0, 1.0)
        * (1.0 - clamp((fromStart - 150.0) / 470.0, 0.0, 1.0)) / 470.0;
    vec2 basinG = basinSlope * xz / fromStart;
    float h = mask.x * body.x;
    g = basin * g + h * basinG;
    h *= basin;
    return vec3(h, g);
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
// Smoothly quantized stepped plateaus (mesas): most of each step is flat,
// with a crisp riser occupying the top `riserSharpness` fraction of a step.
// Chain rule: h_out = step*(floor(t)+smooth(frac(t))) with t = h/step, so
// dh_out/dh = smooth'(frac)/riserWidth inside a riser and 0 on a tread.
// terraceField(vec3(0), ...) == vec3(0) exactly (floor(0)=0, frac=0, grad 0*0).
vec3 terraceField(vec3 f, float stepH, float riserSharpness) {
    if (stepH <= 0.0) return f;
    float width = clamp(riserSharpness, 0.02, 0.95);
    float t = f.x / stepH;
    float base = floor(t);
    float frac = t - base;
    float u = clamp((frac - (1.0 - width)) / width, 0.0, 1.0);
    float riser = u * u * (3.0 - 2.0 * u);
    float dh = (frac > 1.0 - width) ? (6.0 * u * (1.0 - u) / width) : 0.0;
    return vec3((base + riser) * stepH, f.yz * dh);
}
// Amplify the upper mountain body into sharp alpine ridges:
// h_out = refH * (h/refH)^power for h > 0, identity at/below zero.
// dh_out/dh = power * (h/refH)^(power-1), exact chain rule; zero input
// stays exactly zero (power > 1 makes the factor vanish at h == 0).
vec3 sharpenRidgeField(vec3 f, float power, float refH) {
    if (f.x <= 0.0 || refH <= 0.0) return f;
    float u = f.x / refH;
    // Polynomial form of u^power (s(0)=0, s(1)=1, s'(1)=power): identical
    // endpoints/derivative contract with exact chain rule, but no libm
    // pow() call -- placement taps evaluate this per sample and scalar
    // pow dominates software-rasterizer cost. s(u) = u^2*(a + c*u^2) with
    // c = (power-2)/2, a = 1-c gives s(1)=1 and s'(1)=2a+4c=power.
    float c = 0.5 * (power - 2.0);
    float a = 1.0 - c;
    float u2 = u * u;
    float shaped = refH * u2 * (a + c * u2);
    float dh = u * (2.0 * a + 4.0 * c * u2);
    return vec3(shaped, f.yz * dh);
}
// Product of two fields with exact gradient (used for valley masks).
vec3 mulField(vec3 a, vec3 b) {
    return vec3(a.x * b.x, a.yz * b.x + b.yz * a.x);
}
// Per-biome hill scale on the shared rolling-hill field. Wetland extras
// (marsh basin + mossy hummocks, band-limited against the fixed 0.5 m
// reconstruction interval so coarse rings fade them to their mean) are
// added by the caller only when the wetland climate weight is nonzero.
float biomeHillScale(int biome) {
    if (biome == 1) return 0.55;   // Dry steppe: lower rolling base.
    if (biome == 2) return 0.22;   // Wetland fen: low broad marshy basin.
    if (biome == 3) return 0.85;   // Highland: rolling shoulder hills.
    return 1.0;                    // Meadow: unchanged lush rolling hills.
}
vec3 wetlandExtras(vec2 wp) {
    vec3 basin = (band(wp, 0.00045, vec2(9.2, -4.4)) - vec3(0.5, 0.0, 0.0)) * 10.0;
    float humRetain = bandRetain(0.09, terrainSampleInterval, 0.35, 0.85);
    float humRetain2 = bandRetain(0.55, terrainSampleInterval, 0.35, 0.85);
    vec3 hummocks = (band(wp, 0.09, vec2(-3.7, 8.1)) - vec3(0.5, 0.0, 0.0)) * 1.6 * humRetain
                  + (band(wp, 0.55, vec2(6.3, 2.9)) - vec3(0.5, 0.0, 0.0)) * 0.35 * humRetain2;
    return basin * 0.35 + hummocks;
}
// Native geometry uses this continuous climate field, not the legacy
// discrete worldBiomeZone (retained for colour/placement compatibility).
// height.glsl is included after biome.glsl, so regionalBiome() is available.
// The 2x2 seeded cell centres bracketing the warped coordinate blend with
// a wide (0.19-cell) smoothstep per axis, including the diagonal climate;
// zero-weight centres are skipped and pure interiors touch one label only.
// Only the first legacy warp octave is kept, with its analytic Jacobian.
struct ClimateWeights { vec4 w; vec4 gradX; vec4 gradZ; };
ClimateWeights nativeClimateWeights(vec2 p, float seed) {
    vec2 q0 = p / 340.0 + vec2(13.71, -19.17) * seed;
    vec3 warpA = band(q0, 1.7, vec2(2.8, 7.1));
    vec3 warpB = band(q0, 1.6, vec2(-6.3, 1.1));
    vec2 qw = q0 + 0.74 * (vec2(warpA.x, warpB.x) - 0.5);
    // Cell centres sit at qw-0.5 == integer; the edge between centres is at
    // fract(qw-0.5) == 0.5. Axis weights are smoothstep over +/-0.19 cells.
    vec2 sc = qw - 0.5;
    vec2 base = floor(sc);
    vec2 f = sc - base;
    const float halfWidth = 0.19;
    vec2 lo = vec2(0.5 - halfWidth);
    vec2 u = clamp((f - lo) / (2.0 * halfWidth), 0.0, 1.0);
    vec2 t = u * u * (3.0 - 2.0 * u);
    vec2 dt = 6.0 * u * (1.0 - u) / (2.0 * halfWidth); // d(axis weight)/d(qw axis)
    vec4 w = vec4(0.0);
    vec4 gx = vec4(0.0);
    vec4 gz = vec4(0.0);
    for (int ix = 0; ix < 2; ++ix) {
        float wx = ix == 0 ? 1.0 - t.x : t.x;
        float dwx = ix == 0 ? -dt.x : dt.x;
        for (int iy = 0; iy < 2; ++iy) {
            float wy = iy == 0 ? 1.0 - t.y : t.y;
            float wc = wx * wy;
            if (wc <= 0.0) continue;
            float dwy = iy == 0 ? -dt.y : dt.y;
            // Gradient wrt qw, then through the warp Jacobian (J^T) and q0=p/340.
            vec2 gqw = vec2(dwx * wy, wx * dwy);
            vec2 gq0 = vec2(gqw.x * (1.0 + 0.74 * warpA.y) + gqw.y * (0.74 * warpB.y),
                            gqw.x * (0.74 * warpA.z) + gqw.y * (1.0 + 0.74 * warpB.z));
            vec2 gp = gq0 / 340.0;
            int biome = regionalBiome(base + vec2(float(ix), float(iy)));
            w[biome] += wc;
            gx[biome] += gp.x;
            gz[biome] += gp.y;
        }
    }
    // Meadow spawn override: multiply every regional weight by the smooth
    // radial keep factor over 64..118 m and give the remainder to meadow.
    float dist = length(p);
    float keep = smoothstep(64.0, 118.0, dist);
    vec2 gradKeep = vec2(0.0);
    if (dist > 64.0 && dist < 118.0) {
        float uu = (dist - 64.0) / 54.0;
        gradKeep = (6.0 * uu * (1.0 - uu) / 54.0) * (p / dist);
    }
    vec4 regionalW = w;
    w = regionalW * keep;
    w.x += 1.0 - keep;
    gx = gx * keep + regionalW * gradKeep.x;
    gz = gz * keep + regionalW * gradKeep.y;
    gx.x -= gradKeep.x;
    gz.x -= gradKeep.y;
    return ClimateWeights(w, gx, gz);
}
// Weighted profile with the exact d(weight)/d(xz) * height term.
vec3 weightedClimateField(vec3 profile, ClimateWeights cw, int biome) {
    float w = cw.w[biome];
    return vec3(profile.x * w, profile.yz * w + profile.x * vec2(cw.gradX[biome], cw.gradZ[biome]));
}
// Smooth main-belt mask from the shared mountain height, with its true
// derivative (6u(1-u)/ref * dm/dxz); it vanishes exactly when m does.
vec3 smoothMountainMask(vec3 m, float mountains) {
    float refH = max(mountains, 1.0);
    float u = clamp(m.x / refH, 0.0, 1.0);
    float maskX = u * u * (3.0 - 2.0 * u);
    return vec3(maskX, m.yz * (6.0 * u * (1.0 - u) / refH));
}
// Per-biome transform of the shared scaled mountain field (metres). The
// caller guarantees the 150 m spawn basin is already zero (the shared
// rollingMountainField returns vec3(0) there for every profile) and passes
// one shared drainage channel field (raw band + its absField) so the dry
// canyon and highland U-valley carves reuse a single noise evaluation.
// Secondary ridges and carves are gated by smoothMountainMask.
vec3 biomeMountainField(int biome, vec3 m, vec2 p, float mountains, vec3 channelBand, vec3 channel) {
    if (biome == 1) {
        // Dry steppe/mesa: terraced flat-topped plateaus (~19 m steps with
        // crisp risers) carved by subtle canyon gullies.
        vec3 terraced = terraceField(m, 19.0, 0.16);
        vec3 carve = (vec3(1, 0, 0) - rampField(channel, 0.03, 0.35)) * (0.10 * mountains);
        return terraced - mulField(carve, smoothMountainMask(m, mountains));
    }
    if (biome == 2) {
        // Wetland: only low, soft distant rises above the marsh.
        return m * 0.35;
    }
    if (biome == 3) {
        // Highland/alpine: sharpened jagged ridges plus a secondary sharp
        // ridge octave (soft ridge over the shared channel band), faded in
        // by the spawn basin and gated by the main belt mask, swept by
        // glacial U-valleys.
        float refH = max(mountains, 1.0);
        vec3 sharp = sharpenRidgeField(m, 1.65, refH);
        float fromStart = length(p);
        vec3 basin = rampField(vec3(fromStart, p / fromStart), 150.0, 620.0);
        vec3 mask = smoothMountainMask(m, mountains);
        vec3 secBand = softRidgeField(channelBand, 0.030) * refH;
        vec3 secondary = mulField(mulField(sharpenRidgeField(secBand, 2.0, refH) * 0.05, basin), mask);
        vec3 carve = (vec3(1, 0, 0) - rampField(channel, 0.04, 0.45)) * (0.16 * mountains);
        return sharp + secondary - mulField(carve, mask);
    }
    return m;
}
vec3 terrainWorldField(vec2 p, vec2 seedOffset, float foothills, float mountains) {
    // Multiply before adding so foothills == 0 stays exactly flat (apart
    // from the independent mountain branch), and keep that branch out of
    // the arithmetic entirely when mountains == 0, preserving exact zero
    // for flat controls. Weights are strictly world-space (seed derived
    // from the world seed offset, matching main.cpp camera()), so the
    // field stays exactly camera-independent. Shared hill/mountain/channel
    // fields are evaluated once; each nonzero climate's profile shaping
    // runs once and is accumulated with its weight gradient. Legacy
    // worldBiomeZone labels remain for colour/placement only.
    float biomeSeed = floor(seedOffset.x * 0.01366624301313326 + 0.5); // == round(seed/73.173) for uint world seeds
    vec2 wp = p + seedOffset;
    ClimateWeights cw = nativeClimateWeights(p, biomeSeed);
    vec3 field = vec3(0.0);
    if (foothills != 0.0) {
        vec3 hills = rollingHillField(wp);
        // Hills are linear in the per-climate scale, so fold the scales and
        // their weight gradients together, then apply the shared field once.
        float s0 = biomeHillScale(0), s1 = biomeHillScale(1);
        float s2 = biomeHillScale(2), s3 = biomeHillScale(3);
        float scale = cw.w.x * s0 + cw.w.y * s1 + cw.w.z * s2 + cw.w.w * s3;
        vec2 gradScale = vec2(cw.gradX.x * s0 + cw.gradX.y * s1 + cw.gradX.z * s2 + cw.gradX.w * s3,
                              cw.gradZ.x * s0 + cw.gradZ.y * s1 + cw.gradZ.z * s2 + cw.gradZ.w * s3);
        field = vec3(hills.x * scale * foothills,
                     foothills * (scale * hills.yz + hills.x * gradScale));
        if (cw.w.z > 0.0)
            field += weightedClimateField(wetlandExtras(wp) * foothills, cw, 2);
    }
    if (mountains > 0.0 && length(p) > 150.0) {
        vec3 m = rollingMountainField(p, wp) * mountains;
        if (m.x != 0.0 || m.y != 0.0 || m.z != 0.0) {
            vec3 channelBand = vec3(0.0);
            vec3 channel = vec3(0.0);
            if (cw.w.y > 0.0 || cw.w.w > 0.0) {
                channelBand = band(wp, 0.0013, vec2(-5.9, -18.7));
                channel = absField(2.0 * channelBand - vec3(1, 0, 0));
            }
            if (cw.w.x > 0.0) field += weightedClimateField(biomeMountainField(0, m, p, mountains, channelBand, channel), cw, 0);
            if (cw.w.y > 0.0) field += weightedClimateField(biomeMountainField(1, m, p, mountains, channelBand, channel), cw, 1);
            if (cw.w.z > 0.0) field += weightedClimateField(biomeMountainField(2, m, p, mountains, channelBand, channel), cw, 2);
            if (cw.w.w > 0.0) field += weightedClimateField(biomeMountainField(3, m, p, mountains, channelBand, channel), cw, 3);
        }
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
