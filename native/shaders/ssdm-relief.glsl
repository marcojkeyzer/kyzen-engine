// World-anchored procedural relief for the SSDM grid, ported in spirit
// from the WebGL FoliagePass terrain profiles (only cheap value noise in
// world XZ, the shared wind field and the shared contact trail).
//
// Requires: view.glsl, world-noise.glsl (noise), wind.glsl,
// contact-trail.glsl, ssdm-common.glsl (ssdmNormOr) included before.
// weather-cover.glsl is included here for altitudeSnowFloor/snowWeather.
//
// One evaluation returns displacement plus shading cues and a smooth
// relief gradient normal. ONLY the vertex stage evaluates this (once per
// active grid vertex); the fragment stage interpolates disp/height/
// normal/cues and never re-runs relief -- that re-evaluation was the
// main per-pixel cost and a source of facet/crosshatch artefacts.
//
// footprint = approximate world size of one grid cell on the surface.
// detail fades every high frequency into a broad, low shape as the cell
// swallows it, so distant samples never point-sample centimetre detail
// into giant spikes. Per-material noise runs only for materials whose
// weight is actually present (a fully snow texel pays no grass/soil/
// rock noise). Amplitudes: grass tufts 0.10-0.25 m in clumps (low carpet
// between), snow drifts 0.06-0.20 m as a continuous blanket, rock
// shelves lower, dirt granular.
#ifndef SSDM_RELIEF_GLSL
#define SSDM_RELIEF_GLSL
#include "weather-cover.glsl"

struct SsdmRelief {
    vec3 disp;        // world offset from the undisplaced base point
    float height;     // scalar lift magnitude (before range fade)
    vec3 reliefN;     // smooth gradient normal around the base normal
    float grassTip;   // 0 base .. 1 blade tip, for tip shading
    float grassStrand;
    float snowPress;  // boot compression 0..1 (packed snow)
    float snowRim;
    float bootPress;  // generic boot pressure (dirt/grass/dry stamps)
    float stoneFrac;
    float dirtGran;
    float detail;     // 0 broad-only .. 1 full centimetre detail
};

float ssdmDetailFade(float footprint) {
    return 1.0 - smoothstep(0.055, 0.24, footprint);
}

// Conservative altitude-snow estimate without a biome lookup: exactly 0
// below the shared altitudeSnowFloor (165 m, the lowest biome snowline
// minus its band, so no biome can have altitude snow there) and reaching
// 1 by floor+80 m. Between, and for the higher snowlines, it can
// understate true altitude cover -- that only weakens a boot stamp, it
// can never stamp a dry-era step into weather-only snow at low ground.
// The captured snow weight must NOT be passed as altitude snow: it
// mixes weather cover in, which is exactly the false-stamp bug this
// estimate prevents. (A host/biome follow-up could pass the real
// altitude cover through a spare capture channel.)
float ssdmAltitudeSnowEst(vec3 p, vec3 n) {
    return smoothstep(altitudeSnowFloor, altitudeSnowFloor + 80.0, p.y)
         * smoothstep(0.35, 0.75, n.y);
}

