// Shared hard-rock habitat for the terrain material and grass placement.
// This include deliberately has no sampler or material dependency: the grass
// compute pass and the lit terrain material can evaluate the same stable,
// seeded 3D field. view.glsl must already be included by the caller.
//
// The old outcrop mask was two-dimensional (world XZ), so a vertical cliff
// stretched one patch through its full height. This value noise is sampled in
// world XYZ; vertical faces therefore get their own folds, ledges and bare
// pockets instead of smeared bands. Low frequencies seed outcrops, while the
// fine layer is band-limited by the caller's pixel/mesh footprint.
#ifndef ROCK_ELIGIBILITY_GLSL
#define ROCK_ELIGIBILITY_GLSL

uint rockHash(ivec3 p, uint seed) {
    uvec3 q = uvec3(p);
    uint h = q.x * 0x8da6b343u ^ q.y * 0xd8163841u ^ q.z * 0xcb1ab31fu ^ seed * 0x27d4eb2du;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    return h ^ (h >> 16u);
}
float rockValue(ivec3 p, uint seed) {
    return float(rockHash(p,seed) >> 8u) / 16777216.0;
}
float rockNoise3(vec3 p, uint seed) {
    vec3 i = floor(p);
    vec3 f = fract(p);
    vec3 w = f*f*(3.0-2.0*f);
    ivec3 q = ivec3(i);
    float x00 = mix(rockValue(q,seed),rockValue(q+ivec3(1,0,0),seed),w.x);
    float x10 = mix(rockValue(q+ivec3(0,1,0),seed),rockValue(q+ivec3(1,1,0),seed),w.x);
    float x01 = mix(rockValue(q+ivec3(0,0,1),seed),rockValue(q+ivec3(1,0,1),seed),w.x);
    float x11 = mix(rockValue(q+ivec3(0,1,1),seed),rockValue(q+ivec3(1,1,1),seed),w.x);
    return mix(mix(x00,x10,w.y),mix(x01,x11,w.y),w.z);
}
// A world-anchored layer. Its value is centred on .5 so filtering an unresolved
// octave leaves the mean rather than a dark or bright shift in the material.
float rockLayer3(vec3 p, float frequency, vec3 offset, uint seed, float footprint) {
    float visible = 1.0-smoothstep(.22,.78,footprint*frequency);
    if (visible <= 0.0) return .5;
    return mix(.5,rockNoise3(p*frequency+offset,seed),visible);
}
// Coarse, seeded outcropping. There is no camera term: a fixed point keeps the
// same rock eligibility as the eye or terrain LOD changes.
float rockOutcrop(vec3 p, float footprint) {
    uint seed = uint(view.world.x);
    vec3 q = p + vec3(17.13,-9.41,28.7)*view.world.x;
    float broad = rockLayer3(q,.031,vec3(3.7,-11.3,8.1),seed+1703u,footprint);
    float mid = rockLayer3(q,.115,vec3(-8.4,5.2,13.7),seed+2711u,footprint);
    float fine = rockLayer3(q,.510,vec3(19.1,2.6,-6.4),seed+3907u,footprint);
    return clamp(.56*broad + .30*mid + .14*fine,0.0,1.0);
}
// Fine mineral grain for exposed rock. Unlike the 2D material grain() this
// keeps relative size on horizontal, vertical and overhanging faces.
float rockGrain3(vec3 p, float footprint) {
    uint seed = uint(view.world.x);
    vec3 q = p + vec3(-4.9,13.1,7.3)*view.world.x;
    float mid = rockLayer3(q,.21,vec3(11.3,-4.7,2.1),seed+4801u,footprint);
    float fine = rockLayer3(q,1.15,vec3(-2.8,8.6,17.9),seed+5209u,footprint);
    return clamp(.66*mid + .34*fine,0.0,1.0);
}
// The existing exposed-rock ramp, now driven by the seeded 3D outcrop field.
// Steep faces are rock regardless; ledges can also break through on moderate
// slopes. Both callers use this exact curve, so grass cannot stand on pixels
// the material already treats as mostly stone.
float rockCover(vec3 p, vec3 n, float footprint) {
    float steep = clamp(1.0-n.y,0.0,1.0);
    float outcrop = rockOutcrop(p,footprint);
    return smoothstep(.10,.34, steep + .22*(outcrop-.5));
}
#endif
