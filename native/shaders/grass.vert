#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "weather-cover.glsl"
#include "world-noise.glsl"
#include "biome.glsl"
#include "forest-field.glsl"
#include "forest-floor.glsl"
#include "grass-field.glsl"
#include "vegetation-roots.glsl"
#include "wind.glsl"
#include "contact-trail.glsl"
layout(location=0) out vec3 tint;
layout(location=1) out vec3 worldPos;
// Blade-local coordinates for the fragment pass: u across the blade
// (-1..1 at the edges, 0 on the centreline), t along its length, a stable
// per-blade seed hash, and a kind flag (0 grass, 1 rock/twig/fern). Grass
// fragments use u/t for the tapered silhouette and biology gradient;
// clutter and ferns keep their existing flat shading untouched.
layout(location=2) out vec4 vBlade;

const float grassTau = 6.2831853;
float grassFract(float v) { return v - floor(v); }

// Plant an arbitrary point on the exact local ground plane carried from the
// compute pass. The normal offset is a deterministic sink, not a wind or
// contact displacement: every ground edge stays buried even on a slope, and no
// blade or clutter could float above a coarse terrain triangle.
vec3 grassPlanted(vec3 rootPoint, vec3 normal, vec2 offsetXZ, float sink) {
    float plane = dot(normal.xz,offsetXZ) / max(normal.y,0.30);
    vec3 foot = vec3(rootPoint.x+offsetXZ.x,rootPoint.y+plane,rootPoint.z+offsetXZ.y);
    return foot - normal*sink;
}

// Grass keeps its historical shallow sink exactly.
vec3 grassFoot(vec3 rootPoint, vec3 normal, vec2 offsetXZ) {
    return grassPlanted(rootPoint,normal,offsetXZ,0.020 + 0.010*clamp(normal.y,0.0,1.0));
}

// Build one curved/tapered blade point. The root foot is supplied already
// planted; only mid and tip vertices call this, so wind and contact never move
// a base edge. Curvature uses the blade's own phase, not simulation time, and
// grows toward the tip. Wind=0 therefore keeps the same neutral shape at every
// fixed simulation time.
vec3 grassBladePoint(vec3 foot, vec3 rootPoint, vec3 up, vec3 tangent, vec3 lateral,
                     float h, float t, float phase, float stiffness,
                     float bendScale, float arch) {
    float k = t*t;
    float r1 = grassFract(phase*.731 + .27);
    float r2 = grassFract(phase*1.297 + .61);
    // A varied but stateless bend: mostly in the blade's radial plane, with a
    // smaller side component so neighbouring blades do not share one flat arc.
    // bendScale keeps young blades upright; arch adds the taller outward bow
    // of sedge-like growth. Both are stable per tuft, never time-driven.
    vec3 bend = (tangent*mix(.06,.26,r2) + lateral*mix(-.16,.20,r1))*bendScale
              + tangent*arch;
    vec3 horizontal = bend*(h*k);
    float wind = windAmount();
    if (wind > 0.0) {
        vec2 dir = windDirection();
        float gust = windGust(rootPoint.xz,dir,phase);
        float flutter = sin(view.scene.x*(5.0+3.0*grassFract(phase*.37)) + phase*1.31);
        float flex = wind*gust*(.14+.10*r1)*(.55+.65*r2)/max(stiffness,.35);
        horizontal += vec3(dir.x,0.0,dir.y)*(flex*h*k);
        horizontal += lateral*(.05*flutter*wind*h*k);
    }
    // Recent boots push only the free length. The root edge never enters this
    // displacement; mid points inherit less than tips and rebound with time.
    ContactPush contact = contactVegetationPush(rootPoint.xz,rootPoint.y,1.25);
    horizontal.xz += contact.push*(.34+.66*k)*(.55+.45*clamp(h*2.0,0.0,1.0));
    float bendLength = length(horizontal);
    vec3 p = foot + up*(h*t) + horizontal;
    // Bending trades a little vertical reach for the lateral arc. The foot is
    // untouched, so this reads as a spring rather than a sliding plant.
    float ratio = clamp(bendLength/max(h*t,0.015),0.0,1.0);
    return p - up*(h*t*.19*ratio);
}

