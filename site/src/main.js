import vault from './vault.json';
import { aadFor, VAULT_VERSION } from './vault-format.js';
import { BAN_KEY, BAN_EVENT, isBanned } from './pin-ban.js';
import './style.css';

const AUTO_LOCK_MS = 10 * 60 * 1000;
const app = document.querySelector('#app');

const state = {
  view: 'locked',
  busy: false,
  error: '',
  status: '',
  unlocked: null,
  lockTimer: null,
  lastActivityAt: 0,
  player: {
    open: false,
    status: 'idle',
    message: '',
    url: '',
  },
};

let bridgeWorkerPromise = null;

const icons = {
  pad: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7.5 7.5h9a4.5 4.5 0 0 1 4.4 5.4l-.8 4a2.6 2.6 0 0 1-4.5 1.3L14.2 16.8H9.8l-1.4 1.4a2.6 2.6 0 0 1-4.5-1.3l-.8-4a4.5 4.5 0 0 1 4.4-5.4Z"/><path d="M8.2 10.2v4M6.2 12.2h4"/><circle cx="15.6" cy="11.2" r=".9" fill="currentColor" stroke="none"/><circle cx="17.8" cy="13.2" r=".9" fill="currentColor" stroke="none"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/><circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/></svg>`,
  unlock: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 7.5-2"/><circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/></svg>`,
  eye: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.7"/></svg>`,
  eyeOff: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4l16 16M9.9 5.8A10.5 10.5 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16 16 0 0 1-3.2 4M6.2 7.5A16 16 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.3 0 2.5-.3 3.6-.7M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>`,
  arrow: `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>`,
  copy: `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>`,
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => {
    const map = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    return map[char];
  });
}

function fromBase64(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function deriveKey(password, kdf) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./kdf.worker.js', import.meta.url), { type: 'module' });
    const salt = fromBase64(kdf.salt);
    worker.onmessage = (event) => {
      worker.terminate();
      if (event.data?.ok) resolve(new Uint8Array(event.data.key));
      else reject(new Error('Key derivation failed'));
    };
    worker.onerror = () => {
      worker.terminate();
      reject(new Error('Key derivation failed'));
    };
    worker.postMessage(
      {
        password,
        salt: salt.buffer,
        memoryKiB: kdf.memoryKiB,
        iterations: kdf.iterations,
        parallelism: kdf.parallelism,
        hashLength: kdf.hashLength,
      },
      [salt.buffer],
    );
  });
}

function validPlayUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && /^#t=[A-Za-z0-9_-]{20,}$/.test(url.hash);
  } catch {
    return false;
  }
}

async function decryptVault(password) {
  if (!globalThis.crypto?.subtle) throw new Error('Web Crypto is not available');
  const { kdf, cipher, version } = vault;
  if (version !== VAULT_VERSION || kdf?.algorithm !== 'argon2id' || cipher?.algorithm !== 'AES-256-GCM') {
    throw new Error('Unsupported vault');
  }

  const rawKey = await deriveKey(password, kdf);
  const key = await globalThis.crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['decrypt']);
  rawKey.fill(0);

  let plain;
  try {
    plain = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: fromBase64(cipher.iv),
        additionalData: aadFor(vault),
        tagLength: 128,
      },
      key,
      fromBase64(cipher.ciphertext),
    );
  } catch {
    const error = new Error('Incorrect password');
    error.code = 'AUTH_FAILED';
    throw error;
  }

  const data = JSON.parse(new TextDecoder().decode(plain));
  const validPin = typeof data.pin === 'string' && /^[0-9]{6}$/.test(data.pin);
  if (data.schema !== 2 || !validPlayUrl(data.playUrl) || !validPin) {
    throw new Error('Vault payload is invalid');
  }
  return data;
}

function brandMark() {
  return `<div class="brand"><span class="brand-mark">${icons.pad}</span><span class="brand-name">CLOUD<span>//</span>PLAY</span></div>`;
}

function focusPassword() {
  const input = document.querySelector('#password');
  if (input) input.focus({ preventScroll: true });
}

