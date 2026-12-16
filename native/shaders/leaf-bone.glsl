// Foreground leaf bones for the indexed near tree. Included by tree.vert
// after wind.glsl. All geometry is in the same normalized tree space as the
// crown, stems and branch sprays: callers multiply the result by tree height.
//
// A branch is a short, curved and tapered twig. The bark tube, the individual
// leaves and the photo spray all sample the same support deformation, so a
// close leaf cannot detach from its twig when the stem bends. Only hashes of
// the stable leaf/branch IDs are used here, so the neutral pose does not
// depend on simulation time.

float leafBoneHash(float x) {
    return fract(sin(x * 12.9898 + 4.1414) * 43758.5453);
}

struct LeafBone {
    vec3 base;     // branch attachment on the stem
    vec3 tip;      // distal twig point
    vec3 lateral;  // horizontal tangent, used for the lateral bow
    float curve;   // sideways bow at mid-span, in normalized tree units
    float droop;   // downward sag at mid-span, in normalized tree units
};

// The photo spray is the leaf's middle-tier supporting branch. Its pinned
// lower edge is the attachment and its free upper edge is the branch tip.
// Leaves are placed along the real twig and inherit this same deformation.
struct LeafSupport {
    vec3 base;      // pinned lower edge in normalized tree space
    vec3 tip;       // free upper edge in normalized tree space
    vec3 grow;      // unit base-to-tip (long) axis
    vec3 tangent;   // horizontal width axis
    float halfWidth;
    float halfLength;
    float crownBase;
    float span;     // vertical distance the crown bends over
};

LeafSupport leafSupport(vec3 center, vec3 grow, vec3 tangent, float halfWidth,
                        float halfLength, float crownBase, bool needle) {
    return LeafSupport(center - grow*halfLength, center + grow*halfLength,
        grow, tangent, halfWidth, halfLength, crownBase, needle ? .58 : .50);
}

// Shared rest-pose branch frame for the bark tube, the photo spray and the
// independent leaves. Conifers grow three staggered whorls: each twig leaves
// the stem at its own height instead of every branch starting at one crown
// base. The support base is the branch root itself, so the tube, card and
// leaf pivots all inherit the same attachment.
struct LeafBranch {
    vec3 root;       // attachment on the stem, in normalized tree space
    vec3 radial;     // horizontal outward direction
    vec3 lateral;    // horizontal tangent around the stem
    vec3 center;     // spray/leaf-frame center
    vec3 grow;       // base-to-tip direction
    float crownBase; // wind bend anchor, not the individual attachment
    float curve;     // sideways branch bow
    float droop;     // downward branch sag
    float variety;   // stable per-branch shape selector
    float phase;     // stable per-branch phase selector
    LeafSupport support;
};

LeafBranch leafBranch(int index, float random, bool needle) {
    float variety = fract(float(index)*.618034 + random*2.31);
    float phase = leafBoneHash(float(index)*1.618 + random*23.0);
    int band = index/8;
    float angle = float(index%8)*.78539816 + float(band)*.81 + random*6.2831853;
    vec3 radial = vec3(cos(angle),0,sin(angle));
    vec3 lateral = vec3(-radial.z,0,radial.x);
    if (needle) {
        // Three whorls at distinct heights. The outward sweep is mostly
        // horizontal, so a whorl reads as a layered branch fan rather than a
        // steep cone. The tip stays near the old foliage height, while the
        // visible bark root now starts lower and on its own tier.
        float attach = .235 + .205*float(band) + .035*(variety-.5);
        vec3 grow = normalize(radial*.92 + vec3(0,.46+.05*(variety-.5),0));
        // Upper whorls are shorter, so their twigs stay inside the tapering
        // shell instead of poking out as a crown-wide ring of bare sticks.
        float halfLength = (.118+.020*variety)*(1.0-.15*float(band));
        vec3 root = radial*.010 + vec3(0,attach,0);
        vec3 center = root + grow*halfLength;
        LeafSupport support = leafSupport(center,grow,lateral,
            .078+.018*variety,halfLength,.20,true);
        return LeafBranch(root,radial,lateral,center,grow,.20,
            .013*(phase-.5),.004*(.55+.75*variety),variety,phase,support);
    }
    // Existing broadleaf layout is intentionally unchanged.
    float reach = .19+.038*variety-.027*float(band);
    float height = .58+.11*float(band);
    vec3 center = radial*reach + vec3(0,height+.065*(variety-.5),0);
    vec3 grow = normalize(radial*.49 + vec3(0,1,0));
    LeafSupport support = leafSupport(center,grow,lateral,
        .093+.037*variety,.132+.041*variety,.41,false);
    vec3 root = radial*.010 + vec3(0,.41,0);
    return LeafBranch(root,radial,lateral,center,grow,.41,
        .044*(phase-.5),.014*(.55+.75*variety),variety,phase,support);
}

// Shared by the crown shell, the branch spray and every leaf on the branch.
float crownBendAngle(float y, float crownBase, float span, float wind,
                     float gust, float shiver) {
    float t = clamp((y-crownBase)/span,0.0,1.0);
    return wind*gust*(.078+.018*shiver)*t*t;
}

// One tree-level wind state. The same gust front and trunk phase drive the
// stem, the crown anchor and every branch root, which keeps attachments on
// the leaning trunk instead of moving each tier independently.
struct TreeWindPose {
    vec3 axis;
    float strength;
    float gust;
    float shiver;
};

