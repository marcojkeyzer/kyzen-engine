// Project one reflected view-space segment, march the resolved scene's log
// depth, then refine the first surface crossing. No secondary scene render.
export const WATER_REFLECTION_GLSL = /* glsl */ `
  uniform bool uHasReflection;
  uniform sampler2D uOpaqueColor;
  uniform highp sampler2D uOpaqueDepth;
  uniform vec3 uReflection; // strength, reach in meters, steps
  uniform vec4 uReflectionLens; // projection x/y, near plane, log2(far+1)

  float reflectionDepth(vec2 uv){
    return textureLod(uOpaqueDepth, uv, 0.0).r;
  }

  vec4 waterReflection(vec3 world, vec3 direction, float distance){
    float nearby = 1.0 - smoothstep(max(1350.0, 0.60 * uReflection.y), max(3000.0, uReflection.y), distance);
    if (nearby <= 0.0 || direction.y < 0.004) return vec4(0.0);
    vec3 origin = (viewMatrix * vec4(world + 0.14 * direction, 1.0)).xyz;
    vec3 reflected = mat3(viewMatrix) * direction;
    float reach = uReflection.y;
    if (reflected.z > 0.0) {
      reach = min(reach, (-1.08 * uReflectionLens.z - origin.z) / reflected.z);
    }
    if (reach < 0.4) return vec4(0.0);
    vec3 end = origin + reflected * reach;
    vec2 invZ = -1.0 / vec2(origin.z, end.z);
    vec2 uv = origin.xy * invZ.x * uReflectionLens.xy * 0.5 + 0.5;
    vec2 delta = end.xy * invZ.y * uReflectionLens.xy * 0.5 + 0.5 - uv;
    vec2 edge = mix(uv, 1.0 - uv, step(vec2(0.0), delta));
    vec2 toEdge = edge / max(vec2(1e-6), abs(delta));
    float limit = min(1.0, min(toEdge.x, toEdge.y));
    if (limit <= 0.0 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return vec4(0.0);
    float pixels = limit * length(delta * vec2(textureSize(uOpaqueDepth, 0)));
    if (pixels < 1.0) return vec4(0.0);
    float steps = min(uReflection.z, ceil(pixels * 0.72));
    float left = 0.0;
    bool wasInFront = true;
    for (int i = 1; i <= 40; ++i) {
      if (float(i) > steps) break;
      float f = float(i) / steps;
      float t = limit * mix(f, f * f, 0.57);
      vec2 sampleUV = uv + t * delta;
      float rayDepth = 1.0 / mix(invZ.x, invZ.y, t);
      float z = reflectionDepth(sampleUV);
      bool inFront = z >= 1.0 || log2(1.0 + rayDepth) < z * uReflectionLens.w;
      if (wasInFront && !inFront) {
        float lo = left, hi = t;
        for (int j = 0; j < 9; ++j) {
          if (j >= 5 && reach < 2000.0) break;
          float mid = 0.5 * (lo + hi);
          if (reach >= 2000.0 && abs(invZ.y - invZ.x) > 1e-8) {
            // Refine in relative depth so far hits don't get compressed
            // into the last tiny fraction of the projected ray.
            float invMid = sqrt(mix(invZ.x, invZ.y, lo) * mix(invZ.x, invZ.y, hi));
            mid = clamp((invMid - invZ.x) / (invZ.y - invZ.x), lo, hi);
          }
          float midDepth = 1.0 / mix(invZ.x, invZ.y, mid);
          float sceneZ = reflectionDepth(uv + mid * delta);
          if (sceneZ >= 1.0 || log2(1.0 + midDepth) < sceneZ * uReflectionLens.w) lo = mid;
          else hi = mid;
        }
        vec2 hitUV = uv + hi * delta;
        float hitZ = reflectionDepth(hitUV);
        float depth = exp2(hitZ * uReflectionLens.w) - 1.0;
        vec3 hit = vec3((hitUV * 2.0 - 1.0) / uReflectionLens.xy, -1.0) * depth;
        vec3 viewUp = mat3(viewMatrix) * vec3(0.0, 1.0, 0.0);
        float height = cameraPosition.y + dot(viewUp, hit);
        float travel = length(hit - origin);
        float thickness = 0.40 + min(3.8, depth * 0.008) + clamp((depth - 2000.0) * 0.00085, 0.0, 41.0);
        float separation = abs(1.0 / mix(invZ.x, invZ.y, hi) - depth);
        if (hitZ < 1.0 && height > world.y + 0.09 && separation < thickness && travel < reach) {
          vec2 screenEdge = min(hitUV, 1.0 - hitUV);
          float confidence = smoothstep(0.012, 0.115, min(screenEdge.x, screenEdge.y));
          confidence *= (1.0 - smoothstep(0.72, 1.0, travel / reach)) * (1.0 - smoothstep(0.62, 1.0, separation / thickness));
          confidence *= smoothstep(0.09, 0.43, height - world.y);
          return vec4(textureLod(uOpaqueColor, hitUV, 0.0).rgb, confidence * nearby * uReflection.x);
        }
      }
      left = t;
      wasInFront = inFront;
    }
    return vec4(0.0);
  }
`;
