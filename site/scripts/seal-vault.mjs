#!/usr/bin/env node
/**
 * Mints a fresh MoonlightWeb guest invitation for the Roblox host app, then
 * seals the play link and its 6-digit PIN into site/src/vault.json with
 * Argon2id + AES-256-GCM.
 *
 * The guest is bound to slot 2, to the Roblox app card only, with keyboard +
 * mouse + gamepad control and no HID passthrough. The invitation has no
 * expiry. Running this again revokes the previous invitation and mints a new
 * one, so re-seal and redeploy after every run.
 *
 * Before sealing, this script checks the host:
 *  - Certificate login is off (cert_auth_enabled: false).
 *  - Several devices on one stream is off (multi_session_enabled: false).
 *  - Internet Access is online, the host is online and idle.
 *  - Apps on this PC lists only Roblox, and no other launcher card is listed.
 *  - No other player slot (3-5) is active.
 * After activating slot 2, it reads the row back (state shared, name Player,
 * access level full, no expiry, keyboard + mouse + gamepad, HID off). If any
 * check fails after activation, it deactivates slot 2 and writes nothing.
 *
 * The site password is read from VAULT_PASSWORD and is never written to disk.
 */
import { randomBytes, webcrypto } from 'node:crypto';
import { request } from 'node:https';
import { chmod, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { argon2id } from 'hash-wasm';
import { aadFor, KDF_PARAMS, VAULT_VERSION } from '../src/vault-format.js';

const crypto = webcrypto;
const here = dirname(fileURLToPath(import.meta.url));
const vaultPath = resolve(here, '../src/vault.json');

const SHARE_SLOT = 2;
const GUEST_PERMISSIONS = Object.freeze({ gamepad: true, keyboardMouse: true, hid: false });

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
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        host: '127.0.0.1',
        port: 443,
        path,
        method,
        rejectUnauthorized: false,
        headers: {
          ...headers,
          ...(payload
            ? { 'Content-Type': 'application/json', 'Content-Length': payload.length }
            : {}),
        },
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
    req.setTimeout(15000, () => req.destroy(new Error(`Timeout calling ${path}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function jsonOrThrow(res, what) {
  let data = null;
  try {
    data = JSON.parse(res.body);
  } catch {
    data = null;
  }
  if (res.status < 200 || res.status >= 300) {
    const detail =
      data && typeof data === 'object' && (data.error || data.message)
        ? `: ${data.error || data.message}`
        : res.body
          ? `: ${res.body.trim().slice(0, 160)}`
          : '';
    throw new Error(`${what} failed${detail}`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`${what} returned an unexpected answer.`);
  }
  return data;
}

function b64(bytes) {
  return Buffer.from(bytes).toString('base64');
}

function slotRow(share, what) {
  const slots = Array.isArray(share.slots) ? share.slots : [];
  const row = slots.find((s) => s && s.slot === SHARE_SLOT);
  if (!row) throw new Error(`${what} did not include player slot ${SHARE_SLOT}.`);
  return row;
}

function checkSlotRow(row, what) {
  if (row.state !== 'shared') {
    throw new Error(`${what}: player slot ${SHARE_SLOT} is not shared (state: ${row.state}).`);
  }
  if (row.access_level !== 'full') {
    throw new Error(`${what}: unexpected guest access level (${row.access_level}).`);
  }
  if (row.ttl_secs !== 0) {
    throw new Error(`${what}: the invitation has an expiry (${row.ttl_secs} s).`);
  }
  if (row.name !== 'Player') {
    throw new Error(`${what}: the guest slot is not named Player.`);
  }
  const p = row.permissions || {};
  if (p.gamepad !== true || p.keyboardMouse !== true || p.hid !== false) {
    throw new Error(`${what}: guest permissions are not keyboard + mouse + gamepad, HID off.`);
  }
  if (row.streaming === true) {
    throw new Error(`${what}: the guest slot is streaming.`);
  }
}

async function main() {
  const tokenRes = await localRequest('GET', '/api/admin/token');
  const adminKey = jsonOrThrow(tokenRes, 'Getting the local admin token').token;
  if (typeof adminKey !== 'string' || adminKey.length < 16) {
    throw new Error('The host returned no admin token.');
  }
  const adminHeaders = { 'X-MW-Admin-Key': adminKey };

  const auth = jsonOrThrow(
    await localRequest('GET', '/api/auth/status'),
    'Reading login settings',
  );
  if (auth.cert_auth_enabled !== false) {
    throw new Error(
      'Certificate login is on. Set cert_auth_enabled to false in server.json, restart MoonlightWeb, then seal.',
    );
  }
  if (auth.multi_session !== false) {
    throw new Error(
      'Several devices on one stream is on. Set multi_session_enabled to false in server.json, restart MoonlightWeb, then seal.',
    );
  }

  const internet = jsonOrThrow(
    await localRequest('GET', '/api/internet/status'),
    'Reading Internet status',
  );
  const entryUrl = internet?.rendezvous?.url;
  if (!internet?.active || !internet?.rendezvous?.online || typeof entryUrl !== 'string') {
    throw new Error('The host Internet link is offline. Start MoonlightWeb Internet Access first.');
  }
  if (!/^https:\/\//.test(entryUrl)) throw new Error('Unexpected entry link scheme.');
  const remoteOrigin = new URL(entryUrl).origin;

  const hosts = jsonOrThrow(
    await localRequest('GET', '/api/hosts', { headers: adminHeaders }),
    'Reading the host list',
  ).hosts;
  const host = Array.isArray(hosts)
    ? hosts.find((h) => h.isLocalHost === true && h.backendType === 'native')
    : null;
  if (!host?.uuid) throw new Error('This PC does not offer its own MoonlightWeb host.');
  if (host.state !== 'online') {
    throw new Error(`The MoonlightWeb host is not online (state: ${host.state || 'unknown'}).`);
  }
  if (Number(host.currentGameId) > 0 || Number(host.others_streaming) > 0) {
    throw new Error(
      'A stream is running on the host. Stop it before sealing so the invitation is bound to Roblox.',
    );
  }

  const hostApps = jsonOrThrow(
    await localRequest('GET', '/api/host-apps', { headers: adminHeaders }),
    'Reading Apps on this PC',
  );
  const listedApps = Array.isArray(hostApps.apps) ? hostApps.apps : [];
  if (listedApps.length !== 1 || listedApps[0].name !== 'Roblox') {
    throw new Error(
      'Apps on this PC must contain only Roblox. Remove the other cards in MoonlightWeb Admin first.',
    );
  }
  if (Array.isArray(hostApps.detected) && hostApps.detected.some((d) => d.listed)) {
    throw new Error(
      'Another launcher card is still listed. Remove it in MoonlightWeb Admin first.',
    );
  }
  const appId = listedApps[0].app_id;

  const guestApps = jsonOrThrow(
    await localRequest('GET', `/api/hosts/${encodeURIComponent(host.uuid)}/apps`),
    'Reading the app list',
  );
  const hostCards = (guestApps.apps || []).filter(
    (a) => a?.device && typeof a.device.screen === 'string',
  );
  const roblox = hostCards.find((a) => a.name === 'Roblox');
  if (!roblox || roblox.id !== appId) {
    throw new Error('The Roblox app card is missing from Apps on this PC.');
  }
  const otherApps = hostCards.filter((a) => a.id !== roblox.id).map((a) => a.name);
  if (otherApps.length > 0) {
    throw new Error(
      `The host still offers other apps (${otherApps.join(', ')}). Remove them in MoonlightWeb Admin first.`,
    );
  }

  const share = jsonOrThrow(
    await localRequest('GET', `/api/share/status?host=${encodeURIComponent(host.uuid)}`),
    'Reading the sharing board',
  );
  if (share.share_pin_required) {
    throw new Error('The stream join PIN is on. Turn it off in MoonlightWeb Admin before sealing.');
  }
  if (Number(share.streaming) > 0) {
    throw new Error('A shared stream is running. Stop it before sealing.');
  }
  const otherSlots = (Array.isArray(share.slots) ? share.slots : []).filter(
    (s) => s && s.slot !== SHARE_SLOT,
  );
  if (otherSlots.length < 3) {
    throw new Error('The sharing board did not list the other player slots.');
  }
  const activeOthers = otherSlots.filter((s) => s.state !== 'off');
  if (activeOthers.length > 0) {
    throw new Error(
      `Player slot(s) ${activeOthers.map((s) => s.slot).join(', ')} are still active. Close them before sealing.`,
    );
  }

  // Permissions are recorded on the slot first: the invitation is minted with
  // them. Opening the slot again revokes the previous link and PIN.
  jsonOrThrow(
    await localRequest('POST', `/api/share/slots/${SHARE_SLOT}/permissions`, {
      body: GUEST_PERMISSIONS,
    }),
    'Setting guest permissions',
  );

  let activated = false;
  try {
    const invite = jsonOrThrow(
      await localRequest('POST', `/api/share/slots/${SHARE_SLOT}/activate`, {
        body: { host_uuid: host.uuid, app_id: appId, ttl_secs: 0 },
      }),
      'Creating the Roblox invitation',
    );
    activated = true;

    const playUrl = invite?.url;
    const pin = invite?.pin;
    if (invite?.reach !== 'public' || invite?.local_only === true) {
      throw new Error(
        'MoonlightWeb made a local-only link. Check that Internet Access is online, then try again.',
      );
    }
    if (typeof playUrl !== 'string' || playUrl.length > 2048) {
      throw new Error('The host returned an unexpected play link.');
    }
    let parsed;
    try {
      parsed = new URL(playUrl);
    } catch {
      throw new Error('The host returned an unexpected play link.');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.origin !== remoteOrigin ||
      !/^#t=[A-Za-z0-9_-]{20,}$/.test(parsed.hash)
    ) {
      throw new Error('The play link is not a public MoonlightWeb guest link.');
    }
    if (typeof pin !== 'string' || !/^[0-9]{6}$/.test(pin)) {
      throw new Error('The host returned an unexpected guest PIN.');
    }
    if (invite?.access_level !== 'full') {
      throw new Error(`Unexpected guest access level: ${invite.access_level}`);
    }

    jsonOrThrow(
      await localRequest('POST', `/api/share/slots/${SHARE_SLOT}/name`, {
        body: { name: 'Player' },
      }),
      'Naming the guest slot',
    );

    const after = jsonOrThrow(
      await localRequest('GET', `/api/share/status?host=${encodeURIComponent(host.uuid)}`),
      'Reading back the invitation',
    );
    checkSlotRow(slotRow(after, 'The sharing board'), 'Invitation read-back failed');

    const payload = {
      schema: 2,
      title: 'Roblox Cloud Play',
      playUrl,
      pin,
    };

    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const saltB64 = b64(salt);
    const ivB64 = b64(iv);

    const vault = {
      version: VAULT_VERSION,
      kdf: {
        algorithm: 'argon2id',
        memoryKiB: KDF_PARAMS.memoryKiB,
        iterations: KDF_PARAMS.iterations,
        parallelism: KDF_PARAMS.parallelism,
        hashLength: KDF_PARAMS.hashLength,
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
      parallelism: KDF_PARAMS.parallelism,
      iterations: KDF_PARAMS.iterations,
      memorySize: KDF_PARAMS.memoryKiB,
      hashLength: KDF_PARAMS.hashLength,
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
    console.log(`Argon2id: ${KDF_PARAMS.memoryKiB} KiB, ${KDF_PARAMS.iterations} iterations, ${KDF_PARAMS.parallelism} lane(s)`);
    console.log(
      `Guest invitation: slot ${SHARE_SLOT}, Roblox only, keyboard + mouse + gamepad, no expiry.`,
    );
    console.log('Host checks: certificate login off, several devices on one stream off, other slots off.');
    console.log(`Play link origin: ${remoteOrigin} (identifier and token encrypted)`);
    console.log('PIN: encrypted. Password: not stored.');
  } catch (err) {
    if (activated) {
      try {
        await localRequest('POST', `/api/share/slots/${SHARE_SLOT}/deactivate`);
        console.error(`Seal failed after activation: ${err.message}. Slot ${SHARE_SLOT} was deactivated.`);
      } catch {
        console.error(
          `Seal failed after activation: ${err.message}. Deactivate slot ${SHARE_SLOT} in MoonlightWeb Admin.`,
        );
      }
    }
    throw err;
  }
}

main().catch((err) => {
  console.error(`Seal failed: ${err.message}`);
  process.exit(1);
});
