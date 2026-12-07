#!/usr/bin/env bash
#
# Harbor VPN server: turns a fresh Ubuntu 24.04 cloud server or a Raspberry Pi
# (Raspberry Pi OS) into a hardened WireGuard VPN, and creates config files
# (plus QR codes) for your devices.
#
# Usage (as root on the server; on a Raspberry Pi put "sudo" in front):
#   bash harbor-vpn.sh ddns               # home servers: set up a free DuckDNS name first
#   bash harbor-vpn.sh setup              # one-time: install + harden + first 2 devices
#   bash harbor-vpn.sh add <device-name>  # add another device (e.g. laptop)
#   bash harbor-vpn.sh show <device-name> # show a device's QR code again
#   bash harbor-vpn.sh remove <device-name>
#   bash harbor-vpn.sh status             # who's connected, data used
#
# What "hardened" means here (Security+ concepts in brackets):
#   - Firewall: deny all incoming except SSH and WireGuard   [least privilege]
#   - SSH: keys only, no passwords                            [strong authentication]
#   - fail2ban: bans IPs that keep failing SSH logins          [brute-force protection]
#   - Automatic security updates                               [patch management]
#   - WireGuard pre-shared keys on top of normal keys          [defense in depth,
#                                                               post-quantum hedge]
#   - Key files readable by root only (umask 077)              [file permissions]
#   - VPN devices can't reach each other                       [segmentation]
#   - No traffic logging is configured                         [privacy]

set -euo pipefail

WG_DIR=/etc/wireguard
CLIENT_DIR=$WG_DIR/clients
WG_IF=wg0
WG_PORT=${WG_PORT:-51820}
NET4=10.66.66        # VPN addresses: server .1, devices .2 - .254
NET6=fd42:4242:4242  # private IPv6 range for the VPN
# Quad9: privacy-respecting DNS that also blocks known malware domains.
CLIENT_DNS="9.9.9.9, 149.112.112.112, 2620:fe::fe"

