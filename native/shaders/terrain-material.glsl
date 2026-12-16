// World-space procedural materials: meter-scale geology and soil, then
// filtered centimeter-scale relief. No screen-space texture swimming.
#include "wind.glsl"
#include "weather-cover.glsl"
#include "contact-trail.glsl"
#include "rock-eligibility.glsl"
struct Material { vec3 albedo; float roughness; float height; };
Material mixMaterial(Material a, Material b, float t) {
    return Material(mix(a.albedo,b.albedo,t), mix(a.roughness,b.roughness,t), mix(a.height,b.height,t));
}
float materialHash(ivec2 p) {
    uvec2 q = uvec2(p);
    uint h = q.x * 0x8da6b343u ^ q.y * 0xd8163841u;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return float((h ^ (h >> 16u)) >> 8u) / 16777216.0;
}
float grain(vec2 p, float frequency, float footprint) {
    float visible = 1.0 - smoothstep(0.22, 0.85, frequency*footprint);
    if (visible <= 0.0) return 0.5;
    p *= frequency;
    ivec2 i = ivec2(floor(p));
    vec2 f = fract(p), w = f*f*(3.0-2.0*f);
    return mix(0.5, mix(mix(materialHash(i),materialHash(i+ivec2(1,0)),w.x),
        mix(materialHash(i+ivec2(0,1)),materialHash(i+ivec2(1,1)),w.x),w.y), visible);
}
float waveBand(float phase, float footprint, float frequency) {
    return sin(phase) * (1.0-smoothstep(0.20,0.75,footprint*frequency));
}
// Stable world-normal weights for metric triplanar rock. The smooth vertex
// normal, not a screen-space or camera-relative axis, keeps a cliff face on
// the same projection as the camera moves. Flat ground has one dominant axis,
// so photoTerrainTriplanar can skip the other two samples.
vec3 triplanarWeights(vec3 n) {
    vec3 w = abs(n);
    w *= w;
    w *= w;
    return w / max(dot(w,vec3(1.0)),1e-5);
}
// Pure exposed rock. The photo scan is metric triplanar in world XYZ, and the
// grain/strata modulation is 3D as well, so a vertical face has no stretched
// XZ band. Keeping this in one helper makes the early pure-rock path and the
// blended cliff path evaluate identical material.
Material rockSurface(vec3 p, vec3 smoothN, vec3 dx, vec3 dy, float footprint, float rockFine) {
    bool fine = materialTier() > 1.5;
    float strata = waveBand((p.y + 0.19*p.x - 0.12*p.z + 8.0*(rockFine-0.5))*2.3,footprint,0.37);
    vec3 weights = triplanarWeights(smoothN);
    vec3 rock = photoTerrainTriplanar(2.0,p,dx,dy,3.6,stoneMean,weights);
    float relief = photoRelief(rock);
    vec3 stone = mix(vec3(0.137,0.127,0.110),vec3(0.255,0.233,0.195),rockFine) * mix(vec3(1),rock,0.73);
    stone *= 0.91 + 0.14*rockFine + 0.105*strata;
    return Material(stone, 0.80, fine ? 0.09*strata + 0.07*relief : 0.0);
}
Material geology(vec3 p, vec3 n, vec3 smoothN, vec3 dx, vec3 dy, float footprint, float coast) {
    float roll = grain(p.xz + vec2(128,139), 0.0045, footprint);
    float patches = grain(p.xz, 0.077, footprint);
    float grit = grain(p.xz + vec2(37,120), 0.85, footprint);
    bool fine = materialTier() > 1.5;
    float wetness = weatherWetness();
    if (coast < 38.0 && coast <= 30.0 * mix(0.78,1.19,patches)) {
        float dry = smoothstep(0.15,16.0,coast);
        float ripples = waveBand((dot(p.xz,vec2(0.77,0.64)) + 0.7*grit)*26.0,footprint,4.14);
        float sandGrain = fine ? grain(p.xz, 36.0, footprint) : 0.5;
        Material sand = Material(beachSand * mix(0.36,0.95,dry) * (0.83 + 0.28*grit + 0.16*(sandGrain-0.5) + 0.035*ripples),
            mix(0.28,0.83,dry), fine ? 0.008*ripples + 0.006*(sandGrain-0.5) : 0.0);
        // Rain-soaked sand darkens and keeps a tighter, wetter highlight.
        sand.albedo *= mix(1.0,0.84,wetness);
        sand.roughness = mix(sand.roughness,0.24,wetness);
        return sand;
    }

    const vec3 vegetated[] = vec3[](vec3(0.093,0.137,0.035), vec3(0.194,0.176,0.069),
                                    vec3(0.067,0.125,0.042), vec3(0.107,0.133,0.063));
    BiomeZone zone = worldBiomeZone(p.xz, view.world.x);
    vec3 leaves = mix(vegetated[zone.primary], vegetated[zone.secondary], zone.overlap);
    float snowAt = altitudeSnowline(zone.primary, zone.secondary, zone.overlap);
    // The placement pass calls the same rockCover() from rock-eligibility.glsl.
    // A fully rock-covered score skips the wet-meadow, litter and debris paths
    // entirely: they are invisible there and their XZ photo scans are exactly
    // the ones that used to smear up a cliff.
    float rockFine = rockGrain3(p,footprint);
    // The smooth world normal is the stable rock authority; per-pixel bump
    // detail must not create or remove a grass habitat from frame to frame.
    float steep = 1.0 - smoothN.y;
    float exposed = rockCover(p,smoothN,footprint);
    // The shared height band is horizontally stable. Keep the noisy uphill
    // exposure separate so steep rock stays bare while ledges collect snow.
    float uphill = 1.0-smoothstep(0.20,0.52,steep + 0.20*(rockFine-0.5));
    float snow = altitudeSnowCover(p.y,snowAt)*uphill;
    Material meadow;
    if (exposed >= 0.999) {
        meadow = rockSurface(p,smoothN,dx,dy,footprint,rockFine);
    } else {
        float earth = smoothstep(0.51,0.83,0.61*patches + 0.28*roll + 0.22*grit);
        float litter = smoothstep(.28,.51,earth);
        vec3 photo = litter < 1.0 ? photoTerrain(1.0,p.xz,dx.xz,dy.xz,3.4,grassMean) : vec3(0);
        if (litter > 0.0) photo = mix(photo,photoTerrain(0.0,p.xz,dx.xz,dy.xz,2.6,floorMean),litter);
        // Keep coherent biome color while taking fine reflectance from real sod
        // and forest litter. Avoid abrupt hue changes across the dirt threshold.
        vec3 soil = mix(vec3(0.105,0.073,0.045),vec3(0.19,0.137,0.069),roll);
        float reflectance = 1.0 + 0.62*photoRelief(photo);
        vec3 scanTint = mix(vec3(reflectance),photo,0.22);
        meadow = Material(mix(leaves,soil,earth) * scanTint * (0.66 + 0.37*roll + 0.19*patches + 0.17*grit),
                                   mix(0.89,0.99,earth), fine ? 0.076*(grit-0.5) + 0.038*photoRelief(photo) : 0.0);

        // Blend blades into a continuous wind-rippled meadow when individual
        // grass geometry becomes subpixel. World-space footprints suppress shimmer.
        if (view.terrain.w > 0.0 && p.y < 210.0) {
            float wind = windAmount();
            // Reuse the shared world-anchored gust front and direction from
            // wind.glsl. The primary front is ~54 m long, so fade it out before
            // the terrain footprint can alias it and keep the neutral mean at
            // Wind=0 instead of freezing a separately shaped frame.
            float gustVisible = 1.0-smoothstep(.20,.75,footprint*.115);
            float front = windGust(p.xz,windDirection(),0.0);
            float gust = mix(.5,clamp((front-.08)/1.17,0.0,1.0),wind*gustVisible);
            float blade = clamp(.5+.68*photoRelief(photo),0.0,1.0);
            float cover = view.terrain.w*(1.0-earth)*(1.0-smoothstep(164.0,210.0,p.y));
            // Integrate many blades into a continuous ground material once
            // subpixel. Meter-, patch- and field-scale bands reach the horizon
            // without a second scenery pass or camera-facing meadow cards.
            float broadTufts = .46*grain(p.xz+vec2(41,13),.34,footprint)+.54*patches;
            // Footprint filtering provides the subpixel-grass handoff without a
            // camera-distance tint morph, so the meadow's base color stays fixed
            // to the world as the view moves.
            float sodBlend = smoothstep(.022,.085,footprint);
            vec3 sod = leaves*mix(vec3(.79,.94,.73),vec3(.97,1.19,.87),.32+.68*broadTufts);
            sod *= mix(.64,1.10,broadTufts);
            meadow.albedo = mix(meadow.albedo,sod,.84*cover*sodBlend);
            meadow.albedo *= 1.0+cover*(.14*(gust-.5)+.24*(blade-.5));
            if (fine) meadow.height += (blade-.5)*cover*.044;
        }
        // Forest floor: the same bounded, continuous grove coverage that plants
        // crowns drives leaf litter and fern/under-story patches. This uses no
        // per-crown lattice queries, and fades before the horizon meadow.
        float floorCover = forestFloorNear(p.xz,p.y,n.y,coast,length(view.eye.xz-p.xz));
        float slopeMask = 1.0-smoothstep(0.18,0.46,1.0-n.y);
        float shore = smoothstep(24.0,70.0,coast);
        // Suppress forest litter and debris with the same stable altitude band
        // that paints the snow, not a separate horizontally shifted threshold.
        float snowFree = 1.0-altitudeSnowCover(p.y,snowAt);
        // Even a partially covered grove reads as forest floor; a soft
        // presence curve keeps sparse crowns from needing full coverage.
        float presence = smoothstep(0.035,0.55,floorCover);
        float under = presence*slopeMask*shore*snowFree;
        float litterField = smoothstep(.27,.69,.48*roll+.34*patches+.18*(1.0-photoRelief(photo)));
        float fernField = smoothstep(.34,.74,.50*patches+.31*roll+.19*grit);
        if (floorCover > 0.0) {
            float litterMask = under*(.24+.76*litterField);
            float fernMask = under*(.28+.72*fernField);
            vec3 leafLitter = mix(forestLitterColor(zone.primary),forestLitterColor(zone.secondary),zone.overlap);
            vec3 undergrowth = mix(forestUnderstoryColor(zone.primary),forestUnderstoryColor(zone.secondary),zone.overlap);
            leafLitter *= .86+.30*roll+.18*photoRelief(photo);
            undergrowth *= .84+.32*grit+.24*fernField;
            // Under the crowns the sod gives way to a patchy brown carpet; fern
            // and low green clumps stay stronger there than in the clearings.
            meadow.albedo = mix(meadow.albedo,leafLitter,.68*litterMask);
            meadow.albedo = mix(meadow.albedo,undergrowth,.40*fernMask);
            meadow.albedo *= 1.0+under*(.10*(litterField-.45)+.08*(fernField-.5));
            if (fine) meadow.height += under*(.010*(litterField-.5)+.016*(fernField-.5));
        }
        // Close ground debris: one photo scan for the mineral/leaf surface plus a
        // bark scan for twigs. Both are world-anchored and filtered by the terrain
        // footprint. Bare clearings read as gravel, while the grove floor keeps
        // leaf mould and needle-bearing debris. This adds no pass or asset.
        float detailVisible = 1.0-smoothstep(.045,.24,footprint);
        float clearing = forestFloorClearingMask(earth,under);
        // Snow hides open-clearing debris too; otherwise removing `under` would
        // make the snow-covered clearing mask peak just as the floor disappears.
        float clearingClutter = clearing*detailVisible*snowFree;
        float floorClutter = under*mix(.30,1.0,smoothstep(.30,.72,litterField))*detailVisible;
        if (clearingClutter > 0.01 || floorClutter > 0.01) {
            bool forested = floorClutter >= clearingClutter;
            float layer = forested ? 0.0 : 2.0;
            float period = forested ? 1.15 : 0.62;
            vec3 mean = forested ? floorMean : stoneMean;
            vec3 scan = photoTerrain(layer,p.xz,dx.xz,dy.xz,period,mean);
            float relief = photoRelief(scan);
            float mask = max(clearingClutter,floorClutter);
            vec3 debris = forested
                ? mix(forestLitterColor(zone.primary),forestLitterColor(zone.secondary),zone.overlap)
                : mix(forestFloorGravelColor(zone.primary),forestFloorGravelColor(zone.secondary),zone.overlap);
            meadow.albedo = mix(meadow.albedo,debris*mix(vec3(1),scan,.62),.46*mask);
            if (fine) meadow.height += mask*(.022*relief + .004*(relief*relief-.30));
        }
        float twigField = smoothstep(.46,.82,.42*patches+.34*roll+.24*grit);
        float twigMask = clamp(twigField*(clearingClutter+.55*floorClutter),0.0,1.0);
        if (twigMask > 0.01) {
            vec3 twigScan = photoTerrain(3.0,p.xz,dx.xz,dy.xz,1.35,barkMean);
            float twigRelief = photoRelief(twigScan);
            vec3 twig = mix(forestFloorTwigColor(zone.primary),forestFloorTwigColor(zone.secondary),zone.overlap);
            meadow.albedo = mix(meadow.albedo,twig*mix(vec3(1),twigScan,.70),.38*twigMask);
            if (fine) meadow.height += twigMask*(.018*twigRelief + .003*(twigRelief*twigRelief-.25));
        }
        if (exposed > 0.0 && snow < 1.0)
            meadow = mixMaterial(meadow, rockSurface(p,smoothN,dx,dy,footprint,rockFine), exposed);
    }
    // Weather snow settles below the legacy snowline too, but stays off the
    // submerged beach and leaves the cold-altitude cover alone at weather<=0.
    float winter = weatherSnowCover(p,n,weatherShoreMask(coast,p.y,seaLevel));
    vec3 ice = mix(vec3(0.76,0.81,0.86),weatherSnowColor(),winter)
             * (0.86 + 0.16*grit + 0.05*patches);
    float cover = max(snow,winter);
    Material result = mixMaterial(meadow, Material(ice, 0.69, fine ? 0.034*(grit-0.5) : 0.0), cover);

    // Rain darkens exposed ground and lowers its roughness. The existing
    // naturalLight() specular lobe then supplies the controlled wet sheen;
    // settled snow keeps its own rough surface.
    float wet = wetness*(1.0-cover);
    result.albedo *= mix(1.0,0.84,wet);
    result.roughness = mix(result.roughness,0.30,wet);

    // Boot prints are only a local shading relief in settled snow. The
    // derivative of result.height feeds the existing bumpNormal(), so this
    // is 1-3 cm of lighting/tone rather than displaced terrain geometry.
    ContactFootprint boot = contactSnowFootprint(p.xz,p.y,cover,snow);
    if (boot.press > 0.001 || boot.rim > 0.001) {
        result.height += boot.height;
        result.albedo *= boot.tone;
    }
    return result;
}
vec3 bumpNormal(vec3 n, vec3 dx, vec3 dy, vec2 h) {
    vec3 r1 = cross(dy,n), r2 = cross(n,dx);
    float det = dot(dx,r1);
    if (abs(det) < 1e-8) return n;
    vec3 gradient = (r1*h.x + r2*h.y) / det;
    return normalize(n - gradient * min(1.0, 0.62/max(0.001,length(gradient))));
}
vec3 naturalLight(Material m, vec3 n, vec3 toEye, float sunVisibility) {
    float nl = max(0.0,dot(n,view.sun.xyz)), nv = max(0.01,dot(n,toEye));
    vec3 halfVec = toEye + view.sun.xyz;
    halfVec *= inversesqrt(max(dot(halfVec,halfVec),1e-5));
    float nh = max(0.0,dot(n,halfVec)), vh = clamp(dot(toEye,halfVec),0.0,1.0);
    float a = m.roughness*m.roughness, a2 = a*a;
    float g = (m.roughness+1.0)*(m.roughness+1.0)*0.125;
    float denom = nh*nh*(a2-1.0)+1.0;
    float specular = a2 * (0.035 + 0.965*pow(1.0-vh,5.0)) /
        max(0.001, 12.566*denom*denom * mix(nl,1.0,g) * mix(nv,1.0,g));
    vec3 ambient = mix(vec3(0.028,0.040,0.070), vec3(0.34,0.42,0.49),sunDaylight());
    // A little sky/ground split keeps cliff faces and shadowed grain readable.
    ambient *= mix(vec3(0.51,0.46,0.39), vec3(0.94,0.98,1.0), clamp(0.5+0.5*n.y,0.0,1.0));
    return ambient*m.albedo + sunDirect()*sunVisibility*nl*(0.90*m.albedo + specular);
}
