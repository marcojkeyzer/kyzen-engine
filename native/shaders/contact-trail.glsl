// Recent boot/player contacts, supplied by the simulation worker.
//
// Host contract: descriptor set 2, binding 0 is one read-only std430 buffer.
// The exact layout is:
//   vec4 meta;       // x = valid step count, y = scene time
//   vec4 bounds;     // (minX, minZ, maxX, maxZ), padded by about one metre
//   FootStamp steps[32];
// and every FootStamp is:
//   pointTime       = (x, y, z, event time)
//   directionWeather= (foot yaw x, foot yaw z, event weather -1..1, unused)
//
// The trail is intentionally not a snapshot of the terrain. Terrain only
// consumes it as a local relief/tone field, and vegetation only in the small
// bounds window. All loops stop at meta.x and reject the padded bounds first.
#ifndef CONTACT_TRAIL_GLSL
#define CONTACT_TRAIL_GLSL

struct FootStamp {
    vec4 pointTime;
    vec4 directionWeather;
};

layout(set=2,binding=0,std430) readonly buffer ContactTrail {
    vec4 meta;
    vec4 bounds;
    FootStamp steps[32];
} contactTrail;

const int contactCapacity = 32;
// A snow boot sole is a little longer than it is wide. These are metres.
const float contactBootHalfLength = 0.205;
const float contactBootHalfWidth = 0.095;

int contactCount() {
    return int(clamp(contactTrail.meta.x, 0.0, float(contactCapacity)));
}
float contactSceneTime() { return contactTrail.meta.y; }

bool contactInsideBounds(vec2 xz, float pad) {
    vec2 lo = contactTrail.bounds.xy - vec2(pad);
    vec2 hi = contactTrail.bounds.zw + vec2(pad);
    return all(greaterThanEqual(xz,lo)) && all(lessThanEqual(xz,hi));
}

// The event yaw is stable: it comes from the step itself, not the camera.
// Only a malformed/zero direction falls back to a deterministic per-step angle.
vec2 contactStampDirection(FootStamp stamp, int index) {
    vec2 d = stamp.directionWeather.xy;
    float len2 = dot(d,d);
    if (len2 < 1e-6) {
        float a = float(index)*2.39996323;
        d = vec2(cos(a),sin(a));
    }
    return d*inversesqrt(max(dot(d,d),1e-8));
}

struct ContactFootprint {
    float press;   // strongest central compression (0..1)
    float rim;     // strongest pushed-up snow lip (0..1)
    float height;  // signed metres for the existing material bump normal
    float tone;    // subtle albedo multiplier
    float age;
    vec2 direction;
};

// Returns a pressed oval plus a small pushed-up rim only where the current
// surface is settled snow. eventWeather gates a snow event; on a dry event the
// separately supplied altitude snow can still preserve a footprint. Typical
// relief is 0.8-3.0 cm and is shading-only (no terrain mesh displacement).
ContactFootprint contactSnowFootprint(vec2 xz, float surfaceY, float settledSnow,
                                     float altitudeSnow) {
    ContactFootprint result;
    result.press = 0.0;
    result.rim = 0.0;
    result.height = 0.0;
    result.tone = 1.0;
    result.age = 0.0;
    result.direction = vec2(0,1);

    int count = contactCount();
    if (count == 0 || settledSnow <= 0.002 || !contactInsideBounds(xz,0.30)) return result;

    float press = 0.0;
    float rim = 0.0;
    for (int i=0; i<contactCapacity; ++i) {
        if (i >= count) break;
        FootStamp stamp = contactTrail.steps[i];
        float dy = surfaceY - stamp.pointTime.y;
        // Do not project a boot onto a cliff or a canopy far from the step.
        if (abs(dy) > 1.25) continue;

        vec2 d = xz - stamp.pointTime.xz;
        vec2 yaw = contactStampDirection(stamp,i);
        vec2 side = vec2(-yaw.y,yaw.x);
        float along = dot(d,yaw);
        float across = dot(d,side);
        // Rounded sole profile. The narrow side keeps the print readable and
        // the slightly wider heel/toe is supplied by the smooth oval falloff.
        float r = length(vec2(along/contactBootHalfLength,across/contactBootHalfWidth));
        if (r > 1.34) continue;
        float core = 1.0-smoothstep(0.08,0.94,r);
        float lip = smoothstep(0.66,0.96,r)*(1.0-smoothstep(1.00,1.32,r));
        if (core <= 0.0 && lip <= 0.0) continue;

        float age = max(0.0, contactSceneTime()-stamp.pointTime.w);
        // Fresh steps are deepest; older ones remain as packed snow.
        float settle = mix(0.70,1.0,exp(-age*0.55));
        // Rain is the negative half of the weather slider. Use the event sign,
        // not a soft negative threshold, so a rainy stamp never prints into
        // settled or altitude-only snow. A clear/dry event keeps the altitude
        // fallback, so existing cold-snow footprints survive.
        float nonRain = step(0.0,stamp.directionWeather.z);
        float eventSnow = smoothstep(0.0,0.42,stamp.directionWeather.z);
        float gate = max(eventSnow,clamp(altitudeSnow,0.0,1.0)*nonRain);
        gate *= clamp(settledSnow,0.0,1.0);
        float heightFade = 1.0-smoothstep(0.55,1.25,abs(dy));
        gate *= heightFade*settle;

        if (core*gate > press) {
            press = core*gate;
            result.age = age;
            result.direction = yaw;
        }
        rim = max(rim,lip*gate);
    }

    result.press = press;
    result.rim = rim;
    // Slightly stronger than a pure shading hint so prints read as
    // compressed snow at walking distance; the SSDM layer adds its
    // own geometric compression on top of this base relief/tone.
    result.height = rim*0.010-press*0.034;
    result.tone = (1.0-0.14*press)*(1.0+0.05*rim);
    return result;
}

