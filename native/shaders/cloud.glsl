// Bounded slab volume from CloudGLSL.ts. Water and terrain use cheaper
// filtered projections of the same moving field for reflections and shadows.
const float cloudBase = 1850.0, cloudHeight = 880.0, cloudScale = 1550.0, cloudReach = 29000.0;
float cloudHash(ivec3 p) {
    uvec3 q = uvec3(p & ivec3(4095));
    uint h = q.x * 0x8da6b343u ^ q.y * 0xd8163841u ^ q.z * 0xcb1ab31fu;
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    return float((h ^ (h >> 15u)) >> 8u) / 16777216.0;
}
float cloudNoise(vec3 p) {
    ivec3 i = ivec3(floor(p));
    vec3 f = fract(p), w = f*f*(3.0-2.0*f);
    vec2 a = vec2(cloudHash(i), cloudHash(i + ivec3(0,0,1)));
    vec2 b = vec2(cloudHash(i + ivec3(1,0,0)), cloudHash(i + ivec3(1,0,1)));
    vec2 c = vec2(cloudHash(i + ivec3(0,1,0)), cloudHash(i + ivec3(0,1,1)));
    vec2 d = vec2(cloudHash(i + ivec3(1,1,0)), cloudHash(i + ivec3(1,1,1)));
    vec2 n = mix(mix(a,b,w.x), mix(c,d,w.x), w.y);
    return mix(n.x,n.y,w.z);
}
float cloudWeather(vec2 p) {
    ivec3 i = ivec3(int(floor(p.x)), 17, int(floor(p.y)));
    vec2 f = fract(p), w = f*f*(3.0-2.0*f);
    return mix(mix(cloudHash(i), cloudHash(i + ivec3(1,0,0)), w.x),
               mix(cloudHash(i + ivec3(0,0,1)), cloudHash(i + ivec3(1,0,1)), w.x), w.y);
}
vec3 cloudPoint(vec3 p) {
    vec2 travel = view.scene.x * vec2(7.5, 2.3);
    return vec3((p.x-travel.x) / cloudScale, ((p.y-cloudBase)/cloudHeight)*1.30 + 0.18,
                (p.z-travel.y) / cloudScale);
}
float cloudThreshold(vec2 xz) {
    return mix(0.93, 0.35, view.scene.z) + (0.48 - cloudWeather(xz * 0.5 + vec2(11,8))) * 0.32;
}
bool cloudSegment(vec3 eye, vec3 ray, out vec2 segment) {
    if (abs(ray.y) < 0.0001) {
        segment = vec2(0.0, cloudReach);
        return eye.y > cloudBase && eye.y < cloudBase + cloudHeight;
    }
    vec2 hit = (vec2(cloudBase, cloudBase+cloudHeight) - eye.y) / ray.y;
    segment = vec2(max(0.0, min(hit.x,hit.y)), min(cloudReach, max(hit.x,hit.y)));
    return segment.y > segment.x;
}
vec4 cloudVolume(vec3 eye, vec3 ray, int steps) {
    vec2 segment;
    if (view.scene.z <= 0.0 || !cloudSegment(eye, ray, segment)) return vec4(0.0);
    float stepLength = (segment.y-segment.x)/float(steps);
    float day = sunDaylight();
    vec3 direct = sunDirect();
    vec3 shade = mix(vec3(0.065,0.084,0.14), vec3(0.44,0.54,0.67), day);
    vec3 lit = shade * (0.60 + 0.18*day) + direct * (0.70 + 0.29 * pow(max(0.0,dot(ray,view.sun.xyz)),9.0));
    vec3 scale = vec3(1.0/cloudScale, 1.30/cloudHeight, 1.0/cloudScale);
    float d = segment.x + 0.5*stepLength;
    vec3 p = cloudPoint(eye + ray*d);
    vec3 stride = ray * stepLength * scale;
    vec3 sunStep = view.sun.xyz * 140.0 * scale;
    vec4 result = vec4(0);
    for (int i = 0; i < steps && result.a < 0.985; ++i, p += stride, d += stepLength) {
        float y = (p.y-0.18)/1.30;
        float envelope = smoothstep(0.0,0.22,y) * (1.0-smoothstep(0.50,1.0,y));
        float broad = cloudNoise(p);
        if (envelope <= 0.001 || broad + 0.21*envelope < mix(0.93,0.35,view.scene.z)-0.26) continue;
        float local = cloudThreshold(p.xz);
        float n = steps <= 5 ? broad : mix(broad, cloudNoise(p*3.0 + vec3(48,12,29)), 0.31);
        if (steps >= 15 && n + 0.21*envelope > local-0.045)
            n += 0.072 * (cloudNoise(p*7.0 + vec3(4.2,17,3.9))-0.5);
        float density = 2.35*max(0.0,n + 0.21*envelope-local)*envelope;
        if (density <= 0.002) continue;
        // The slab march undersamples near-parallel distant views. Fade that
        // part into the atmospheric horizon rather than showing depth slices.
        float horizon = 1.0-smoothstep(cloudReach*0.49,cloudReach*0.86,d);
        if (eye.y < cloudBase || eye.y > cloudBase+cloudHeight)
            horizon *= smoothstep(0.018,0.100,abs(ray.y));
        float alpha = 1.0-exp(-density * horizon * stepLength * 0.01128);
        float shadow = steps <= 5 ? broad : cloudNoise(p+sunStep);
        float illumination = clamp(0.60 + 3.8*(broad-shadow) + 0.52*y - 0.75*density,0.05,1.0);
        float weight = alpha*(1.0-result.a);
        result += vec4(mix(shade,lit,illumination),1.0)*weight;
    }
    return result;
}
vec4 cloudReflection(vec3 eye, vec3 ray) {
    if (view.scene.z <= 0.0 || ray.y <= 0.025) return vec4(0);
    float d = (cloudBase + 0.53*cloudHeight - eye.y) / ray.y;
    if (d < 0.0 || d >= cloudReach) return vec4(0);
    vec3 p = cloudPoint(eye + ray*d);
    float broad = cloudNoise(p);
    float opacity = smoothstep(-0.065,0.21,broad + 0.20 - cloudThreshold(p.xz));
    opacity *= smoothstep(0.025,0.15,ray.y) * (1.0-smoothstep(10000.0,cloudReach,d));
    float sunward = max(0.0,dot(ray,view.sun.xyz));
    vec3 tint = mix(vec3(0.072,0.093,0.15),vec3(0.49,0.57,0.68),sunDaylight())
              + sunDirect() * (0.11 + 0.24*broad + 0.10*sunward);
    return vec4(tint * opacity,opacity);
}
float cloudSunlight(vec3 ground) {
    if (view.scene.z <= 0.0 || view.sun.y < 0.055 || ground.y >= cloudBase + cloudHeight) return 1.0;
    float d = max(0.0, cloudBase + 0.47*cloudHeight - ground.y) / view.sun.y;
    vec3 p = cloudPoint(ground + view.sun.xyz*d);
    float soft = smoothstep(-0.06, 0.17, cloudNoise(p) + 0.16 - cloudThreshold(p.xz));
    return 1.0 - 0.58*soft*smoothstep(0.055,0.19,view.sun.y);
}
