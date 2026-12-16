// Keep the browser's hash and octave order (Terrain.ts / BiomeField.ts).
// The sin hash is driver-sensitive; it is not a cross-GPU bit-exact contract.
float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }
float noise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 w = f*f*(3.0-2.0*f);
    return mix(mix(hash(i), hash(i+vec2(1,0)), w.x),
               mix(hash(i+vec2(0,1)), hash(i+vec2(1,1)), w.x), w.y);
}
