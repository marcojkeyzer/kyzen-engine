// Local weather impacts shared by weather.vert / weather.frag.
//
// The host already supplies the nearby footstep archive through
// contact-trail.glsl (read-only set=2, binding=0). This helper deliberately
// does not declare that buffer: it consumes contactTrail.meta/bounds/steps
// exactly as the shared contract specifies. Include contact-trail.glsl once
// before this file; the parent shader owns the descriptor declaration.
//
// Rain/snow interception is sampled, not a per-vertex terrain probe for every
// particle. Only a small near subset (roughly one in eleven particles within
// 30 m of the eye) evaluates the world height field and the approximate group
// crown roof. Footstep splashes use the stamped world position, so they need
// no height query at all.
//
// Requires: view.glsl, wind.glsl, world-noise.glsl, height.glsl,
//           ocean-field.glsl, forest-field.glsl, contact-trail.glsl.
#ifndef WEATHER_IMPACTS_GLSL
#define WEATHER_IMPACTS_GLSL

// The host draw remains one instanced particle pass. While recent rainy
// footsteps are staged, the host appends weatherSplashInstanceCount instances
// after the ordinary precipitation budget. Splash slot zero is the first
// appended instance, so ordinary particles are never renumbered and their
// hashes/patterns stay identical whether or not a trail is present.
const uint weatherSplashInstanceCount = 128u;
const uint weatherSplashQuadsPerStamp = 4u;
const float weatherSplashLife = 0.40;

uint weatherImpactHash(uint x) {
    x ^= x >> 16;
    x *= 0x7feb352du;
    x ^= x >> 15;
    x *= 0x846ca68bu;
    x ^= x >> 16;
    return x;
}
float weatherImpactUnit(uint h) { return float(h >> 8) * (1.0 / 16777216.0); }

bool weatherContactRaining() { return weatherAmount() < -0.001; }

struct WeatherContactSplash {
    bool valid;
    vec3 anchor;       // stamped world foot/boot point
    vec2 direction;    // stride direction from the event, not the camera
    float age;         // seconds since the event
    uint kind;         // 0 none, 1 ripple, 2 ballistic droplet
    uint seed;
};

// Map one appended splash instance to a recent rainy stamp. Every stamp owns
// four quads: one ground ripple and three deterministic ballistic droplets.
// Stamps are only consumed while the event itself was rainy and is at most
// 0.4 s old. The host mirrors this sign, bounds, and age window before it
// appends the splash block, so inactive slots simply cull.
WeatherContactSplash weatherContactSplash(uint instance) {
    WeatherContactSplash splash;
    splash.valid = false;
    splash.anchor = vec3(0.0);
    splash.direction = vec2(0.0, 1.0);
    splash.age = 0.0;
    splash.kind = 0u;
    splash.seed = 0u;

    const int count = contactCount();
    const uint stepIndex = instance / weatherSplashQuadsPerStamp;
    if (count <= 0 || stepIndex >= uint(count)) return splash;

    const FootStamp stamp = contactTrail.steps[int(stepIndex)];
    const float age = contactSceneTime() - stamp.pointTime.w;
    // Only grounded rainy events splash. Trail bounds are padded by the host;
    // reject first so a stale/foreign stamp cannot animate outside the window.
    if (stamp.directionWeather.z >= -0.001 || age < 0.0 || age > weatherSplashLife) return splash;
    if (!contactInsideBounds(stamp.pointTime.xz, 0.0)) return splash;

    splash.valid = true;
    splash.anchor = stamp.pointTime.xyz;
    splash.direction = contactStampDirection(stamp, int(stepIndex));
    splash.age = age;
    splash.kind = (instance % weatherSplashQuadsPerStamp) == 0u ? 1u : 2u;
    splash.seed = weatherImpactHash(instance ^ weatherImpactHash(stepIndex + 0x51ed270bu));
    return splash;
}

struct WeatherContactPose {
    bool valid;
    vec3 center;
    vec3 axisU;
    vec3 axisV;
    float radius;
    float alpha;
    uint kind;
};

