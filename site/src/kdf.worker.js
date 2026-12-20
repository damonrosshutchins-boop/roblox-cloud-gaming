import { argon2id } from 'hash-wasm';

self.onmessage = async (event) => {
  const { password, salt, memoryKiB, iterations, parallelism, hashLength } = event.data;
  try {
    const key = await argon2id({
      password,
      salt: new Uint8Array(salt),
      parallelism,
      iterations,
      memorySize: memoryKiB,
      hashLength,
      outputType: 'binary',
    });
    self.postMessage({ ok: true, key }, [key.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, error: String(err?.message || err) });
  }
};