function setNotice(message) {
  const notice = document.querySelector('#notice');
  if (notice) notice.textContent = message;
}

function clearLockTimer() {
  if (state.lockTimer) {
    clearTimeout(state.lockTimer);
    state.lockTimer = null;
  }
}

function armLockTimer() {
  clearLockTimer();
  if (state.view !== 'unlocked') return;
  // The player runs in its own frame, so activity inside it never reaches this
  // page. Keep the unlocked session alive while the player is open.
  if (state.player.open) return;
  const remaining = Math.max(0, AUTO_LOCK_MS - (Date.now() - state.lastActivityAt));
  state.lockTimer = setTimeout(() => {
    lockNow('Locked after 10 minutes of inactivity.');
  }, remaining);
}

function noteActivity() {
  state.lastActivityAt = Date.now();
  armLockTimer();
}

function lockIfIdle() {
  if (state.view !== 'unlocked') return false;
  if (state.player.open) return false;
  if (Date.now() - state.lastActivityAt < AUTO_LOCK_MS) return false;
  lockNow('Locked after 10 minutes of inactivity.');
  return true;
}

function showBanned() {
  clearLockTimer();
  teardownPlayer();
  state.lastActivityAt = 0;
  if (state.unlocked) {
    state.unlocked.playUrl = '';
    state.unlocked.pin = '';
    state.unlocked = null;
  }
  state.view = 'banned';
  state.busy = false;
  state.error = '';
  state.status = '';
  render();
}

function lockNow(message = '') {
  if (isBanned()) {
    showBanned();
    return;
  }
  clearLockTimer();
  teardownPlayer();
  state.lastActivityAt = 0;
  if (state.unlocked) {
    state.unlocked.playUrl = '';
    state.unlocked.pin = '';
    state.unlocked = null;
  }
  state.view = 'locked';
  state.busy = false;
  state.error = '';
  state.status = message;
  render();
  focusPassword();
}

function lockedTemplate() {
  const message = state.error || state.status;
  return `
    <main class="shell">
      <section class="card" aria-labelledby="page-title">
        ${brandMark()}
        <div class="eyebrow"><span class="pulse-dot"></span>Private cloud stream</div>
        <h1 id="page-title">Your Roblox.<br><span class="grad">Any screen.</span></h1>
        <p class="lede">This cloud PC is private. Enter the password to decrypt the play link and PIN.</p>

        <form id="unlock-form" class="unlock-form" novalidate>
          <label class="field-label" for="password">Site password</label>
          <div class="field-wrap">
            <input
              id="password"
              name="password"
              type="password"
              class="field-input"
              placeholder="Enter password"
              autocomplete="off"
              autocapitalize="none"
              autocorrect="off"
              spellcheck="false"
              maxlength="256"
              aria-invalid="${state.error ? 'true' : 'false'}"
              aria-describedby="form-message"
              ${state.busy ? 'disabled' : ''}
            />
            <button
              type="button"
              id="toggle-password"
              class="field-toggle"
              aria-label="Show password"
              ${state.busy ? 'disabled' : ''}
            >${icons.eye}</button>
          </div>
          <p id="form-message" class="form-msg${state.error ? ' is-error' : ''}" role="${state.error ? 'alert' : 'status'}">${escapeHtml(message)}</p>
          <button id="unlock-btn" class="btn btn-primary btn-block" type="submit" ${state.busy ? 'disabled' : ''}>
            ${state.busy ? '<span class="spinner" aria-hidden="true"></span><span>Deriving key…</span>' : `<span>Unlock stream</span>${icons.arrow}`}
          </button>
        </form>

        <div class="security-strip">
          <span class="security-icon">${icons.lock}</span>
          <span>Sealed with Argon2id + AES-256-GCM</span>
        </div>
      </section>
      <p class="footnote">Streams go directly from the host PC to your browser over encrypted WebRTC.</p>
    </main>
  `;
}

