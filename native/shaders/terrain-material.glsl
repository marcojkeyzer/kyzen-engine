// World-space procedural materials: meter-scale geology and soil, then
// filtered centimeter-scale relief. No screen-space texture swimming.
#include "wind.glsl"
#include "weather-cover.glsl"
#include "contact-trail.glsl"
#include "rock-eligibility.glsl"
// mask = vec4(grass, snow, stone, dirt), normalized (components sum <= 1).
// Material.aux was a Wave-2 placeholder for a possible G-buffer and is
// deliberately gone: the SSDM capture (terrain.frag, KYZEN_SSDM_CAPTURE)
// only needs these weights and sampling the already-resolved captured
// colour, so biome/snow-slope IDs would be recomputation, not information.
// mixMaterial carries mask through every blend below so the capture can be
// emitted from the final Material without recomputing coverage.
struct Material { vec3 albedo; float roughness; float height; vec4 mask; };
Material mixMaterial(Material a, Material b, float t) {
    return Material(mix(a.albedo,b.albedo,t), mix(a.roughness,b.roughness,t), mix(a.height,b.height,t),
                    mix(a.mask,b.mask,t));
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
Material rockSurface(vec3 p, vec3 smoothN, vec3 dx, vec3 dy, float footprint, float rockFine, BiomeZone zone) {
    bool fine = materialTier() > 1.5;
    // Warped horizontal sedimentary strata: a slow, wavy warp keeps the
    // bands from reading as a ruled texture on every cliff orientation.
    float warp = 8.0*(rockFine-0.5) + 3.0*(grain(p.xz,0.013,footprint)-0.5)
               + 1.4*sin(p.x*0.021 + p.z*0.017);
    float strataY = p.y + warp + 0.19*p.x - 0.12*p.z;
    float strata = waveBand(strataY*1.9,footprint,0.30);
    float strataFine = waveBand(strataY*5.3 + 1.7,footprint,0.85);
    vec3 weights = triplanarWeights(smoothN);
    vec3 rock = photoTerrainTriplanar(2.0,p,dx,dy,3.6,stoneMean,weights);
    float relief = photoRelief(rock);
    vec3 stone = mix(vec3(0.137,0.127,0.110),vec3(0.255,0.233,0.195),rockFine) * mix(vec3(1),rock,0.73);
    // Per-biome sedimentary palettes: warm terracotta/ochre/buff bands in the
    // dry steppe, cool layered slate/granite in the highlands, mossy wet
    // stone in the fen, warm grey-brown in the meadow.
    const vec3 bandA[] = vec3[](vec3(0.270,0.230,0.185), vec3(0.360,0.190,0.105),
                               vec3(0.105,0.125,0.090), vec3(0.165,0.185,0.215));
    const vec3 bandB[] = vec3[](vec3(0.340,0.295,0.235), vec3(0.430,0.310,0.170),
                               vec3(0.175,0.185,0.150), vec3(0.285,0.305,0.335));
    vec3 rockBandA = mix(bandA[zone.primary], bandA[zone.secondary], zone.overlap);
    vec3 rockBandB = mix(bandB[zone.primary], bandB[zone.secondary], zone.overlap);
    float bandMix = smoothstep(-0.55,0.65,strata);
    vec3 strataTint = mix(rockBandA, rockBandB, bandMix);
    // Pale mineral vein: a thin bright seam riding the fine strata phase.
    float vein = smoothstep(0.86,0.99,strataFine);
    strataTint += vein * vec3(0.10,0.10,0.09);
    stone = mix(stone, strataTint * mix(vec3(1),rock,0.55) * (0.88 + 0.20*rockFine), 0.52);
    stone *= 0.91 + 0.14*rockFine + 0.105*strata + 0.045*strataFine;
    // Sharp fracture cracks: ridged value noise darkened in the crevices,
    // two scales so near faces get hairlines and far faces keep structure.
    if (fine) {
        // Gate by grain's own visibility curve: at range grain() returns its
        // neutral 0.5 mean, which the ridged formula would misread as a
        // crack everywhere (darkening all distant rock).
        float crack1 = (1.0 - abs(2.0*grain(p.xz + p.y*vec2(0.37,-0.29),0.55,footprint) - 1.0))
                     * (1.0 - smoothstep(0.22,0.85,0.55*footprint));
        float crack2 = (1.0 - abs(2.0*grain(p.xz + p.y*vec2(-0.21,0.43),2.4,footprint) - 1.0))
                     * (1.0 - smoothstep(0.22,0.85,2.4*footprint));
        float crack = smoothstep(0.90,0.995,max(crack1,crack2));
        stone *= 1.0 - 0.38*crack;
    }
    float grainRelief = fine ? (grain(p.xz + p.y*vec2(0.31,0.17),7.0,footprint)-0.5) : 0.0;
    return Material(stone, 0.80,
        fine ? 0.09*strata + 0.035*strataFine + 0.07*relief + 0.05*grainRelief : 0.0,
        vec4(0.0,0.0,1.0,0.0));
}
Material geology(vec3 p, vec3 n, vec3 smoothN, vec3 dx, vec3 dy, float footprint, float coast) {
    float roll = grain(p.xz + vec2(128,139), 0.0045, footprint);
    float patches = grain(p.xz, 0.077, footprint);
    float grit = grain(p.xz + vec2(37,120), 0.85, footprint);
    bool fine = materialTier() > 1.5;
    float wetness = weatherWetness();
    BiomeZone zone = worldBiomeZone(p.xz, view.world.x);
    if (coast < 38.0 && coast <= 30.0 * mix(0.78,1.19,patches)) {
        float dry = smoothstep(0.15,16.0,coast);
        float ripples = waveBand((dot(p.xz,vec2(0.77,0.64)) + 0.7*grit)*26.0,footprint,4.14);
        float sandGrain = fine ? grain(p.xz, 36.0, footprint) : 0.5;
        Material sand = Material(beachSand * mix(0.36,0.95,dry) * (0.83 + 0.28*grit + 0.16*(sandGrain-0.5) + 0.035*ripples),
            mix(0.28,0.83,dry), fine ? 0.008*ripples + 0.006*(sandGrain-0.5) : 0.0,
            vec4(0.0,0.0,0.0,1.0));
        // Rain-soaked sand darkens and keeps a tighter, wetter highlight.
        sand.albedo *= mix(1.0,0.84,wetness);
        sand.roughness = mix(sand.roughness,0.24,wetness);
        return sand;
    }

    // Distinct biome palettes: vibrant emerald meadow, golden-ochre dry
    // steppe, deep teal-green wetland sedge, cool sage alpine tundra.
    const vec3 vegetated[] = vec3[](vec3(0.098,0.162,0.064), vec3(0.285,0.205,0.075),
                                    vec3(0.042,0.148,0.068), vec3(0.118,0.150,0.078));
    const vec3 soilDark[] = vec3[](vec3(0.092,0.062,0.036), vec3(0.230,0.150,0.080),
                                  vec3(0.052,0.046,0.030), vec3(0.092,0.088,0.068));
    const vec3 soilLight[] = vec3[](vec3(0.165,0.112,0.055), vec3(0.325,0.215,0.115),
                                   vec3(0.102,0.088,0.052), vec3(0.152,0.142,0.112));
    vec3 leaves = mix(vegetated[zone.primary], vegetated[zone.secondary], zone.overlap);
    // Gentle +-8 m horizontal breakup so the snowline never draws a ruled
    // contour line across a slope (material-only; vegetation keeps the
    // shared stable band).
    float snowAt = altitudeSnowline(zone.primary, zone.secondary, zone.overlap)
                 + (roll - 0.5) * 16.0;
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
        meadow = rockSurface(p,smoothN,dx,dy,footprint,rockFine,zone);
    } else {
        float earth = smoothstep(0.51,0.83,0.61*patches + 0.28*roll + 0.22*grit);
        float litter = smoothstep(.28,.51,earth);
        vec3 photo = litter < 1.0 ? photoTerrain(1.0,p.xz,dx.xz,dy.xz,3.4,grassMean) : vec3(0);
        if (litter > 0.0) photo = mix(photo,photoTerrain(0.0,p.xz,dx.xz,dy.xz,2.6,floorMean),litter);
        // Keep coherent biome color while taking fine reflectance from real sod
        // and forest litter. Avoid abrupt hue changes across the dirt threshold.
        vec3 soil = mix(mix(soilDark[zone.primary],soilDark[zone.secondary],zone.overlap),
                        mix(soilLight[zone.primary],soilLight[zone.secondary],zone.overlap), roll);
        float reflectance = 1.0 + 0.62*photoRelief(photo);
        vec3 scanTint = mix(vec3(reflectance),photo,0.22);
        vec3 groundCol = mix(leaves,soil,earth) * scanTint * (0.66 + 0.37*roll + 0.19*patches + 0.17*grit);
        if (fine) {
            // Clover / wildflower micro-variation on grassy ground: warm
            // sunlit flecks and a few pale blossom speckles, footprint-faded.
            float clover = grain(p.xz + vec2(211,97), 1.7, footprint);
            groundCol *= mix(vec3(1.0), vec3(1.18,1.10,0.72), smoothstep(0.62,0.85,clover)*0.35*(1.0-earth));
            float blossom = smoothstep(0.93,0.995,grain(p.xz + vec2(57,173), 6.5, footprint));
            groundCol = mix(groundCol, vec3(0.42,0.36,0.34), blossom*0.30*(1.0-earth));
        }
        meadow = Material(groundCol,
                                   mix(0.89,0.99,earth), fine ? 0.076*(grit-0.5) + 0.038*photoRelief(photo) : 0.0,
                                   vec4(1.0-earth, 0.0, 0.0, earth));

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
            meadow = mixMaterial(meadow, rockSurface(p,smoothN,dx,dy,footprint,rockFine,zone), exposed);
    }
    // Weather snow settles below the legacy snowline too, but stays off the
    // submerged beach and leaves the cold-altitude cover alone at weather<=0.
    float winter = weatherSnowCover(p,n,weatherShoreMask(coast,p.y,seaLevel));
    // Wind-sculpted sastrugi, locally modulated: a domain-warped,
    // patch-masked directional ripple instead of one global phase, so
    // the ridges bend, fade in and out in drift-scale patches and lose
    // altitude with footprint rather than drawing ruled stripes to the
    // horizon. Blue trough / warm crest contrast is kept but softened.
    vec2 sastrDir = vec2(0.83, 0.55);
    vec2 sastrPerp = vec2(-sastrDir.y, sastrDir.x);
    // Reuses roll/patches already computed above: no extra grain calls.
    float sastrWarp = (patches - 0.5) * 2.6 + (roll - 0.5) * 1.5;
    float sastrPhase = dot(p.xz, sastrDir) * 1.55 + sastrWarp * 2.0
                     + 1.1 * sin(dot(p.xz, sastrPerp) * 0.11 + sastrWarp * 3.0);
    float sastrMask = smoothstep(0.30, 0.72, 0.55 * patches + 0.45 * roll + 0.15);
    float sastrugi = waveBand(sastrPhase, footprint, 0.26) * sastrMask;
    vec3 iceSnowTint = mix(vec3(0.75, 0.81, 0.89), vec3(0.91, 0.91, 0.90), 0.5 + 0.5 * sastrugi);
    vec3 ice = mix(vec3(0.76, 0.81, 0.86), weatherSnowColor(), winter)
             * iceSnowTint / mix(vec3(0.82), vec3(0.91), 0.5)
             * (0.88 + 0.14 * grit + 0.05 * patches + 0.06 * sastrugi);
    float cover = max(snow,winter);
    Material result = mixMaterial(meadow, Material(ice, 0.62,
        fine ? 0.034*(grit-0.5) + 0.045*sastrugi : 0.0,
        vec4(0.0,1.0,0.0,0.0)), cover);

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
    vec3 ambient = mix(vec3(0.028,0.040,0.070), vec3(0.38,0.47,0.55),sunDaylight());
    // Cool sky-dome hemisphere with a warm ground bounce from the sunlit
    // earth below, so downward/steep faces keep a sun-kissed warmth while
    // up-facing ground stays cool blue-open.
    ambient *= mix(vec3(0.62,0.52,0.38), vec3(1.02,1.06,1.10), clamp(0.5+0.5*n.y,0.0,1.0));
    vec3 groundBounce = vec3(0.135,0.100,0.058) * sunDaylight() * sunVisibility
                      * clamp(-n.y,0.0,1.0) * m.albedo;
    // Warm golden sun key (sunDirect) with a crisp GGX lobe; the specular
    // term strengthens on wet/low-roughness ground, rock and snow alike.
    return ambient*m.albedo + groundBounce
         + sunDirect()*sunVisibility*nl*(1.18*m.albedo + specular*1.35);
}
