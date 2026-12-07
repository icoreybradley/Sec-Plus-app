# Your own VPN server (about $5/month)

`harbor-vpn.sh` turns a fresh cloud server into a hardened **WireGuard** VPN in one command, then gives you a QR code for your phone and a config file for your PC.

**Plan on about 30 minutes the first time.** Nothing here requires coding: you copy and paste a few commands.

## What you get, and what you don't

| ✅ Protects | ❌ Doesn't |
|---|---|
| Your browsing from public Wi-Fi snoops, your ISP, and your local network | Make you anonymous: the server's IP is yours alone, and the hosting company knows who pays |
| Your DNS lookups (sent encrypted through the tunnel to [Quad9](https://quad9.net), which also blocks known malware domains) | Hide what you do from the websites themselves (cookies, logins) |
| Every app on your phone (with Harbor's Always-on + kill switch) | Stream geo-blocked TV: datacenter IPs are often blocked by streaming services |

## Step 1: Pick a provider

Any of these works. Prices change, so check the current smallest plan (around $4–6/month):

- **Hetzner Cloud**: often the cheapest; US and EU locations
- **DigitalOcean**: very beginner-friendly
- **Vultr** or **Akamai (Linode)**: similar

Pick a **location near you** for speed. Turn on **two-factor authentication (2FA)** on the provider account right away: whoever gets into that account controls your VPN.

## Step 2: Make an SSH key (on your Windows PC)

An SSH key lets you log in to the server without a password, and the setup script turns passwords off entirely.
Open **PowerShell** (Start menu → type "PowerShell") and run:

```powershell
ssh-keygen -t ed25519
```

Press Enter to accept the location, and **set a passphrase** (it protects the key if your PC is stolen). Then show the *public* key:

```powershell
Get-Content $env:USERPROFILE\.ssh\id_ed25519.pub
```

Copy the line that starts with `ssh-ed25519`. That's safe to share. **Never share the file without `.pub`**: that's your private key.

## Step 3: Create the server

In the provider's dashboard, create a server (called a "Droplet", "Instance" or "Linode"):

- **Image:** Ubuntu **24.04 LTS**
- **Size:** the smallest/cheapest plan
- **Authentication:** **SSH key**: paste the `ssh-ed25519 …` line from step 2 (don't choose a password)
- Everything else: defaults are fine

Note the server's **IPv4 address** when it's ready.

## Step 4: Log in and run the setup

In PowerShell (replace the address with yours):

```powershell
ssh root@203.0.113.7
```

The first time, it asks *"Are you sure you want to continue connecting?"*. Type `yes`. (That's SSH remembering the server's identity, so it can warn you if anyone ever impersonates it later.)

Now, **on the server**, download the script and **check its fingerprint** before running anything:

```bash
curl -fsSLO https://raw.githubusercontent.com/icoreybradley/Sec-Plus-app/ccr-c09aace0-znzlh6/vpn-server/harbor-vpn.sh
sha256sum harbor-vpn.sh
```

The output must be exactly:

```
6f6bfc3b5f01503dd3019a9a1ce0168564f5c2d54d1ad47b6545e5f20ef371cd
```

If it's different, **stop**: the file was changed. (That's integrity checking, straight out of Security+.) If it matches, run:

```bash
bash harbor-vpn.sh setup
```

It takes 1–3 minutes, then prints **two QR codes**: `phone` and `computer`.

## Step 5: Connect your phone (Harbor for Android)

1. In Harbor, tap **VPN**, then **Scan QR code**, and point the phone at the `phone` QR code on your PC screen. (Zoom the terminal out if the code doesn't fit.)
2. Review the config and tap **Save**. It's encrypted on your phone right away.
3. Flip the switch on. Then **Open Android VPN settings**, tap ⚙ next to Harbor, and turn on **Always-on VPN** and **Block connections without VPN**.
4. Check: open `ipleak.net` in Harbor. It should show your **server's** IP address.

> Using McAfee VPN on the phone? Turn it off. Android allows only one VPN at a time.

## Step 6: Connect your Windows PC

The desktop Harbor app's VPN switch uses proxies, so for your PC use the **official WireGuard app**, which protects the whole computer:

1. Install it from [wireguard.com/install](https://www.wireguard.com/install/).
2. On the server, show the computer config: `bash harbor-vpn.sh show computer`
3. In the WireGuard app: **Add Tunnel → Add empty tunnel…**, delete what's there, paste everything between the `-----` lines, name it `harbor`, and **Save**.
4. Click **Activate**. Keep Harbor's own VPN switch **off**: your traffic already goes through WireGuard.

## Everyday commands (on the server)

```bash
bash harbor-vpn.sh add tablet      # add another device
bash harbor-vpn.sh show phone      # show a QR code again (e.g. new phone)
bash harbor-vpn.sh remove tablet   # lost device? cut it off instantly
bash harbor-vpn.sh status          # who's connected and data used
```

**Lost or stolen phone?** Run `remove phone` right away. That device's key stops working immediately.

## How the server is secured

| Protection | What it stops | Security+ concept |
|---|---|---|
| Firewall allows only SSH and WireGuard in | Attacks on any other service | Least privilege, attack surface reduction |
| SSH keys only, passwords disabled; root can't log in with a password | Password guessing and credential stuffing | Strong authentication |
| SSH rate-limited + **fail2ban** bans repeat offenders for an hour | Brute-force attacks | Intrusion prevention |
| SSH changes are tested *before* being applied | Locking yourself out | Change management |
| Automatic security updates, auto-reboot at 4 am for kernel fixes | Known vulnerabilities staying unpatched | Patch management |
| WireGuard ignores packets that don't carry a valid key: the port looks closed to scanners | Port scanning, reconnaissance | Stealth / attack surface |
| **Pre-shared keys** on top of WireGuard's normal keys | Future "harvest now, decrypt later" attacks by quantum computers | Defense in depth |
| Devices can't talk to each other through the VPN | One hacked device attacking your others | Network segmentation |
| Key files readable by root only | Other processes reading keys | File permissions |
| No traffic logs are configured | Your browsing history piling up on the server | Data minimization |

## If something goes wrong

- **The phone connects but no pages load:** run `bash harbor-vpn.sh status`. If your phone shows no "latest handshake", your provider may have its own cloud firewall. Allow **UDP 51820** inbound there.
- **"Permission denied (publickey)" when logging in:** the key from step 2 wasn't added to the server. Use the provider's web console to log in and add it.
- **Locked out entirely:** every provider has a web **console** in the dashboard that works without SSH.
- **Want to start over?** Destroy the server in the dashboard and create a new one. It takes 2 minutes and costs pennies.
