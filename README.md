# Roblox Cloud Play

Streams Roblox from this Windows PC to one remote browser. A static GitHub Pages site guards the play link and PIN with a password-sealed vault. The visitor gets the Roblox app on a virtual display and nothing else: no desktop, no app library, no other apps, no files or settings.

## How it works

```text
Browser on GitHub Pages
  └─ password → Argon2id → AES-256-GCM unlock
       └─ private play link + 6-digit PIN
            └─ embedded player frame on the same GitHub Pages origin
                 └─ MoonlightWeb guest client (service-worker bridge → HTTPS signalling + WebRTC tunnel)
                      └─ Roblox host app on the virtual display (Roblox only, one browser)
```

- **Host:** MoonlightWeb 0.5.1 on this PC. It captures and encodes the PC on the RTX 4050 and streams directly to the browser over WebRTC.
- **Gate:** `site/` is a static Vite site. The play link (link + `#t=` token) and its 6-digit PIN are stored only as ciphertext in `site/src/vault.json` (payload schema 2). Argon2id (128 MiB, 5 iterations, 1 lane) derives the key; AES-256-GCM with a random salt, random IV and authenticated metadata seals the vault. The KDF settings and metadata format live in `site/src/vault-format.js`, shared by the browser and the sealer. The site password is never stored in the repository or built site.
- **Embedded player:** **Open player** shows the MoonlightWeb guest page in a full-screen frame on the same GitHub Pages origin, so the address bar stays on the site and no `workers.dev` page is embedded. The frame loads a same-site copy of MoonlightWeb's web client from `site/public/mw/` (served by GitHub Pages). A service worker scoped to `/mw/` (`site/scripts/mw-bridge-sw.js`) hands the client's `/api/` and `/version.json` requests to the page, which carries them over the MoonlightWeb WebRTC tunnel. Signalling and STUN use `stream.moonlightweb.top`; video and input stay peer-to-peer. Scramjet-style page proxying cannot carry this page because MoonlightWeb's bootstrap needs its own service worker at the origin root. If the host PC does not answer, the frame shows a small reconnecting page and tries again every 5 seconds. The client files are copied and adjusted by `site/scripts/sync-mw-mirror.mjs` (GPLv3; notice in `site/public/mw/NOTICE.md`).
- **PIN ban:** the embedded player counts wrong PIN answers from the host. After 3 wrong PINs in one browser, that browser is banned: the site shows a ban card instead of the password form, the embedded player shows a ban screen instead of the PIN screen, and the reconnecting page stops retrying. The policy lives in `site/src/pin-ban.js`; the mirror script copies it to `site/public/mw/pin-ban.js`, so the site shell, the embedded player and the reconnecting page read the same keys, cookie and checks. The ban is stored in `localStorage` (`cloudplay_ban_v1`) and a `cloudplay_ban` cookie. The site shell also listens for the ban from another tab or from the embedded player, and a stale Join screen stops on a ban. MoonlightWeb itself locks an invitation for 30 seconds after 3 wrong PINs and counts the wrong PINs in the invitation; the site ban starts at the same 3 wrong PINs and does not expire. While the guard is running on the host, it revokes the invitation when MoonlightWeb has recorded 3 wrong PINs, so clearing site data or using another browser does not restore access: the guest needs a newly sealed invitation. A correct PIN resets MoonlightWeb's wrong-PIN count for the invitation, and the count resets when the invitation is activated again.
- **Guest invitation:** `npm run seal` mints a MoonlightWeb invitation on player slot 2. The invitation is bound to the **Roblox** host app card (id 2002, virtual display), grants keyboard + mouse + gamepad control (HID passthrough off), has no expiry, and works for one browser: the first browser that enters the PIN gets a guest cookie tied to the invitation. The visitor never signs in to MoonlightWeb, never sees the host app list, and cannot call host or admin APIs with the guest cookie. Joining starts Roblox automatically (cold start) on the MoonlightWeb virtual display.
- **Roblox guard:** `host/roblox-guard.cs` is a small resident desktop program. It starts at logon and waits idle. While MoonlightWeb's virtual display ("VDD by MTT", device `MTT1337`) is active, the guard:
  - covers the virtual display with "Starting Roblox..." until the Roblox window appears;
  - puts the Roblox window in borderless, topmost fullscreen on that display and keeps it there;
  - blocks **injected (remote) escape shortcuts** only: left/right Windows key, Alt+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc, Alt+F4, Alt+Enter, Alt+Space, F11, Apps key, Print Screen. Physical keys at the PC are never blocked;
  - drops injected keys while any other window has focus, so remote typing cannot reach the owner's apps;
  - blocks injected mouse button presses and wheel events unless the window under the pointer belongs to Roblox or to the guard cover, so remote clicks cannot reach the owner's windows, taskbar, Start menu or notifications. Physical mouse input is never blocked;
  - takes the virtual display back on every tick (about 0.15 s) if another window gets focus there: app windows are minimized, and focus goes back to Roblox or the cover. The owner's windows on a physical screen are not touched;
  - if Roblox closes while the stream is still connected, shows "Roblox closed. Leave the stream page to end your session." and keeps blocking remote input until the stream ends;
  - closes Roblox when the virtual display goes away (stream ended);
  - watches MoonlightWeb's sharing board: if a shared player stream runs for more than 8 seconds without the Roblox virtual display (for example, a guest joined a stream the owner started locally on the desktop), the guard deactivates that player slot. This is a fail-closed backstop and revokes the invitation until it is sealed again;
  - watches MoonlightWeb's share state (`%APPDATA%\MoonlightWeb\MoonlightWeb\share.json`: `slots[].activation.pinFailures`) and, when an active invitation has 3 or more wrong PINs, deactivates that player slot within about 1 second. The PIN lockout (30 seconds after 3 wrong PINs) gives the guard time to revoke before another PIN try is accepted. The invitation stays off until it is sealed again. This rule depends on MoonlightWeb 0.5.1's `share.json` layout: check `guard.log` for `share watch: pin watch connected` at guard start, and for a repeated `share watch: pin watch cannot read ...` warning if the file or field is unavailable (for example after a MoonlightWeb update).

