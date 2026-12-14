import { Matrix4, Vector2 } from 'three';

export function sunlightUniforms() {
  return {
    uShadowsReady: { value: false },
    uShadowFarEnabled: { value: false }, uShadowFiltered: { value: true }, uShadowStrength: { value: 1 },
    uSunNearDepth: { value: null }, uSunFarDepth: { value: null },
    uSunNearMatrix: { value: new Matrix4() }, uSunFarMatrix: { value: new Matrix4() },
    uSunNearCenter: { value: new Vector2() }, uSunNearReach: { value: 235 },
  };
}

export const SUN_SHADOW_GLSL = /* glsl */ `
  uniform bool uShadowsReady, uShadowFarEnabled, uShadowFiltered;
  uniform float uShadowStrength;
  uniform sampler2D uSunNearDepth, uSunFarDepth;
  uniform mat4 uSunNearMatrix, uSunFarMatrix;
  uniform vec2 uSunNearCenter;
  uniform float uSunNearReach;

  float sunLocalWeight(vec3 world){
    // Use a broad, circular fade on the terrain, not the square edge of the
    // light camera. The UV fade protects the tilted map's coverage at cliffs.
    float distanceToCenter = length(world.xz - uSunNearCenter) / uSunNearReach;
    vec3 uv = (uSunNearMatrix * vec4(world, 1.0)).xyz * 0.5 + 0.5;
    float lightRadius = length(uv.xy - 0.5);
    return (1.0 - smoothstep(0.50, 0.97, distanceToCenter)) * (1.0 - smoothstep(0.37, 0.49, lightRadius))
      * step(0.0, uv.z) * step(uv.z, 1.0);
  }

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
    return visibility;
  }

  float sunOcclusion(vec3 world, bool filtered, float distantTreeVisibility){
    if (!uShadowsReady) return 1.0;
    float nearWeight = sunLocalWeight(world);
    float visibility = distantTreeVisibility;
    if (nearWeight > 0.0) {
      vec3 nearUv = (uSunNearMatrix * vec4(world, 1.0)).xyz * 0.5 + 0.5;
      visibility = mix(visibility, sunDepth(uSunNearDepth, nearUv, 0.0008, 1.4, 0.00015, filtered), nearWeight);
    }
    if (!uShadowFarEnabled || visibility <= 0.0) return visibility;
    vec3 farUv = (uSunFarMatrix * vec4(world, 1.0)).xyz * 0.5 + 0.5;
    float farWeight = 1.0 - smoothstep(0.39, 0.49, length(farUv.xy - 0.5));
    if (farWeight <= 0.0) return visibility;
    return min(visibility, mix(1.0, sunDepth(uSunFarDepth, farUv, 0.0010, 3.6, 0.00032, filtered), farWeight));
  }

  float sunOcclusionVisibility(vec3 world, bool filtered){ return sunOcclusion(world, filtered, 1.0); }

  float sunVisibility(vec3 world, float distantTreeVisibility){
    if (uShadowStrength <= 0.0) return 1.0;
    return mix(1.0, sunOcclusion(world, uShadowFiltered, distantTreeVisibility), min(1.0, uShadowStrength));
  }
  float sunVisibility(vec3 world){ return sunVisibility(world, 1.0); }

  // Distant cards only need the broad shadow shape. One tap per cascade
  // avoids the four-tap PCF footprint on every far-card fragment.
  float sunVisibilityFast(vec3 world){
    if (uShadowStrength <= 0.0) return 1.0;
    return mix(1.0, sunOcclusion(world, false, 1.0), min(1.0, uShadowStrength));
  }

  float sunAmbient(float visibility){
    // Above 100%, keep direct sunlight at zero but lower the sky fill in
    // shadow as well. Never subtract radiance or dim fully lit surfaces.
    float minimum = mix(0.62, 0.12, clamp(uShadowStrength - 1.0, 0.0, 1.0));
    return mix(minimum, 1.0, visibility);
  }
`;
