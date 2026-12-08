#!/usr/bin/env bash
# One command to install Shiftly for a trial on Windows (Ubuntu in WSL2) — or any Ubuntu machine.
#
#   curl -fsSL https://raw.githubusercontent.com/Almaymoni1/shiftly/main/deploy/onprem/scripts/bootstrap-wsl.sh | bash
#
# Safe to run again: each step checks what is already done and skips it.
# Steps: Docker → Tailscale (sign-in link) → Funnel (approval link) → download Shiftly → install.
# Needs: the Ubuntu password (sudo), and a Google/Microsoft/GitHub account for Tailscale.
set -euo pipefail

REPO=https://github.com/Almaymoni1/shiftly.git
DIR="$HOME/shiftly"
BACKUP_DIR="${BACKUP_DIR:-/mnt/c/ShiftlyBackups}"
step() { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m✓ %s\033[0m\n' "$*"; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*"; exit 1; }

# When piped from curl, stdin is the script: read answers from the terminal instead.
exec 3</dev/tty || exec 3<&0

step "1/6 checks"
[ "$(id -u)" -ne 0 ] || die "run this as your normal Ubuntu user, not root"
grep -qi ubuntu /etc/os-release || die "this script expects Ubuntu"
sudo -v || die "the Ubuntu password is needed"
if grep -qi microsoft /proc/version 2>/dev/null; then
  if ! [ -d /run/systemd/system ]; then
    printf '[boot]\nsystemd=true\n' | sudo tee /etc/wsl.conf >/dev/null
    die "systemd was off in WSL; it is on now. In PowerShell run:  wsl --shutdown  then open Ubuntu and run this command again"
  fi
fi
avail=$(df -Pk "$HOME" | awk 'NR==2{print int($4/1024/1024)}')
[ "$avail" -ge 20 ] || die "need at least 20 GB free in Ubuntu (have ${avail} GB)"
ok "Ubuntu, systemd, ${avail} GB free"

step "2/6 Docker"
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sudo sh
fi
sudo systemctl enable --now docker >/dev/null 2>&1 || sudo service docker start
id -nG "$USER" | grep -qw docker || sudo usermod -aG docker "$USER"
sudo docker run --rm hello-world >/dev/null && ok "Docker $(sudo docker version -f '{{.Server.Version}}')"
# this session does not have the docker group yet: run docker commands through sg
d() { sg docker -c "$*"; }

step "3/6 Tailscale (secure HTTPS address without a domain or router)"
if ! command -v tailscale >/dev/null; then
  curl -fsSL https://tailscale.com/install.sh | sh
fi
sudo systemctl enable --now tailscaled >/dev/null 2>&1 || true
if ! sudo tailscale status >/dev/null 2>&1; then
  echo "A sign-in link will appear: open it in a browser and sign in, then come back here."
  sudo tailscale up --hostname=shiftly
fi
sudo tailscale set --hostname=shiftly
TS=$(sudo tailscale status --json | python3 -c 'import json,sys; print(json.load(sys.stdin)["Self"]["DNSName"].rstrip("."))')
[ -n "$TS" ] || die "Tailscale is not signed in"
ok "Tailscale name: $TS"

step "4/6 Funnel (lets phones reach this machine from the internet)"
if ! sudo tailscale funnel status 2>/dev/null | grep -q "Funnel on"; then
  out=$(sudo timeout 20 tailscale funnel --bg --https=443 http://127.0.0.1:3000 2>&1 || true)
  if echo "$out" | grep -qi "https://login.tailscale.com"; then
    echo "$out" | grep -o 'https://login.tailscale.com[^ ]*' | head -1
    echo "Open the link above, approve Funnel, then press Enter here."
    read -r _ <&3
    sudo tailscale funnel --bg --https=443 http://127.0.0.1:3000 >/dev/null
  fi
fi
sudo tailscale funnel status | grep -q "$TS" && ok "Funnel enabled"

step "5/6 download Shiftly"
if [ -d "$DIR/.git" ]; then git -C "$DIR" pull --ff-only; else git clone "$REPO" "$DIR"; fi
mkdir -p "$BACKUP_DIR"
ok "code in $DIR, backups in $BACKUP_DIR"

step "6/6 install (10–15 minutes the first time)"
cd "$DIR/deploy/onprem"
d "FUNNEL=1 BACKUP_DIR='$BACKUP_DIR' bash scripts/install.sh"

DISTRO="${WSL_DISTRO_NAME:-Ubuntu-24.04}"
WINPATH="\\\\wsl\$\\$DISTRO$(echo "$DIR/deploy/onprem/windows" | tr / '\\')"
cat <<MSG

  Shiftly is running:   https://$TS
  Open it on any phone or computer and create the first account (the owner).

  NEXT, three things:
   1. Copy  $DIR/deploy/onprem/secrets/vault-init.json  to two USB drives, then delete it:
        shred -u $DIR/deploy/onprem/secrets/vault-init.json
   2. In Windows PowerShell (as Administrator), so it starts after every reboot:
        cd "$WINPATH"
        powershell -ExecutionPolicy Bypass -File .\\register-tasks.ps1 -Funnel -Distro $DISTRO -LinuxUser $USER
   3. After every Windows restart, open Ubuntu and run:
        bash $DIR/deploy/onprem/scripts/unseal.sh
MSG