// One irregular rim vertex for the gravel mound. Angles and radii depend on
// the tuft's stable shape seed, so adjacent triangles share the same rim even
// though the draw is unindexed. grassPlanted keeps it on the carried slope and
// below the surface.
vec3 grassRockRim(int i, vec3 rootPoint, vec3 up, vec2 center, float radius,
                  float angle, float seed, float sink) {
    float jitter = grassFract(seed*13.17 + float(i)*.731 + .21);
    float a = angle + float(i)*grassTau/5.0 + (jitter-.5)*.30;
    float r = radius*mix(.70,1.16,grassFract(seed*7.91 + float(i)*.417));
    return grassPlanted(rootPoint,up,center+vec2(cos(a),sin(a))*r,sink);
}

// A selected fern tuft spends all five fixed triangles on one frond: each
// triangle is an independent leaflet, and the five attachment points lie on
// this shared curved rachis. t=0 is the planted root, t=1 the arching tip. The
// curve uses only the stable seed, never simulation time, so wind=0 keeps the
// identical neutral silhouette.
vec3 fernRachis(vec3 root, vec3 up, vec3 tangent, vec3 lateral,
                float h, float t, float phase) {
    float r1 = grassFract(phase*.731 + .27);
    float r2 = grassFract(phase*1.297 + .61);
    vec3 lean = tangent*mix(.16,.42,r2) + lateral*mix(-.30,.30,r1);
    return root + up*(h*t) + lean*(h*t*t);
}

// Wind bends the free rachis but leaves t=0 exactly on the planted root. The
// zero-wind branch returns a constant zero before touching scene time, which
// preserves the wind=0 invariance the grass path already guarantees.
vec3 fernWindSway(vec3 rootPoint, vec3 lateral, float h, float t, float phase) {
    float wind = windAmount();
    if (wind <= 0.0) return vec3(0.0);
    vec2 dir = windDirection();
    float gust = windGust(rootPoint.xz,dir,phase);
    float flutter = sin(view.scene.x*(3.8+2.2*grassFract(phase*.37)) + phase*1.31 + t*3.1);
    vec3 sway = vec3(dir.x,0.0,dir.y)*wind*gust*(.09+.05*grassFract(phase*.61))*h*t*t;
    sway += lateral*(.022*flutter*wind*h*t);
    return sway;
}

// Continuous share of one biome slot in a blended zone (0 outside it).
// Shape aspect follows these weights gently, so a zone boundary bends
// blades gradually instead of snapping between steppe and sedge forms.
float grassBiomeWeight(BiomeZone zone, int biome) {
    float w = zone.primary == biome ? 1.0-zone.overlap : 0.0;
    if (zone.overlap > 0.0 && zone.secondary == biome) w += zone.overlap;
    return w;
}