## Use the site

1. Open the GitHub Pages URL.
2. Enter the site password.
3. Click **Open player**. The guest page opens inside this page, on the same site. Use **Copy link** only if you need the link in another browser; it is tied to one browser, so do not share it.
4. When the guest page asks for the PIN, type the 6-digit PIN shown on the site (or click **Copy PIN**). You get 3 tries. Three wrong PINs ban this browser from the site, and the guard on the host (when it is running) revokes the invitation (slot 2). To let the visitor in again, run `npm run seal` and push the new site.
5. Press **Start and join**. Roblox opens on the host's virtual display. Pick a game and play.
6. Click **Close player** above the frame to end the stream and return to the site card.

Only the visitor should open the player and enter the PIN. The first browser that enters the PIN binds the invitation: if the owner tests it in their own browser, the visitor sees **Invitation already used** and the vault must be sealed again.

The unlocked tab shows the PIN until you press **Lock now**, reload, leave the page, or stay idle for 10 minutes. Auto-lock pauses while the player is open and starts again after you close it. The unlock is held only in that tab's memory.

## Update the embedded MoonlightWeb client

The player mirror in `site/public/mw/` is generated from the MoonlightWeb frontend installed on this PC (`C:\Program Files\MoonlightWeb\frontend`) plus the published transport files at `https://stream.moonlightweb.top/v1/` (`tunnel.js` and `pairing.js`). When MoonlightWeb is updated, regenerate the mirror, check the diff, and push:

```bash
cd site
node scripts/sync-mw-mirror.mjs
npm run build
```

Set `MW_FRONTEND` to another path if the frontend is installed elsewhere. The script keeps MoonlightWeb's GPLv3 notices, copies `site/src/pin-ban.js` into the mirror, re-applies the site patches (the PIN-screen and Join-screen ban checks, the ban screen, the wrong-PIN counter, the ban check on the reconnecting page, and the English ban messages), checks the rewrites it made, and writes `site/public/mw/NOTICE.md` with the source hashes. The mirror contains no play link, token, PIN, or host identifier. If MoonlightWeb's rendezvous host changes, update `RENDEZVOUS_ORIGIN`/`RENDEZVOUS_HOST` in `site/scripts/sync-mw-mirror.mjs` and `site/scripts/mw-bridge-sw.js`, then regenerate the mirror and rebuild the site.

## Host setup on this PC

