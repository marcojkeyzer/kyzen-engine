import { Vector4 } from 'three';
import type { Settings } from '../../settings/Settings';

export function sandReliefProfile(settings: Settings, into: Vector4): void {
  into.set(settings.get('waterBeachRelief'), settings.get('waterBeachGrain'),
    settings.get('waterRiverRelief'), settings.get('waterRiverGrain'));
}

export const SAND_RELIEF_GLSL = /* glsl */ `
  uniform vec4 uSandRelief; // beach height/frequency, river height/frequency

  // Two unused combinations in the existing four-channel capture texture.
  // No added attachment and no aliasing with a terrain or tree material.
  vec4 sandMask(float beach){ return beach > 0.5 ? vec4(0,1,1,0) : vec4(0,1,0,1); }
  int sandKind(vec4 mask){
    return mask.y > 0.99 && mask.x < 0.01 ? (mask.z > 0.99 ? 1 : mask.w > 0.99 ? 2 : 0) : 0;
  }
  vec2 sandProfile(int kind){ return kind == 1 ? uSandRelief.xy : uSandRelief.zw; }

  // Height and its analytic world-XZ gradient. The beach forms gently
  // curved ripples; river sediment adds irregular packed grit and silt.
  vec3 sandField(vec2 p, int kind, float scale, float footprint){
    vec2 dir = kind == 1 ? vec2(0.74, 0.67) : vec2(0.37, 0.93);
    vec2 warpDir = vec2(-dir.y, dir.x);
    float warp = dot(p, warpDir) * 0.95 * scale;
    float freq = (kind == 1 ? 10.0 : 6.0) * scale;
    float phase = dot(p, dir) * freq + 1.65 * sin(warp);
    float resolved = 1.0 - smoothstep(0.65, 2.65, footprint * freq);
    float ripples = kind == 1 ? 0.33 : 0.19;
    vec3 field = vec3(0.43, 0.0, 0.0);
    if (resolved > 0.0) {
      vec2 grad = dir * freq + warpDir * (1.65 * cos(warp) * 0.95 * scale);
      field += ripples * resolved * vec3(sin(phase), cos(phase) * grad);
    }
    float gritFreq = (kind == 1 ? 6.1 : 9.0) * scale;
    float gritFade = 1.0 - smoothstep(0.26, 1.05, footprint * gritFreq);
    if (gritFade > 0.0) {
      vec3 grit = detailNoiseField(p * gritFreq + vec2(8.2, 3.7));
      field += 0.29 * gritFade * vec3(grit.x - 0.5, grit.yz * gritFreq);
    }
    return field;
  }

  void shadeSand(int kind, vec2 p, float footprint, float blend, inout vec3 color, inout vec3 normal){
    vec2 profile = sandProfile(kind);
    if (profile.x <= 0.0) return;
    vec3 field = sandField(p, kind, profile.y, footprint);
    color *= 1.0 + 1.55 * min(profile.x, 0.18) * (field.x - 0.43);
    vec2 bump = field.yz * (min(profile.x, 0.16) * mix(0.49, 1.0, blend));
    normal = normalize(normal - vec3(bump.x, 0.0, bump.y));
  }
`;