void main() {
    vec4 root = vegetation.field[gl_InstanceIndex].root;
    vec4 style = vegetation.field[gl_InstanceIndex].tint;
    vec3 groundNormal = vegetation.field[gl_InstanceIndex].haze.xyz;
    if (dot(groundNormal,groundNormal) < 1e-4) groundNormal = vec3(0,1,0);
    groundNormal = normalize(groundNormal);
    // The placement pass rejects steep rock, but a defensive clamp keeps a
    // stray root's local plane well-conditioned without moving its XZ.
    groundNormal = normalize(vec3(groundNormal.x,max(groundNormal.y,.35),groundNormal.z));
    vec3 up = groundNormal;

    int vi = gl_VertexIndex;
    // Vertex budget is still 15 per tuft, redistributed: blade 0 spends nine
    // vertices (three triangles) on one properly tapered, curved hero blade;
    // blades 1 and 2 spend one narrow triangle each. Clutter/fern tufts
    // below ignore this mapping and still use all fifteen as before.
    int blade = vi < 9 ? 0 : vi < 12 ? 1 : 2;
    int corner = vi < 9 ? vi : vi < 12 ? vi-9 : vi-12;
    bool field = root.w < 0.0;
    float scale = abs(root.w);
    root.w = scale;
    vec3 rootPoint = root.xyz;
    // Field tufts spread their blade roots over a wider footprint so the
    // clump reads at distance; individual blades stay thin (see width).
    float spread = field ? 2.4 : 1.0;

    float baseSeed = style.w;
    float rnd = grassFract(baseSeed*17.33 + float(blade)*.6180339 + .11);
    float rndH = grassFract(baseSeed*7.13 + float(blade)*1.37 + .43);
    float rndW = grassFract(baseSeed*3.71 + float(blade)*.219 + .77);
    float angle = grassTau*baseSeed + float(blade)*2.399963 + (rnd-.5)*.86;
    vec2 radial = vec2(cos(angle),sin(angle));
    vec2 side2 = vec2(-radial.y,radial.x);
    vec3 flatDir = vec3(radial.x,0.0,radial.y);
    vec3 tangent = flatDir - up*dot(up,flatDir);
    float tangentLength = length(tangent);
    tangent = tangentLength > 1e-4 ? tangent/tangentLength : vec3(1.0,0.0,0.0);
    vec3 lateral = cross(up,tangent);
    float phase = grassTau*baseSeed + float(blade)*2.399963
                + dot(rootPoint.xz,vec2(.47,.81)) + (rnd-.5)*1.7;
    float stiffness = mix(.62,1.32,grassFract(phase*.37));

    // Three blades per tuft from the fixed 15 vertices: one three-triangle
    // tapered hero blade, one plain narrow blade, and one short upright young
    // blade. Two sparse, world-anchored subsets instead spend all fifteen
    // vertices on one coherent object: a solid ground-clutter rock/twig, or a
    // rooted fern whose five triangles are five independent leaflets. The
    // host still issues exactly the existing 15-vertex instanced draw.
    //
    // Aspect varies continuously with the blended biome zone and a slow
    // world-anchored patch field: wetland sedge grows taller, thinner and
    // more arching; dry steppe stays shorter and a touch wider at the base.
    // This shapes blades only - the compute pass still decides density, so a
    // zone edge never turns into a wall of extra tufts.
    BiomeZone zone = worldBiomeZone(rootPoint.xz,view.world.x);
    float sedge = grassBiomeWeight(zone,2);
    float steppe = grassBiomeWeight(zone,1);
    float patchField = noise(rootPoint.xz*0.07 + vec2(3.7,11.2));
    float arch = sedge*.22 + (patchField-.5)*.12;
    float h = scale*(blade == 0 ? mix(.24,.54,rndH)
                        : blade == 1 ? mix(.19,.44,rndH) : mix(.10,.27,rndH));
    h *= mix(.90,1.10,rndW);
    h *= mix(.88,1.12,patchField) * (1.0 + .20*sedge - .18*steppe);
    // Base half-widths are centimetre-scale (roughly 8-16 mm full width near
    // the eye). Width eases up with viewing distance so a blade keeps a
    // pixel-safe silhouette in the far tiers without turning into a paper
    // strip up close; the cap keeps even field blades tuft-scale, not sails.
    float distEye = length(rootPoint - view.eye.xyz);
    float distWiden = mix(1.0,2.1,smoothstep(2.5,16.0,distEye));
    float width = (0.0042 + 0.0075*h)
        * (blade == 0 ? 1.0 : blade == 1 ? .82 : .62)
        * mix(.78,1.22,rndW) * mix(1.0,.78,sedge) * mix(1.0,1.12,steppe)
        * distWiden * (field ? 1.30 : 1.0);
    width = clamp(width,.0022,.020);
    vec2 center = radial*((0.008 + 0.014*float(blade))*spread);

    // Selection is independent of gl_VertexIndex, so every vertex of a chosen
    // tuft agrees on the same object. It is anchored by the root's world XZ and
    // carried ground normal, with no extra root storage, sampler or draw. Wind
    // and foot contact deliberately skip this branch: only free blade length
    // moves, never a grounded rock or twig.
    float clutterRnd = grassFract(baseSeed*91.73 + rootPoint.x*.037 + rootPoint.z*.071);
    bool clutter = !field && clutterRnd < .055
        * (1.0-smoothstep(12.0,22.0,length(rootPoint-view.eye.xyz)));
    bool isClutter = clutter;

    // Sparse fern patches grow only on the existing forest floor. The compute
    // pass and the terrain material already evaluate this same continuous
    // grove coverage, so no new root channel, sampler or draw is needed. A
    // coarse world cell makes coherent candidate patches; a second anchored
    // hash thins each patch to a few tufts, leaving neighbouring grass, rocks
    // and twigs intact. With Forest off the coverage is zero, so a meadow never
    // gets ferns.
    vec2 fernPatchCell = floor(rootPoint.xz/3.2);
    float fernPatch = grassRandom(uvec2(ivec2(fernPatchCell))
        ^ uvec2(uint(view.world.x)*0x8da6b343u,0x27d4eb2du));
    vec2 fernTuftCell = floor(rootPoint.xz*13.0);
    float fernTuft = grassRandom(uvec2(ivec2(fernTuftCell))
        ^ uvec2(uint(view.world.x)*0x9e3779b1u,0x85ebca77u));
    float fernReach = 1.0-smoothstep(13.0,19.0,length(rootPoint-view.eye.xyz));
    // Reject cheaply before the shared grove query. Only a coarse candidate
    // patch within reach evaluates the forest-floor helper, and the helper
    // itself returns zero when Forest Density is off.
    bool fernPatchGate = !field && fernReach > 0.0 && fernPatch > .52;
    float fernCover = fernPatchGate ? forestFloorCoverage(rootPoint.xz) : 0.0;
    float fernCandidate = smoothstep(.04,.42,fernCover)
        * smoothstep(.52,.80,fernPatch)*fernReach;
    bool fern = fernPatchGate && fernTuft < .10*fernCandidate;

    float t = 0.0;
    vec3 p = vec3(0.0);
    // Fragment blade coordinates; clutter/fern keep kind=1 and skip the
    // grass silhouette/biology shaping in grass.frag. u is across, t along.
    vec4 bladeCoord = vec4(0.0,0.0,grassFract(baseSeed*23.17 + float(blade)*.618 + .31),1.0);

    if (clutter) {
        // Five unindexed triangles (15 vertices) build one object. All shape
        // inputs come from the stable root/seed, never from the grass blade's
        // per-triangle radial, so the five faces form a coherent mound/prism.
        int tri = vi / 3;
        int corner3 = vi - tri*3;
        float shapeSeed = grassFract(baseSeed*57.13 + rootPoint.x*.113 + rootPoint.z*.071);
        float centerAngle = grassTau*grassFract(baseSeed*2.31 + rootPoint.x*.011 + rootPoint.z*.017);
        vec2 clutterCenter = vec2(cos(centerAngle),sin(centerAngle))
            * (.008 + .014*grassFract(shapeSeed*11.9+.40));
        float clutterScale = clamp(scale,.55,1.35);
        // Recover the compute pass's sun/shade weighting from the grass tint
        // without needing a new per-instance channel. This keeps rocks and
        // twigs from glowing at night while still letting them read as pale
        // gravel or dark wood at noon.
        float light = clamp(dot(style.rgb,vec3(3.10,4.60,1.30)),.08,1.05);
        float facet = mix(.92,1.08,grassFract(shapeSeed*23.7 + float(tri)*.617));
        float type = grassFract(clutterRnd*57.13 + baseSeed*.71);

        if (type < .58) {
            // Gravel: an irregular five-sided low-poly mound. The rim is
            // planted on the local ground plane and sunk deeply enough that a
            // coarse slope triangle never exposes the missing underside. The
            // off-centre raised apex gives it uneven, solid-looking facets.
            float radius = mix(.045,.090,clutterScale)
                * mix(.82,1.20,grassFract(shapeSeed*4.9+.23));
            float height = mix(.032,.075,clutterScale)
                * mix(.78,1.30,grassFract(shapeSeed*8.1+.57));
            float rimAngle = grassTau*grassFract(shapeSeed*2.17+.11);
            float sink = .016 + radius*.24;
            int i = tri;
            int j = tri == 4 ? 0 : tri+1;
            vec3 rimI = grassRockRim(i,rootPoint,up,clutterCenter,radius,rimAngle,shapeSeed,sink);
            vec3 rimJ = grassRockRim(j,rootPoint,up,clutterCenter,radius,rimAngle,shapeSeed,sink);
            vec2 apexOff = vec2(cos(rimAngle+1.7),sin(rimAngle+1.7))
                * radius*mix(.02,.16,grassFract(shapeSeed*3.37));
            vec3 apex = grassPlanted(rootPoint,up,clutterCenter+apexOff,sink*.60)
                + up*height;
            p = corner3 == 0 ? rimI : corner3 == 1 ? apex : rimJ;
            t = corner3 == 1 ? .95 : .40;
            vec3 rockTint = mix(vec3(.205,.190,.162),vec3(.300,.268,.224),
                grassFract(shapeSeed*6.3+.37));
            tint = rockTint*light*facet;
        } else {
            // Woody twig/prism: a tapered triangular prism raised from the
            // slope. Two long upper facets meet at a ridge and one end is
            // capped; the open root end and underside are both planted below
            // the ground plane, so the object reads solid from every sightline.
            float len = mix(.11,.21,clutterScale)
                * mix(.82,1.22,grassFract(shapeSeed*5.7+.13));
            float halfWidth = mix(.010,.021,clutterScale)
                * mix(.86,1.18,grassFract(shapeSeed*9.3+.61));
            float height = mix(.026,.064,clutterScale)
                * mix(.80,1.28,grassFract(shapeSeed*3.1+.41));
            float axisAngle = grassTau*grassFract(baseSeed*5.17 + rootPoint.x*.019
                + rootPoint.z*.023 + shapeSeed*.37);
            vec2 axis = vec2(cos(axisAngle),sin(axisAngle));
            vec2 across = vec2(-axis.y,axis.x);
            vec2 rootEnd = clutterCenter - axis*(len*.10);
            vec2 tipEnd = clutterCenter + axis*(len*.90);
            float railSink = .018 + halfWidth*.65;
            float tipSink = .014 + halfWidth*.35;
            float rootSink = .022 + height*.22;
            vec3 a0 = grassPlanted(rootPoint,up,rootEnd-across*halfWidth,railSink);
            vec3 b0 = grassPlanted(rootPoint,up,rootEnd+across*halfWidth,railSink);
            vec3 c0 = grassPlanted(rootPoint,up,rootEnd,rootSink);
            vec3 a1 = grassPlanted(rootPoint,up,tipEnd-across*(halfWidth*.72),railSink);
            vec3 b1 = grassPlanted(rootPoint,up,tipEnd+across*(halfWidth*.72),railSink);
            vec3 c1 = grassPlanted(rootPoint,up,tipEnd,tipSink) + up*height;
            vec3 p0 = a0, p1 = c0, p2 = c1;
            if (tri == 1) { p0 = a0; p1 = c1; p2 = a1; }
            else if (tri == 2) { p0 = b0; p1 = c1; p2 = c0; }
            else if (tri == 3) { p0 = b0; p1 = b1; p2 = c1; }
            else if (tri == 4) { p0 = a1; p1 = c1; p2 = b1; }
            p = corner3 == 0 ? p0 : corner3 == 1 ? p1 : p2;
            t = corner3 == 0 ? .55 : .82;
            vec3 twigTint = mix(vec3(.125,.074,.034),vec3(.235,.150,.070),
                grassFract(shapeSeed*5.9+.53));
            tint = twigTint*light*facet;
        }
    } else if (fern) {
        // Five leaflets on one rooted frond. Triangle 0..3 alternate left and
        // right along the rachis; triangle 4 is the terminal leaflet. Each leaf
        // has a planted base pair on the rachis and one free point, so the
        // draw still consumes exactly the existing fifteen vertices.
        int tri = vi / 3;
        int corner3 = vi - tri*3;
        float frondHeight = scale*mix(.34,.62,grassFract(baseSeed*19.7+.23))
            * mix(.92,1.08,grassFract(baseSeed*7.3+.61));
        float frondAngle = grassTau*grassFract(baseSeed*3.17
            + rootPoint.x*.021 + rootPoint.z*.037 + .19);
        vec2 frondRadial = vec2(cos(frondAngle),sin(frondAngle));
        vec3 frondFlat = vec3(frondRadial.x,0.0,frondRadial.y);
        vec3 frondTangent = frondFlat - up*dot(up,frondFlat);
        float frondTangentLength = length(frondTangent);
        frondTangent = frondTangentLength > 1e-4
            ? frondTangent/frondTangentLength : vec3(1.0,0.0,0.0);
        vec3 frondLateral = cross(up,frondTangent);
        float frondPhase = grassTau*baseSeed
            + dot(rootPoint.xz,vec2(.37,.67)) + .7;

        float rootAngle = grassTau*grassFract(baseSeed*4.73
            + rootPoint.x*.013 + rootPoint.z*.017);
        vec2 rootOffset = vec2(cos(rootAngle),sin(rootAngle))
            * (.006 + .010*grassFract(baseSeed*8.1+.37));
        vec3 fernRoot = grassFoot(rootPoint,up,rootOffset);

        float leafT = mix(.15,.92,float(tri)/4.0);
        float leafSide = tri == 4 ? 0.0 : (tri == 0 || tri == 2 ? -1.0 : 1.0);
        float leafEnv = sin(grassTau*.5*clamp(leafT*.92+.04,0.0,1.0));
        float leafLen = frondHeight*mix(.14,.28,leafEnv)
            * (tri == 4 ? .72 : 1.0);
        float leafSpan = clamp(leafLen/max(frondHeight,1e-3)*.38,.028,.14);
        float tLow = clamp(leafT-leafSpan,0.0,1.0);
        float tHigh = clamp(leafT+leafSpan,0.0,1.0);

        vec3 leafRoot = fernRachis(fernRoot,up,frondTangent,frondLateral,
            frondHeight,leafT,frondPhase)
            + fernWindSway(rootPoint,frondLateral,frondHeight,leafT,frondPhase);
        vec3 leafBaseA = fernRachis(fernRoot,up,frondTangent,frondLateral,
            frondHeight,tLow,frondPhase)
            + fernWindSway(rootPoint,frondLateral,frondHeight,tLow,frondPhase);
        vec3 leafBaseB = fernRachis(fernRoot,up,frondTangent,frondLateral,
            frondHeight,tHigh,frondPhase)
            + fernWindSway(rootPoint,frondLateral,frondHeight,tHigh,frondPhase);

        vec3 leafOut;
        if (tri == 4) {
            leafOut = normalize(frondTangent
                * mix(.55,.78,grassFract(frondPhase*.51+.17))
                + up*mix(.55,.85,grassFract(frondPhase*.83+.43)));
        } else {
            leafOut = normalize(frondLateral*leafSide
                + frondTangent*mix(.26,.44,
                    grassFract(frondPhase*.41+float(tri)*.19))
                + up*mix(.08,.20,
                    grassFract(frondPhase*.67+float(tri)*.13)));
        }
        vec3 leafTip = leafRoot + leafOut*leafLen;

        // Boots bend only the free leaflet point, never the rachis attachment
        // or the planted root. The oldest/newest stamps are already bounded by
        // the shared contact helper.
        ContactPush contact = contactVegetationPush(rootPoint.xz,
            rootPoint.y + frondHeight*leafT,1.25);
        leafTip.xz += contact.push*(.55+.45*leafT);
        leafTip.y -= contact.pressure*leafLen*.10;

        p = corner3 == 0 ? leafBaseA : corner3 == 1 ? leafBaseB : leafTip;
        t = corner3 == 2 ? 1.0 : leafT;
        float leafShade = mix(.82,1.18,
            grassFract(baseSeed*31.7 + float(tri)*.618 + .11));
        tint = style.rgb*leafShade*mix(.94,1.10,corner3 == 2 ? 1.0 : .45);
    } else if (blade == 0) {
        // Hero blade: three triangles step root -> mid -> tip with the width
        // tapering at each station, so the silhouette narrows smoothly
        // instead of fanning from a wide base into one point. The mid edge
        // is twisted slightly along the blade, giving the lower and upper
        // triangles different facings; roots stay planted, only the free
        // mid/tip stations bend, exactly as before.
        vec2 lateralRoot = side2*width;
        vec3 rootL = grassFoot(rootPoint,up,center-lateralRoot);
        vec3 rootC = grassFoot(rootPoint,up,center);
        vec3 rootR = grassFoot(rootPoint,up,center+lateralRoot);
        vec3 midC = grassBladePoint(rootC,rootPoint,up,tangent,lateral,h,.5,phase,stiffness,1.0,arch);
        vec3 tip = grassBladePoint(rootC,rootPoint,up,tangent,lateral,h,1.0,phase,stiffness,1.0,arch);
        float twist = mix(-.05,.10,rnd)*(.6+.4*rndW)*h;
        vec3 midL = midC - lateral*(width*.52) + tangent*twist;
        vec3 midR = midC + lateral*(width*.52) - tangent*(twist*.55);
        if (corner == 0 || corner == 3) { p = rootL; bladeCoord = vec4(-1.0,0.0,bladeCoord.z,0.0); }
        else if (corner == 1) { p = rootR; bladeCoord = vec4(1.0,0.0,bladeCoord.z,0.0); }
        else if (corner == 2 || corner == 4 || corner == 7) { p = midR; bladeCoord = vec4(1.0,.5,bladeCoord.z,0.0); }
        else if (corner == 5 || corner == 6) { p = midL; bladeCoord = vec4(-1.0,.5,bladeCoord.z,0.0); }
        else { p = tip; bladeCoord = vec4(0.0,1.0,bladeCoord.z,0.0); }
        t = bladeCoord.y;
    } else if (blade == 1) {
        // One narrow triangle. At a few millimetres wide with a bent tip its
        // straight chord edges are invisible; the fragment profile carves
        // the remaining taper. It is the tuft's varied second blade.
        vec2 lateralRoot = side2*width;
        vec3 rootL = grassFoot(rootPoint,up,center-lateralRoot);
        vec3 rootC = grassFoot(rootPoint,up,center);
        vec3 rootR = grassFoot(rootPoint,up,center+lateralRoot);
        vec3 tip = grassBladePoint(rootC,rootPoint,up,tangent,lateral,h,1.0,phase,stiffness,.85,arch);
        p = corner == 0 ? rootL : corner == 1 ? rootR : tip;
        bladeCoord = vec4(corner == 0 ? -1.0 : corner == 1 ? 1.0 : 0.0,
                          corner == 2 ? 1.0 : 0.0, bladeCoord.z, 0.0);
        t = bladeCoord.y;
    } else {
        // Short young blade: narrowest and most upright (least bend), so a
        // tuft mixes a soft low shoot between its taller blades.
        vec2 lateralRoot = side2*width;
        vec3 rootL = grassFoot(rootPoint,up,center-lateralRoot);
        vec3 rootC = grassFoot(rootPoint,up,center);
        vec3 rootR = grassFoot(rootPoint,up,center+lateralRoot);
        vec3 tip = grassBladePoint(rootC,rootPoint,up,tangent,lateral,h,1.0,phase,stiffness,.5,arch*.4);
        p = corner == 0 ? rootL : corner == 1 ? rootR : tip;
        bladeCoord = vec4(corner == 0 ? -1.0 : corner == 1 ? 1.0 : 0.0,
                          corner == 2 ? 1.0 : 0.0, bladeCoord.z, 0.0);
        t = bladeCoord.y;
    }

    if (!isClutter && !fern) {
        // Per-blade brightness only. The root-to-tip biology gradient (dark
        // roots, greener/straw tips) now lives in the fragment shader, where
        // it can follow the blade profile instead of interpolating flatly
        // across each coarse triangle.
        float bladeShade = mix(.82,1.18,rnd);
        tint = style.rgb*bladeShade*mix(.88,1.12,grassFract(phase*.29+.5));
    }
    vBlade = bladeCoord;
    // Grass tint is already sun/shade weighted by the compute pass. Match the
    // scene exposure for frost so sunlit snow does not inherit the much darker
    // blade albedo, while a night/dawn meadow still stays subdued.
    float snow = weatherSnowCover(p,vec3(0,1,0));
    if (p.y > altitudeSnowFloor) {
        // Resolve the blended zone at the stable root, not at the displaced
        // tip (the zone resolved above for blade aspect). The tip still uses
        // its own elevation so a blade crossing the snowline whitens from
        // the top down.
        float snowline = altitudeSnowline(zone.primary,zone.secondary,zone.overlap);
        snow = max(snow,altitudeSnowSurface(p.y,snowline,vec3(0,1,0),1.0));
    }
    float exposure = mix(.12,.88,sunDaylight());
    tint = mix(tint,weatherSnowColor()*exposure,snow*(t > .5 ? 1.0 : .86));
    worldPos = p;
    gl_Position = project(p - view.eye.xyz);
}