function bannedTemplate() {
  return `
    <main class="shell">
      <section class="card" aria-labelledby="page-title">
        ${brandMark()}
        <div class="eyebrow"><span class="pulse-dot"></span>Access blocked</div>
        <h1 id="page-title">You are <span class="grad">banned.</span></h1>
        <p class="lede">You entered the wrong PIN 3 times. This browser can no longer use this site.</p>
        <div class="security-strip">
          <span class="security-icon">${icons.lock}</span>
          <span>Contact the owner if you think this is a mistake</span>
        </div>
      </section>
      <p class="footnote">The ban is kept in this browser.</p>
    </main>
  `;
}

function unlockedTemplate() {
  const { pin } = state.unlocked;
  const safePin = escapeHtml(pin);
  return `
    <main class="shell shell--wide">
      <section class="card card--unlocked" aria-labelledby="page-title">
        <header class="card-head">
          ${brandMark()}
          <span class="pill"><span class="pulse-dot"></span>Unlocked</span>
        </header>

        <div class="eyebrow">Access granted</div>
        <h1 id="page-title">Launch <span class="grad">Roblox.</span></h1>
        <p class="lede">This private guest link opens only Roblox on the host PC. Nothing else on that PC is shared.</p>

        <ol class="steps">
          <li class="step">
            <span class="step-num">1</span>
            <div class="step-body">
              <h2>Open the player</h2>
              <p>The stream opens inside this page, so the address bar stays on this site. The link is tied to one browser, so do not share it.</p>
              <div class="btn-row">
                <button class="btn btn-primary" id="open-stream" type="button">${icons.unlock}<span>Open player</span></button>
                <button class="btn btn-ghost btn-small" id="copy-link" type="button">${icons.copy}<span>Copy link</span></button>
              </div>
            </div>
          </li>
          <li class="step">
            <span class="step-num">2</span>
            <div class="step-body">
              <h2>Enter your PIN</h2>
              <p>When the page asks for your 6-digit PIN, type <code class="pin-code">${safePin}</code>.</p>
              <p class="step-warn">You have 3 tries. After 3 wrong PINs, this browser is banned from the site.</p>
              <button class="btn btn-secondary btn-small" id="copy-pin" type="button">${icons.copy}<span>Copy PIN</span></button>
            </div>
          </li>
          <li class="step">
            <span class="step-num">3</span>
            <div class="step-body">
              <h2>Start Roblox and play</h2>
              <p>Press <strong>Start and join</strong>. Roblox opens on the host's own virtual screen. Only the Roblox stream is shared with you.</p>
            </div>
          </li>
        </ol>

        <footer class="card-foot">
          <p id="notice" class="notice" role="status">Decrypted only in this tab · Auto-locks after 10 min</p>
          <button class="btn btn-ghost btn-small" id="lock-btn" type="button">${icons.lock}<span>Lock now</span></button>
        </footer>
      </section>
    </main>
  `;
}

function render() {
  app.innerHTML =
    state.view === 'unlocked' && state.unlocked
      ? unlockedTemplate()
      : state.view === 'banned'
        ? bannedTemplate()
        : lockedTemplate();
  bindEvents();
}

function bindEvents() {
  if (state.view === 'banned') return;
  if (state.view !== 'unlocked') {
    const form = document.querySelector('#unlock-form');
    const toggle = document.querySelector('#toggle-password');
    const input = document.querySelector('#password');

    toggle?.addEventListener('click', () => {
      if (!input) return;
      const showing = input.type === 'text';
      input.type = showing ? 'password' : 'text';
      toggle.innerHTML = showing ? icons.eye : icons.eyeOff;
      toggle.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
      input.focus({ preventScroll: true });
    });

    input?.addEventListener('input', () => {
      if (!state.error) return;
      state.error = '';
      const message = document.querySelector('#form-message');
      if (message) {
        message.textContent = '';
        message.classList.remove('is-error');
        message.setAttribute('role', 'status');
      }
      input.setAttribute('aria-invalid', 'false');
    });

    form?.addEventListener('submit', handleUnlock);
    return;
  }

  document.querySelector('#copy-link')?.addEventListener('click', copyLink);
  document.querySelector('#copy-pin')?.addEventListener('click', copyPin);
  document.querySelector('#lock-btn')?.addEventListener('click', () => lockNow('Locked. Enter the password to unlock again.'));
  document.querySelector('#open-stream')?.addEventListener('click', () => {
    openPlayer();
  });
}

