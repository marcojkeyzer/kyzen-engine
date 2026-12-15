import * as THREE from 'three';
import { BIOMES, biomeSettingKey } from '../settings/Biomes';
import type { Settings } from '../settings/Settings';

/** Per-biome fog, with a global fallback for ocean/air pixels. */
export function fogUniforms() {
  return {
    uGlobalFogColor: { value: new THREE.Color(0xbcd2e6) },
    uFogColor: { value: BIOMES.map(() => new THREE.Color(0xbcd2e6)) },
    uFogStrength: { value: new Float32Array(BIOMES.length).fill(1) },
  };
}

export function updateFogUniforms(settings: Settings, uniforms: Record<string, THREE.IUniform>): void {
  uniforms.uGlobalFogColor.value.setHex(settings.get('globalFogColor', 0xbcd2e6));
  for (let biome = 0; biome < BIOMES.length; biome++) {
    uniforms.uFogColor.value[biome].setHex(settings.get(biomeSettingKey(biome, 'fogColor'), 0xbcd2e6));
    uniforms.uFogStrength.value[biome] = settings.get(biomeSettingKey(biome, 'fogStrength'), 1);
  }
}
