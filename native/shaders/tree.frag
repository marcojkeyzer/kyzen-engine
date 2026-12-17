#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "wind.glsl"
#include "forest-field.glsl"
#include "photo-materials.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
#include "tone-map.glsl"
// Alpha-tested gaps at the near foliage silhouette; no blended overdraw.
layout(location=0) in vec3 fromEye;
layout(location=1) in vec3 surfaceNormal;
layout(location=2) in vec3 albedo;
layout(location=3) flat in float leaves;
layout(location=4) flat in vec4 haze;
layout(location=5) in vec2 leafUV;
layout(location=6) flat in float spray;
// Bark is mapped in the tree's rest pose, never its animated world position.
layout(location=7) in vec3 barkRest;
layout(location=8) in vec3 barkRestNormal;
layout(location=9) flat in float leafVariant;
// Rest-pose crown coordinate, used only by the close conifer shell cutout.
layout(location=10) in vec3 foliageLocal;
// Vertex-side distance gate for the opaque crown shell. Close trees rely on
// their real branches, individual leaves/sprays; the shell returns farther out.
layout(location=11) flat in float shellFade;
layout(location=0) out vec4 color;

// The near mesh has no per-instance biome/height beyond the world position, so
// use the fragment height as the best available crown surface and resolve the
// blended WorldBiomeZone snowline only inside the altitude band. Lowland
// crowns avoid the biome field entirely. verticalShare is for shallow
// up-facing cutout cards; protected undersides pass zero.
float treeSnow(vec3 p, vec3 n, float verticalShare) {
    float snow = weatherSnowCover(p, n);
    if (p.y > altitudeSnowFloor) {
        BiomeZone zone = worldBiomeZone(p.xz, view.world.x);
        float snowline = altitudeSnowline(zone.primary, zone.secondary, zone.overlap);
        snow = max(snow, altitudeSnowSurface(p.y, snowline, n, verticalShare));
    }
    return snow;
}