// The trunk bends progressively from its planted base. This is a rotation,
// not a lateral translation, so the root stays on the ground and the crown
// loses no vertical reach at full lean.
float trunkBendAngle(float y, TreeWindPose wind) {
    const float trunkTop = .72;
    float t = clamp(y/trunkTop,0.0,1.0);
    return wind.strength*wind.gust*(.052+.014*wind.shiver)*t*t;
}

vec3 trunkPoint(vec3 p, TreeWindPose wind) {
    return windRotate(p,wind.axis,trunkBendAngle(p.y,wind));
}

// The crown adds a second bend above the crown base. The anchor is the
// already-trunk-bent stem point, so the crown base and branch roots never
// separate when the trunk leans.
vec3 crownPoint(vec3 p, float crownBase, float crownAngle, TreeWindPose wind) {
    vec3 anchor = trunkPoint(vec3(0.0,crownBase,0.0),wind);
    return anchor + windRotate(trunkPoint(p,wind)-anchor,wind.axis,crownAngle);
}

struct LeafSupportPose {
    vec3 point;   // deformed card centerline at t
    vec3 drift;   // lateral spray flutter offset at t
    float angle;  // total trunk + crown + branch rotation about the wind axis
};

// Deforms a point at normalized card coordinate t exactly as the spray card
// does. Trunk bend is applied first, then crown flex around the bent crown
// base, then free card flex around the pinned lower edge. Making the leaf
// twig use this same pose keeps both ends attached under strong wind.
LeafSupportPose leafSupportPose(LeafSupport support, float t, TreeWindPose wind,
                                float flexAtTip, float wiggleAtTip) {
    vec3 neutral = mix(support.base,support.tip,t);
    float crown = crownBendAngle(neutral.y,support.crownBase,support.span,
        wind.strength,wind.gust,wind.shiver);
    vec3 anchor = trunkPoint(vec3(0.0,support.crownBase,0.0),wind);
    vec3 bent = anchor + windRotate(trunkPoint(neutral,wind)-anchor,wind.axis,crown);
    vec3 pivot = anchor + windRotate(trunkPoint(support.base,wind)-anchor,wind.axis,crown);
    float flex = flexAtTip*t*t;
    vec3 point = pivot + windRotate(bent-pivot,wind.axis,flex);
    return LeafSupportPose(point,support.tangent*(wiggleAtTip*t*t),
        trunkBendAngle(neutral.y,wind)+crown+flex);
}

vec3 leafBonePoint(LeafBone bone, float t) {
    float arc = sin(3.14159265 * t);
    return mix(bone.base, bone.tip, t) + bone.lateral * (bone.curve * arc) -
        vec3(0.0, bone.droop * arc, 0.0);
}

struct LeafBoneFrame {
    vec3 pivot;
    vec3 axis;   // branch direction at the pivot
    vec3 side;   // one perpendicular around the branch
    vec3 bitangent; // the other perpendicular around the branch
};

LeafBoneFrame leafBoneFrame(LeafBone bone, float t) {
    const float pi = 3.14159265;
    float slope = cos(pi * t);
    vec3 pivot = leafBonePoint(bone, t);
    // Analytic tangent of the bowed branch, so the leaf locally follows the
    // curved stem rather than a straight base-to-tip chord.
    vec3 tangent = (bone.tip - bone.base) + bone.lateral * (bone.curve * pi * slope) -
        vec3(0.0, bone.droop * pi * slope, 0.0);
    vec3 axis = normalize(tangent);
    vec3 side = bone.lateral - axis * dot(axis, bone.lateral);
    side = normalize(side - axis * dot(axis, side));
    vec3 bitangent = normalize(cross(axis, side));
    return LeafBoneFrame(pivot, axis, side, bitangent);
}

struct LeafBoneBlade {
    vec3 pivot;
    vec3 dir;     // base-to-tip direction of the leaf
    vec3 side;    // leaf width direction
    vec3 normal;  // outward plane normal for shading
};

LeafBoneBlade leafBoneBlade(LeafBoneFrame frame, float azimuth, float twist, bool needle) {
    // Spread leaves around the branch instead of laying them in one sheet.
    vec3 radial = frame.side * cos(azimuth) + frame.bitangent * sin(azimuth);
    vec3 dir = normalize(radial + frame.axis * (needle ? 0.56 : 0.34) +
        vec3(0.0, needle ? 0.03 : 0.10, 0.0));
    vec3 hint = abs(dot(dir, frame.axis)) > 0.86 ? frame.side : frame.axis;
    vec3 side = normalize(cross(dir, hint));
    vec3 normal = normalize(cross(side, dir));
    // Keep the front face pointing out of the branch for the leaf lighting
    // branch. The raster state is double sided, so this does not change the
    // cutout silhouette.
    if (dot(normal, radial) < 0.0) normal = -normal;
    side = windRotate(side, dir, twist);
    normal = windRotate(normal, dir, twist);
    return LeafBoneBlade(frame.pivot, dir, side, normal);
}

// The foreground bark tier adds one low-poly tube under each spray support.
// Eight vertices form a root triangle, a mid-span triangle and a two-vertex
// distal edge. The shared bone above makes the root stay on the moving trunk
// while the distal edge follows the same support pose as the spray/leaf
// pivots, so the tube bends along its length instead of sliding as a card.
struct LeafBranchVertex {
    int section;  // 0 = stem root, 1 = mid bend, 2 = distal edge
    int side;     // triangle side 0..2, or distal edge endpoint 0..1
};

LeafBranchVertex leafBranchVertex(int k) {
    int section = k < 3 ? 0 : (k < 6 ? 1 : 2);
    int side = section == 0 ? k : (section == 1 ? k-3 : k-6);
    return LeafBranchVertex(section,side);
}