say()  { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m[!] %s\033[0m\n' "$*"; }
die()  { printf '\033[1;31m[x] %s\033[0m\n' "$*" >&2; exit 1; }

need_root() { [[ $EUID -eq 0 ]] || die "Run as root (try: sudo bash $0 $*)"; }

valid_name() {
  [[ $1 =~ ^[a-zA-Z0-9_-]{1,32}$ ]] || die "Device name: use 1-32 letters, numbers, - or _ (got '$1')"
}

public_iface() { ip -4 route show default | awk '{for (i=1;i<=NF;i++) if ($i=="dev") {print $(i+1); exit}}'; }

lan_ip() { ip -4 addr show "$(public_iface)" | awk '/inet /{sub(/\/.*/,"",$2); print $2; exit}'; }

public_ip() {
  local ip
  # Ask the internet what our public address is; fall back to the interface address.
  ip=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)
  [[ $ip =~ ^[0-9]+(\.[0-9]+){3}$ ]] || ip=$(lan_ip)
  echo "$ip"
}

harden_ssh() {
  say "Hardening SSH"
  local keys=/root/.ssh/authorized_keys
  if [[ -s $keys ]] || compgen -G "/home/*/.ssh/authorized_keys" >/dev/null; then
    cat > /etc/ssh/sshd_config.d/10-harbor-hardening.conf <<'EOF'
# Harbor VPN: keys only. Password guessing becomes impossible.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
PermitEmptyPasswords no
MaxAuthTries 3
X11Forwarding no
EOF
    # Test the new SSH config BEFORE applying it, so a mistake can't lock you out.
    if sshd -t; then
      systemctl reload ssh 2>/dev/null || systemctl reload sshd
      echo "SSH now accepts keys only (passwords disabled)."
    else
      rm -f /etc/ssh/sshd_config.d/10-harbor-hardening.conf
      warn "SSH config test failed; hardening was undone and SSH is unchanged."
    fi
  else
    warn "No SSH key found for root, so password login was LEFT ON to avoid locking you out."
    warn "Add an SSH key, then run 'bash $0 setup' again to finish hardening."
  fi
}

setup_firewall() {
  local iface=$1
  say "Configuring firewall (ufw)"
  ufw --force reset >/dev/null
  ufw default deny incoming
  ufw default allow outgoing
  ufw default deny routed
  ufw limit OpenSSH comment 'SSH (rate-limited)'
  ufw allow "$WG_PORT"/udp comment 'WireGuard'
  # VPN devices may go out to the internet...
  ufw route allow in on "$WG_IF" out on "$iface" comment 'VPN -> internet'
  # ...but not to each other (a hacked phone can't attack your laptop).
  ufw route deny in on "$WG_IF" out on "$WG_IF" comment 'no device-to-device'
  # NAT: VPN traffic leaves with the server's address.
  if ! grep -q 'HARBOR-NAT' /etc/ufw/before.rules; then
    sed -i "1i # HARBOR-NAT\n*nat\n:POSTROUTING ACCEPT [0:0]\n-A POSTROUTING -s ${NET4}.0/24 -o ${iface} -j MASQUERADE\nCOMMIT\n# END HARBOR-NAT\n" /etc/ufw/before.rules
  fi
  if ! grep -q 'HARBOR-NAT' /etc/ufw/before6.rules; then
    sed -i "1i # HARBOR-NAT\n*nat\n:POSTROUTING ACCEPT [0:0]\n-A POSTROUTING -s ${NET6}::/64 -o ${iface} -j MASQUERADE\nCOMMIT\n# END HARBOR-NAT\n" /etc/ufw/before6.rules
  fi
  ufw --force enable
}

next_ip() {
  local n
  for n in $(seq 2 254); do
    grep -q "AllowedIPs = ${NET4}.${n}/32" "$WG_DIR/$WG_IF.conf" || { echo "$n"; return; }
  done
  die "No free VPN addresses left"
}

add_client() {
  local name=$1 n priv pub psk server_pub endpoint
  valid_name "$name"
  [[ -f $WG_DIR/$WG_IF.conf ]] || die "Run 'bash $0 setup' first"
  [[ ! -f $CLIENT_DIR/$name.conf ]] || die "Device '$name' already exists (use: show $name)"

  umask 077
  n=$(next_ip) || exit 1
  priv=$(wg genkey)
  pub=$(echo "$priv" | wg pubkey)
  psk=$(wg genpsk)
  server_pub=$(cat "$WG_DIR/server.pub")
  endpoint=$(cat "$WG_DIR/endpoint")

  cat >> "$WG_DIR/$WG_IF.conf" <<EOF

# device: $name
[Peer]
PublicKey = $pub
PresharedKey = $psk
AllowedIPs = ${NET4}.${n}/32, ${NET6}::${n}/128
EOF

  cat > "$CLIENT_DIR/$name.conf" <<EOF
[Interface]
PrivateKey = $priv
Address = ${NET4}.${n}/32, ${NET6}::${n}/128
DNS = $CLIENT_DNS

[Peer]
PublicKey = $server_pub
PresharedKey = $psk
Endpoint = $endpoint:$WG_PORT
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25
EOF

  # Apply without dropping existing connections.
  wg syncconf "$WG_IF" <(wg-quick strip "$WG_IF")
  say "Added device '$name'"
  show_client "$name"
}

show_client() {
  local name=$1
  valid_name "$name"
  [[ -f $CLIENT_DIR/$name.conf ]] || die "No device named '$name'"
  echo
  echo "Scan this QR code, or copy the config below. Treat both like a password."
  qrencode -t ansiutf8 < "$CLIENT_DIR/$name.conf"
  echo "----- $name.conf -----"
  cat "$CLIENT_DIR/$name.conf"
  echo "----------------------"
  echo "File on the server: $CLIENT_DIR/$name.conf"
}

remove_client() {
  local name=$1 pub
  valid_name "$name"
  [[ -f $CLIENT_DIR/$name.conf ]] || die "No device named '$name'"
  pub=$(awk '/^PrivateKey/{print $3}' "$CLIENT_DIR/$name.conf" | wg pubkey)
  # Delete the "# device: name" block (comment line through AllowedIPs).
  awk -v n="# device: $name" '
    $0==n {skip=1; next}
    skip && /^AllowedIPs/ {skip=0; next}
    !skip' "$WG_DIR/$WG_IF.conf" > "$WG_DIR/$WG_IF.conf.new"
  mv "$WG_DIR/$WG_IF.conf.new" "$WG_DIR/$WG_IF.conf"
  wg set "$WG_IF" peer "$pub" remove || true
  shred -u "$CLIENT_DIR/$name.conf" 2>/dev/null || rm -f "$CLIENT_DIR/$name.conf"
  say "Removed '$name'. That device can no longer connect."
}

status() {
  wg show "$WG_IF"
  echo
  echo "Devices:"
  ls "$CLIENT_DIR" 2>/dev/null | sed 's/\.conf$//; s/^/  /'
}

# Home internet addresses change every so often. DuckDNS (free) gives you a
# name like "myhome.duckdns.org" that this Pi keeps pointed at your address.
ddns() {
  need_root ddns
  local sub token resp
  echo "1. Go to https://www.duckdns.org and sign in."
  echo "2. Create a subdomain (e.g. 'harbor-yourname') and copy your token."
  echo
  read -r -p "Subdomain (only the part before .duckdns.org): " sub
  sub=${sub%.duckdns.org}
  [[ $sub =~ ^[a-z0-9-]{1,63}$ ]] || die "Subdomain: lowercase letters, numbers and - only"
  # The token works like a password: read it hidden, so it never appears on
  # screen or in your shell history.
  read -r -s -p "Token (hidden while you type): " token
  echo
  [[ $token =~ ^[0-9a-fA-F-]{36}$ ]] || die "That doesn't look like a DuckDNS token"

  umask 077
  mkdir -p /etc/harbor
  printf 'DUCKDNS_DOMAIN=%s\nDUCKDNS_TOKEN=%s\n' "$sub" "$token" > /etc/harbor/duckdns.conf
  chmod 600 /etc/harbor/duckdns.conf

  # The updater passes the URL (which contains the token) to curl on stdin,
  # not on the command line, so other users can't see it in the process list.
  cat > /usr/local/sbin/harbor-ddns-update <<'UPDATER'
#!/bin/sh
. /etc/harbor/duckdns.conf
printf 'url = "https://www.duckdns.org/update?domains=%s&token=%s&ip="\n' "$DUCKDNS_DOMAIN" "$DUCKDNS_TOKEN" |
  curl -fsS --max-time 20 -K -
UPDATER
  chmod 700 /usr/local/sbin/harbor-ddns-update

  cat > /etc/systemd/system/harbor-ddns.service <<'UNIT'
[Unit]
Description=Update DuckDNS with this home's address
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/harbor-ddns-update
UNIT
  cat > /etc/systemd/system/harbor-ddns.timer <<'UNIT'
[Unit]
Description=Update DuckDNS every 5 minutes

[Timer]
OnBootSec=1min
OnUnitActiveSec=5min

[Install]
WantedBy=timers.target
UNIT

  resp=$(/usr/local/sbin/harbor-ddns-update 2>/dev/null) || resp=""
  [[ $resp == OK ]] || die "DuckDNS said '${resp:-no answer}'. Check the subdomain and token, then run ddns again."
  systemctl daemon-reload
  systemctl enable --now harbor-ddns.timer >/dev/null

  mkdir -p "$WG_DIR"
  chmod 700 "$WG_DIR"
  echo "$sub.duckdns.org" > "$WG_DIR/endpoint"
  # Point devices that already exist at the new name.
  if compgen -G "$CLIENT_DIR/*.conf" >/dev/null; then
    sed -i "s/^Endpoint = .*:/Endpoint = $sub.duckdns.org:/" "$CLIENT_DIR"/*.conf
    warn "Existing devices updated. Re-import them (bash $0 show <name>)."
  fi
  say "DuckDNS ready: $sub.duckdns.org now follows your home address."
  echo "Next: sudo bash $0 setup"
}

setup() {
  need_root setup
  . /etc/os-release
  case ${ID:-} in
    ubuntu | debian | raspbian) ;;
    *) warn "Built for Ubuntu 24.04 / Raspberry Pi OS; you have ${PRETTY_NAME:-unknown}. Continuing." ;;
  esac

  say "Installing packages (WireGuard, firewall, fail2ban, auto-updates)"
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q
  apt-get install -y -q wireguard wireguard-tools qrencode ufw fail2ban python3-systemd unattended-upgrades curl

  say "Turning on automatic security updates"
  cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
  # Reboot automatically at 4am if a kernel update needs it.
  cat > /etc/apt/apt.conf.d/52harbor-reboot <<'EOF'
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:00";
EOF
  # Raspberry Pi OS: also auto-install updates from the Raspberry Pi archive
  # (kernel and firmware fixes), not only from Debian's security archive.
  if grep -rqs archive.raspberrypi /etc/apt/sources.list /etc/apt/sources.list.d/; then
    echo 'Unattended-Upgrade::Origins-Pattern { "origin=Raspberry Pi Foundation"; };' > /etc/apt/apt.conf.d/53harbor-raspi
  fi

  say "Turning on fail2ban (bans IPs that keep failing SSH logins)"
  cat > /etc/fail2ban/jail.d/harbor.local <<'EOF'
[sshd]
enabled = true
backend = systemd
maxretry = 5
findtime = 10m
bantime = 1h
EOF
  if ! { systemctl enable fail2ban >/dev/null && systemctl restart fail2ban; }; then
    warn "fail2ban didn't start (check: journalctl -u fail2ban). The VPN still works."
  fi

  say "Enabling packet forwarding"
  cat > /etc/sysctl.d/99-harbor-vpn.conf <<'EOF'
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1
EOF
  sysctl -q --system

  local iface endpoint
  iface=$(public_iface)
  [[ -n $iface ]] || die "Couldn't find the server's internet interface"
  # Endpoint = the address devices connect to. Keep a DuckDNS name if one was set.
  if [[ -s $WG_DIR/endpoint ]] && ! grep -qE '^[0-9.]+$' "$WG_DIR/endpoint"; then
    endpoint=$(cat "$WG_DIR/endpoint")
  else
    endpoint=${HARBOR_ENDPOINT:-$(public_ip)}
  fi
  [[ -n $endpoint ]] || die "Couldn't find the server's public IP"

  umask 077
  mkdir -p "$CLIENT_DIR"
  chmod 700 "$WG_DIR" "$CLIENT_DIR"
  echo "$endpoint" > "$WG_DIR/endpoint"

  if [[ ! -f $WG_DIR/$WG_IF.conf ]]; then
    say "Creating WireGuard server keys"
    wg genkey | tee "$WG_DIR/server.key" | wg pubkey > "$WG_DIR/server.pub"
    cat > "$WG_DIR/$WG_IF.conf" <<EOF
# Harbor VPN server. Managed by harbor-vpn.sh.
[Interface]
Address = ${NET4}.1/24, ${NET6}::1/64
ListenPort = $WG_PORT
PrivateKey = $(cat "$WG_DIR/server.key")
EOF
  else
    say "Existing WireGuard config kept"
  fi

  setup_firewall "$iface"
  systemctl enable --now "wg-quick@$WG_IF" >/dev/null
  systemctl restart "wg-quick@$WG_IF"
  harden_ssh

  say "Server ready: $endpoint (UDP port $WG_PORT)"
  [[ -f $CLIENT_DIR/phone.conf ]] || add_client phone
  [[ -f $CLIENT_DIR/computer.conf ]] || add_client computer
  echo
  echo "Next: import 'phone' into Harbor on Android, and 'computer' into the"
  echo "WireGuard app on your PC. Add more devices with: bash $0 add <name>"
  router_help
}

# Behind a home router? Then the router must pass VPN traffic to this device.
router_help() {
  local lan pub
  lan=$(lan_ip)
  pub=$(curl -4 -fsS --max-time 5 https://api.ipify.org 2>/dev/null || true)
  [[ -n $pub && $lan != "$pub" ]] || return 0
  say "One router setting needed (this server is on a home network)"
  echo "In your router's settings, find 'Port forwarding' (or 'Virtual server' / 'NAT') and add:"
  echo "    Protocol: UDP    External port: $WG_PORT    Internal IP: $lan    Internal port: $WG_PORT"
  echo "Also give this device a fixed address: find 'DHCP reservation' and reserve $lan for it."
  if grep -qE '^[0-9.]+$' "$WG_DIR/endpoint" 2>/dev/null; then
    warn "Home addresses change. Run 'sudo bash $0 ddns' to get a name that follows your address."
  fi
}

main() {
  local cmd=${1:-}
  case $cmd in
    setup) setup ;;
    add) need_root; [[ -n ${2:-} ]] || die "Usage: $0 add <device-name>"; add_client "$2" ;;
    show) need_root; [[ -n ${2:-} ]] || die "Usage: $0 show <device-name>"; show_client "$2" ;;
    remove) need_root; [[ -n ${2:-} ]] || die "Usage: $0 remove <device-name>"; remove_client "$2" ;;
    status) need_root; status ;;
    ddns) ddns ;;
    *) sed -n '2,15p' "$0"; exit 1 ;;
  esac
}

main "$@"
