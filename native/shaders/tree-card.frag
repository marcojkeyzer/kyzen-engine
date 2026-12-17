#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "forest-field.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
#include "tone-map.glsl"
layout(location=0) in vec3 sight;
layout(location=1) flat in vec4 root;
layout(location=2) flat in vec4 tint;
layout(location=3) flat in vec4 haze;
layout(location=0) out vec4 color;
void lobe(vec3 origin, vec3 ray, vec3 center, vec3 radius, inout float hit, inout vec3 n) {
    vec3 o = (origin-center)/radius, d = ray/radius;
    float a = dot(d,d), b = dot(o,d), c = dot(o,o)-1.0;
    float delta = b*b-a*c;
    if (delta < 0.0) return;
    float t = (-b-sqrt(delta))/a;
    if (t > 0.0 && t < hit) {
        hit = t;
        n = normalize((o+t*d)/radius);
    }
}
// Small ring-anchored lobes break the cardinal-lobe silhouette into
// branch-scale bumps. The centers follow tree.vert's tier heights and radii,
// so the impostor reads as the same conifer/broadleaf shell used nearby.
void crownRelief(vec3 origin, vec3 ray, float angle, bool needle, float variant,
        inout float hit, inout vec3 n) {
    if (needle) {
        // Four whorls of short, drooping branch tufts keep the silhouette
        // ragged and spire-like without widening the established shell.
        for (int tier = 0; tier < 4; ++tier) {
            float y = .300 + .168*float(tier);
            float reach = .178 - .032*float(tier);
            for (int i = 0; i < 5; ++i) {
                float a = angle + 2.39996*float(tier) + 1.256637*float(i)
                    + .21*variant;
                vec3 radial = vec3(cos(a),0,sin(a));
                vec3 c = vec3(0,y,0) + radial*reach +
                    vec3(0,-.014-.008*float(tier),0);
                float rr = .042 - .004*float(tier);
                lobe(origin,ray,c,vec3(rr,.030,rr),hit,n);
            }
        }
    } else {
        for (int i = 0; i < 7; ++i) {
            float a = angle + .897598*float(i);
            vec3 radial = vec3(cos(a),0,sin(a));
            float y = .70 + .072*sin(float(i)*1.7+angle*2.0);
            vec3 c = vec3(0,y,0) +
                radial*(.195+.018*cos(float(i)*2.3+angle));
            lobe(origin,ray,c,vec3(.052,.046,.052),hit,n);
        }
    }
}
void main() {
    vec3 ray = normalize(sight);
    vec3 origin = -root.xyz/root.w;
    bool needle = tint.w < 0.0;
    float angle = abs(tint.w)*6.2831853;
    vec3 t0 = vec3(cos(angle),0,sin(angle));
    vec3 t1 = vec3(cos(angle+2.39996),0,sin(angle+2.39996));
    vec3 t2 = vec3(cos(angle+4.79992),0,sin(angle+4.79992));
    float hit = 1e6;
    vec3 n = vec3(0);
    float variant = abs(tint.w);
    if (needle) {
        // Narrow stacked cones: the same overall height/envelope as the near
        // conifer shell, but a much sharper spire and visible tier ledges.
        lobe(origin,ray,vec3(0,.305,0)+.024*t0,vec3(.198,.120,.198),hit,n);
        lobe(origin,ray,vec3(0,.475,0)+.020*t1,vec3(.170,.126,.170),hit,n);
        lobe(origin,ray,vec3(0,.645,0)+.016*t2,vec3(.136,.150,.136),hit,n);
        lobe(origin,ray,vec3(0,.805,0)+.012*t0,vec3(.092,.158,.092),hit,n);
    } else {
        float width = .17+.034*variant;
        lobe(origin,ray,vec3(0,.616,0)+.134*t0,vec3(width,.172,width),hit,n);
        lobe(origin,ray,vec3(0,.716,0)+.134*t1,vec3(width,.172,width),hit,n);
        lobe(origin,ray,vec3(0,.816,0)+.046*t2,vec3(width,.172,width),hit,n);
    }
    crownRelief(origin,ray,angle,needle,variant,hit,n);
    float canopy = hit;
    lobe(origin,ray,vec3(0,.27,0),vec3(.029,.31,.029),hit,n);
    if (hit >= 1e6) discard;
    vec3 p = ray * (hit*root.w);
    float z = dot(p,view.forward.xyz);
    if (z <= view.forward.w) discard;
    gl_FragDepth = view.forward.w / z;
    vec3 world = p + view.eye.xyz;
    float leaves = float(canopy == hit);
    float footprint = max(length(dFdx(sight)),length(dFdy(sight)));
    float grain = mix(groveNoise(world.xz+world.y*vec2(.54,.69),uint(view.world.x)+215u,.82),.5,smoothstep(.45,1.7,footprint));
    float side = max(0.0,dot(n,view.sun.xyz));
    float up = max(0.0,n.y);
    float light = needle ? (.34 + .49*side + .33*up)
                         : (.43 + .46*side + .25*up);
    light *= mix(.90,1.08,variant);
    vec3 base = mix(vec3(.082,.056,.033)*mix(.12,.76,sunDaylight()),tint.rgb,leaves);
    // Cool the shaded conifer faces and warm the lit faces, matching the
    // reference's dark teal spires against yellow-green sunlit crowns.
    base *= needle ? mix(vec3(.88,.96,1.06),vec3(1.04,1.03,.97),side)
                   : mix(vec3(.94,.99,1.01),vec3(1.03,1.02,.96),side);
    float snow = weatherSnowCover(world,n);
    if (leaves > 0.5 && world.y > altitudeSnowFloor) {
        // Query the stable tree root rather than the displaced crown xz, and
        // use the crown surface height for the shared altitude band.
        vec3 rootWorld = root.xyz + view.eye.xyz;
        BiomeZone zone = worldBiomeZone(rootWorld.xz,view.world.x);
        float snowline = altitudeSnowline(zone.primary,zone.secondary,zone.overlap);
        // The same conifer exposure rule used by the far canopy; weather snow
        // still settles normally, but high-altitude side faces stay green.
        float altitude = altitudeSnowSurface(world.y,snowline,n,0.24)
            * (needle ? .10 : .55);
        snow = max(snow,altitude);
    }
    base = mix(base,weatherSnowColor(),snow*leaves);
    vec3 litCard = base*light*(.58+.82*grain);
    float throughD = clamp(dot(ray,view.sun.xyz),0.0,1.0);
    float through = throughD*throughD*throughD;
    float wrap = clamp(0.5-0.5*dot(n,view.sun.xyz),0.0,1.0);
    litCard += sunDirect()*base*through*(0.15+0.40*wrap)*leaves*(1.0-snow);
    color = vec4(toneMap(mix(haze.rgb,litCard,haze.a)),1.0);
}