// Deterministic splash layout. The ripple expands on the ground plane; each
// droplet follows a tiny ballistic arc from the same foot point. No CPU
// simulation, readback, or per-frame integration is involved.
WeatherContactPose weatherContactPose(WeatherContactSplash splash) {
    WeatherContactPose pose;
    pose.valid = false;
    pose.center = vec3(0.0);
    pose.axisU = vec3(1.0, 0.0, 0.0);
    pose.axisV = vec3(0.0, 0.0, 1.0);
    pose.radius = 0.0;
    pose.alpha = 0.0;
    pose.kind = 0u;
    if (!splash.valid) return pose;

    const float t = clamp(splash.age / weatherSplashLife, 0.0, 1.0);
    if (splash.kind == 1u) {
        const float grow = smoothstep(0.0, 1.0, t);
        pose.center = splash.anchor + vec3(0.0, 0.018 + 0.010 * grow, 0.0);
        pose.axisU = vec3(1.0, 0.0, 0.0);
        pose.axisV = vec3(0.0, 0.0, 1.0);
        pose.radius = mix(0.055, 0.52, grow);
        pose.alpha = mix(0.68, 0.10, smoothstep(0.05, 1.0, t));
        pose.kind = 1u;
        pose.valid = true;
        return pose;
    }

    uint h0 = weatherImpactHash(splash.seed ^ 0x243f6a88u);
    uint h1 = weatherImpactHash(h0 ^ 0xb7e15162u);
    uint h2 = weatherImpactHash(h1 ^ 0xdeadbeefu);
    uint h3 = weatherImpactHash(h2 ^ 0x9e3779b9u);
    const float r0 = weatherImpactUnit(h0);
    const float r1 = weatherImpactUnit(h1);
    const float r2 = weatherImpactUnit(h2);
    const float r3 = weatherImpactUnit(h3);

    const float dropLife = mix(0.22, 0.38, r0);
    if (splash.age > dropLife) return pose;

    const float angle = 6.2831853 * r1;
    const vec2 bias = length(splash.direction) > 1e-3
        ? normalize(splash.direction) : vec2(0.7071, -0.7071);
    const vec2 radial = vec2(cos(angle), sin(angle));
    vec2 dir = radial + 0.75 * bias;
    dir = length(dir) > 1e-4 ? normalize(dir) : radial;
    const float speed = mix(0.35, 1.15, r2);
    const float rise = mix(0.65, 1.45, r3);
    const float y = 0.03 + max(0.0, rise * splash.age - 4.9 * splash.age * splash.age);

    pose.center = splash.anchor + vec3(dir.x * speed * splash.age, y, dir.y * speed * splash.age);
    pose.axisU = view.right.xyz;
    pose.axisV = view.up.xyz;
    pose.radius = mix(0.010, 0.026, r0) * (1.0 - smoothstep(dropLife * 0.55, dropLife, splash.age));
    pose.alpha = mix(0.45, 0.90, r1) * (1.0 - smoothstep(0.0, dropLife, splash.age));
    pose.kind = 2u;
    pose.valid = pose.alpha > 0.002 && pose.radius > 0.001;
    return pose;
}

struct WeatherParticleSurface {
    bool sampled;  // false keeps the original un-intercepted streak/snowflake
    float ground;  // terrain or local sea surface
    float crown;   // approximate group crown roof, below ground when absent
};

// Bounded, sampled interception. The height field is not evaluated for every
// particle: reject outside the near window and a deterministic subset first.
// This is a local surface query, not a terrain snapshot or a collision system.
WeatherParticleSurface weatherParticleSurface(vec3 p, uint instance, float depth) {
    WeatherParticleSurface hit;
    hit.sampled = false;
    hit.ground = -1e20;
    hit.crown = -1e20;

    if (depth < 2.0 || length(p - view.eye.xyz) > 30.0) return hit;
    const uint h = weatherImpactHash(instance ^ 0x9e3779b9u);
    if (weatherImpactUnit(h) > 0.09) return hit;

    // One world-field sample supplies both height and the slope habitat input.
    const vec3 field = terrainWorldField(p.xz, view.world.yz, view.terrain.x, view.terrain.y);
    float ground = field.x;
    float coast = 1e6;
    if (view.sun.w > 0.5) {
        coast = oceanCoast(p.xz, uint(view.world.x));
        ground = coast <= 0.0 ? carveOcean(coast, 0.0) : carveOcean(coast, ground);
        // Rain hits the local sea surface, not the carved seabed below it.
        if (ground < seaLevel) ground = seaLevel;
    }

    float crown = -1e20;
    if (forestDensity() > 0.0) {
        const vec2 grove = groveField(p.xz);
        const float up = inversesqrt(1.0 + dot(field.yz, field.yz));
        const float habitat = forestHabitat(ground, up, coast);
        const float cover = groveCoverage(grove.x, p.xz) * habitat;
        if (cover > 0.12) {
            const float roof = ground
                + mix(8.0, 19.0, clamp(grove.y, 0.0, 1.0)) * smoothstep(0.12, 0.55, cover);
            crown = roof;
        }
    }

    hit.sampled = true;
    hit.ground = ground;
    hit.crown = crown;
    return hit;
}

#endif
