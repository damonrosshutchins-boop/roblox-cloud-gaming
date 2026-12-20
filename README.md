# Roblox Cloud Play

Streams Roblox from this Windows PC to any modern browser. A static GitHub Pages site guards the connection details with a password-sealed vault. GitHub Pages only serves the encrypted launcher; the playable stream page is served by MoonlightWeb on the host PC.

## How it works

```text
Browser on GitHub Pages
  └─ password → Argon2id → AES-256-GCM unlock
       └─ download access key + open stream link
            └─ MoonlightWeb entry page (HTTPS + WebRTC)
                 └─ certificate login → Roblox card → direct encrypted stream from this PC
```

- **Host:** MoonlightWeb 0.5.1 on this PC. It captures and encodes the PC on the RTX 4050 and streams directly to the browser over WebRTC.
- **Gate:** `site/` is a static Vite site. The stream entry link and MoonlightWeb certificate are stored only as ciphertext in `site/src/vault.json`.
- **Encryption:** Argon2id (128 MiB memory, 5 iterations, 1 lane) derives a 256-bit key; AES-256-GCM with a random salt, random IV, and authenticated metadata seals the vault. The password is never stored in the repository or built site. Wrong passwords cannot decrypt the vault. The KDF settings and authenticated metadata are defined once in `site/src/vault-format.js`, used by both the browser and the sealer.
- **Second factor:** MoonlightWeb certificate login is enabled. The certificate is a 64-byte random token. It is separate from the site password and is required by the host before a browser can see the app library.

## Use the site

1. Open the GitHub Pages URL.
2. Enter the site password.
3. Click **Download key file** (`moonlightweb-access-key.txt`).
4. Click **Open stream**. It opens in a new tab.
5. On the MoonlightWeb login screen, choose **Use certificate instead**, upload the key file, and sign in.
6. Choose **Roblox** in the app library. Roblox opens on the host's virtual display. Pick a game and play.

The certificate step is needed only once per browser when **Keep me signed in** stays checked. The unlocked site tab clears its secrets when you press **Lock now** or after 10 minutes of inactivity. Reloading the site locks it again.

## Host setup on this PC

- MoonlightWeb is installed at `C:\Program Files\MoonlightWeb` with a logon autostart task and firewall rule.
- Internet Access is enabled. The remote entry link is managed by MoonlightWeb's rendezvous service and is stored encrypted in the site vault.
- UPnP is turned off because the router did not expose a usable UPnP gateway. The host uses direct WebRTC with STUN.
- Certificate login is enabled (`cert_auth_enabled: true`).
- The **Roblox** app card runs `host/launch-roblox.cmd`, which finds the newest installed `RobloxPlayerBeta.exe` under `%LOCALAPPDATA%\Roblox\Versions` and starts it. This keeps working after Roblox updates move the executable.
- Admin page (this PC only): `https://localhost`
- Status from a terminal: `"C:\Program Files\MoonlightWeb\MoonlightWeb.exe" --status`

Keep this PC powered on, awake, and signed in while someone streams. MoonlightWeb starts at logon. Windows sleep disconnects the host. If outside connections fail, enable UPnP on the router (then turn UPnP back on in MoonlightWeb's Internet settings), or set up port forwarding as described in MoonlightWeb's documentation.

## Deploy the site

The workflow in `.github/workflows/pages.yml` builds `site/` and deploys `site/dist` to GitHub Pages on every push to `main`.

To host it on another GitHub account or repository:

1. Push or import this project into that repository.
2. Open **Settings → Pages → Build and deployment** and set **Source** to **GitHub Actions**.
3. Run the **Deploy GitHub Pages** workflow, or push to `main`.
4. Share the `https://<account>.github.io/<repo>/` URL.

`vite.config.js` uses `base: './'`, so the built site works at a user root, a repository subpath, or a custom domain. The repository contains only ciphertext, not the password or the access key. It is safe to make the repository public so free GitHub Pages can serve it.

## Re-seal the vault

Run this whenever the entry link changes, the certificate is regenerated, or you want a new salt/IV. Node.js 20+ is required.

```bash
cd site
npm install
read -s -p "Vault password: " VAULT_PASSWORD; echo
export VAULT_PASSWORD
npm run seal
unset VAULT_PASSWORD
npm run build
```

`npm run seal` reads the live entry link and certificate from `https://127.0.0.1` on this PC, checks that Internet Access and certificate login are enabled, encrypts them with `VAULT_PASSWORD`, and rewrites `site/src/vault.json`. The password is read from the environment only and is never written to disk. Commit the changed `site/src/vault.json` and push to redeploy.

If the host is offline, start MoonlightWeb and make sure its Internet link shows online in the admin page before sealing.

## Security notes

GitHub Pages is a static host, so it cannot enforce a password on a server. The password gate runs in the visitor's browser, and the encrypted vault is public. Someone who downloads the site files can try password guesses offline; Argon2id with 128 MiB memory and 5 iterations makes each guess expensive, and the vault reveals nothing without the correct password. Use a strong, unique site password.

Real access is still enforced by MoonlightWeb on the host PC: the visitor must also supply the 64-byte certificate inside the vault, and the host rate-limits failures. The certificate does not grant admin access. Never commit the password, the access key, or `%APPDATA%\MoonlightWeb` contents.

To revoke everyone who already unlocked the site:

1. On this PC's MoonlightWeb admin page, regenerate the certificate token (or turn certificate login off).
2. Re-seal the vault with `npm run seal` and push the site.
3. Optionally change the site password at the same time.

The **Lock now** button and 10-minute auto-lock only clear the unlocked tab; they cannot erase a key file someone already downloaded. Regenerating the certificate is the actual revocation.

## Project layout

```text
.github/workflows/pages.yml   Build and deploy the site to GitHub Pages
host/launch-roblox.cmd        Stable Roblox launcher for the host app card
site/
  scripts/seal-vault.mjs      Fetch live host data and seal the encrypted vault
  src/main.js                 Password gate, auto-lock, launch UI
  src/vault-format.js         Shared KDF settings and authenticated metadata
  src/kdf.worker.js           Argon2id key derivation in a Web Worker
  src/style.css               Site styles
  src/vault.json              Encrypted payload (generated by npm run seal)
  package.json                Site scripts and dependencies
```