// Smooth-part height (sum over present materials), used only for the
// vertex gradient normal. Mirrors the broad/mid terms of ssdmReliefAt
// but drops centimetre grain, wind sway and vegetation push; the boot
// term is included only when withBoot (verts inside the trail bounds),
// so print normals appear only where prints exist. Sampling this at
// footprint-scaled offsets gives a smooth, spike-free gradient.
float ssdmSmoothHeight(vec3 p, vec4 w, float detail, vec3 n, bool withBoot) {
    float h = 0.0;
    if (w.x > 0.01) {
        float clump = smoothstep(0.25, 0.75,
            0.7 * noise(p.xz * 0.9 + vec2(13.0, 29.0))
            + 0.3 * noise(p.xz * 0.38 + vec2(17.0, 5.0)));
        float tuftN = 0.62 * noise(p.xz * 2.6) + 0.38 * noise(p.xz * 9.0 + vec2(31.0, 11.0));
        float tuft = smoothstep(0.35, 0.80, tuftN);
        float broadG = (0.025 + 0.045 * noise(p.xz * 0.38 + vec2(17.0, 5.0)))
                     * (0.40 + 0.60 * clump);
        float fineG = 0.030 + 0.20 * tuft * (0.40 + 0.60 * clump);
        h += w.x * mix(broadG, fineG, detail);
    }
    if (w.y > 0.01) {
        vec2 warp = vec2(noise(p.xz * 0.07 + vec2(3.0, 19.0)),
                         noise(p.xz * 0.07 + vec2(19.0, 3.0))) - 0.5;
        vec2 q = p.xz * 0.32 + warp * 1.6;
        float driftN = 0.65 * noise(q + vec2(7.0, 13.0)) + 0.35 * noise(q * 2.7 + vec2(13.0, 7.0));
        float broadS = 0.085 + 0.050 * noise(p.xz * 0.16 + vec2(3.0, 23.0));
        float fineS = 0.060 + 0.120 * smoothstep(0.25, 0.85, driftN);
        float sh = mix(broadS, max(broadS * 0.9, fineS), detail);
        if (withBoot) {
            float alt = ssdmAltitudeSnowEst(p, n);
            ContactFootprint boot = contactSnowFootprint(
                p.xz, p.y, clamp(w.y, 0.0, 1.0), alt);
            sh *= 1.0 - 0.82 * boot.press;
            sh += boot.height * 1.35;
        }
        h += w.y * max(sh, 0.015);
    }
    if (w.z > 0.01) {
        float broadR = 0.035 + 0.020 * noise(p.xz * 0.5 + vec2(29.0, 8.0));
        float warpR = noise(p.xz * 0.9 + vec2(41.0, 2.0)) - 0.5;
        float fracN = 1.0 - abs(2.0 * noise(p.xz * 2.0 + warpR * vec2(1.3, 0.7)) - 1.0);
        float fineR = 0.030 + 0.055 * smoothstep(0.15, 0.85, fracN);
        h += w.z * mix(broadR, fineR, detail);
    }
    if (w.w > 0.01) {
        float broadD = 0.024 + 0.016 * noise(p.xz * 0.8 + vec2(11.0, 43.0));
        float gran = 0.7 * noise(p.xz * 14.0 + vec2(5.0, 37.0));
        float fineD = 0.016 + 0.045 * gran * gran;
        h += w.w * mix(broadD, fineD, detail);
    }
    return h;
}