// Controlled rain gloss for foliage. The wet coat follows the actual face
// normal, is suppressed by settled snow, and only adds a narrow sun lobe plus
// a weak fresnel rim rather than a broad emissive wash.
vec3 wetFoliageSheen(vec3 lit, vec3 n, vec3 toEye, float wet, float snow) {
    float coat = wet*(1.0-clamp(snow,0.0,1.0));
    if (coat <= 0.0) return lit;
    vec3 halfVec = normalize(toEye+view.sun.xyz);
    float gloss = pow(max(dot(n,halfVec),0.0),42.0);
    float rim = pow(1.0-clamp(dot(n,toEye),0.0,1.0),4.0);
    return lit + sunDirect()*coat*(0.17*gloss+0.018*rim);
}
// Sun-backlit leaf translucency (subsurface): looking toward the sun
// through foliage glows, strongest when the leaf faces away from the sun.
vec3 leafTranslucency(vec3 base, vec3 n, vec3 fromEye) {
    float throughD = clamp(dot(normalize(fromEye), view.sun.xyz), 0.0, 1.0);
    float through = throughD*throughD*throughD;
    float wrap = clamp(0.5 - 0.5*dot(n, view.sun.xyz), 0.0, 1.0);
    return sunDirect() * base * through * (0.18 + 0.45*wrap);
}
void main() {
    vec3 n = normalize(surfaceNormal);
    vec3 p = fromEye + view.eye.xyz;
    if (spray > .5) {
        bool needle = leaves > 1.5;
        if (spray >= 5.0) {
            if (needle) {
                // A close conifer leaf is a tiny fascicle: several tapered
                // needles fanned out from one twig attachment. The quad is a
                // carrier, not a card silhouette, so it is cut into discrete
                // needles before shading.
                vec2 local = clamp(vec2(leafUV.x,1.0-leafUV.y),vec2(0),vec2(1));
                float across = local.x*2.0-1.0;
                float along = 1.0-local.y;
                // Cap the derivative widening: on a distant quad one pixel can
                // cover the whole fascicle, and an uncapped fwidth would fill
                // the carrier quad into a leaf-shaped card.
                float aa = clamp(fwidth(across),.0025,.055);
                float cluster = 0.0, stem = 0.0;
                for (int i = 0; i < 5; ++i) {
                    float f = float(i)*.5-1.0;
                    float base = f*.11;
                    float tip = f*.72 + .06*sin(leafVariant*6.2831853+float(i)*2.1);
                    float center = mix(base,tip,along);
                    float halfWidth = mix(.070,.020,along)*(1.0-.08*abs(f));
                    float stroke = 1.0-smoothstep(halfWidth,halfWidth+aa,
                        abs(across-center));
                    cluster = max(cluster,stroke);
                    stem = max(stem,stroke*(1.0-smoothstep(0.0,
                        halfWidth*.34,abs(across-center))));
                }
                float join = 1.0-smoothstep(.05,.18,along)*
                    (1.0-smoothstep(.05,.14,abs(across)));
                cluster = max(cluster,join*.85);
                if (cluster < .42) discard;
                vec3 foliage = albedo*mix(.76,1.18,stem);
                float variation = .5+.5*sin(dot(p.xz,vec2(1.7,-2.3))+p.y*3.1+
                    along*4.0+leafVariant*6.2831853);
                foliage *= .86+.24*variation;
                vec3 snowN = gl_FrontFacing ? n : -n;
                float snow = treeSnow(p,snowN,gl_FrontFacing ? 0.14 : 0.0);
                foliage = mix(foliage,weatherSnowColor(),snow);
                float side = dot(n,view.sun.xyz);
                float light = .46 + .57*abs(side);
                foliage *= light;
                foliage += .27*max(0.0,-side)*sunDirect()*mix(albedo,weatherSnowColor(),snow);
                foliage = wetFoliageSheen(foliage,snowN,normalize(-fromEye),weatherWetness(),snow);
                foliage += leafTranslucency(mix(albedo,weatherSnowColor(),snow), snowN, fromEye) * (1.0-snow);
                color = vec4(toneMap(mix(haze.rgb,foliage,haze.a)),1.0);
                return;
            }
            // Close independent broadleaves already carry their own silhouette.
            // Build an asymmetric ovate blade (narrow petiole, broad shoulder,
            // pointed tip) from leafUV instead of projecting a shared alpha
            // sheet. leafVariant keeps neighbouring leaves from sharing one
            // stamped outline.
            vec2 local = clamp(vec2(leafUV.x,1.0-leafUV.y),vec2(0),vec2(1));
            float across = local.x*2.0-1.0;
            float along = 1.0-local.y; // 0 = petiole/base, 1 = tip
            float profile = sqrt(max(0.0,sin(3.14159265*clamp(along,0.0,1.0))));
            float petiole = smoothstep(0.0,0.10,along);
            float taper = 1.0-smoothstep(0.78,1.0,along);
            float width = needle ? 0.050+0.15*profile : 0.030+0.62*profile;
            width *= petiole*taper;
            // A shallow serrated margin and a slightly asymmetric shoulder
            // read as a real broadleaf at the near tier; needles stay smooth.
            float serration = (needle ? 0.0 : 0.020)*
                sin(along*18.0 + leafVariant*6.2831853 + across*1.7);
            width += serration*(1.0-smoothstep(0.86,1.0,along));
            width *= 1.0 + 0.08*sin(along*7.0+leafVariant*4.1);
            width = max(width,0.006);
            if (abs(across) > width) discard;
            float sideVein = abs(sin(along*15.0+across*3.2+leafVariant*2.0));
            float veins = (1.0-smoothstep(0.0,0.050,abs(across)))
                        + 0.32*sideVein*(1.0-smoothstep(0.35,0.95,abs(across)/max(width,0.001)));
            vec3 foliage = albedo*mix(0.86,1.13,clamp(veins,0.0,1.0));
            float variation = 0.5+0.5*sin(dot(p.xz,vec2(1.7,-2.3))+p.y*3.1+
                along*4.0+leafVariant*6.2831853);
            foliage *= 0.88+0.24*variation;
            // Two-sided leaves use the real face. Back faces are the protected
            // underside, so they lose the shallow up-facing snow share.
            vec3 snowN = gl_FrontFacing ? n : -n;
            float snow = treeSnow(p,snowN,gl_FrontFacing ? (needle ? 0.14 : 0.11) : 0.0);
            foliage = mix(foliage,weatherSnowColor(),snow);
            float side = dot(n,view.sun.xyz);
            float light = .46 + .57*abs(side);
            foliage *= light;
            foliage += .27*max(0.0,-side)*sunDirect()*mix(albedo,weatherSnowColor(),snow);
            foliage = wetFoliageSheen(foliage,snowN,normalize(-fromEye),weatherWetness(),snow);
            foliage += leafTranslucency(mix(albedo,weatherSnowColor(),snow), snowN, fromEye) * (1.0-snow);
                color = vec4(toneMap(mix(haze.rgb,foliage,haze.a)),1.0);
            return;
        }
        // Source texture sheets also contain bark and stem strips. Select
        // four branch-only islands; never project the whole sheet at once.
        const vec4 fir[] = vec4[](vec4(43,5,107,85),vec4(165,4,252,96),
                                   vec4(57,106,155,200),vec4(172,112,252,204));
        const vec4 oak[] = vec4[](vec4(3,5,100,114),vec4(3,125,93,230),
                                   vec4(110,14,207,116),vec4(89,67,179,156));
        int tile = int(spray)-1;
        vec4 rect = needle ? fir[tile] : oak[tile];
        vec2 local = vec2(leafUV.x,1.0-leafUV.y);
        // Sub-tile UV flutter: a small texture-space shimmer, not per-leaf
        // animation. Keep it inside the selected island so no bark strips or
        // neighbouring atlas islands enter the cutout.
        vec2 sampleLocal = local;
        float wind = windAmount();
        if (wind > 0.0) {
            float phase = spray*2.17 + dot(albedo,vec3(37.1,11.7,23.3));
            float flutter = sin(view.scene.x*(3.6+1.1*spray)+phase);
            sampleLocal += vec2(flutter,-.7*flutter)*(.006+.012*local.y)*wind;
            sampleLocal = clamp(sampleLocal,vec2(.02),vec2(.98));
        }
        vec2 uv = mix(rect.xy,rect.zw,sampleLocal)/256.0;
        vec4 leaf = texture(materialPhotos,vec3(uv,needle ? 4.0 : 6.0));
        vec2 edge = min(local,1.0-local);
        float cutout = leaf.a*smoothstep(.018,.13,min(edge.x,edge.y));
        if (cutout < .47) discard;
        vec3 reference = needle ? vec3(.093,.091,.033) : vec3(.159,.212,.060);
        vec3 foliage = albedo*mix(vec3(1),clamp(leaf.rgb/reference,vec3(.25),vec3(2.4)),.86);
        // Silhouette cards are small and double-sided. Use their actual face
        // normal; only the front keeps the shallow up-facing altitude share.
        vec3 snowN = gl_FrontFacing ? n : -n;
        float snow = treeSnow(p,snowN,gl_FrontFacing ? (needle ? 0.15 : 0.12) : 0.0);
        foliage = mix(foliage,weatherSnowColor(),snow);
        float side = dot(n,view.sun.xyz);
        float light = .46 + .57*abs(side);
        foliage *= light;
        foliage += .27*max(0.0,-side)*sunDirect()*mix(albedo,weatherSnowColor(),snow);
        foliage = wetFoliageSheen(foliage,snowN,normalize(-fromEye),weatherWetness(),snow);
        foliage += leafTranslucency(mix(albedo,weatherSnowColor(),snow), snowN, fromEye) * (1.0-snow);
                color = vec4(toneMap(mix(haze.rgb,foliage,haze.a)),1.0);
        return;
    }
    vec3 dx = dFdx(fromEye), dy = dFdy(fromEye);
    float granularity = max(length(dx),length(dy));
    if (leaves < 0.5) {
        // Bark ridges follow the rest-pose material coordinates. Under wind
        // the trunk and twigs rotate, but these coordinates stay fixed on the
        // surface, so the photograph cannot slide across the bark. The rest
        // normal chooses the stable trunk-side projection instead of the
        // animated face normal.
        vec3 restN = normalize(barkRestNormal);
        vec2 axis = abs(restN.x) > abs(restN.z) ? vec2(0,1) : vec2(1,0);
        vec2 barkCoord = vec2(dot(barkRest.xz,axis),barkRest.y*.56)/0.91;
        vec2 barkDx = dFdx(barkCoord), barkDy = dFdy(barkCoord);
        float footprint = max(length(barkDx),length(barkDy));
        vec3 bark = vec3(1);
        if (footprint < 0.51) {
            vec3 scan = textureGrad(materialPhotos,vec3(barkCoord,3),barkDx,barkDy).rgb;
            bark = mix(vec3(1),clamp(scan/barkMean,vec3(.39),vec3(2.15)),1.0-smoothstep(.19,.51,footprint));
        }
        float form = 0.45 + 0.48*max(0.0,dot(n,view.sun.xyz));
        color = vec4(toneMap(mix(haze.rgb,albedo*form*mix(vec3(1),bark,0.84),haze.a)),1.0);
        return;
    }
    vec2 q = p.xz + p.y*vec2(0.54,0.69);
    uint seed = uint(view.world.x);
    float clusters = groveNoise(q,seed+215u,0.55);
    vec3 ray = normalize(fromEye);
    float rim = 1.0 - abs(dot(n,ray));
    float crownFootprint = 1.0-smoothstep(.09,.29,granularity);
    if (clusters < .16*crownFootprint) discard;
    float detail = 0.5;
    vec3 tint = albedo;
    float edge = rim*rim;
    // Do not project the whole fir sheet on the opaque crown backup:
    // the sheet's bark strip shows up as repeating bands between the cards.
    if (granularity < 0.26) {
        detail = mix(groveNoise(p.zy+p.x*0.41,seed+19u,0.23),0.5,smoothstep(0.05,0.26,granularity));
    }
    // Keep the supporting crown porous at a resolved silhouette. The photo
    // cards in front supply the finer branch contours. Conifers get a
    // structured close-range cutout instead: three staggered whorls, gaps
    // between their eight branch fans, and ragged needle fringes. The far
    // shell keeps the same noisy coverage and crown extents.
    float shellCoverage = mix(clusters,detail,.30);
    float shellCut = crownFootprint*(.31+.27*edge);
    // The conifer cutout stays active through the whole resolved near-mesh
    // band, not only the first few metres. At 100 m a crown is still large
    // enough that a solid shell triangle is obvious, so this footprint fades
    // later than the broadleaf micro-detail footprint above.
    float coniferFootprint = 1.0-smoothstep(.10,.55,granularity);
    if (leaves > 1.5) {
        vec3 local = foliageLocal;
        float radial = length(local.xz);
        float az = atan(local.z,local.x);
        float whorl = (local.y-.22)/.205;
        float whorlDist = abs(fract(whorl+.5)-.5);
        float tierMask = 1.0-smoothstep(.10,.30,whorlDist);
        float spoke = .5+.5*cos(az*8.0-floor(whorl+0.5)*6.48);
        float outer = smoothstep(.035,.16,radial);
        float fanGap = mix(1.0,smoothstep(.30,.66,spoke),outer);
        // A high-frequency lace pass is what removes the solid triangular
        // shell read. It is only active near the camera; the macro whorl/fan
        // masks alone leave large continuous patches.
        float micro = noise(vec2(az*21.0,local.y*70.0)+local.xz*110.0);
        // Keep the lace at resolved close range. The old .015..08 fade shut
        // the frequency off at 20 m, leaving the shell as one solid shard.
        micro = mix(micro,.5,smoothstep(.12,.30,granularity));
        float lace = smoothstep(.34,.62,micro);
        float conifer = tierMask*fanGap*lace;
        // Keep a thin central leader in the shell so the top does not vanish.
        conifer = max(conifer,(1.0-smoothstep(.025,.085,radial))*.66);
        float close = smoothstep(.02,.30,coniferFootprint);
        shellCoverage = mix(shellCoverage,max(shellCoverage*.12,conifer),close);
        shellCut = mix(shellCut,.34+.16*edge,close);
        // Break the smooth shell shading at close range without changing the
        // supporting normal at distance, where the same mesh is a crown proxy.
        float grain = noise(local.xy*13.0+local.zy*9.0)-.5;
        float grain2 = noise(local.xz*17.0+local.y*11.0)-.5;
        n = normalize(n+vec3(grain,-abs(grain)*.45,grain2)*.42*close);
    }
    // The close silhouette must come from the articulated bark branches,
    // independent leaves/fascicles and layered sprays, not from this solid
    // eight-sided crown proxy. Fade its alpha coverage to zero over the
    // resolved leaf band; the trunks and branch tubes take the main path above
    // and are never gated by this factor.
    shellCoverage *= shellFade;
    if (shellCoverage < shellCut) discard;
    float form = 0.42 + 0.48*max(0.0,dot(n,view.sun.xyz)) + 0.28*max(0.0,n.y);
    float mottling = 0.46 + 0.75*clusters + 0.32*detail;
    // The solid shell already carries outward crown normals. Do not borrow the
    // card-only vertical share here: that share let backside/underside normals
    // frost even when they were not strictly up-facing. A shell fragment whose
    // outward normal faces away from the eye is an inner/back surface visible
    // through a crown gap, so it must not grow snow either.
    const float outward = 1.0 - smoothstep(-0.05, 0.20, dot(n, ray));
    float snow = treeSnow(p,n,0.0) * outward;
    tint = mix(tint,weatherSnowColor(),snow);
    vec3 back = max(0.0,dot(ray,view.sun.xyz)) * sunDirect() * tint * 0.13;
    vec3 litCrown = tint*form*mottling + back;
    litCrown = wetFoliageSheen(litCrown,n,normalize(-fromEye),weatherWetness(),snow);
    litCrown += leafTranslucency(tint, n, fromEye) * (1.0-snow);
    color = vec4(toneMap(mix(haze.rgb,litCrown,haze.a)),1.0);
}
