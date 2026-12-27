#!/bin/bash
# Installs the dashboard on one VM. From this repository: sudo deploy/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f app/fleet.json ] || { echo "First copy app/fleet.example.json to app/fleet.json and describe your VMs"; exit 1; }
REL=/opt/vm-atlas/releases/$(date -u +%Y%m%dT%H%M%SZ)
id vm-atlas >/dev/null 2>&1 || useradd --system --home /var/lib/vm-atlas --shell /usr/sbin/nologin vm-atlas
install -d -m 0755 /etc/vm-atlas "$REL" "$REL/static"
install -m 0644 app/server.py app/fleet.json "$REL/"
install -m 0644 app/static/* "$REL/static/"
[ -f /etc/vm-atlas/tokens.json ] || echo '{}' > /etc/vm-atlas/tokens.json
chown root:vm-atlas /etc/vm-atlas/tokens.json; chmod 0640 /etc/vm-atlas/tokens.json
install -m 0644 deploy/vm-atlas.service /etc/systemd/system/
ln -sfn "$REL" /opt/vm-atlas/current
systemctl daemon-reload
[ -f /etc/vm-atlas/server.env ] || { echo "Installed. Add /etc/vm-atlas/server.env, then run: sudo systemctl enable --now vm-atlas"; exit 0; }
systemctl enable vm-atlas.service
systemctl restart vm-atlas.service
ls -1dt /opt/vm-atlas/releases/* | tail -n +6 | xargs -r rm -rf   # keep the five newest
echo "Installed $REL"
