export const CLOUD_GLSL = /* glsl */ `
  const float CLOUD_REACH = 29000.0;
  uniform vec4 uCloudShape; // base height, thickness, horizontal scale, coverage
  uniform vec4 uCloudLook; // enabled density, march steps
  uniform vec2 uCloudTravel;

  float cloudHash(ivec3 p){
    uvec3 q = uvec3(p & ivec3(4095));
    uint x = q.x * 0x8da6b343u ^ q.y * 0xd8163841u ^ q.z * 0xcb1ab31fu;
    x = (x ^ (x >> 16u)) * 0x7feb352du;
    return float((x ^ (x >> 15u)) >> 8u) * (1.0 / 16777216.0);
  }

  float cloudNoise(vec3 p){
    ivec3 cell = ivec3(floor(p));
    vec3 f = fract(p), w = f*f*(3.0-2.0*f);
    vec2 a = vec2(cloudHash(cell), cloudHash(cell + ivec3(0,0,1)));
    vec2 b = vec2(cloudHash(cell + ivec3(1,0,0)), cloudHash(cell + ivec3(1,0,1)));
    vec2 c = vec2(cloudHash(cell + ivec3(0,1,0)), cloudHash(cell + ivec3(0,1,1)));
    vec2 d = vec2(cloudHash(cell + ivec3(1,1,0)), cloudHash(cell + ivec3(1,1,1)));
    vec2 n = mix(mix(a, b, w.x), mix(c, d, w.x), w.y);
    return mix(n.x, n.y, w.z);
  }

  float cloudWeather(vec2 p){
    ivec3 cell = ivec3(int(floor(p.x)), 17, int(floor(p.y)));
    vec2 f = fract(p), w = f*f*(3.0-2.0*f);
    float a = mix(cloudHash(cell), cloudHash(cell + ivec3(1,0,0)), w.x);
    float b = mix(cloudHash(cell + ivec3(0,0,1)), cloudHash(cell + ivec3(1,0,1)), w.x);
    return mix(a, b, w.y);
  }

  bool cloudSegment(vec3 eye, vec3 ray, float sceneDistance, out vec2 segment){
    float base = uCloudShape.x, top = base + uCloudShape.y;
    float limit = min(CLOUD_REACH, sceneDistance);
    if (abs(ray.y) < 0.0001) {
      segment = vec2(0.0, limit);
      return eye.y > base && eye.y < top && limit > 0.0;
    }
    vec2 t = (vec2(base, top) - eye.y) / ray.y;
    segment = vec2(max(0.0, min(t.x, t.y)), min(limit, max(t.x, t.y)));
    return segment.y > segment.x;
  }

  float cloudEnvelope(float h){ return smoothstep(0.0, 0.22, h) * (1.0 - smoothstep(0.50, 1.0, h)); }

  vec4 cloudVolume(vec3 eye, vec3 ray, float sceneDistance, vec3 sun, int steps){
    vec2 segment;
    if (uCloudLook.x <= 0.0 || !cloudSegment(eye, ray, sceneDistance, segment)) return vec4(0.0);
    float stepLength = (segment.y - segment.x) / float(steps);
    float daylight = sunDaylight(sun);
    vec3 shade = mix(vec3(0.065, 0.084, 0.14), vec3(0.44, 0.54, 0.67), daylight);
    vec3 lit = shade * (0.60 + 0.18 * daylight) + sunDirect(sun) * 0.70;
    float forward = pow(max(0.0, dot(ray, sun)), 9.0);
    float threshold = mix(0.93, 0.35, uCloudShape.w);
    float invScale = 1.0 / uCloudShape.z;
    float invHeight = 1.0 / uCloudShape.y;
    vec2 relative = (eye.xz + ray.xz * (segment.x + stepLength * 0.5)) * invScale - uCloudTravel;
    float h = (eye.y + ray.y * (segment.x + stepLength * 0.5) - uCloudShape.x) * invHeight;
    vec3 p = vec3(relative.x, h * 1.30 + 0.18, relative.y);
    vec3 stride = ray * stepLength * vec3(invScale, invHeight * 1.30, invScale);
    vec3 sunStep = sun * 140.0 * vec3(invScale, invHeight * 1.30, invScale);
    vec3 scattering = vec3(0.0);
    float opacity = 0.0;
    for (int i = 0; i < 30; ++i) {
      if (i >= steps || opacity > 0.985) break;
      float y = (p.y - 0.18) / 1.30;
      float broad = cloudNoise(p);
      float envelope = cloudEnvelope(y);
      float body = envelope * 0.21;
      if (broad + body > threshold - 0.26) {
        // Give the field large clear gaps instead of one continuous sheet.
        float localThreshold = threshold + (0.48 - cloudWeather(p.xz * 0.5 + vec2(11.0, 8.0))) * 0.32;
        float noise = broad;
        if (steps > 6) noise = mix(broad, cloudNoise(p * 3.0 + vec3(48.0, 12.0, 29.0)), 0.31);
        if (steps >= 15 && noise + body > localThreshold - 0.045) {
          noise += 0.072 * (cloudNoise(p * 7.0 + vec3(4.2, 17.0, 3.9)) - 0.5);
        }
        float density = 2.35 * max(0.0, noise + body - localThreshold) * envelope;
        if (density > 0.002) {
          float distance = segment.x + (float(i) + 0.5) * stepLength;
          float horizon = 1.0 - smoothstep(CLOUD_REACH * 0.52, CLOUD_REACH, distance);
          float alpha = 1.0 - exp(-density * uCloudLook.x * horizon * stepLength * 0.012);
          float shadow = steps <= 6 ? broad : cloudNoise(p + sunStep);
          float light = clamp(0.60 + 3.8 * (broad - shadow) + 0.52 * y - 0.75 * density, 0.05, 1.0);
          vec3 color = mix(shade, lit + sunDirect(sun) * (0.29 * forward), light);
          float contribution = alpha * (1.0 - opacity);
          scattering += color * contribution;
          opacity += contribution;
        }
      }
      p += stride;
    }
    return vec4(scattering, opacity);
  }
`;