- MoonlightWeb is installed at `C:\Program Files\MoonlightWeb` with a logon autostart task and firewall rule.
- Internet Access is enabled. The remote entry link is managed by MoonlightWeb's rendezvous service and is not stored on the site; only the invitation link is sealed in the vault.
- UPnP is turned off because the router did not expose a usable UPnP gateway. The host uses direct WebRTC with STUN.
- Certificate login is **disabled** (`cert_auth_enabled: false`). The old certificate token, browser sessions and certificate auth were revoked when the guest-invitation flow was set up. Admin access works only from this PC at `https://localhost`; remote admin stays off.
- **Several devices on one stream** is **disabled** (`multi_session_enabled: false` in `server.json`, which needs a MoonlightWeb restart to take effect). A device signed in to MoonlightWeb cannot join a stream running on this PC. This setting is file-only and is not shown on the admin page.
- **Apps on this PC** lists only **Roblox**. Steam Big Picture was removed and dismissed. The Roblox card runs `host/launch-roblox.cmd`, which finds the newest `RobloxPlayerBeta.exe` under `%LOCALAPPDATA%\Roblox\Versions`, compiles the guard if `%LOCALAPPDATA%\RobloxCloudPlay\roblox-guard.exe` is missing, starts the guard, waits until the guard process is running, and only then starts Roblox. If the guard is missing or does not start, the script exits and Roblox does not start.
- The guard is installed at `%LOCALAPPDATA%\RobloxCloudPlay\roblox-guard.exe` and starts at logon from the `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `RobloxGuard`. It is a normal program in the signed-in desktop session, not a Windows service. Its log is `%LOCALAPPDATA%\RobloxCloudPlay\guard.log`.
- To rebuild the guard after editing `host/roblox-guard.cs`, compile it and restart the guard:

  ```bat
  taskkill /IM roblox-guard.exe /F
  C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /target:winexe /optimize+ /out:"%LOCALAPPDATA%\RobloxCloudPlay\roblox-guard.exe" host\roblox-guard.cs
  start "" "%LOCALAPPDATA%\RobloxCloudPlay\roblox-guard.exe"
  ```

- Admin page (this PC only): `https://localhost`
- Status from a terminal: `"C:\Program Files\MoonlightWeb\MoonlightWeb.exe" --status`

Keep this PC powered on, awake, and signed in while someone streams. MoonlightWeb starts at logon. Windows sleep disconnects the host. If outside connections fail, enable UPnP on the router (then turn UPnP back on in MoonlightWeb's Internet settings), or set up port forwarding as described in MoonlightWeb's documentation.

## Re-seal the vault (new play link + PIN)

Run this whenever the play link or PIN leaked, someone else needs access, an invitation was revoked (for example by the guard watchdog, the wrong-PIN guard, or Close in Admin), the visitor's browser lost its cookie, the owner entered the PIN in their own browser (which binds the invitation to that browser), or you want to rotate the invitation. Node.js 20+ is required.

```bash
cd site
npm install
read -s -p "Vault password: " VAULT_PASSWORD; echo
export VAULT_PASSWORD
npm run seal
unset VAULT_PASSWORD
npm run build
```

`npm run seal` talks to `https://127.0.0.1` on this PC. It refuses to seal unless:

- certificate login is off (`cert_auth_enabled === false`) and several devices on one stream is off (`multi_session_enabled === false`);
- Internet Access is online, the host is online, and no stream is running;
- **Apps on this PC** contains only Roblox and no other launcher card is listed;
- the sharing board has no shared stream running, and player slots 3, 4 and 5 are all `off`.

It then sets slot 2 permissions (keyboard + mouse + gamepad, HID off), activates slot 2 with the Roblox app and no expiry, checks that the invite is `full` access and that the link is a public `https://` guest link on the rendezvous origin, names the slot `Player`, and reads the slot 2 row back from the sharing board (state `shared`, name `Player`, access `full`, no expiry, keyboard + mouse + gamepad, HID off, not streaming). If any check fails after activation, it deactivates slot 2 and leaves `site/src/vault.json` unchanged. Only then does it encrypt `{ schema: 2, playUrl, pin }` with `VAULT_PASSWORD`. The password comes from the environment only and is never written to disk. The sealer never prints the link or PIN.

**Each run revokes the previous link and PIN** (slot 2 is activated again, which replaces the invitation) and mints a new pair. Commit the changed `site/src/vault.json` and push to `main` so GitHub Pages redeploys. The old site copy still shows the old encrypted link until the deploy finishes, but that link and PIN no longer work on the host as soon as `npm run seal` succeeds.

To cut off a visitor right now, deactivate the slot 2 invitation in MoonlightWeb Admin's Sharing panel (this ends the invitation and the guest's access), then run `npm run seal` and push when you want to hand out a new link.

## Security notes and limits

