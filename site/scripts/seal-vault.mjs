#!/usr/bin/env node
/**
 * Pulls the live entry link and certificate from the local MoonlightWeb host,
 * then seals them into site/src/vault.json with Argon2id + AES-256-GCM.
 *
 * The password is read from VAULT_PASSWORD and is never written to disk.
 */
import { randomBytes, webcrypto } from 'node:crypto';
import { request } from 'node:https';
import { chmod, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argon2id } from 'hash-wasm';

const crypto = webcrypto;
const here = dirname(fileURLToPath(import.meta.url));
const vaultPath = resolve(here, '../src/vault.json');

const KDF = {
  memoryKiB: 65536,
  iterations: 5,
  parallelism: 1,
  hashLength: 32,
};
const PASSWORD = process.env.VAULT_PASSWORD;

if (!PASSWORD) {
  console.error('Set VAULT_PASSWORD to seal the vault. The password is not stored anywhere.');
  process.exit(1);
}
if (typeof crypto.subtle !== 'object') {
  console.error('This Node.js build has no Web Crypto support.');
  process.exit(1);
}

function localRequest(method, path, { headers = {}, body } = {}) {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: 443,
        path,
        method,
        rejectUnauthorized: false,
        headers,
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => resolvePromise({ status: res.statusCode, body: data }));
      },
    );
    req.setTimeout(10000, () => req.destroy(new Error(`Timeout calling ${path}`)));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function b64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function aadFor(vault) {
  return new TextEncoder().encode(
    [
      'roblox-cloud-play-vault',
      `v=${vault.version}`,
      `kdf=${vault.kdf.algorithm}`,
      `m=${vault.kdf.memoryKiB}`,
      `t=${vault.kdf.iterations}`,
      `p=${vault.kdf.parallelism}`,
      `h=${vault.kdf.hashLength}`,
      `salt=${vault.kdf.salt}`,
      `cipher=${vault.cipher.algorithm}`,
      `iv=${vault.cipher.iv}`,
    ].join('|'),
  );
}

async function main() {
  const tokenRes = await localRequest('GET', '/api/admin/token');
  if (tokenRes.status !== 200) throw new Error(`Could not get the local admin token (HTTP ${tokenRes.status}).`);
  const adminKey = JSON.parse(tokenRes.body).token;

  const authRes = await localRequest('GET', '/api/auth/status');
  const auth = JSON.parse(authRes.body);
  if (!auth.cert_auth_enabled) {
    throw new Error('Certificate login is off. Enable cert_auth_enabled on the host before sealing.');
  }

  const internetRes = await localRequest('GET', '/api/internet/status');
  const internet = JSON.parse(internetRes.body);
  const streamUrl = internet?.rendezvous?.url;
  if (!internet?.active || !internet?.rendezvous?.online || typeof streamUrl !== 'string') {
    throw new Error('The host Internet link is offline. Start MoonlightWeb Internet Access first.');
  }
  if (!/^https:\/\//.test(streamUrl)) throw new Error('Unexpected entry link scheme.');

  const certRes = await localRequest('GET', '/api/admin/certificate/download', {
    headers: { 'X-MW-Admin-Key': adminKey },
  });
  if (certRes.status !== 200) throw new Error(`Could not download the certificate (HTTP ${certRes.status}).`);
  const certToken = certRes.body.trim();
  if (certToken.length < 64 || !/^[A-Za-z0-9+/=]+$/.test(certToken)) {
    throw new Error('The host returned an unexpected certificate token.');
  }

  const payload = {
    schema: 1,
    title: 'Roblox Cloud Play',
    streamUrl,
    certFileName: 'moonlightweb-access-key.txt',
    certToken,
  };

  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const saltB64 = b64(salt);
  const ivB64 = b64(iv);

  const vault = {
    version: 1,
    kdf: {
      algorithm: 'argon2id',
      memoryKiB: KDF.memoryKiB,
      iterations: KDF.iterations,
      parallelism: KDF.parallelism,
      hashLength: KDF.hashLength,
      salt: saltB64,
    },
    cipher: {
      algorithm: 'AES-256-GCM',
      iv: ivB64,
      ciphertext: '',
    },
  };

  const keyBytes = await argon2id({
    password: PASSWORD,
    salt,
    parallelism: KDF.parallelism,
    iterations: KDF.iterations,
    memorySize: KDF.memoryKiB,
    hashLength: KDF.hashLength,
    outputType: 'binary',
  });

  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt']);
  const plaintext = new TextEncoder().encode(JSON.stringify(payload));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv,
        additionalData: aadFor(vault),
        tagLength: 128,
      },
      key,
      plaintext,
    ),
  );
  vault.cipher.ciphertext = b64(sealed);

  await writeFile(vaultPath, `${JSON.stringify(vault, null, 2)}\n`, { mode: 0o644 });
  await chmod(vaultPath, 0o644);

  console.log(`Sealed vault written to ${vaultPath}`);
  console.log(`Argon2id: ${KDF.memoryKiB} KiB, ${KDF.iterations} iterations, ${KDF.parallelism} lane(s)`);
  console.log(`Entry link: ${new URL(streamUrl).origin} (identifier encrypted)`);
  console.log('Certificate: encrypted. Password: not stored.');
}

main().catch((err) => {
  console.error(`Seal failed: ${err.message}`);
  process.exit(1);
});
