#version 460
#extension GL_GOOGLE_include_directive : require
#include "view.glsl"
#include "grass-field.glsl"
#include "vegetation-roots.glsl"
#include "wind.glsl"
#include "leaf-bone.glsl"
#include "contact-trail.glsl"
layout(location=0) out vec3 fromEye;
layout(location=1) out vec3 surfaceNormal;
layout(location=2) out vec3 albedo;
layout(location=3) flat out float leaves;
layout(location=4) flat out vec4 haze;
layout(location=5) out vec2 leafUV;
layout(location=6) flat out float spray;
// Rest-pose bark coordinates. They are material coordinates attached to the
// undeformed trunk/twig, so following the animated surface never slides the
// photographic bark. Fragments use explicit derivatives of these coordinates.
layout(location=7) out vec3 barkRest;
layout(location=8) out vec3 barkRestNormal;
// Stable per-leaf silhouette selector, used by the independent-leaf shape.
layout(location=9) flat out float leafVariant;
// Rest-pose crown coordinate for the close conifer whorl/needle cutout.
layout(location=10) out vec3 foliageLocal;
// How much of the opaque crown shell survives at this tree's depth. It is zero
// while the articulated branch/leaf tier is fully resolved, then returns as the
// independent leaves fade out so the mid/far crown proxy stays solid.
layout(location=11) flat out float shellFade;
// Mirrors tree-mesh.hpp. Leaf quads follow every shared shell and spray
// vertex; the foreground bark branch tubes are the final chunk of the index
// buffer. Keep these counts in sync with treeMesh::sprayBase/leafBase/
// branchBase.
const int leavesPerBranch = 8;              // treeMesh::leavesPerBranch
const int sprayBase = 144;                  // treeMesh::shellVertices
const int leafBase = sprayBase + 24*4;      // treeMesh::leafBase
const int branchBase = leafBase + 24*leavesPerBranch*4; // treeMesh::branchBase
const int branchVertices = 8;               // root 3 + mid 3 + distal edge 2

// Contact offsets are world metres. Tree geometry is normalized, so divide
// by the tree height and apply only to free leaf/card coordinates: the trunk,
// crown shell and supporting pivots stay planted.
vec3 contactTreePush(vec3 worldPoint, float height, float heightLimit) {
    ContactPush contact = contactVegetationPush(worldPoint.xz,worldPoint.y,heightLimit);
    return vec3(contact.push.x,0.0,contact.push.y)/max(height,0.001);
}