- GitHub Pages is static, so the password gate runs in the visitor's browser and the encrypted vault is public. Someone who downloads the site files can try password guesses offline; Argon2id with 128 MiB and 5 iterations makes each guess expensive, and the vault reveals nothing without the password. Use a strong, unique site password.
- Real access is enforced by MoonlightWeb on the host PC and by the guard, not by the site. The guest link and PIN alone allow only the bound Roblox app on the virtual display, through a cookie-bound guest session. The guest cookie cannot read `/api/hosts`, `/api/host-apps` or admin routes. Wrong PINs are rejected and rate-limited by MoonlightWeb.
- **Wrong-PIN ban: browser plus host.** GitHub Pages is static, so the page's ban is kept in the visitor's browser (site storage and a cookie): clearing site data, removing the cookie, or using another browser removes the page ban, and the MoonlightWeb page opened through **Copy link** on `stream.moonlightweb.top` does not read it. The host still counts every wrong PIN (MoonlightWeb locks the PIN for 30 seconds after 3, and refuses even the correct PIN during the lockout). While the guard is running, it reads that count from MoonlightWeb's share state and deactivates the slot once the active invitation has 3 wrong PINs. This takes about 1 second. So after 3 wrong PINs the invitation is revoked on the host, whatever the visitor does with browser data; a new link and PIN need `npm run seal` and a push. A correct PIN resets the invitation's wrong-PIN count. Revocation is fail-closed: a false alarm only ends the invitation and needs a new seal. The guard must be running (it starts at logon and `launch-roblox.cmd` starts it); without it only the browser-side ban and MoonlightWeb's 30-second lockout apply. Host-side revocation reads MoonlightWeb 0.5.1's `share.json` (`slots[].activation.pinFailures`). The guard logs `share watch: pin watch connected` at start and repeats a `share watch: pin watch cannot read ...` warning in `guard.log` every 5 minutes if it cannot read that file or field; in that case, until the guard is updated, only the browser-side ban and the lockout apply. A browser that cached the previous mirror files can keep the old PIN screen for up to about 10 minutes after a deploy.
- **One browser per invitation.** The first browser that enters the PIN binds the invitation. Clearing site data, using a private window, changing browsers, or opening the link on another device requires a fresh invitation: run `npm run seal` and redeploy.
- **Do not start a local stream on this host while the invitation is live.** MoonlightWeb lets an invited guest join a stream that is already running on the bound host, and its guest join path is not controlled by `multi_session_enabled`. If the owner starts a stream of another app or the desktop on this PC and the guest joins it, the guest is attached to that stream until the guard's share watchdog revokes the invitation after about 8 seconds. During those seconds the guest can see that stream. To recover, run `npm run seal` and redeploy. Stop local streams before sharing, and do not open Display 1 or the virtual display card in a browser while a guest link is active.
- **One keyboard focus.** Windows has one keyboard focus for the whole session. If you click a window on your physical screen while a guest plays, remote keys and remote mouse presses that would land on your windows are dropped (never delivered to your windows) until focus returns to Roblox. Remote keys reach only Roblox or the guard cover. If the owner physically presses Windows key or Alt+Tab, the guard does not block it; the Start menu or other window can appear on the virtual display (it is primary during a stream), but the guard takes the display back, minimizes app windows there, and ignores remote clicks aimed at it.
- The guard is a user-mode program in the signed-in desktop session. It is not a Windows service, and it does not stop the owner from using the PC. It cannot protect a stream that does not use the Roblox virtual display beyond revoking the invitation within about 8 seconds. It cannot stop an administrator-level process from changing it.
- If the owner wants to stream the virtual display itself (the "MoonlightWeb Virtual Display" card) instead of Roblox, the guard's cover appears on that stream; stop the guard first.
- An old MoonlightWeb certificate or session from before this setup is no longer valid. The repository contains only ciphertext; never commit the site password, the PIN, the play link, or `%APPDATA%\MoonlightWeb` contents.

## Deploy the site

The workflow in `.github/workflows/pages.yml` builds `site/` and deploys `site/dist` to GitHub Pages on every push to `main`.

To host it on another GitHub account or repository:

1. Push or import this project into that repository.
2. Open **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**.
3. Run the **Deploy GitHub Pages** workflow, or push to `main`.
4. Share the `https://<account>.github.io/<repo>/` URL.

`vite.config.js` uses `base: './'`, so the built site works at a user root, a repository subpath, or a custom domain. The repository contains only ciphertext, not the password or the play link and PIN. It is safe to make the repository public so free GitHub Pages can serve it.

## Project layout

```text
.github/workflows/pages.yml   Build and deploy the site to GitHub Pages
host/launch-roblox.cmd        Stable Roblox launcher; starts the guard, then Roblox
host/roblox-guard.cs          Resident desktop guard for virtual-display streams
site/
  scripts/seal-vault.mjs      Mint slot-2 Roblox guest invitation and seal the vault
  scripts/sync-mw-mirror.mjs  Rebuild site/public/mw from the installed MoonlightWeb client
  scripts/mw-bridge-sw.js     Service worker that relays /mw/api/ calls to the page tunnel
  public/mw/                  Same-site MoonlightWeb guest client mirror (generated, GPLv3)
  src/main.js                 Password gate, auto-lock, PIN ban screen, embedded player frame, play link + PIN UI
  src/pin-ban.js              Shared PIN-ban policy (copied into site/public/mw/pin-ban.js)
  src/vault-format.js         Shared KDF settings and authenticated metadata
  src/kdf.worker.js           Argon2id key derivation in a Web Worker
  src/style.css               Site styles
  src/vault.json              Encrypted payload (generated by npm run seal)
  package.json                Site scripts and dependencies
```
