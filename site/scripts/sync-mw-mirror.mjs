#!/usr/bin/env node
/**
 * Builds site/public/mw/: a same-site mirror of the MoonlightWeb guest client
 * that is installed with MoonlightWeb on this PC, adjusted to run under the
 * site's /mw/ path and to reach the rendezvous server directly.
 *
 * Run again after MoonlightWeb is updated:
 *   node scripts/sync-mw-mirror.mjs
 *
 * Source client:   C:\Program Files\MoonlightWeb\frontend (override: MW_FRONTEND)
 * Source modules:  https://stream.moonlightweb.top/v1/tunnel.js and pairing.js
 *
 * The mirror keeps MoonlightWeb's copyright and GPLv3 notices. See
 * site/public/mw/NOTICE.md, written by this script.
 */
import { cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const siteDir = resolve(here, '..');
const outDir = resolve(siteDir, 'public/mw');
const swSource = resolve(here, 'mw-bridge-sw.js');
const pinBanSource = resolve(siteDir, 'src/pin-ban.js');
const frontendDir = process.env.MW_FRONTEND || 'C:/Program Files/MoonlightWeb/frontend';
const RENDEZVOUS_ORIGIN = 'https://stream.moonlightweb.top';
const RENDEZVOUS_HOST = 'stream.moonlightweb.top';
// Cache-buster stamp for the static stylesheet and script URLs.
const MIRROR_VERSION = 'mirror2';

function replaceExact(source, from, to, { file, count = 1 } = {}) {
  const parts = source.split(from);
  const found = parts.length - 1;
  if (found !== count) {
    throw new Error(`${file || 'text'}: expected ${count} match(es) for ${JSON.stringify(from.slice(0, 80))}, found ${found}`);
  }
  return parts.join(to);
}

function rewriteHtml(source) {
  let out = source;
  out = out.replace(/__MW_VERSION__/g, MIRROR_VERSION);
  out = out.replace(/\?v=[A-Za-z0-9._-]+/g, `?v=${MIRROR_VERSION}`);
  out = out.replace(/<head>/, `<head>\n        <script>globalThis.__MWB = new URL('./', location.href).pathname;</script>`);
  out = out.replace(/(src|href)="\/(js|css|assets|manifest\.webmanifest)/g, '$1="./$2');
  return out;
}

function rewriteCss(source) {
  return source.replace(/url\((['"]?)\/(assets\/)/g, 'url($1../$2');
}

function rewriteJs(source) {
  let out = source;
  // Root-absolute API and asset paths become runtime-prefixed with the /mw/ base.
  out = out.replaceAll("'/api/", "globalThis.__MWB+'api/");
  out = out.replaceAll('"/api/', 'globalThis.__MWB+"api/');
  out = out.replaceAll('`/api/', 'globalThis.__MWB+`api/');
  out = out.replaceAll("'/manifest.webmanifest", "globalThis.__MWB+'manifest.webmanifest");
  out = out.replaceAll('"/manifest.webmanifest', 'globalThis.__MWB+"manifest.webmanifest');
  out = out.replaceAll('`/manifest.webmanifest', 'globalThis.__MWB+`manifest.webmanifest');
  out = out.replaceAll("'/js/audio/audio-processor.js'", "globalThis.__MWB+'js/audio/audio-processor.js'");
  out = out.replaceAll("'/js/audio/mic-capture-processor.js'", "globalThis.__MWB+'js/audio/mic-capture-processor.js'");
  out = out.replaceAll('`/locales/${code}.json`', 'globalThis.__MWB+`locales/${code}.json`');
  out = out.replaceAll("'/version.json?_='", "globalThis.__MWB+'version.json?_='");
  return out;
}

function patchAppJs(source) {
  let out = source;
  out = replaceExact(
    out,
    "if (window.location.pathname === '/p' || window.location.pathname.startsWith('/p/')) {",
    'if (true) {',
    { file: 'js/app.js' },
  );
  return out;
}

function patchTunnelBridge(source) {
  let out = source;
  out = replaceExact(
    out,
    "mod = await import(new URL('/v1/tunnel.js', location.origin).href);",
    "mod = await import(new URL('v1/tunnel.js', document.baseURI).href);",
    { file: 'js/net/tunnelBridge.js' },
  );
  out = replaceExact(
    out,
    "location.replace('/?mw=pick');",
    "location.replace('retry.html?r=' + Date.now());",
    { file: 'js/net/tunnelBridge.js' },
  );
  // Through the mirror there is no entry page to go back to. A failed or lost
  // connection lands on the static reconnecting page instead of reloading the
  // client in a tight loop; it tries again every few seconds.
  out = replaceExact(
    out,
    "return `/${id}` + (parts.length ? '#' + parts.join('&') : '');",
    "return 'retry.html?r=' + Date.now() + (id || parts.length ? '#' + [id, ...parts].filter(Boolean).join('&') : '');",
    { file: 'js/net/tunnelBridge.js' },
  );
  return out;
}

// The site's PIN ban policy (wrong-PIN counter and ban record) lives in
// site/src/pin-ban.js and is copied into the mirror as pin-ban.js.
const EXTRA_PLAYER_KEYS = {
  pinWrongLeft: 'Wrong PIN. Tries left: {{left}}. After 3 wrong PINs, this browser is banned from the site.',
  pinWrongLeftLocked:
    'Wrong PIN. Tries left: {{left}}. Wait {{seconds}}s before the next try. After 3 wrong PINs, this browser is banned from the site.',
  bannedTitle: 'You are banned',
  bannedBody: 'You entered the wrong PIN 3 times. This browser can no longer use this site.',
  bannedHint: 'Contact the owner if you think this is a mistake.',
};

function patchPlayerJoinView(source) {
  const file = 'js/ui/PlayerJoinView.js';
  let out = source;
  out = replaceExact(
    out,
    `import { idleEndBody } from './MultiSessionText.js';`,
    `import { idleEndBody } from './MultiSessionText.js';
import {
    isBanned as cpIsBanned,
    recordWrongPin as cpRecordWrongPin,
    saveFailures as cpSaveFailures,
    isWrongPin as cpIsWrongPin,
    BAN_KEY as CP_BAN_KEY,
} from '../../pin-ban.js';`,
    { file },
  );
  out = replaceExact(
    out,
    '    async refresh() {\n        try {\n            this.info = await BackendClient.playerInfo(this.token);',
    '    async refresh() {\n        if (cpIsBanned()) {\n            this._renderBanned();\n            return;\n        }\n        try {\n            this.info = await BackendClient.playerInfo(this.token);',
    { file },
  );
  out = replaceExact(
    out,
    `    async start() {
        this._renderLoading();
        await this.refresh();
    }`,
    `    async start() {
        // Another tab can ban this browser: show the ban screen here too.
        if (!this._cpBanWatch) {
            this._cpBanWatch = (event) => {
                if (event.key === CP_BAN_KEY && cpIsBanned()) this._renderBanned();
            };
            window.addEventListener('storage', this._cpBanWatch);
        }
        this._renderLoading();
        await this.refresh();
    }`,
    { file },
  );
  out = replaceExact(
    out,
    `    _renderJoin() {
        const machine = this.info.machine_name || t('player.thisPc');`,
    `    _renderJoin() {
        if (cpIsBanned()) {
            this._renderBanned();
            return;
        }
        const machine = this.info.machine_name || t('player.thisPc');`,
    { file },
  );
  out = replaceExact(
    out,
    `        joinBtn.addEventListener('click', async () => {
            // An unknown controller is mapped first: the guest would otherwise`,
    `        joinBtn.addEventListener('click', async () => {
            if (cpIsBanned()) {
                this._renderBanned();
                return;
            }
            // An unknown controller is mapped first: the guest would otherwise`,
    { file },
  );
  const stopComment = '    /** The owner stopped the session mid-stream (or before we could join). */';
  out = replaceExact(
    out,
    stopComment,
    [
      '    /** This browser entered the wrong PIN 3 times and is banned from the site. */',
      '    _renderBanned() {',
      '        this._shell(',
      '            `',
      '            <h1>${escapeHtml(t(\'player.bannedTitle\'))}</h1>',
      '            <p>${escapeHtml(t(\'player.bannedBody\'))}</p>',
      '            <p class="player-muted">${escapeHtml(t(\'player.bannedHint\'))}</p>',
      '        `,',
      "            'void',",
      '        );',
      '    }',
      '',
      stopComment,
    ].join('\n'),
    { file },
  );
  out = replaceExact(
    out,
    '            e.preventDefault();\n            if (input.value.length !== 6) return;\n            err.hidden = true;\n            input.disabled = true;',
    '            e.preventDefault();\n            if (input.value.length !== 6) return;\n            if (cpIsBanned()) {\n                this._renderBanned();\n                return;\n            }\n            err.hidden = true;\n            input.disabled = true;',
    { file },
  );
  out = replaceExact(
    out,
    `            try {
                await BackendClient.playerPin(this.token, input.value);
                await this.refresh();
            } catch (ex) {
                const body = ex && ex.responseBody;
                const lockout = body && body.lockout_seconds;
                // The code was right, but this invitation already answers to`,
    `            try {
                await BackendClient.playerPin(this.token, input.value);
                cpSaveFailures(0);
                await this.refresh();
            } catch (ex) {
                const body = ex && ex.responseBody;
                const lockout = body && body.lockout_seconds;
                if (cpIsWrongPin(ex)) {
                    const left = cpRecordWrongPin();
                    if (left <= 0) {
                        this._renderBanned();
                        return;
                    }
                    err.textContent = lockout
                        ? t('player.pinWrongLeftLocked', { left, seconds: lockout })
                        : t('player.pinWrongLeft', { left });
                    err.hidden = false;
                    input.disabled = false;
                    input.value = '';
                    input.focus();
                    return;
                }
                // The code was right, but this invitation already answers to`,
    { file },
  );
  return out;
}

function patchLocaleEn(source) {
  const match = source.match(/(\r?\n)([ \t]*)"pinLocked": "[^"]*",/);
  if (!match) throw new Error('locales/en.json: pinLocked entry not found');
  const eol = match[1];
  const indent = match[2];
  let add = '';
  for (const [key, text] of Object.entries(EXTRA_PLAYER_KEYS)) {
    add += `${eol}${indent}${JSON.stringify(key)}: ${JSON.stringify(text)},`;
  }
  const out = source.replace(match[0], match[0] + add);
  JSON.parse(out);
  return out;
}

const RETRY_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="robots" content="noindex, nofollow" />
<title>MoonlightWeb — reconnecting</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body { height: 100%; margin: 0; }
  body {
    display: grid;
    place-items: center;
    padding: 24px;
    color: #e8eaf2;
    font-family: "Segoe UI", system-ui, -apple-system, Arial, sans-serif;
    background: radial-gradient(ellipse at 50% 0%, #101827 0%, #05080b 62%);
    text-align: center;
  }
  main { max-width: 460px; }
  h1 { margin: 0 0 12px; font-size: 22px; letter-spacing: 0.02em; }
  p { margin: 0 0 10px; color: #9aa3b5; font-size: 15px; line-height: 1.55; }
  #countdown { color: #d7dbe8; }
  button {
    margin-top: 14px;
    padding: 12px 22px;
    color: #05080b;
    font: inherit;
    font-weight: 700;
    background: #f5d90a;
    border: 0;
    border-radius: 8px;
    cursor: pointer;
  }
  button:hover { filter: brightness(1.08); }
</style>
</head>
<body>
<main>
  <h1>The host PC did not answer</h1>
  <p>Check that the host PC is on and connected to the internet. If the link is old, seal the vault again on the site.</p>
  <p id="countdown" role="status">Trying again in 5 s…</p>
  <button id="retry" type="button">Try again now</button>
</main>
<script type="module">
import { isBanned } from './pin-ban.js';
if (isBanned()) {
  document.querySelector('main').innerHTML =
    '<h1>You are banned</h1>' +
    '<p>You entered the wrong PIN 3 times. This browser can no longer use this site.</p>' +
    '<p>Contact the owner if you think this is a mistake.</p>';
} else {
  var target = 'index.html?r=' + Date.now() + location.hash;
  var left = 5;
  var out = document.getElementById('countdown');
  function go() { location.replace(target); }
  document.getElementById('retry').addEventListener('click', go);
  setInterval(function () {
    left -= 1;
    if (left <= 0) { go(); return; }
    out.textContent = 'Trying again in ' + left + ' s…';
  }, 1000);
  window.addEventListener('pageshow', function (event) { if (event.persisted) location.reload(); });
}
</script>
</body>
</html>
`;

function patchGuestFlag(source, file) {
  return replaceExact(source, "const IS_GUEST = location.pathname.startsWith('/p/');", 'const IS_GUEST = true;', { file });
}

function patchTunnel(source) {
  let out = source;
  out =
    `const RENDEZVOUS_ORIGIN = ${JSON.stringify(RENDEZVOUS_ORIGIN)};\n` +
    `const RENDEZVOUS_HOST = ${JSON.stringify(RENDEZVOUS_HOST)};\n` +
    out;
  out = replaceExact(out, 'constructor(hostId, origin = location.origin) {', 'constructor(hostId, origin = RENDEZVOUS_ORIGIN) {', { file: 'tunnel.js' });
  out = replaceExact(out, 'probeBrowser(location.hostname)', 'probeBrowser(RENDEZVOUS_HOST)', { file: 'tunnel.js' });
  out = replaceExact(out, 'stun:${location.hostname}:3478', 'stun:${RENDEZVOUS_HOST}:3478', { file: 'tunnel.js' });
  out = replaceExact(
    out,
    "new URL(typeof input === 'string' ? input : input.url, location.origin)",
    "new URL(typeof input === 'string' ? input : input.url, this.origin)",
    { file: 'tunnel.js' },
  );
  out = replaceExact(
    out,
    'headers.host = location.host;\n        if (!headers.origin) headers.origin = location.origin;',
    'const _rz = new URL(this.origin);\n        headers.host = _rz.host;\n        headers.origin = _rz.origin;',
    { file: 'tunnel.js' },
  );
  out = replaceExact(
    out,
    'const headers = { host: location.host, origin: location.origin };',
    'const _rzs = new URL(this.origin);\n        const headers = { host: _rzs.host, origin: _rzs.origin };',
    { file: 'tunnel.js' },
  );
  const leftovers = [...out.matchAll(/\blocation\.(hostname|host|origin|protocol)\b/g)].map((m) => m[0]);
  if (leftovers.length) throw new Error(`tunnel.js: unexpected location references left: ${leftovers.join(', ')}`);
  return out;
}

const PATCHED_JS = {
  'js/app.js': patchAppJs,
  'js/net/tunnelBridge.js': patchTunnelBridge,
  'js/ui/PlayerJoinView.js': patchPlayerJoinView,
  'js/util/ClientLog.js': (s) => patchGuestFlag(s, 'js/util/ClientLog.js'),
  'js/util/ErrorTrail.js': (s) => patchGuestFlag(s, 'js/util/ErrorTrail.js'),
};

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else out.push(p);
  }
  return out;
}

async function verifyMirror() {
  const problems = [];
  for (const file of await walk(outDir)) {
    const rel = relative(outDir, file).split(sep).join('/');
    if (!rel.endsWith('.js') || rel.startsWith('v1/') || rel === 'sw.js') continue;
    const text = await readFile(file, 'utf8');
    if (/['"`]\/api\//.test(text)) problems.push(`${rel}: root-absolute /api/ literal left`);
    if (/['"`]\/manifest\.webmanifest/.test(text)) problems.push(`${rel}: root-absolute manifest path left`);
    if (rel !== 'js/util/ErrorTrail.js' && /['"`]\/js\//.test(text)) problems.push(`${rel}: root-absolute /js/ literal left`);
    if (/['"`]\/locales\//.test(text)) problems.push(`${rel}: root-absolute /locales/ literal left`);
  }
  const index = await readFile(join(outDir, 'index.html'), 'utf8');
  if (!index.includes('globalThis.__MWB = new URL')) problems.push('index.html: base-path bootstrap script missing');
  if (/(src|href)="\/(js|css|assets)\//.test(index)) problems.push('index.html: root-absolute asset URL left');
  if (index.includes('__MW_VERSION__')) problems.push('index.html: version placeholder left');
  const fonts = await readFile(join(outDir, 'css/fonts.css'), 'utf8');
  if (/url\((['"]?)\/assets\//.test(fonts)) problems.push('css/fonts.css: root-absolute font URL left');
  const tunnel = await readFile(join(outDir, 'v1/tunnel.js'), 'utf8');
  if (!tunnel.includes('RENDEZVOUS_ORIGIN') || !tunnel.includes('RENDEZVOUS_HOST')) problems.push('v1/tunnel.js: rendezvous patch missing');
  const bridge = await readFile(join(outDir, 'js/net/tunnelBridge.js'), 'utf8');
  if (!bridge.includes("import(new URL('v1/tunnel.js', document.baseURI).href)")) problems.push('js/net/tunnelBridge.js: tunnel import patch missing');
  if (!bridge.includes("'retry.html?r='")) problems.push('js/net/tunnelBridge.js: reconnect redirect patch missing');
  if (!(await readFile(join(outDir, 'js/app.js'), 'utf8')).includes('if (true) {\n            await this._initPlayerMode();')) problems.push('js/app.js: guest-mode patch missing');
  if (!index.includes(`?v=${MIRROR_VERSION}`)) problems.push('index.html: mirror version stamp missing');
  const joinView = await readFile(join(outDir, 'js/ui/PlayerJoinView.js'), 'utf8');
  if (!joinView.includes("from '../../pin-ban.js'")) problems.push('js/ui/PlayerJoinView.js: shared ban module import missing');
  if (!joinView.includes('async refresh() {\n        if (cpIsBanned())')) problems.push('js/ui/PlayerJoinView.js: ban check in refresh missing');
  if (!joinView.includes('_renderJoin() {\n        if (cpIsBanned())')) problems.push('js/ui/PlayerJoinView.js: ban check on join screen missing');
  if (!joinView.includes("joinBtn.addEventListener('click', async () => {\n            if (cpIsBanned())")) problems.push('js/ui/PlayerJoinView.js: ban check on join click missing');
  if (!joinView.includes('_renderBanned()')) problems.push('js/ui/PlayerJoinView.js: banned screen missing');
  if (joinView.includes("'cloudplay_ban_v1'")) problems.push('js/ui/PlayerJoinView.js: ban policy duplicated instead of imported');
  const banModule = await readFile(join(outDir, 'pin-ban.js'), 'utf8');
  if (!banModule.includes('export function isBanned()') || !banModule.includes("'cloudplay_ban_v1'") || !banModule.includes("body.error === 'invalid_pin'")) problems.push('pin-ban.js: ban policy module missing or changed');
  let locale = null;
  try {
    locale = JSON.parse(await readFile(join(outDir, 'locales/en.json'), 'utf8'));
  } catch {
    problems.push('locales/en.json: invalid JSON');
  }
  if (locale && (!locale.player || typeof locale.player.bannedTitle !== 'string' || typeof locale.player.pinWrongLeft !== 'string' || typeof locale.player.pinWrongLeftLocked !== 'string')) {
    problems.push('locales/en.json: ban strings missing');
  }
  const retry = await readFile(join(outDir, 'retry.html'), 'utf8');
  if (!retry.includes("var target = 'index.html?r=' + Date.now() + location.hash")) problems.push('retry.html: retry target missing');
  if (!retry.includes("from './pin-ban.js'") || !retry.includes('You are banned')) problems.push('retry.html: ban check missing');
  if (problems.length) throw new Error(`Mirror verification failed:\n  ${problems.join('\n  ')}`);
}

async function main() {
  try {
    const info = await stat(join(frontendDir, 'index.html'));
    if (!info.isFile()) throw new Error('not a file');
  } catch {
    throw new Error(`MoonlightWeb frontend not found at ${frontendDir}. Set MW_FRONTEND to its path.`);
  }

  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });
  await cp(frontendDir, outDir, { recursive: true });

  // The mirror only ever uses the guest page.
  await rm(join(outDir, 'owner-handoff.html'), { force: true });

  const files = await walk(outDir);
  let rewritten = 0;
  for (const file of files) {
    const rel = relative(outDir, file).split(sep).join('/');
    if (rel.endsWith('.png') || rel.endsWith('.woff2') || rel.endsWith('.ico') || rel.endsWith('.webp') || rel.endsWith('.txt')) continue;
    if (rel.startsWith('assets/dev/')) continue;
    let text = await readFile(file, 'utf8');
    const original = text;
    if (rel.endsWith('.html')) text = rewriteHtml(text);
    else if (rel.endsWith('.css')) text = rewriteCss(text);
    else if (rel.endsWith('.js')) {
      text = rewriteJs(text);
      if (PATCHED_JS[rel]) text = PATCHED_JS[rel](text);
    } else if (rel === 'locales/en.json') {
      text = patchLocaleEn(text);
    } else if (rel.endsWith('.webmanifest')) {
      text = text.replace('"start_url": "/"', '"start_url": "./"').replace('"scope": "/"', '"scope": "./"');
    }
    if (text !== original) {
      await writeFile(file, text);
      rewritten += 1;
    }
  }

  // Rendezvous bootstrap modules used by the client (the pair the host speaks).
  await mkdir(join(outDir, 'v1'), { recursive: true });
  const v1Sources = {};
  for (const name of ['tunnel.js', 'pairing.js']) {
    const url = `https://stream.moonlightweb.top/v1/${name}`;
    const res = await fetch(url, { headers: { accept: '*/*' } });
    if (!res.ok) throw new Error(`Could not download ${url}: HTTP ${res.status}`);
    const source = await res.text();
    v1Sources[name] = { source, sha: createHash('sha256').update(source).digest('hex') };
    await writeFile(join(outDir, 'v1', name), name === 'tunnel.js' ? patchTunnel(source) : source);
  }

  // Bridge service worker (scope: /mw/), the shared PIN-ban policy and the reconnecting page.
  await writeFile(join(outDir, 'sw.js'), await readFile(swSource, 'utf8'));
  await writeFile(join(outDir, 'pin-ban.js'), await readFile(pinBanSource, 'utf8'));
  await writeFile(join(outDir, 'retry.html'), RETRY_HTML);

  await verifyMirror();

  await writeFile(
    join(outDir, 'NOTICE.md'),
    [
      '# MoonlightWeb client mirror',
      '',
      'The files in this folder are the MoonlightWeb web client, copied from the',
      'installed MoonlightWeb application so the guest player can run inside this',
      'site. MoonlightWeb is Copyright (C) 2026 Bruno Martin and licensed under the',
      'GNU General Public License, version 3 or later.',
      '',
      'Changes made for this site (regenerated by `site/scripts/sync-mw-mirror.mjs`):',
      '',
      '- Root-absolute asset, locale and `/api/` URLs are prefixed at runtime with the `/mw/` base path.',
      '- The client always uses guest mode, and its guest log/error endpoints.',
      '- `v1/tunnel.js` and `v1/pairing.js` are the published rendezvous bootstrap',
      `  files from https://stream.moonlightweb.top/v1/ (sha256 ${v1Sources['tunnel.js'].sha},`,
      `  ${v1Sources['pairing.js'].sha}). The tunnel\'s rendezvous origin and STUN host point at`,
      `  ${RENDEZVOUS_HOST}.`,
      '- `sw.js` is replaced by this site\'s bridge worker, adapted from MoonlightWeb\'s `sw.js`.',
      '- `pin-ban.js` is copied from `site/src/pin-ban.js`: the shared PIN-ban policy',
      '  (wrong-PIN counter, ban record and cookie), imported by `js/ui/PlayerJoinView.js`',
      '  and by `retry.html`. English ban messages are added to `locales/en.json`;',
      '  other languages fall back to them.',
      '- Owner pages and installer bootstrap files are not used.',
      '',
    ].join('\n'),
  );

  console.log(`MoonlightWeb mirror written to ${outDir}`);
  console.log(`Files: ${files.length}, rewritten: ${rewritten}, tunnel.js sha256: ${v1Sources['tunnel.js'].sha.slice(0, 16)}…, pairing.js sha256: ${v1Sources['pairing.js'].sha.slice(0, 16)}…`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