void main() {
    Tuft tree = vegetation.field[TREE_NEAR_BASE + uint(gl_InstanceIndex)];
    haze = tree.haze;
    vec3 root = tree.root.xyz;
    // Negative root.w is the understory marker (the height magnitude is
    // unchanged). Shrub tint.w then packs one of four species bands plus a
    // sub-random; mature trees keep their existing positive root.w layout.
    bool shrub = tree.root.w < 0.0;
    float h = abs(tree.root.w);
    float packedTint = abs(tree.tint.w);
    float random = packedTint;
    bool needle = tree.tint.w < 0.0;
    int shrubKind = 0;
    if (shrub) {
        float packed = packedTint*4.0;
        shrubKind = int(min(3.0,floor(packed)));
        random = fract(packed);
    }
    // Affine local-space shape: broad spreading low shrubs vs slender saplings.
    // Mature trees stay at (1,1), so their geometry and silhouette are exact.
    float shapeX = 1.0, shapeY = 1.0;
    if (shrub) {
        if (shrubKind == 0) { shapeX = 1.65; shapeY = .62; }
        else if (shrubKind == 1) { shapeX = 1.28; shapeY = .82; }
        else if (shrubKind == 2) { shapeX = .62; shapeY = 1.04; }
        else { shapeX = .92; shapeY = .90; }
    }
    float leafSize = shrub ? (shrubKind == 2 ? 1.10 : 1.55) : 1.0;
    float barkNear = shrub ? 66.0 : 92.0, barkFar = shrub ? 80.0 : 116.0;
    // Independent needles replace the photo cards through the resolved band.
    // Conifers therefore keep their individual cutouts farther out than the
    // existing broadleaf tier, and their cards only return beyond it.
    float leafNear = shrub ? 36.0 : (needle ? 60.0 : 44.0);
    float leafFar = shrub ? 64.0 : (needle ? 96.0 : 78.0);
    float depth = distance(root,view.eye.xyz);
    float wind = windAmount();
    float leafLOD = materialTier() > .5 ?
        1.0-smoothstep(leafNear,leafFar,depth) : 0.0;
    // Remove the solid shell exactly over the resolved individual-leaf band.
    // Simple materials have no independent leaf tier, so they keep the shell.
    shellFade = materialTier() > .5 ? smoothstep(leafNear,leafFar,depth) : 1.0;
    // The big photo sprays are the further tier. They remain at distance and
    // fade only near the end of the near-mesh range; close trees suppress a
    // spray only when its entire individual-leaf set is still present.
    float sprayLOD = materialTier() > .5 ?
        1.0-smoothstep(shrub ? 86.0 : (needle ? 92.0 : 116.0),
            shrub ? 104.0 : (needle ? 122.0 : 146.0), depth) : 0.0;
    // One tree-level gust and trunk phase drive the stem, the crown anchor,
    // every branch root and every inherited leaf/twig pose. This is what keeps
    // attachments on the leaning stem instead of letting tiers move apart.
    vec3 treeAxis = vec3(0.0);
    float treeGust = 0.0, treeShiver = 0.0;
    if (wind > 0.0) {
        vec2 dir = windDirection();
        treeAxis = windAxis(dir);
        treeGust = windGust(root.xz,dir,random*6.2831853);
        treeShiver = sin(view.scene.x*3.1+random*6.2831853);
    }
    TreeWindPose treeWind = TreeWindPose(treeAxis,wind,treeGust,treeShiver);
    leafUV = vec2(0);
    spray = 0.0;
    barkRest = vec3(0.0);
    barkRestNormal = vec3(0,1,0);
    leafVariant = 0.0;
    foliageLocal = vec3(0.0);
    if (gl_VertexIndex >= branchBase) {
        int branch = (gl_VertexIndex-branchBase)/branchVertices;
        int k = (gl_VertexIndex-branchBase)%branchVertices;
        leaves = 0.0;
        // Conifer twigs are thinner and less saturated than the broadleaf
        // branches, so the exposed roots do not read as bright red wires.
        albedo = (needle ? vec3(.062,.055,.043) : vec3(.104,.073,.041)) *
            mix(0.12,0.78,sunDaylight());
        // The bark tier follows the leaf material gate and is rejected before
        // any support/frame work. It is a real curved, tapered tube, not a
        // photo card.
        float branchLOD = materialTier() > .5 ? 1.0-smoothstep(barkNear,barkFar,depth) : 0.0;
        if (branchLOD <= 0.0) {
            fromEye = surfaceNormal = vec3(0);
            gl_Position = vec4(0,0,-1,1);
            return;
        }
        LeafBranch branchFrame = leafBranch(branch,random,needle);
        float boneVariety = branchFrame.variety;
        vec3 lateral = branchFrame.lateral;
        LeafSupport support = branchFrame.support;
        // Each conifer tube starts on its own whorl attachment. Its distal end
        // is the same support edge the spray and leaf pivots share; the middle
        // ring samples the resulting bowed bone between them.
        vec3 branchRoot = branchFrame.root;
        float curve = branchFrame.curve;
        float droop = branchFrame.droop;
        float gust = 0.0, flex = 0.0, wiggle = 0.0;
        if (wind > 0.0) {
            vec2 dir = windDirection();
            gust = windGust(root.xz,dir,float(branch)*1.7+random*6.2831853);
            float phase = float(branch)*2.39996+random*11.0+dot(root.xz,vec2(.37,.19));
            float flutter = sin(view.scene.x*(4.6+1.7*boneVariety)+phase);
            flex = wind*gust*(.24+.12*boneVariety)+wind*.05*flutter;
            wiggle = wind*.012*flutter;
        }
        // The rest bone is the bark's material frame. The posed bone shares
        // the exact same root and support pose as the leaves, so neither bark
        // nor leaf attachments slide when the trunk bends.
        LeafBone restBone = LeafBone(branchRoot,support.tip,lateral,curve,droop);
        vec3 posedRoot = trunkPoint(branchRoot,treeWind);
        vec3 posedTip = leafSupportPose(support,1.0,treeWind,flex,wiggle).point;
        LeafBone bone = LeafBone(posedRoot,posedTip,lateral,curve,droop);
        LeafBranchVertex vertex = leafBranchVertex(k);
        float t = vertex.section == 0 ? 0.0 : (vertex.section == 1 ? .48 : 1.0);
        LeafBoneFrame restFrame = leafBoneFrame(restBone,t);
        LeafBoneFrame frame = leafBoneFrame(bone,t);
        // A woody root flare tapers into a slim twig. The root stays close to
        // the stem radius, so the branch reads as wood rather than a toothpick
        // or a tube fatter than the trunk.
        float rootRadius = (needle ? .0068 : .012)*(.84+.30*boneVariety);
        float radius = vertex.section == 0 ? rootRadius :
            (vertex.section == 1 ? rootRadius*(needle ? .46 : .52) :
            rootRadius*(needle ? .13 : .16));
        vec3 offset, normal, restNormal, restOffset;
        if (vertex.section < 2) {
            float a = float(vertex.side)*2.0943951;
            normal = frame.side*cos(a)+frame.bitangent*sin(a);
            restNormal = restFrame.side*cos(a)+restFrame.bitangent*sin(a);
        } else {
            normal = frame.side*(vertex.side == 0 ? 1.0 : -1.0);
            restNormal = restFrame.side*(vertex.side == 0 ? 1.0 : -1.0);
        }
        offset = normal*radius;
        restOffset = restNormal*radius;
        vec3 p = frame.pivot + offset;
        // Keep the bark's material coordinates in rest-pose metres so the
        // photographic grain has the same physical scale on every tree size.
        barkRest = vec3(restFrame.pivot.x+restOffset.x,
            restFrame.pivot.y+restOffset.y,restFrame.pivot.z+restOffset.z) *
            vec3(h*shapeX,h*shapeY,h*shapeX);
        barkRestNormal = normalize(vec3(restNormal.x/shapeX,
            restNormal.y/shapeY,restNormal.z/shapeX));
        surfaceNormal = normalize(normal);
        p = vec3(p.x*shapeX,p.y*shapeY,p.z*shapeX);
        surfaceNormal = normalize(vec3(surfaceNormal.x/shapeX,
            surfaceNormal.y/shapeY,surfaceNormal.z/shapeX));
        fromEye = root + p*h - view.eye.xyz;
        gl_Position = project(fromEye);
        return;
    }
    if (gl_VertexIndex >= leafBase) {
        int leaf = (gl_VertexIndex-leafBase)/4, k = (gl_VertexIndex-leafBase)%4;
        int boneIndex = leaf/leavesPerBranch, slot = leaf%leavesPerBranch;
        leafUV = vec2(k & 1,k >> 1);
        // The independent foreground-leaf branch in tree.frag owns spray >= 5.
        // Existing photo branch sprays stay in the 1..4 range.
        spray = 5.0;
        leaves = needle ? 2.0 : 1.0;
        albedo = tree.tint.rgb;
        // Individual leaves are a much tighter detail tier than the branch
        // sprays. Cull by distance before building any branch or leaf frame,
        // and drop leaves in a stable hash order so rotations never pop a
        // whole crown or scale the supporting shell.
        float stable = leafBoneHash(float(leaf)*1.731 + random*19.0);
        if (leafLOD <= 0.0 || stable >= leafLOD) {
            fromEye = surfaceNormal = vec3(0);
            gl_Position = vec4(0,0,-1,1);
            return;
        }
        float leafPhase = leafBoneHash(float(leaf)*3.173 + random*7.0);
        float slotPhase = leafBoneHash(float(boneIndex)*4.71 + float(slot)*11.37 + random*31.0);
        leafVariant = leafPhase;
        LeafBranch branchFrame = leafBranch(boneIndex,random,needle);
        float boneVariety = branchFrame.variety;
        vec3 lateral = branchFrame.lateral;
        LeafSupport support = branchFrame.support;
        vec3 branchRoot = branchFrame.root;
        float curve = branchFrame.curve;
        float droop = branchFrame.droop;
        float gust = 0.0, flex = 0.0, wiggle = 0.0;
        if (wind > 0.0) {
            vec2 dir = windDirection();
            gust = windGust(root.xz,dir,float(boneIndex)*1.7+random*6.2831853);
            float flutter = sin(view.scene.x*(4.6+1.7*boneVariety)+
                float(boneIndex)*2.39996+random*11.0+dot(root.xz,vec2(.37,.19)));
            flex = wind*gust*(.24+.12*boneVariety)+wind*.05*flutter;
            wiggle = wind*.012*flutter;
        }
        // One curved, tapered twig carries all leaves of this frame. The tube
        // in the bark tier samples this exact same pose, and every leaf pivot
        // sits on the twig, so attachments are inherited rather than guessed.
        vec3 posedRoot = trunkPoint(branchRoot,treeWind);
        vec3 posedTip = leafSupportPose(support,1.0,treeWind,flex,wiggle).point;
        LeafBone bone = LeafBone(posedRoot,posedTip,lateral,curve,droop);
        float along = mix(.18,.98,(float(slot)+.35+.30*slotPhase)/float(leavesPerBranch));
        LeafBoneFrame frame = leafBoneFrame(bone,along);
        float azimuth = float(slot)*2.3999632+slotPhase*6.2831853+
            float(boneIndex)*.77;
        LeafBoneBlade blade = leafBoneBlade(frame,azimuth,
            (slotPhase-.5)*1.05,needle);
        // Botanical size spread: many modest leaves and a few larger ones,
        // rather than identical quads. The petiole starts on the twig and the
        // blade leans out from the same frame, so wind cannot detach it.
        float size = pow(leafBoneHash(float(leaf)*5.197 + random*11.0),1.35);
        float length = (needle ? mix(.011,.024,size) : mix(.012,.038,size))*leafSize;
        // A close needle quad carries a small fanned fascicle in tree.frag,
        // so it needs a little more width than a single pine needle blade.
        float width = length*(needle ? mix(.58,.78,leafPhase) : mix(.36,.56,leafPhase));
        vec3 petioleDir = frame.side*cos(azimuth) + frame.bitangent*sin(azimuth);
        float petiole = (needle ? .003 : .006)*(.45+.75*leafPhase);
        vec3 pivot = frame.pivot + petioleDir*petiole;
        vec3 local = blade.dir*length*leafUV.y +
            blade.side*width*(leafUV.x*2.0-1.0)*(1.0-.30*leafUV.y);
        vec3 normal = blade.normal;
        if (wind > 0.0) {
            // The twig already carries trunk/crown/flex. Only the free blade
            // flaps and twists around its own petiole attachment.
            float tip = leafUV.y*leafUV.y;
            float stiffness = mix(1.0,.55,along)*(.72+.56*leafPhase);
            float flutter = sin(view.scene.x*(3.1+3.4*leafPhase)+leafPhase*6.2831853+
                float(boneIndex)*2.3999632+random*9.0);
            float flap = wind*gust*(.19+.30*along)*stiffness*(.74+.30*flutter)*tip;
            local = windRotate(local,treeAxis,flap);
            normal = windRotate(normal,treeAxis,flap);
            float twist = wind*gust*(.14+.12*leafPhase)*(.20+.80*leafUV.y)*
                sin(view.scene.x*(2.2+2.4*leafPhase)+slotPhase*6.2831853+float(leaf)*2.3999632);
            local = windRotate(local,blade.dir,twist);
            normal = windRotate(normal,blade.dir,twist);
        }
        // Recent boots bend lower leaves from their attachment point instead
        // of shifting the trunk or whole crown. Only the free part moves.
        // Mature trees keep the existing anchor; shrubs query the shaped leaf
        // base so the stamp reacts where the low foliage is actually drawn.
        vec3 posed = pivot+local;
        posed = vec3(posed.x*shapeX,posed.y*shapeY,posed.z*shapeX);
        vec3 contactAnchor = shrub ? posed : pivot;
        vec3 contact = contactTreePush(root+contactAnchor*h,h,2.8);
        posed += contact*(0.30+0.70*leafUV.y);
        fromEye = root+posed*h-view.eye.xyz;
        surfaceNormal = normalize(vec3(normal.x/shapeX,normal.y/shapeY,normal.z/shapeX));
        gl_Position = project(fromEye);
        return;
    }
    if (gl_VertexIndex >= sprayBase) {
        int i = (gl_VertexIndex-sprayBase)/4, k = (gl_VertexIndex-sprayBase)%4;
        leafUV = vec2(k & 1,k >> 1);
        spray = float(1+((i+int(random*11.0))&3));
        leaves = needle ? 2.0 : 1.0;
        albedo = tree.tint.rgb;
        if (sprayLOD <= 0.0) {
            fromEye = surfaceNormal = vec3(0);
            gl_Position = vec4(0,0,-1,1);
            return;
        }
        // Suppress a big multi-leaf card only when every individual leaf of
        // this supporting frame survived the stable LOD cut. The close band
        // guarantees that directly; the fade band checks the same hashes the
        // leaf path uses, so a partially resolved frame keeps its card.
        if (leafLOD >= 1.0) {
            fromEye = surfaceNormal = vec3(0);
            gl_Position = vec4(0,0,-1,1);
            return;
        }
        if (leafLOD > 0.0) {
            float maxStable = 0.0;
            for (int slot = 0; slot < leavesPerBranch; ++slot) {
                int leaf = i*leavesPerBranch + slot;
                maxStable = max(maxStable,
                    leafBoneHash(float(leaf)*1.731 + random*19.0));
            }
            if (leafLOD > maxStable) {
                fromEye = surfaceNormal = vec3(0);
                gl_Position = vec4(0,0,-1,1);
                return;
            }
        }
        LeafBranch branchFrame = leafBranch(i,random,needle);
        float variety = branchFrame.variety;
        vec3 tangent = branchFrame.lateral, grow = branchFrame.grow;
        vec3 center = branchFrame.center;
        LeafSupport support = branchFrame.support;
        float halfWidth = support.halfWidth;
        vec2 q = leafUV*2.0-1.0;
        surfaceNormal = normalize(cross(tangent,grow));
        float gust = 0.0, flex = 0.0, wiggle = 0.0;
        if (wind > 0.0) {
            // Anchor the lower card edge on the limb and let only the free
            // edge rotate/flex, so the spray cannot slide as a rigid sheet.
            // Trunk and crown bend are shared with the twig and leaves.
            vec2 dir = windDirection();
            gust = windGust(root.xz,dir,float(i)*1.7+random*6.2831853);
            float flutter = sin(view.scene.x*(4.6+1.7*variety)+
                float(i)*2.39996+random*11.0+dot(root.xz,vec2(.37,.19)));
            flex = wind*gust*(.24+.12*variety)+wind*.05*flutter;
            wiggle = wind*.012*flutter;
        }
        float t = q.y*.5+.5;
        LeafSupportPose pose = leafSupportPose(support,t,treeWind,flex,wiggle);
        vec3 branch = pose.point +
            windRotate(tangent*q.x*halfWidth,treeAxis,pose.angle) + pose.drift;
        surfaceNormal = normalize(windRotate(surfaceNormal,treeAxis,pose.angle));
        // Bend the free upper edge of a low spray away from recent boots;
        // the pinned lower edge remains on the supporting limb. Shrubs query
        // the shaped card point; mature trees keep the existing center anchor.
        branch = vec3(branch.x*shapeX,branch.y*shapeY,branch.z*shapeX);
        vec3 contactAnchor = shrub ? branch : center;
        vec3 contact = contactTreePush(root+contactAnchor*h,h,2.8);
        float contactT = q.y*.5+.5;
        branch += contact*contactT*contactT;
        surfaceNormal = normalize(vec3(surfaceNormal.x/shapeX,
            surfaceNormal.y/shapeY,surfaceNormal.z/shapeX));
        fromEye = root+branch*h-view.eye.xyz;
        gl_Position = project(fromEye);
        return;
    }
    bool crown = gl_VertexIndex < 96;
    int piece = crown ? gl_VertexIndex / 32 : 3 + (gl_VertexIndex-96)/16;
    int v = crown ? gl_VertexIndex % 32 : (gl_VertexIndex-96)%16;
    // Indexed quads reuse the same point around each eight-sided ring.
    int ring = v / 8, side = v % 8;
    float azimuth = float(side) * 0.78539816 + random * 6.2831853 + float(ring)*0.15;
    vec2 radial = vec2(cos(azimuth),sin(azimuth));
    vec3 p;
    if (!crown) {
        float t = float(ring);
        float angle = (float(piece)-4.0)*2.39996 + random*6.28;
        vec2 lean = vec2(cos(angle),sin(angle));
        float thick = (piece == 3 ? 0.020 : 0.012) * (1.0-0.68*t);
        // Mature roots are placed 0.48 m below the sampled surface. Start the
        // trunk at that surface so the widened base ring is a visible root
        // collar rather than a buried flare. Shrubs already sit on the ground.
        float baseY = shrub ? 0.0 : 0.48/max(h,0.001);
        float y = piece == 3 ? mix(baseY,0.72,t) :
            mix(needle ? 0.21 : 0.34,needle ? 0.45 : 0.67,t);
        vec2 xy = radial*thick + lean*t*(piece == 3 ? 0.028 : 0.188);
        vec3 stemNormal = vec3(radial.x,0,radial.y);
        // Widen only the planted trunk ring into a small root collar. This is
        // a displacement of the existing ring, not a new mesh contract.
        if (piece == 3 && t == 0.0) {
            xy = radial*thick*1.62;
            stemNormal = normalize(vec3(radial.x,-.42,radial.y));
        }
        p = vec3(xy.x,y,xy.y);
        surfaceNormal = stemNormal;
        // Rest-pose metres, sampled before the trunk/stem bend. The animated
        // surface moves through these fixed material coordinates.
        barkRest = vec3(p.x*shapeX,p.y*shapeY,p.z*shapeX)*h;
        barkRestNormal = normalize(vec3(surfaceNormal.x/shapeX,
            surfaceNormal.y/shapeY,surfaceNormal.z/shapeX));
        albedo = vec3(0.104,0.073,0.041)*mix(0.12,0.78,sunDaylight());
        leaves = 0.0;
        if (wind > 0.0) {
            float crownBase = needle ? .22 : .41;
            float crown = needle ? .58 : .50;
            float crownAngle = crownBendAngle(y,crownBase,crown,wind,treeGust,treeShiver);
            p = crownPoint(p,crownBase,crownAngle,treeWind);
            surfaceNormal = normalize(windRotate(surfaceNormal,treeAxis,
                trunkBendAngle(y,treeWind)+crownAngle));
        }
    } else {
        const vec4 oakRadius = vec4(0.15,0.86,1.0,0.06);
        vec2 turn = vec2(cos(float(piece)*2.39996 + random*6.28),sin(float(piece)*2.39996 + random*6.28));
        float y;
        vec3 normal;
        if (needle) {
            float tier = float(piece);
            // Each whorl is rotated like its branch band, so the eight shell
            // spokes line up with the eight twigs instead of stacking.
            float spin = tier*.81;
            radial = vec2(radial.x*cos(spin)-radial.y*sin(spin),
                radial.x*sin(spin)+radial.y*cos(spin));
            float sidePhase = float(side)*2.3999632 + tier*3.7 + random*6.2831853;
            float broken = smoothstep(.56,.96,.5+.5*sin(sidePhase));
            // Broad drooping branch shoulder, deep per-side notches at the
            // outer rings, then a central leader. The extents stay close to
            // the old shell so distant bakes keep their crown bounds.
            float radialLevel = ring==0 ? .28 : ring==1 ? .86 : ring==2 ? .98 : .08;
            float notch = ring>=2 ? mix(1.0,.58,broken) : mix(1.0,.90,broken);
            float span = (.228-.052*tier)*(.94+.12*random);
            float wobble = .93+.10*sin(float(side)*2.35619+tier*4.4+random*4.2);
            float radius = span*radialLevel*notch*wobble;
            y = .205+.218*tier +
                (ring==0 ? .105 : ring==1 ? .020 : ring==2 ? -.020 : .315);
            y -= (ring==2 ? .030 : ring==1 ? .012 : 0.0)*
                (.5+.5*sin(sidePhase*1.3+tier*1.1));
            y += radius*.06*sin(sidePhase*1.7);
            vec2 xz = radial*radius + turn*.015;
            normal = normalize(vec3(radial.x,
                ring==0 ? .34 : ring==1 ? .60 : ring==2 ? .16 : .92, radial.y));
            p = vec3(xz.x,y,xz.y);
        } else {
            // Existing broadleaf crown geometry is intentionally unchanged.
            float span = (0.17 + 0.034*random) * (0.91 + 0.18*random);
            y = 0.41 + 0.10*float(piece);
            float radius = span * oakRadius[ring];
            float wobble = .87 + .13*sin(float(side)*2.35619 + float(piece)*3.94 + random*4.2);
            vec2 xz = radial*radius*wobble + turn * (piece==2 ? 0.046 : 0.134);
            y += float(ring) * .126;
            y += radius*.20*sin(float(side)*2.35619+float(piece)*4.4+random*6.28);
            normal = normalize(vec3(radial.x, float(ring)-1.28, radial.y));
            p = vec3(xz.x,y,xz.y);
        }
        surfaceNormal = normal;
        foliageLocal = p;
        if (wind > 0.0) {
            // Bend the supporting crown from its base rings upward instead of
            // sliding the whole crown. Rotation preserves reach (no growth).
            // The same trunk bend moves the base, so the crown stays anchored.
            float base = needle ? .22 : .41;
            float crownAngle = crownBendAngle(y,base,needle ? .58 : .50,wind,
                treeGust,treeShiver);
            p = crownPoint(p,base,crownAngle,treeWind);
            surfaceNormal = normalize(windRotate(surfaceNormal,treeAxis,
                trunkBendAngle(y,treeWind)+crownAngle));
        }
        albedo = tree.tint.rgb * (0.86 + 0.11*float(piece));
        leaves = needle ? 2.0 : 1.0;
    }
    p = vec3(p.x*shapeX,p.y*shapeY,p.z*shapeX);
    surfaceNormal = normalize(vec3(surfaceNormal.x/shapeX,
        surfaceNormal.y/shapeY,surfaceNormal.z/shapeX));
    fromEye = root + p*h - view.eye.xyz;
    gl_Position = project(fromEye);
}
