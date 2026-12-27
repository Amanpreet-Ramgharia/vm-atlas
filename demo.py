#!/usr/bin/env python3
"""Runs VM Atlas on this computer with made-up servers. Nothing is installed and nothing leaves this computer.

  python3 demo.py          then open http://127.0.0.1:8780
"""
import json
import math
import random
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / 'app'))
import server  # noqa: E402

MB, GB = 1024 ** 2, 1024 ** 3
KEY = {'user': 'admin', 'fingerprint': 'SHA256:made-up-fingerprint-for-the-demo', 'comment': 'laptop', 'type': 'ED25519 256', 'blocked': False}
# id: memory GB, disk GB, disk used GB, usual cpu %, containers, services (name, about, MB), jobs (name, about, worked)
VMS = {
    'web-01': (4, 50, 21, 24, [('shop-web', 'shop/web:1.8', 760), ('shop-api', 'shop/api:1.8', 540), ('shop-worker', 'shop/api:1.8', 310)],
               [('caddy', 'Web server', 64), ('tailscaled', 'Private network', 48)], [('backup', 'Nightly backup', True)]),
    'db-01': (8, 100, 63, 15, [], [('postgresql@17-main', 'PostgreSQL 17', 2900), ('redis-server', 'Job queue', 240), ('tailscaled', 'Private network', 46)],
              [('backup', 'Nightly backup', True), ('vacuum', 'Weekly database tidy', True)]),
    'dns-01': (1, 30, 6, 4, [], [('AdGuardHome', 'Ad-blocking DNS', 190), ('tailscaled', 'Private network', 44)], [('backup', 'Nightly backup', False)]),
    'monitor-01': (1, 30, 9, 7, [], [('uptime-monitor', 'Checks every service', 120), ('cloudflared', 'Tunnel', 38), ('tailscaled', 'Private network', 45)],
                   [('backup', 'Nightly backup', True)]),
}
DATA = {
    'web-01': [('Uploads', 'Pictures sent by customers', 7.4, [('Files', 18240)])],
    'db-01': [('Shop database', 'Orders and customers', 41.2, [('Orders', 52310)]), ('Redis', 'Job queue', .1, [('Keys', 412)])],
    'dns-01': [('AdGuard Home', 'Settings and blocklists', .3, [('Files', 31)])],
    'monitor-01': [('Uptime history', 'Check results', 1.1, [('Files', 9)])],
}


def report(vm, now):
    mem, disk, used, cpu, containers, services, jobs = VMS[vm]
    busy = sum(m for *_, m in containers + services) * MB
    up = 86400 * 12 + int(now) % 86400
    since = time.strftime('%a %Y-%m-%d %H:%M:%S UTC', time.gmtime(now - up))
    three = int(now) - int(now) % 86400 + 3 * 3600   # 03:00 UTC today
    last = three if three <= now else three - 86400
    return {
        'vm': vm, 'at': int(now), 'hostname': vm, 'os': 'Ubuntu 24.04 LTS', 'kernel': '6.8.0-demo', 'reboot_required': False,
        'resources': {'cpu': round(max(1, random.gauss(cpu, 3)), 1), 'steal': 0, 'cpus': 2, 'load': [.2, .2, .2],
                      'mem_total': mem * GB, 'mem_available': int(mem * GB - busy * random.uniform(1.18, 1.24)),
                      'swap_total': 2 * GB, 'swap_used': 90 * MB, 'disk_total': disk * GB, 'disk_used': used * GB, 'uptime': up},
        'services': [{'unit': n, 'about': a, 'memory': m * MB, 'restarts': 0, 'since': since} for n, a, m in services],
        'containers': [{'name': n, 'image': i, 'status': 'Up 12 days', 'memory': m * MB} for n, i, m in containers],
        'failed': [], 'sessions': [], 'updates': 0,
        'jobs': [{'unit': n, 'about': a, 'last': last, 'next': last + 86400, 'ok': ok} for n, a, ok in jobs],
        'logins': {'keys': [KEY], 'rejected_24h': 0, 'password_login': False, 'root_login': 'no', 'recent': [
            {'user': 'admin', 'from': '100.64.0.20', 'with': 'ED25519 ' + KEY['fingerprint'], 'count': 3, 'last': int(now) - 7400}]},
        'data': [{'name': n, 'about': a, 'path': '', 'size': int(s * GB), 'facts': [{'label': k, 'value': v} for k, v in f]}
                 for n, a, s, f in DATA[vm]],
    }


def fill(path):
    """A week of history, so the graphs have something to show."""
    db, now = server.connect(path), int(time.time())
    db.executescript(server.SCHEMA)
    with db:
        for vm, (mem, disk, used, cpu, containers, services, _) in VMS.items():
            base = 120 * sum(m for *_, m in containers + services) / (mem * 1024)
            for at in range(now - now % 300 - 7 * 86400, now, 300):
                day = math.sin((at % 86400) / 86400 * 2 * math.pi - 2)
                db.execute('INSERT INTO samples VALUES (?,?,?,?,?)', (
                    vm, at, round(max(1, cpu * (1 + .5 * day) + random.gauss(0, 2)), 1),
                    round(base * (1 + .05 * day) + random.gauss(0, .5), 1), round(100 * used / disk, 1)))
        db.executemany('INSERT INTO events (at,vm,kind,text) VALUES (?,?,?,?)', [
            (now - 93000, 'monitor-01', 'restarted', 'The VM restarted'),
            (now - 52000, 'web-01', 'stopped', 'shop-worker stopped running'),
            (now - 51800, 'web-01', 'started', 'shop-worker started running')])
    db.close()


def keep_reporting(path):
    while True:
        db = server.connect(path)
        for vm in VMS:
            server.store(db, vm, report(vm, time.time()))
        db.close()
        time.sleep(60)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as folder:
        db_path, tokens = str(Path(folder) / 'demo.sqlite3'), Path(folder) / 'tokens.json'
        tokens.write_text(json.dumps({}))   # no tokens: the demo accepts no reports from outside
        fill(db_path)
        threading.Thread(target=keep_reporting, args=(db_path,), daemon=True).start()
        sys.argv = ['server.py', '--db', db_path, '--tokens', str(tokens), '--fleet', str(ROOT / 'app/fleet.example.json'), '--no-access', *sys.argv[1:]]
        print('VM Atlas demo: open http://127.0.0.1:8780 (Ctrl+C to stop)', flush=True)
        try:
            server.main()
        except KeyboardInterrupt:
            pass
