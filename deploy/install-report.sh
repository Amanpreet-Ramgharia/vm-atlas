#!/bin/bash
# Installs the reporter. On every VM, from this repository: sudo deploy/install-report.sh my-vm.json
# The file is your copy of deploy/report.example.json. Needs /etc/vm-atlas/report.env (see the README).
set -euo pipefail
CONFIG=$(realpath "${1:?your report config file}")
cd "$(dirname "$0")/.."
python3 -m json.tool "$CONFIG" >/dev/null
[ -f /etc/vm-atlas/report.env ] || { echo "Missing /etc/vm-atlas/report.env"; exit 1; }
chown root:root /etc/vm-atlas/report.env; chmod 0600 /etc/vm-atlas/report.env
install -d -m 0755 /usr/local/lib/vm-atlas
install -m 0644 agent/report.py /usr/local/lib/vm-atlas/report.py
install -m 0644 "$CONFIG" /etc/vm-atlas/report.json
install -m 0644 deploy/vm-atlas-report.service deploy/vm-atlas-report.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now vm-atlas-report.timer
systemctl start vm-atlas-report.service || echo "The first report was not delivered. The timer tries again every minute."
echo "Reporter installed"
