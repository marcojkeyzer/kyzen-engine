/** Coherent, advected grass wind. Analytic and stateless: no per-blade meshes
 * or simulation meshes. Compiled only into the SSDM displacement stage. */
export const WIND_GLSL = /* glsl */ `
  uniform float uWindTime;
  uniform vec2 uWindDirection;
  uniform vec4 uWind;         // speed, gust amount, gust length, turbulence
  uniform vec3 uWindResponse; // shelter/shear, stiffness, flutter

  vec2 curlEddy(vec2 p){
    vec2 i = floor(p), f = fract(p);
    vec2 w = f*f*(3.0-2.0*f);
    float a = hash(i), b = hash(i+vec2(1,0));
    float c = hash(i+vec2(0,1)), d = hash(i+vec2(1,1));
    vec2 g = 6.0*f*(1.0-f)*vec2(mix(b-a,d-c,w.y), mix(c-a,d-b,w.x));
    return vec2(g.y, -g.x);
  }

  vec3 grassWind(vec2 xz, vec3 normal, vec3 lift, float height, float tip, float fiber){
    vec2 crosswind = vec2(-uWindDirection.y, uWindDirection.x);
    // Stretch gust fronts across the field and advect them at wind speed.
    vec2 air = vec2(dot(xz, uWindDirection) - uWindTime*uWind.x*0.78,
                    dot(xz, crosswind)*0.48) / uWind.z;
    float front = smoothstep(0.36, 0.86, noise(air));
    float pulses = noise(air*2.5 + vec2(11.0, -7.0) + vec2(0.0, 0.10*uWindTime));
    vec2 eddy = curlEddy(air*2.1 + vec2(8.0, 3.5)) * (0.48*uWind.w);
    vec2 flow = normalize(uWindDirection*(1.0 + eddy.x) + crosswind*eddy.y);
    // Less force inside the canopy and on the leeward side of a slope.
    float aboveCanopy = smoothstep(0.025, 0.75, height);
    float shear = mix(1.0, 0.36 + 0.64*sqrt(tip * (0.30 + 0.70*aboveCanopy)), uWindResponse.x);
    float exposure = 1.0 - 0.48*max(0.0, dot(normal.xz, uWindDirection));
    float airSpeed = uWind.x * shear * exposure * (0.58 + uWind.y * (0.10 + 0.64*front + 0.26*pulses));
    float drag = airSpeed * airSpeed;
    float bend = 1.06 * drag / (drag + 36.0*uWindResponse.y) * smoothstep(0.05, 0.72, tip);
    // Small, phase-varying tip flutter rides the large gusts. Bend preserves
    // blade length: lean grows as vertical height drops, roots stay fixed.
    float flutter = uWindResponse.z * bend * 0.16 * sin(uWindTime*(9.0 + 9.0*fiber) + 24.0*fiber);
    bend = clamp(bend + flutter, 0.0, 1.18);
    vec3 bent = lift*cos(bend) + vec3(flow.x, 0.0, flow.y)*sin(bend);
    return height * (normalize(bent) - lift);
  }
`;
