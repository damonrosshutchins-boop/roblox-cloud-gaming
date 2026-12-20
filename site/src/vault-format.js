/**
 * Shared vault format. Both the browser (decrypt) and the sealer (encrypt)
 * import this so the KDF settings and authenticated metadata cannot drift.
 */
export const VAULT_VERSION = 1;

export const KDF_PARAMS = Object.freeze({
  memoryKiB: 131072,
  iterations: 5,
  parallelism: 1,
  hashLength: 32,
});

export function aadFor(meta) {
  return new TextEncoder().encode(
    [
      'roblox-cloud-play-vault',
      `v=${meta.version}`,
      `kdf=${meta.kdf.algorithm}`,
      `m=${meta.kdf.memoryKiB}`,
      `t=${meta.kdf.iterations}`,
      `p=${meta.kdf.parallelism}`,
      `h=${meta.kdf.hashLength}`,
      `salt=${meta.kdf.salt}`,
      `cipher=${meta.cipher.algorithm}`,
      `iv=${meta.cipher.iv}`,
    ].join('|'),
  );
}
