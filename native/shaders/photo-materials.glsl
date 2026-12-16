// Mipmapped CC0 diffuse scans. UVs are in meters before scaling; explicit
// gradients allow textured branches without undefined implicit derivatives.
layout(set=1,binding=0) uniform sampler2DArray materialPhotos;
const vec3 floorMean = vec3(.381,.235,.112);
const vec3 grassMean = vec3(.287,.235,.138);
const vec3 stoneMean = vec3(.397,.337,.270);
const vec3 barkMean = vec3(.125,.102,.060);
vec3 photoTerrain(float layer, vec2 p, vec2 dx, vec2 dy, float period, vec3 mean) {
    float width = max(length(dx),length(dy));
    float fade = 1.0-smoothstep(.33*period,.78*period,width);
    if (fade <= 0.0) return vec3(1);
    vec3 scan = textureGrad(materialPhotos,vec3(p/period,layer),dx/period,dy/period).rgb;
    return mix(vec3(1),clamp(scan/mean,vec3(.39),vec3(2.15)),fade);
}
float photoRelief(vec3 scan) { return dot(scan,vec3(.35,.52,.13))-1.0; }
// Metric triplanar scan for steep rock. Every projection uses world-space
// meters and its own explicit gradients, so the vertical face is not smeared
// along an oblique wall UV and the mip level still follows the real footprint.
// The caller supplies stable world-normal weights; near-parallel axes are
// skipped, which leaves flat soil and flat rock as a single projection.
// Each surviving axis contributes its excess over the cutoff rather than its
// raw weight. That excess reaches zero at the cutoff, so renormalization makes
// the blend continuous there instead of dropping a whole sample abruptly.
const float triplanarAxisCutoff = 0.01;
vec3 photoTerrainTriplanar(float layer, vec3 p, vec3 dx, vec3 dy, float period,
                           vec3 mean, vec3 weights) {
    vec3 sum = vec3(0);
    float weight = 0.0;
    if (weights.x > triplanarAxisCutoff) {
        float axis = weights.x - triplanarAxisCutoff;
        sum += axis * photoTerrain(layer,p.zy,dx.zy,dy.zy,period,mean);
        weight += axis;
    }
    if (weights.y > triplanarAxisCutoff) {
        float axis = weights.y - triplanarAxisCutoff;
        sum += axis * photoTerrain(layer,p.xz,dx.xz,dy.xz,period,mean);
        weight += axis;
    }
    if (weights.z > triplanarAxisCutoff) {
        float axis = weights.z - triplanarAxisCutoff;
        sum += axis * photoTerrain(layer,p.xy,dx.xy,dy.xy,period,mean);
        weight += axis;
    }
    return weight > 0.0 ? sum/weight : vec3(1);
}