struct ContactPush {
    vec2 push;       // world XZ offset in metres at the queried point
    float pressure;  // strongest recent influence (0..1)
    float age;
    vec2 direction;
};

// Lean low foliage away from recent steps. Roots/pivots stay planted: callers
// apply this only to free tips/card edges. The influence is bounded to the
// trail bounds and to a short list, and fades with age so blades rebound.
ContactPush contactVegetationPush(vec2 xz, float pointY, float heightLimit) {
    ContactPush result;
    result.push = vec2(0);
    result.pressure = 0.0;
    result.age = 1e3;
    result.direction = vec2(0,1);

    int count = contactCount();
    if (count == 0 || !contactInsideBounds(xz,0.85)) return result;

    vec2 summed = vec2(0);
    float best = 0.0;
    for (int i=0; i<contactCapacity; ++i) {
        if (i >= count) break;
        FootStamp stamp = contactTrail.steps[i];
        float dy = pointY-stamp.pointTime.y;
        // Ground grass uses a small limit; lower tree leaves/cards pass a
        // larger one. Anything above that band is untouched.
        if (dy < -0.65 || dy > heightLimit) continue;
        float heightFade = 1.0-smoothstep(heightLimit*0.55,heightLimit,dy);

        vec2 yaw = contactStampDirection(stamp,i);
        vec2 side = vec2(-yaw.y,yaw.x);
        vec2 d = xz-stamp.pointTime.xz;
        float along = dot(d,yaw);
        float across = dot(d,side);
        // Boot-length influence ellipse, wider than the print.
        float r = length(vec2(along/0.42,across/0.31));
        if (r >= 1.0) continue;

        float age = max(0.0,contactSceneTime()-stamp.pointTime.w);
        float recent = exp(-age*1.75);
        if (recent < 0.02) continue;
        // A damped bounce makes tips spring back instead of snapping.
        float rebound = recent*(1.0+0.16*sin(age*9.5+float(i)*2.39996323));
        float influence = (1.0-smoothstep(0.05,1.0,r))*heightFade*rebound;

        vec2 away = d;
        float len = length(away);
        away = len > 1e-4 ? away/len : yaw;
        // Mostly away from the boot, with a little stride-direction bias.
        vec2 lean = away*0.88+yaw*0.32;
        float leanLen = length(lean);
        if (leanLen > 1e-4) summed += lean/leanLen*influence;
        if (influence > best) {
            best = influence;
            result.age = age;
            result.direction = yaw;
        }
    }

    float amount = length(summed);
    if (amount > 0.30) summed *= 0.30/max(amount,1e-5);
    result.push = summed;
    result.pressure = clamp(best,0.0,1.0);
    return result;
}

#endif