function parsePlayLink(playUrl) {
  try {
    const url = new URL(playUrl);
    const hostId = url.pathname.replace(/^\/+|\/+$/g, '');
    const token = new URLSearchParams(url.hash.replace(/^#/, '')).get('t') || '';
    if (!/^[0-9a-z]{26}$/.test(hostId) || !/^[A-Za-z0-9_-]{20,}$/.test(token)) return null;
    return { hostId, token };
  } catch {
    return null;
  }
}

async function waitForWorkerActivation(registration) {
  if (registration.active) return registration.active;
  const worker = registration.installing || registration.waiting;
  if (!worker) throw new Error('The player service worker did not start.');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The player service worker did not activate.')), 15000);
    const check = () => {
      if (worker.state === 'activated') {
        clearTimeout(timer);
        resolve();
      } else if (worker.state === 'redundant') {
        clearTimeout(timer);
        reject(new Error('The player service worker failed to install.'));
      }
    };
    worker.addEventListener('statechange', check);
    check();
  });
  return registration.active || worker;
}

function ensureBridgeWorker() {
  if (!('serviceWorker' in navigator)) {
    return Promise.reject(new Error('This browser cannot run the embedded player.'));
  }
  if (!bridgeWorkerPromise) {
    bridgeWorkerPromise = (async () => {
      const registration = await navigator.serviceWorker.register(new URL('mw/sw.js', document.baseURI).href, {
        scope: new URL('mw/', document.baseURI).href,
        updateViaCache: 'none',
      });
      await waitForWorkerActivation(registration);
      return registration;
    })().catch((error) => {
      bridgeWorkerPromise = null;
      throw error;
    });
  }
  return bridgeWorkerPromise;
}

function teardownPlayer() {
  state.player.open = false;
  state.player.status = 'idle';
  state.player.message = '';
  state.player.url = '';
  document.querySelector('#player-layer')?.remove();
  document.body.classList.remove('player-open');
}

function closePlayer() {
  if (!state.player.open) return;
  teardownPlayer();
  if (state.view === 'unlocked') {
    state.lastActivityAt = Date.now();
    armLockTimer();
    setNotice('Player closed. Auto-locks after 10 min of inactivity.');
  }
}

function renderPlayerLayer() {
  let layer = document.querySelector('#player-layer');
  if (!state.player.open) {
    layer?.remove();
    document.body.classList.remove('player-open');
    return;
  }
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'player-layer';
    layer.className = 'player-layer';
    layer.setAttribute('role', 'dialog');
    layer.setAttribute('aria-modal', 'true');
    layer.setAttribute('aria-label', 'Cloud player');
    document.body.appendChild(layer);
  }
  document.body.classList.add('player-open');
  const statusText = state.player.status === 'error' ? escapeHtml(state.player.message) : state.player.status === 'ready' ? 'Embedded player · staying on this site' : 'Starting embedded player…';
  layer.innerHTML = `
    <div class="player-bar">
      ${brandMark()}
      <div class="player-bar-actions">
        <span class="player-state" role="status">${statusText}</span>
        <button class="btn btn-ghost btn-small" id="close-player" type="button">Close player</button>
      </div>
    </div>
    <div class="player-stage">
      ${
        state.player.status === 'ready'
          ? `<iframe id="player-frame" class="player-frame" title="MoonlightWeb guest player" src="${escapeHtml(state.player.url)}" allow="fullscreen; autoplay; encrypted-media; picture-in-picture; microphone; camera"></iframe>`
          : `<div class="player-loading${state.player.status === 'error' ? ' is-error' : ''}">${state.player.status === 'error' ? statusText : '<span class="spinner" aria-hidden="true"></span><span>Starting embedded player…</span>'}</div>`
      }
    </div>
  `;
  layer.querySelector('#close-player')?.addEventListener('click', closePlayer);
}

