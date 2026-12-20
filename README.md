# Roblox Cloud Play

Streams Roblox from this Windows PC to one remote browser. A static GitHub Pages site guards the play link and PIN with a password-sealed vault. The visitor gets the Roblox app on a virtual display and nothing else on the PC: no desktop, no app library, no other apps, no files or settings.

## How it works

```text
Browser on GitHub Pages
  └─ password → Argon2id → AES-256-GCM unlock
       └─ private play link + 6-digit PIN
            └─ MoonlightWeb guest invitation (HTTPS + WebRTC)
                 └─ Roblox host app on the virtual display (Roblox only, one browser)
```

- **Host:** MoonlightWeb 0.5.1 on this PC. It captures and encodes the PC on the RTX 4050 and streams directly to the browser over WebRTC.
- **Gate:** `site/` is a static Vite site. The play link (link + `#t=` token) and its 6-digit PIN are stored only as ciphertext in `site/src/vault.json` (payload schema 2). Argon2id (128 MiB, 5 iterations, 1 lane) derives the key; AES-256-GCM with a random salt, random IV and authenticated metadata seals the vault. The KDF settings and metadata format live in `site/src/vault-format.js`, shared by the browser and the sealer. The site password is never stored in the repository or built site.
- **Guest invitation:** `npm run seal` mints a MoonlightWeb invitation on player slot 2. The invitation is bound to the **Roblox** host app card (id 2002, virtual display), grants keyboard + mouse + gamepad control (HID passthrough off), has no expiry, and works for one browser: the first browser that enters the PIN gets a guest cookie tied to the invitation. The visitor never signs in to MoonlightWeb, never sees the host app list, and cannot call host or admin APIs with the guest cookie. Joining starts Roblox automatically ("cold start").
- **Roblox guard:** `host/roblox-guard.cs` is a small resident desktop program. It watches for MoonlightWeb's virtual display ("VDD by MTT", device `MTT1337`) and, while a virtual-display stream is active:
  - covers the virtual display with "Starting Roblox..." until the Roblox window appears;
  - puts the Roblox window in borderless, topmost fullscreen on that display and keeps it there;
  - blocks **injected (remote) escape shortcuts** only: left/right Windows key, Alt+Tab, Alt+Esc, Ctrl+Esc, Ctrl+Shift+Esc, Alt+F4, Alt+Enter, Alt+Space, F11, Apps key, Print Screen. Physical keys at the PC are never blocked;
  - drops injected keys while any other window has focus, so remote typing cannot reach the owner's apps, and takes the virtual display back if another window opens on it (it does not take focus from the owner's windows on a physical screen);
  - if Roblox closes while the stream is still connected, shows "Roblox closed. Leave the stream page to end your session." and keeps blocking remote escape keys until the stream ends;
  - closes Roblox when the virtual display goes away (stream ended).

## Use the site

1. Open the GitHub Pages URL.
2. Enter the site password.
3. Click **Open play link** (or **Copy link**) and use the browser you will play in. The link is tied to one browser, so do not share it.
4. When the MoonlightWeb page asks for the PIN, type the 6-digit PIN shown on the site (or click **Copy PIN**).
5. Press **Start and join**. Roblox opens on the host's virtual display. Pick a game and play.

The unlocked tab shows the PIN until you press **Lock now**, reload, leave the page, or stay idle for 10 minutes. The unlock is held only in that tab's memory.

## Host setup on this PC

