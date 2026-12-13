import type { Vector2 } from 'three';

// Fine surface detail repeats in a mirrored domain. Fold only the visual
// detail coordinates, never terrain, biomes, physics or contact positions.
// Keep the camera phase small on the CPU before combining it with GPU offsets.
const PERIOD = 16_384;

export function setSurfaceDetailPhase(phase: Vector2, x: number, z: number): void {
  const wrap = (v: number) => v - PERIOD * Math.round(v / PERIOD);
  phase.set(wrap(x), wrap(z));
}

export const SURFACE_DETAIL_GLSL = /* glsl */ `
  uniform vec2 uDetailPhase;

  vec2 surfaceDetailPhase(vec2 p){
    const float period = ${PERIOD}.0;
    return p - period * floor(p / period + 0.5);
  }

  vec2 surfaceDetailXZAtPhase(vec2 relativeXZ, vec2 phase){
    vec2 p = surfaceDetailPhase(phase + relativeXZ);
    return sign(p) * min(abs(p), ${PERIOD * 0.5}.0 - abs(p));
  }

  vec2 surfaceDetailXZ(vec2 relativeXZ){ return surfaceDetailXZAtPhase(relativeXZ, uDetailPhase); }

  // Integer mixing avoids the increasing phase quantization of sin(dot(p,...)).
  float detailHash(vec2 p){
    uvec2 key = uvec2(ivec2(floor(p * 16.0)));
    uint h = (key.x * 0x9e3779b1u) ^ (key.y * 0x85ebca77u);
    h ^= h >> 16u;
    h *= 0x7feb352du;
    h ^= h >> 15u;
    h *= 0x846ca68bu;
    h ^= h >> 16u;
    return float(h >> 8u) * (1.0 / 16777216.0);
  }

  vec3 detailNoiseField(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 w = f*f*(3.0 - 2.0*f);
    float a = detailHash(i), b = detailHash(i + vec2(1,0));
    float c = detailHash(i + vec2(0,1)), d = detailHash(i + vec2(1,1));
    return vec3(mix(mix(a,b,w.x), mix(c,d,w.x), w.y),
      6.0*f*(1.0 - f)*vec2(mix(b-a,d-c,w.y), mix(c-a,d-b,w.x)));
  }
`;