async function openPlayer() {
  if (isBanned()) {
    showBanned();
    return;
  }
  if (!state.unlocked || state.player.open) return;
  noteActivity();
  const link = parsePlayLink(state.unlocked.playUrl);
  if (!link) {
    setNotice('The play link is invalid. Re-seal the vault.');
    return;
  }
  state.player.open = true;
  state.player.status = 'loading';
  state.player.message = '';
  state.player.url = '';
  clearLockTimer();
  renderPlayerLayer();
  try {
    await ensureBridgeWorker();
    if (isBanned()) {
      showBanned();
      return;
    }
    if (!state.player.open) return;
    const frameUrl = new URL('mw/', document.baseURI);
    frameUrl.hash = `${link.hostId}&t=${link.token}`;
    state.player.url = frameUrl.href;
    state.player.status = 'ready';
    renderPlayerLayer();
    setNotice('Player open · auto-lock paused until you close it');
  } catch (error) {
    if (!state.player.open) return;
    state.player.status = 'error';
    state.player.message = error?.message || 'The embedded player could not start.';
    renderPlayerLayer();
  }
}

async function handleUnlock(event) {
  event.preventDefault();
  if (isBanned()) {
    showBanned();
    return;
  }
  if (state.busy) return;

  const input = document.querySelector('#password');
  const password = input?.value ?? '';
  if (!password) {
    state.error = 'Enter the password first.';
    render();
    focusPassword();
    return;
  }

  state.busy = true;
  state.error = '';
  state.status = '';
  render();

  await new Promise((resolve) => {
    requestAnimationFrame(() => setTimeout(resolve, 50));
  });

  try {
    const payload = await decryptVault(password);
    if (isBanned()) {
      // Another tab or the player banned this browser while the key was derived.
      payload.playUrl = '';
      payload.pin = '';
      showBanned();
      return;
    }
    state.unlocked = payload;
    state.view = 'unlocked';
    state.busy = false;
    state.error = '';
    state.status = '';
    state.lastActivityAt = Date.now();
    render();
    armLockTimer();
  } catch (err) {
    state.busy = false;
    state.error =
      err?.code === 'AUTH_FAILED'
        ? 'Incorrect password. Check it and try again.'
        : 'This browser could not unlock the vault. Reload the page or try a current browser.';
    render();
    focusPassword();
  }
}

async function copyLink() {
  if (!state.unlocked) return;
  noteActivity();
  try {
    await navigator.clipboard.writeText(state.unlocked.playUrl);
    setNotice('Play link copied.');
  } catch {
    setNotice('Copy did not work here. Use Open player instead.');
  }
}

async function copyPin() {
  if (!state.unlocked) return;
  noteActivity();
  try {
    await navigator.clipboard.writeText(state.unlocked.pin);
    setNotice('PIN copied.');
  } catch {
    setNotice('Copy did not work here. Type the PIN shown above.');
  }
}

['pointerdown', 'keydown', 'touchstart'].forEach((name) => {
  window.addEventListener(name, () => {
    if (state.view === 'unlocked') noteActivity();
  }, { passive: true });
});

document.addEventListener('visibilitychange', () => {
  if (isBanned()) {
    if (state.view !== 'banned') showBanned();
    return;
  }
  if (state.view !== 'unlocked') return;
  if (document.hidden) {
    clearLockTimer();
  } else if (!lockIfIdle()) {
    armLockTimer();
  }
});

window.addEventListener('pagehide', () => {
  if (state.view === 'unlocked') lockNow('');
});

window.addEventListener('pageshow', (event) => {
  if (event.persisted && state.view === 'unlocked') {
    lockNow('Locked. Enter the password to unlock again.');
  }
});

window.addEventListener('message', (event) => {
  // The embedded player tells the site shell when its PIN screen bans this browser.
  if (event.origin !== location.origin) return;
  if (event.data && event.data.type === BAN_EVENT && isBanned()) showBanned();
});

window.addEventListener('storage', (event) => {
  if (event.key === BAN_KEY && isBanned()) showBanned();
});

if (isBanned()) state.view = 'banned';
render();