SsdmRelief ssdmReliefAt(vec3 p, vec3 n, vec4 weights, float footprint) {
    SsdmRelief r;
    r.disp = vec3(0.0);
    r.height = 0.0;
    r.reliefN = vec3(0.0, 1.0, 0.0);
    r.grassTip = 0.0;
    r.grassStrand = 0.5;
    r.snowPress = 0.0;
    r.snowRim = 0.0;
    r.bootPress = 0.0;
    r.stoneFrac = 0.5;
    r.dirtGran = 0.5;
    r.detail = ssdmDetailFade(footprint);

    vec3 up = vec3(0.0, 1.0, 0.0);
    n = ssdmNormOr(n, up);
    r.reliefN = n;
    vec4 w = clamp(weights, vec4(0.0), vec4(1.0));
    float wsum = dot(w, vec4(1.0));
    if (wsum > 1.0) w /= wsum;
    if (wsum <= 0.001 || !(footprint > 0.0)) return r;

    float detail = r.detail;
    float wind = windAmount();
    bool hasWind = wind > 0.0;
    vec2 wdir = hasWind ? windDirection() : vec2(0.4167, 0.9091);

    bool hasContact = contactCount() > 0 && contactInsideBounds(p.xz, 0.9);
    ContactPush push = ContactPush(vec2(0.0), 0.0, 1e3, vec2(0.0, 1.0));
    if (hasContact) push = contactVegetationPush(p.xz, p.y, 1.25);
    r.bootPress = push.pressure;

    float gh = 0.0; float sh = 0.0; float rh = 0.0; float dh = 0.0;
    float tuft = 0.0;

    if (w.x > 0.01) {
        float clumpN = 0.7 * noise(p.xz * 0.9 + vec2(13.0, 29.0))
                     + 0.3 * noise(p.xz * 0.38 + vec2(17.0, 5.0));
        float clump = smoothstep(0.25, 0.75, clumpN);
        float broadG = (0.025 + 0.045 * noise(p.xz * 0.38 + vec2(17.0, 5.0)))
                     * (0.40 + 0.60 * clump);
        float strand = 0.5;
        if (detail > 0.02) {
            float tuftN = 0.62 * noise(p.xz * 2.6) + 0.38 * noise(p.xz * 9.0 + vec2(31.0, 11.0));
            tuft = smoothstep(0.35, 0.80, tuftN);
            vec2 wperp = vec2(-wdir.y, wdir.x);
            strand = noise(vec2(dot(p.xz, wperp) * 13.0, dot(p.xz, wdir) * 2.1) + vec2(7.0, 3.0));
        }
        float fineG = 0.030 + 0.20 * tuft * mix(0.45, 1.0, strand) * (0.35 + 0.65 * clump);
        gh = mix(broadG, fineG, detail);
        gh *= 1.0 - 0.85 * push.pressure;
        r.grassTip = clamp(tuft * mix(0.55, 1.0, strand), 0.0, 1.0);
        r.grassStrand = strand;
    }

    if (w.y > 0.01) {
        vec2 warp = vec2(noise(p.xz * 0.07 + vec2(3.0, 19.0)),
                         noise(p.xz * 0.07 + vec2(19.0, 3.0))) - 0.5;
        vec2 q = p.xz * 0.32 + warp * 1.6;
        float driftN = 0.65 * noise(q + vec2(7.0, 13.0)) + 0.35 * noise(q * 2.7 + vec2(13.0, 7.0));
        float drift = smoothstep(0.25, 0.85, driftN);
        float broadS = 0.085 + 0.050 * noise(p.xz * 0.16 + vec2(3.0, 23.0));
        float fineS = 0.060 + 0.120 * drift;
        sh = mix(broadS, max(broadS * 0.9, fineS), detail);
        if (hasContact) {
            float alt = ssdmAltitudeSnowEst(p, n);
            ContactFootprint boot = contactSnowFootprint(
                p.xz, p.y, clamp(w.y, 0.0, 1.0), alt);
            r.snowPress = boot.press;
            r.snowRim = boot.rim;
            sh *= 1.0 - 0.82 * boot.press;
            sh += boot.height * 1.35;
        }
        sh = max(sh, 0.015);
    }

    if (w.z > 0.01) {
        float broadR = 0.035 + 0.020 * noise(p.xz * 0.5 + vec2(29.0, 8.0));
        float rhgt = broadR;
        if (detail > 0.02) {
            float warpR = noise(p.xz * 0.9 + vec2(41.0, 2.0)) - 0.5;
            float fracN = 1.0 - abs(2.0 * noise(p.xz * 2.0 + warpR * vec2(1.3, 0.7)) - 1.0);
            float fineR = 0.030 + 0.055 * smoothstep(0.15, 0.85, fracN);
            rhgt = mix(broadR, fineR, detail);
            r.stoneFrac = fracN;
        }
        rh = rhgt;
    }

    if (w.w > 0.01) {
        float broadD = 0.024 + 0.016 * noise(p.xz * 0.8 + vec2(11.0, 43.0));
        float gran = 0.5;
        float dhgt = broadD;
        if (detail > 0.02) {
            gran = 0.7 * noise(p.xz * 14.0 + vec2(5.0, 37.0))
                 + 0.3 * noise(p.xz * 38.0 + vec2(19.0, 1.0));
            dhgt = mix(broadD, 0.016 + 0.045 * gran * gran, detail);
        }
        dh = dhgt * (1.0 - 0.45 * push.pressure);
        r.dirtGran = gran;
    }

    vec3 grassLift = ssdmNormOr(mix(n, up, 0.75), up);
    vec3 snowLift  = ssdmNormOr(mix(n, up, 0.68), up);
    vec3 dirtLift  = ssdmNormOr(mix(n, up, 0.48), up);

    vec2 lateral = vec2(0.0);
    if (w.x > 0.01) {
        if (hasWind) {
            float gust = windGust(p.xz, wdir, tuft * 6.2831);
            lateral += wdir * (wind * gust * 0.36 * gh);
        }
        lateral += push.push * gh * mix(0.8, 1.4, r.grassTip);
    }

    r.disp = w.x * gh * grassLift
           + w.y * sh * snowLift
           + w.z * rh * n
           + w.w * dh * dirtLift;
    r.disp.xz += lateral * w.x;
    r.height = w.x * gh + w.y * sh + w.z * rh + w.w * dh;

    if (r.height > 0.001) {
        vec3 t1 = cross(up, n);
        float tl = length(t1);
        t1 = tl > 1e-4 ? t1 / tl : vec3(1.0, 0.0, 0.0);
        vec3 t2 = cross(n, t1);
        float eps = clamp(footprint * 0.6, 0.025, 0.18);
        bool withBoot = hasContact && w.y > 0.01;
        float hpx = ssdmSmoothHeight(p + vec3(t1.x, 0.0, t1.z) * eps, w, detail, n, withBoot);
        float hmx = ssdmSmoothHeight(p - vec3(t1.x, 0.0, t1.z) * eps, w, detail, n, withBoot);
        float hpy = ssdmSmoothHeight(p + vec3(t2.x, 0.0, t2.z) * eps, w, detail, n, withBoot);
        float hmy = ssdmSmoothHeight(p - vec3(t2.x, 0.0, t2.z) * eps, w, detail, n, withBoot);
        float d1 = clamp((hpx - hmx) / (2.0 * eps), -1.2, 1.2);
        float d2 = clamp((hpy - hmy) / (2.0 * eps), -1.2, 1.2);
        r.reliefN = ssdmNormOr(n - (t1 * d1 + t2 * d2) * 0.85, n);
    }
    return r;
}

#endif
