#!/usr/bin/env bash
# One-time host setup for project workspaces (run as root on the Docker host):
#   1. gVisor (runsc) registered as a Docker runtime
#   2. an XFS file system with project quotas for workspace files (one quota per workspace)
#   3. a firewall table that keeps workspaces away from the host and private networks
# Safe to run again. Settings: WS_ROOT (default /var/lib/runverse-ws), WS_STORAGE_GB (default 100).
set -euo pipefail
WS_ROOT=${WS_ROOT:-/var/lib/runverse-ws}
WS_STORAGE_GB=${WS_STORAGE_GB:-100}
IMG="${WS_ROOT}.xfs"

[ "$(id -u)" = 0 ] || { echo "Run as root."; exit 1; }

# 1. gVisor
if ! command -v runsc >/dev/null; then
  apt-get install -y -qq curl gnupg >/dev/null
  curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=amd64 signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
    > /etc/apt/sources.list.d/gvisor.list
  apt-get update -qq && apt-get install -y -qq runsc
fi
if ! docker info --format '{{json .Runtimes}}' | grep -q runsc; then
  runsc install && systemctl reload docker
fi
echo "gVisor: $(runsc --version | head -1)"

# 2. XFS with project quotas, in a sparse file (only used space takes disk).
command -v mkfs.xfs >/dev/null || apt-get install -y -qq xfsprogs >/dev/null
mkdir -p "$WS_ROOT"
if ! mountpoint -q "$WS_ROOT"; then
  if [ ! -f "$IMG" ]; then
    truncate -s "${WS_STORAGE_GB}G" "$IMG"
    mkfs.xfs -q "$IMG"
  fi
  grep -q " $WS_ROOT " /etc/fstab || echo "$IMG $WS_ROOT xfs loop,prjquota,noatime 0 0" >> /etc/fstab
  systemctl daemon-reload
  mount "$WS_ROOT"
fi
mkdir -p "$WS_ROOT/ws" "$WS_ROOT/templates"
chown 1000:1000 "$WS_ROOT" "$WS_ROOT/ws" "$WS_ROOT/templates" # the API runs as uid 1000, like workspace users
echo "Storage: $(df -h --output=size,used,target "$WS_ROOT" | tail -1)"

# 3. Firewall: workspace bridges are named rvw<id>. Workspaces may reach the internet and their own
#    network (database sidecars), never the host itself, private ranges, link-local/metadata or SMTP.
install -d /etc/runverse
cat > /etc/runverse/workspaces.nft <<'NFT'
table inet runverse_ws
delete table inet runverse_ws
table inet runverse_ws {
  set blocked4 {
    type ipv4_addr; flags interval
    elements = { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12,
                 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/3 }
  }
  chain input {
    type filter hook input priority filter - 5; policy accept;
    iifname "rvw*" ct state established,related accept
    iifname "rvw*" counter drop
  }
  chain forward {
    type filter hook forward priority filter - 5; policy accept;
    # Same workspace network (workspace <-> its databases, the API's preview connection).
    iifname "rvw*" oifname "rvw*" accept
    iifname "rvw*" ct state established,related accept
    iifname "rvw*" ip daddr @blocked4 counter drop
    iifname "rvw*" meta nfproto ipv6 counter drop
    iifname "rvw*" tcp dport { 25, 465, 587 } counter drop
    # Burst-friendly cap on new outbound connections per workspace (npm install opens many).
    iifname "rvw*" ct state new meter rvws_conn { ip saddr limit rate over 40/second burst 400 packets } counter drop
  }
}
NFT
cat > /etc/systemd/system/runverse-ws-firewall.service <<'UNIT'
[Unit]
Description=Runverse workspace firewall
After=network-pre.target docker.service
Wants=network-pre.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f /etc/runverse/workspaces.nft
ExecStop=/usr/sbin/nft delete table inet runverse_ws

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now runverse-ws-firewall.service >/dev/null
systemctl restart runverse-ws-firewall.service
echo "Firewall: table inet runverse_ws loaded"
echo "Docker group id (DOCKER_GID): $(stat -c %g /var/run/docker.sock)"
