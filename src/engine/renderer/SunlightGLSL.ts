import { Matrix4 } from 'three';

export function sunlightUniforms() {
  return {
    uShadowsReady: { value: false },
    uShadowFarEnabled: { value: false }, uShadowFiltered: { value: true }, uShadowStrength: { value: 1 },
    uSunNearDepth: { value: null }, uSunFarDepth: { value: null },
    uSunNearMatrix: { value: new Matrix4() }, uSunFarMatrix: { value: new Matrix4() },
  };
}

export const SUN_SHADOW_GLSL = /* glsl */ `
  uniform bool uShadowsReady, uShadowFarEnabled, uShadowFiltered;
  uniform float uShadowStrength;
  uniform sampler2D uSunNearDepth, uSunFarDepth;
  uniform mat4 uSunNearMatrix, uSunFarMatrix;

  float sunDepth(sampler2D map, vec3 uvz, float bias, float radius, float softness, bool filtered){
    if (any(lessThanEqual(uvz, vec3(0.0))) || any(greaterThanEqual(uvz, vec3(1.0)))) return 1.0;
    float visibility = 0.0;
    if (filtered) {
      vec2 texel = 1.0 / vec2(textureSize(map, 0));
      for (int y = 0; y < 2; y++) for (int x = 0; x < 2; x++){
        float blocker = texture(map, uvz.xy + (vec2(x, y) - 0.5) * texel * radius).r;
        visibility += 0.25 * smoothstep(-softness, softness, blocker - uvz.z + bias);
      }
    } else {
      visibility = smoothstep(-softness, softness, texture(map, uvz.xy).r - uvz.z + bias);
    }
    return mix(visibility, 1.0, smoothstep(0.45, 0.49, max(abs(uvz.x - 0.5), abs(uvz.y - 0.5))));
  }

  float sunOcclusionVisibility(vec3 world, bool filtered){
    if (!uShadowsReady) return 1.0;
    vec3 nearUv = (uSunNearMatrix * vec4(world, 1.0)).xyz * 0.5 + 0.5;
    float visibility = sunDepth(uSunNearDepth, nearUv, 0.0008, 1.4, 0.00015, filtered);
    if (!uShadowFarEnabled || visibility <= 0.0) return visibility;
    vec3 farUv = (uSunFarMatrix * vec4(world, 1.0)).xyz * 0.5 + 0.5;
    return min(visibility, sunDepth(uSunFarDepth, farUv, 0.0010, 3.6, 0.00032, filtered));
  }

  float sunVisibility(vec3 world){
    if (uShadowStrength <= 0.0) return 1.0;
    return mix(1.0, sunOcclusionVisibility(world, uShadowFiltered), uShadowStrength);
  }
`;
