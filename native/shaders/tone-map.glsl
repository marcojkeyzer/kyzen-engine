// Shared Narkowicz ACES filmic tone mapper.
// Consumers opt in explicitly via toneMap(); include after view.glsl needs.
vec3 acesToneMap(vec3 x) {
    const float a = 2.51;
    const float b = 0.03;
    const float c = 2.43;
    const float d = 0.59;
    const float e = 0.14;
    return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 toneMap(vec3 color) {
    // Exposure calibration: pre-ACES radiance is boosted ~1.30x so
    // daylight stays bright and vibrant through the filmic shoulder
    // instead of landing dim/muddy (ACES(0.15) would sit far down-curve).
    return acesToneMap(color * 1.30);
}
