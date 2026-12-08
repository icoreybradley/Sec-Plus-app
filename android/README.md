# Harbor for Android

The Android version of Harbor: a privacy browser with ad blocking, casting, and a **whole-phone WireGuard VPN** that protects every app, not just the browser.

| | |
|---|---|
| **Browser** | Hardened Android WebView: third-party cookies blocked, no file access, insecure mixed content blocked, Safe Browsing on, location/camera/mic denied |
| **Ad & tracker blocking** | About 80,000-domain blocklist ([StevenBlack/hosts](https://github.com/StevenBlack/hosts)) checked on every request, per-site allow switch, in-app updates |
| **VPN** | Official [WireGuard](https://www.wireguard.com/) library: whole-phone tunnel, Always-on + kill switch support, keys encrypted by the phone's hardware keystore |
| **Casting** | Chromecast / Google TV (Google's official Cast SDK) and **Roku** (Roku's ECP: Play on Roku + remote keys) |

Requires Android 8.0 or newer.

## Install

1. On GitHub, open the repo's **Actions** tab, then **Build Harbor for Android**, then the latest green run.
2. Under **Artifacts**, download **Harbor-Android** and unzip it. Copy `Harbor-0.1.0-…apk` to your phone (or download it on the phone directly).
3. Open the APK. Android asks you to allow installs from that app (Files/Chrome). Allow it **just for this install**, then turn it back off afterward.
4. Optional, but good security practice: compare the APK's SHA-256 fingerprint with the `.sha256` file next to it (any "hash checker" app works).

> **Test builds:** until a permanent signing key is set up (see below), each build is signed with a one-time key. To install a newer build, **uninstall the old Harbor first**. Android refuses updates signed by a different key, which is a security feature that stops impostor updates.

## Casting

Tap the **Cast** button in the bottom bar. Rokus on your Wi-Fi are listed automatically: tap one to send the video on the current page.

Harbor looks for video in two places: the page's own video players, and the page's network traffic (stream playlists like `.m3u8`/`.mpd` and video files). The second finds players embedded from another site and streaming players that hide their real address. If nothing is found, press play on the video, wait a few seconds, then tap **Search again**. The newest video comes first. A link found only in the traffic could come from any frame on the page, ads included, so the Cast panel names its site and Harbor sends it only after showing it to you (tap **Send**, or the Roku, again). Blocked ad/tracker requests are never offered, and the list of found links stays in memory only.

**Roku:** on the Roku, turn on **Settings → System → Advanced system settings → Control by mobile apps** (set it to *Enabled*). Roku's control system has no password, so newer Rokus switch it off until you allow it. Harbor sends the video's link to Roku's built-in "Play on Roku" player. Play/Pause and Stop work like the Roku remote's buttons.

If Harbor's VPN is on and no TVs show up, pause the VPN and search again.

## Set up the VPN

You need a **WireGuard config file** (`.conf`) from your VPN provider. Most offer one: look for "WireGuard configuration", "Manual setup", or "Router setup" in your account.
Examples: Mullvad, Proton VPN, IVPN, NordVPN (via its "NordLynx" manual setup), Surfshark, AirVPN, or your own server.

1. Tap **VPN** (top right), then **Import .conf file** (or **Paste or write config**).
2. Harbor checks the config and warns you about leaks, such as IPv6 not being routed or no DNS server set.
3. Flip the switch on. Android asks once: *"Harbor wants to set up a VPN connection"*. Tap **OK**.
4. A 🔑 key icon in the status bar means every app is now going through the VPN.

### Turn on the kill switch (strongly recommended)
In the VPN screen tap **Open Android VPN settings**, tap ⚙ next to Harbor, and turn on:
- **Always-on VPN**: starts the VPN at boot, even if Harbor isn't open
- **Block connections without VPN**: if the VPN drops, **nothing** gets online until it reconnects

This kill switch is enforced by Android itself, so it keeps working even if Harbor crashes.

### Running your own WireGuard server?
Use **Paste or write config**: Harbor pre-fills a template with a freshly generated private key. Use **Show my public key** to get the key to add as a `[Peer]` on your server.

## How your VPN keys are protected

| Protection | What it stops | Security+ concept |
|---|---|---|
| Config encrypted with AES-256-GCM using a key inside the **Android Keystore** (secure hardware) | Reading keys from a stolen phone backup or a rooted copy of app files; the key can't be extracted | Hardware security, encryption at rest |
| GCM authenticated encryption | Tampering with the stored config | Integrity |
| `allowBackup=false` and data-extraction rules exclude everything | Keys or browsing data ending up in Google Drive backups or copied to a new phone | Data sovereignty, cloud risk |
| `FLAG_SECURE` on the VPN screen | Screenshots, screen recording, and recent-apps thumbnails exposing keys | Data loss prevention |
| Keyboard told not to learn from the config editor | Keys leaking into a cloud-synced keyboard dictionary | Data leakage |
| Release build is **not debuggable** | Other apps or USB debugging reading Harbor's private files | Hardening |
| Official WireGuard library, not homemade crypto | Crypto implementation bugs | Don't roll your own crypto |

## Other security decisions

| Decision | Why |
|---|---|
| Only `http`/`https` load in tabs; `javascript:`, `file:`, `content:`, `data:` are refused | Script injection, local-file theft, fake pages |
| `intent:` links are stripped of explicit targets and limited to browsable components | "Intent scheme" attacks that launch hidden parts of other apps |
| SSL errors are **never** bypassed | Man-in-the-middle attacks (a very common Android-app mistake) |
| Third-party cookies off | Cross-site tracking |
| Blocklist updates: HTTPS only, no redirects, size cap, minimum-size sanity check | Tampered or truncated lists |
| Cast/VPN notice: TV traffic doesn't use the phone's VPN | Honest limits, no false sense of security |
| Tabs survive Android closing Harbor in the background, using Android's own saved-screen state (kept only while Harbor is in Recents; swiping Harbor away discards it; nothing written to Harbor's storage) | Your pages come back without keeping a browsing history on disk |
| A crashed or killed page process is replaced with a fresh one, with a crash-loop limit | A bad page can't crash the whole app or reload forever |
| Gradle wrapper validated in CI; library repositories locked to Google + Maven Central | Supply-chain attacks |

## Build it yourself

With [Android Studio](https://developer.android.com/studio): open the `android/` folder and press ▶. Or from a terminal:

```bash
cd android
./gradlew testDebugUnitTest   # unit tests
./gradlew assembleDebug       # debug APK in app/build/outputs/apk/debug/
```

## Permanent signing key (for updates without uninstalling)

Create the key once on a computer with Java installed, and **back up the `.keystore` file and passwords somewhere safe** (a password manager). If you lose it, you can never update the installed app again.

```bash
keytool -genkeypair -keystore harbor-release.keystore -storetype PKCS12 \
  -alias harbor -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 harbor-release.keystore > keystore.b64   # macOS: base64 -i harbor-release.keystore
```

Then in GitHub: **Settings → Secrets and variables → Actions → New repository secret**, and add:
`HARBOR_KEYSTORE_B64` (contents of keystore.b64), `HARBOR_KEYSTORE_PASSWORD`, `HARBOR_KEY_ALIAS` (`harbor`), `HARBOR_KEY_PASSWORD`.
Builds then come out as `…-permanent-signed.apk`.

## Code map

```
app/src/main/java/io/github/harborbrowser/
  MainActivity.kt          browser screen: toolbar, sheets, fullscreen video
  HarborApp.kt             app-wide objects; restarts the VPN for Always-on
  browser/UrlInput.kt      address bar rules (unit-tested)
  browser/Tabs.kt          hardened WebView tabs, request blocking, downloads, tab recovery
  browser/TabRecovery.kt   rules for saving/restoring tabs and crash loops (unit-tested)
  adblock/Blocklist.kt     hosts-file parser + subdomain matching (unit-tested)
  adblock/AdBlocker.kt     loading, per-site allowlist, HTTPS list updates
  vpn/WgConfigCheck.kt     leak warnings & placeholder detection (unit-tested)
  vpn/SecureStore.kt       Android Keystore AES-GCM encryption
  vpn/VpnManager.kt        WireGuard tunnel up/down, stats, key generation
  vpn/VpnActivity.kt       VPN screen
  cast/MediaFinder.kt      finds castable video on a page (unit-tested)
  cast/CastController.kt   Cast SDK session + playback
  cast/RokuProtocol.kt     Roku discovery parsing + play request (unit-tested)
  cast/RokuClient.kt       Roku network calls (SSDP search, ECP HTTP)
```

## Not in this version yet
- DLNA smart-TV casting (desktop has it): Android supports Chromecast and Roku for now
- QR-code import of WireGuard configs
- Blocking ads in *other* apps (possible later via DNS filtering inside the VPN)
- Play Store release (needs a $25 Google developer account; VPN apps get extra review)

WireGuard is a registered trademark of Jason A. Donenfeld.
