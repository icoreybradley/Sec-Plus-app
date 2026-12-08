# Harbor: a privacy browser

A desktop web browser built on Electron (Chromium) with three built-in features:

| | |
|---|---|
| **Ad & tracker blocking** | EasyList + EasyPrivacy filtering. Ads are cancelled before they leave your computer, with a per-site "allow" switch. |
| **VPN switch** | Sends all browser traffic through your VPN provider's SOCKS5/HTTP(S) server, with a kill switch and WebRTC leak protection. |
| **Casting** | Sends the video on the page to a Chromecast / Google TV, a Roku, or a DLNA smart TV (Samsung, LG, Sony…) on your Wi-Fi. |

![Ad blocker panel](docs/shield-panel.png)

## Run it

You need [Node.js](https://nodejs.org) 20 or newer.

```bash
cd browser
npm install
npm start
```

Run the tests (no TV or internet needed):

```bash
npm test
```

## Install on Windows

Every push that changes `browser/` builds Windows versions automatically on GitHub:

1. On GitHub, open the repo's **Actions** tab, then **Build Harbor for Windows**, then the latest green run.
2. Under **Artifacts**, download **Harbor-Windows** (a zip) and unzip it. Inside:
   - `Harbor-Setup-0.1.0.exe`: installer with Start Menu and desktop shortcuts
   - `Harbor-Portable-0.1.0.exe`: runs without installing (good for USB sticks or testing)
3. Windows will show **"Windows protected your PC"** because the app isn't code-signed yet. Click **More info**, then **Run anyway**.
4. The first time you cast, Windows Firewall asks about network access. Allow **Private networks** so Harbor can find your TVs.

To build on a Windows PC yourself: `npm install`, then `npm run dist:win`. Output goes to `dist/`.

**About the SmartScreen warning:** it goes away once the app is signed with a code-signing certificate. Options: Microsoft's **Azure Trusted Signing** (about $10/month, the cheapest), or a traditional OV/EV certificate (about $200–400/year). Signing proves the installer came from you and wasn't tampered with: integrity and non-repudiation from Security+.

## Set up your VPN

Harbor ships with a **placeholder server** (`vpn.example.com`) and won't let you switch the VPN on until you replace it.

1. Get the **proxy** details from your VPN provider. Many offer SOCKS5 (for example Mullvad, NordVPN, Private Internet Access, Surfshark, ProtonVPN on some plans). You'll need the server address, port, and usually a username and password. Some providers use "service credentials" that differ from your login.
2. Click **VPN** in the toolbar and fill in the server details. Pick **SOCKS5** if you can: it also hides your DNS lookups.
3. Flip the switch on, then press **Check my IP**. It should show the VPN's IP, not yours.

How it protects you:

- **Kill switch:** Harbor gives Chromium *only* the VPN server, with no "direct" fallback. If the server goes down, pages stop loading instead of silently using your real connection.
- **WebRTC leak protection:** video-call tech can reveal your real IP; while the VPN is on, it's forced through the proxy too.
- **Password storage:** encrypted with your OS keychain (macOS Keychain / Windows DPAPI / Linux libsecret). If no keychain exists, it's only kept in memory.

> **Honest limits:** this protects traffic *from Harbor*. Other apps on your computer still use your normal connection. For whole-device protection, use your VPN provider's app (WireGuard/OpenVPN).

![Kill switch](docs/killswitch.png)

## Casting

1. Open a page with a video and start it (so the page loads the video).
2. Click the **Cast** icon. Harbor lists the videos on the page (including players embedded from other sites) and the TVs on your network. If nothing shows up yet, wait a few seconds and press **Refresh**.
3. Pick both and press **Cast**. Use Pause / Stop in the panel.

What can be cast: videos with a real web address (MP4, WebM, HLS `.m3u8`, MP3…). The TV downloads the video **itself**, so:

- It won't go through Harbor's VPN (Harbor warns you about this).
- Many players hide the video behind a browser-only `blob:` address. Harbor also watches what the tab downloads and offers any HLS/DASH playlist or video file it sees (marked *found in page traffic*), which often makes those players castable. These addresses are kept in memory only, never logged or saved, and are forgotten when the page changes.
- Sites like **YouTube and Netflix** use protected streams and private TV apps, so they can't be cast this way. Use their TV apps.

**Roku:** on the Roku, turn on **Settings → System → Advanced system settings → Control by mobile apps** (set it to *Enabled*). Roku's control system has no password, so newer Rokus switch it off until you allow it. Harbor sends the video's link to Roku's built-in "Play on Roku" player. Play/Pause and Stop work like the Roku remote's buttons.

**Firewall note:** discovery uses mDNS (UDP 5353) and SSDP (UDP 1900). If no TVs show up, allow Harbor/Electron through your firewall and make sure the computer and TV are on the same Wi-Fi (not a "guest" network).

![Casting](docs/casting.png)

## How it's built (a map for learning)

```
src/
  main/                  <- "main process": full Node.js power, owns everything
    main.js              startup, security defaults, IPC handlers, menu/shortcuts
    tabs.js              each tab = a sandboxed WebContentsView
    url.js               address bar: URL or search? blocks javascript:/file:/data:
    adblock.js           Ghostery engine wired in with a per-site allowlist
    proxy-config.js      VPN rules + validation (pure functions, unit-tested)
    vpn.js               applies rules to Chromium, proxy login, IP check
    settings.js          JSON settings + OS-keychain-encrypted password
    cast/
      castmessage.js     hand-written protobuf codec for Chromecast messages
      chromecast.js      CastV2 protocol client (TLS, LAUNCH, LOAD, PLAY…)
      dlna.js            DLNA/UPnP client (SOAP over HTTP, XML escaping)
      roku.js            Roku client (ECP over HTTP: Play on Roku + remote keys)
      discovery.js       mDNS (Chromecast) + SSDP (DLNA) discovery
      index.js           CastManager: finds videos in every frame, runs sessions
      media-sniffer.js   spots HLS/DASH playlists and video files in a tab's traffic
  preload/ui-preload.js  the only bridge between the toolbar UI and main
  renderer/              the toolbar UI (HTML/CSS/JS, strict CSP)
test/                    unit tests, including a fake Chromecast and fake TV
```

### Security decisions worth studying (Security+ tie-ins)

| Decision | Why | Security+ concept |
|---|---|---|
| Tabs run with `sandbox`, `contextIsolation`, no `nodeIntegration` | A malicious site can't reach Node.js or your files | Sandboxing, least privilege |
| Main process checks every IPC call comes from the toolbar UI | Websites can't trigger VPN/cast/settings actions | Input validation, trust boundaries |
| Address bar refuses `javascript:`, `file:`, `data:` | Classic XSS, local-file, and phishing vectors | Injection attacks |
| Page titles/device names inserted with `textContent`, never `innerHTML` | A page titled `<img onerror=…>` can't run code in the browser UI | XSS prevention |
| Strict Content-Security-Policy on the toolbar UI | Defense in depth if something slips through | CSP, defense in depth |
| Proxy fields validated, no `;` or `,` allowed | Stops "rule injection" into Chromium's proxy string | Input validation |
| Fail-closed proxy (no `DIRECT` fallback) | Server down = no traffic, not a silent leak | Fail-secure design |
| DLNA XML escaped twice (metadata inside SOAP) | Prevents XML injection into TV commands | Injection attacks |
| Discovery only trusts private-LAN IPs; DLNA control URL must be on the same device | A hostile device can't redirect requests elsewhere | Spoofing, SSRF |
| Wrote our own Chromecast/DLNA code instead of popular libraries | Those libraries pulled in packages with known high-severity CVEs (prototype pollution); `npm audit` now reports 0 | Supply-chain risk |
| Cast message size capped at 64 KB | A hostile device can't exhaust memory | DoS protection |
| Websites denied camera/mic/location/notifications by default | Privacy by default | Least privilege |
| Sends `Sec-GPC: 1` and `DNT: 1` | Asks sites not to sell/track your data | Privacy controls |

## Keyboard shortcuts

| Keys | Action |
|---|---|
| Ctrl/Cmd + T / W | New tab / close tab |
| Ctrl/Cmd + L | Focus address bar |
| Ctrl/Cmd + R | Reload |
| Alt + ← / → (Cmd + [ / ] on Mac) | Back / forward |
| Ctrl + Tab / Ctrl + Shift + Tab | Next / previous tab |
| Ctrl/Cmd + = / - / 0 | Zoom in / out / reset |
| F12 | Developer tools for the page |

## Ideas for next steps

- Packaging into an installer (`electron-builder`) for Windows/macOS/Linux
- Bookmarks, history, and a privacy-stats new-tab page
- Permission prompts (instead of always-deny) for camera/mic/location
- Tab mirroring to Chromecast (needs a registered custom receiver app)
- WireGuard integration for whole-device protection
