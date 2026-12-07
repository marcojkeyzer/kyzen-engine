// Use the same scattering color for the background and for obscured terrain.
export const SKY_GLSL = /* glsl */ `
  vec3 skyRadiance(vec3 ray, vec3 sun){
    float up = max(ray.y, 0.0);
    vec3 sky = mix(vec3(0.49, 0.65, 0.78), vec3(0.10, 0.29, 0.56), smoothstep(0.0, 0.85, up));
    float glow = pow(max(0.0, dot(ray, sun)), 8.0);
    return sky + vec3(0.22, 0.16, 0.09) * glow;
  }
`;

export const HAZE_GLSL = /* glsl */ `
  uniform float uFogDensity;
  uniform float uFogRange;

  float hazeVisibility(vec3 ray, float eyeHeight){
    if (uFogDensity <= 0.0) return 1.0;
    // Average an exponential height profile along the sightline. A thinner
    // layer of distant haze persists above the denser air in valleys.
    float a = max(eyeHeight, 0.0) / 85.0;
    float b = max(eyeHeight + ray.y, 0.0) / 85.0;
    float dh = abs(b - a);
    float lowAir = dh < 0.01 ? exp(-0.5 * (a + b)) : exp(-min(a, b)) * (1.0 - exp(-dh)) / dh;
    float opticalDepth = uFogDensity * max(length(ray) - 25.0, 0.0) * (0.52 + 0.72 * lowAir);
    // Feather the edge of the square LOD grid only as much as the chosen
    // haze allows. Very clear air leaves the edge visible at short ranges.
    float edge = smoothstep(0.74, 0.99, max(abs(ray.x), abs(ray.z)) / uFogRange);
    float edgeFade = edge * smoothstep(0.0, 0.00045, uFogDensity);
    return exp(-opticalDepth) * (1.0 - edgeFade);
  }
`;