- MoonlightWeb is installed at `C:\Program Files\MoonlightWeb` with a logon autostart task and firewall rule.
- Internet Access is enabled. The remote entry link is managed by MoonlightWeb's rendezvous service and is not stored on the site; only the invitation link is sealed in the vault.
- UPnP is turned off because the router did not expose a usable UPnP gateway. The host uses direct WebRTC with STUN.
- Certificate login is **disabled** (`cert_auth_enabled: false`). The old certificate token, browser sessions and certificate auth were revoked when the guest-invitation flow was set up. Admin access works only from this PC at `https://localhost`; remote admin stays off.
- **Apps on this PC** lists only **Roblox**. Steam Big Picture was removed and dismissed. The Roblox card runs `host/launch-roblox.cmd`, which finds the newest `RobloxPlayerBeta.exe` under `%LOCALAPPDATA%\Roblox\Versions`, compiles the guard if `%LOCALAPPDATA%\RobloxCloudPlay\roblox-guard.exe` is missing, starts the guard if it is not already running, and then starts Roblox.
- The guard is installed at `%LOCALAPPDATA%\RobloxCloudPlay\roblox-guard.exe` and starts at logon from the `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` value `RobloxGuard` (it waits idle until the virtual display appears, so it is already blocking before a stream shows the desktop). Its log is `%LOCALAPPDATA%\RobloxCloudPlay\guard.log`.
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

Run this whenever the play link or PIN leaked, someone else needs access, the visitor's browser lost its cookie, or you want to rotate the invitation. Node.js 20+ is required.

```bash
cd site
npm install
read -s -p "Vault password: " VAULT_PASSWORD; echo
export VAULT_PASSWORD
npm run seal
unset VAULT_PASSWORD
npm run build
```

`npm run seal` talks to `https://127.0.0.1` on this PC. It checks that Internet Access is online, the host is online, no stream is running, **Apps on this PC** contains only Roblox, and no other launcher card is still listed. It then sets slot 2 permissions (keyboard + mouse + gamepad, HID off), activates slot 2 with the Roblox app and no expiry, checks that the link is a public `https://` guest link on the rendezvous origin, names the slot `Player`, and encrypts `{ schema: 2, playUrl, pin }` with `VAULT_PASSWORD`. The password comes from the environment only and is never written to disk. The sealer never prints the link or PIN.

**Each run revokes the previous link and PIN** (slot 2 is activated again, which replaces the invitation) and mints a new pair. Commit the changed `site/src/vault.json` and push to `main` so GitHub Pages redeploys. The old site copy still shows the old encrypted link until the deploy finishes, but that link and PIN no longer work on the host as soon as `npm run seal` succeeds.

To cut off a visitor right now, deactivate the slot 2 invitation in MoonlightWeb Admin's Sharing panel (this ends the invitation and the guest's access), then run `npm run seal` and push when you want to hand out a new link.

## Security notes and limits

- GitHub Pages is static, so the password gate runs in the visitor's browser and the encrypted vault is public. Someone who downloads the site files can try password guesses offline; Argon2id with 128 MiB and 5 iterations makes each guess expensive, and the vault reveals nothing without the password. Use a strong, unique site password.
- Real access is enforced by MoonlightWeb on the host PC and by the guard, not by the site. The guest link and PIN alone allow only the bound Roblox app on the virtual display, through a cookie-bound guest session. The guest cookie cannot read `/api/hosts`, `/api/host-apps` or admin routes. Wrong PINs are rejected and rate-limited by MoonlightWeb.
- **One browser per invitation.** The first browser that enters the PIN binds the invitation. Clearing site data, using a private window, changing browsers, or opening the link on another device requires a fresh invitation: run `npm run seal` and redeploy.
- **Do not start a local stream on this host while the invitation is live.** If a stream is already running on the host when the guest arrives, MoonlightWeb joins the guest to that running stream instead of starting Roblox. Stop local streams before sharing, and do not open Display 1 or the virtual display card in a browser while a guest link is active.
- **One keyboard focus.** Windows has one keyboard focus for the whole session. If you click a window on your physical screen while a guest plays, remote keys that arrive while your window is focused are dropped (never delivered to your window) until the guest clicks Roblox or the stream again. Remote mouse clicks land on the virtual display only. If the owner physically presses Windows key or Alt+Tab, the guard does not block it; the Start menu can appear on the virtual display (it is primary during a stream), but the guard takes the display back from it.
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
  src/main.js                 Password gate, auto-lock, play link + PIN UI
  src/vault-format.js         Shared KDF settings and authenticated metadata
  src/kdf.worker.js           Argon2id key derivation in a Web Worker
  src/style.css               Site styles
  src/vault.json              Encrypted payload (generated by npm run seal)
  package.json                Site scripts and dependencies
```
