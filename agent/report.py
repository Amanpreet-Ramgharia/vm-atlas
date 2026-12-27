#!/usr/bin/env python3
"""VM Atlas reporter: reads this VM's state and posts it to the dashboard. Standard library only.

It runs as root (docker, the journal and app data need it) inside a read-only systemd sandbox, takes no
instructions from the dashboard, and sends facts only: no file contents, passwords or private keys.
  report.py            collect and send
  report.py --print    collect and print, send nothing
"""
import json
import os
import re
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

CONFIG = Path(os.environ.get('VM_ATLAS_CONFIG', '/etc/vm-atlas/report.json'))
CACHE = Path(os.environ.get('STATE_DIRECTORY', '/var/lib/vm-atlas-report')) / 'slow.json'
SLOW_EVERY = 600   # logins and data change slowly and cost more to read
DU_EVERY = 86400   # measuring a large folder reads thousands of files, so once a day is enough

# Part of any Ubuntu cloud VM, so not worth listing as "what this VM runs".
SYSTEM = re.compile(r'^(acpid|chrony|cron|dbus|fwupd|getty@.*|serial-getty@.*|iscsid|ModemManager|multipathd|'
                    r'networkd-dispatcher|polkit|rpcbind|rsyslog|snapd|snap\..*|ssh|systemd-.*|udisks2|'
                    r'unattended-upgrades|user@.*|containerd|packagekit|vm-atlas-report|upower|'
                    r'apt-.*|cloud-.*|man-db|motd-news|sysstat.*)\.service$')
SYSTEM_TIMER = re.compile(r'^(apport|apt-|dpkg-|e2scrub|fstrim|fwupd|logrotate|man-db|motd|sysstat|systemd-|update-notifier|'
                          r'xfs_scrub|vm-atlas-report|snapd|ua-)')


def run(*cmd, timeout=20):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except (OSError, subprocess.TimeoutExpired):
        return ''


def show(units, props):
    """systemctl show for several units -> list of dicts, in order."""
    if not units:
        return []
    out = run('systemctl', 'show', '-p', ','.join(props), *units)
    return [dict(line.split('=', 1) for line in block.splitlines() if '=' in line)
            for block in out.strip().split('\n\n')]


def cpu_times():
    v = [int(x) for x in Path('/proc/stat').read_text().split('\n', 1)[0].split()[1:9]]
    return sum(v), v[3] + v[4], v[7]


def resources():
    t1, i1, s1 = cpu_times()
    time.sleep(1)
    t2, i2, s2 = cpu_times()
    span = max(t2 - t1, 1)
    mem = {k: int(v.split()[0]) * 1024 for k, v in
           (line.split(':') for line in Path('/proc/meminfo').read_text().splitlines())}
    st = os.statvfs('/')
    total, free = st.f_blocks * st.f_frsize, st.f_bavail * st.f_frsize
    return {
        'cpu': round(100 * (1 - (i2 - i1) / span), 1), 'steal': round(100 * (s2 - s1) / span, 1),
        'cpus': os.cpu_count(), 'load': [float(x) for x in Path('/proc/loadavg').read_text().split()[:3]],
        'mem_total': mem['MemTotal'], 'mem_available': mem['MemAvailable'],
        'swap_total': mem['SwapTotal'], 'swap_used': mem['SwapTotal'] - mem['SwapFree'],
        'disk_total': total, 'disk_used': total - free,
        'uptime': int(float(Path('/proc/uptime').read_text().split()[0])),
    }


def num(v):
    return int(v) if v and v.isdigit() and int(v) < 2 ** 62 else None


def services():
    names = [line.split()[0] for line in
             run('systemctl', 'list-units', '--type=service', '--state=running', '--no-legend', '--plain').splitlines()]
    names = [n for n in names if not SYSTEM.match(n)]
    return [{'unit': d['Id'].removesuffix('.service'), 'about': d.get('Description', ''),
             'memory': num(d.get('MemoryCurrent')), 'restarts': num(d.get('NRestarts')) or 0,
             'since': d.get('ActiveEnterTimestamp', '')}
            for d in show(names, ['Id', 'Description', 'MemoryCurrent', 'NRestarts', 'ActiveEnterTimestamp'])
            if d.get('Id')]


def failed_units():
    return [line.split()[0] for line in
            run('systemctl', 'list-units', '--state=failed', '--no-legend', '--plain').splitlines()]


def containers():
    if not Path('/run/docker.sock').exists():
        return []
    out = []
    for line in run('docker', 'ps', '--no-trunc', '--format', '{{json .}}').splitlines():
        c = json.loads(line)
        mem = None
        try:
            mem = int(Path(f'/sys/fs/cgroup/system.slice/docker-{c["ID"]}.scope/memory.current').read_text())
        except OSError:
            pass
        out.append({'name': c['Names'], 'image': c['Image'], 'status': c['Status'], 'memory': mem})
    return out


def jobs():
    try:
        timers = json.loads(run('systemctl', 'list-timers', '--all', '--output=json') or '[]')
    except ValueError:
        return []
    timers = [t for t in timers if t.get('activates') and not SYSTEM_TIMER.match(t['unit'])]
    info = show([t['activates'] for t in timers], ['Id', 'Description', 'Result', 'ExecMainStatus'])
    return [{'unit': t['unit'].removesuffix('.timer'), 'about': d.get('Description', ''),
             'last': (t.get('last') or 0) // 1_000_000 or None, 'next': (t.get('next') or 0) // 1_000_000 or None,
             'ok': d.get('Result') == 'success'} for t, d in zip(timers, info)]


ACCEPT = re.compile(r'Accepted (\S+) for (\S+) from (\S+) port \d+ ssh2(?:: \S+ (.*))?$')
REJECT = re.compile(r'(Invalid user|Failed \S+ for|maximum authentication attempts|not allowed because)')


def logins():
    keys = []
    for home in [Path('/root'), *Path('/home').iterdir()]:
        f = home / '.ssh/authorized_keys'
        if not f.is_file():
            continue
        for line in run('ssh-keygen', '-lf', str(f)).splitlines():
            m = re.match(r'(\d+) (\S+) (.*) \((\S+)\)$', line)
            if m:
                blocked = home.name == 'root' and 'command="echo' in f.read_text(errors='replace')
                keys.append({'user': home.name, 'fingerprint': m[2], 'comment': m[3],
                             'type': f'{m[4]} {m[1]}', 'blocked': blocked})
    seen, rejected = {}, 0
    day_ago = time.time() - 86400
    for line in run('journalctl', '-t', 'sshd', '-t', 'sshd-session', '--since', '-7 days', '-o', 'short-unix',
                    '--no-pager', '-q', timeout=60).splitlines():
        m = ACCEPT.search(line)
        ts = float(line.split(' ', 1)[0])
        if m:
            cert = re.search(r'ID (\S+) \(serial', m[4] or '')   # a new certificate per session: group them by owner
            k = (m[2], m[3], f'ID {cert[1]}' if cert else m[4] or m[1])
            n, _ = seen.get(k, (0, 0))
            seen[k] = (n + 1, int(ts))
        elif ts > day_ago and REJECT.search(line):
            rejected += 1
    conf = dict(line.split(' ', 1) for line in run('sshd', '-T').splitlines() if ' ' in line)
    return {
        'keys': keys, 'rejected_24h': rejected,
        'recent': sorted(({'user': u, 'from': ip, 'with': w, 'count': n, 'last': last}
                          for (u, ip, w), (n, last) in seen.items()), key=lambda r: -r['last'])[:12],
        'password_login': conf.get('passwordauthentication') == 'yes',
        'root_login': conf.get('permitrootlogin', '?'),
    }


def sessions():
    out = []
    for line in run('who').splitlines():
        m = re.match(r'(\S+)\s+(\S+)\s+(\S+ \S+)(?:\s+\((.*)\))?', line)
        if m:
            out.append({'user': m[1], 'tty': m[2], 'since': m[3], 'from': m[4] or 'console'})
    return out


def du(path):
    cache = CACHE.with_name('sizes.json')
    try:
        sizes = json.loads(cache.read_text())
    except (OSError, ValueError):
        sizes = {}
    size, at = sizes.get(path, (None, 0))
    if size is None or not 0 <= time.time() - at < DU_EVERY:
        m = re.match(r'(\d+)', run('du', '-sxb', path, timeout=90))
        size = int(m[1]) if m else None
        sizes[path] = (size, time.time())
        try:
            cache.write_text(json.dumps(sizes))
        except OSError:
            pass
    return size


def sqlite_counts(path, queries):
    # Never create -wal/-shm files beside a live app's database: read-only, and immutable when no WAL is present.
    flags = 'mode=ro' if Path(path + '-wal').exists() else 'mode=ro&immutable=1'
    db = sqlite3.connect(f'file:{path}?{flags}', uri=True, timeout=5)
    try:
        return [{'label': label, 'value': db.execute(q).fetchone()[0]} for label, q in queries.items()]
    finally:
        db.close()


def redis_info(host, port, conf):
    m = re.search(r'^\s*requirepass\s+"?([^"\s]+)"?', Path(conf).read_text(), re.M)
    cmds = ([['AUTH', m[1]]] if m else []) + [['DBSIZE']]
    with socket.create_connection((host, port), 5) as s:
        s.settimeout(5)
        f = s.makefile('rb')
        replies = []
        for c in cmds:
            s.sendall(b'*%d\r\n' % len(c) + b''.join(b'$%d\r\n%s\r\n' % (len(a.encode()), a.encode()) for a in c))
            replies.append(f.readline().decode().strip())
    return [{'label': 'Keys', 'value': int(replies[-1][1:]) if replies[-1].startswith(':') else None}]


def data(items):
    out = []
    for it in items:
        d = {'name': it['name'], 'about': it.get('about', ''), 'path': it['path'], 'size': None, 'facts': []}
        p = Path(it['path'])
        if not p.exists():
            continue
        try:
            if it['kind'] == 'dir':
                d['size'] = du(it['path'])
            elif it['kind'] == 'sqlite':
                d['size'] = sum(f.stat().st_size for f in p.parent.glob(p.name + '*'))
                d['facts'] = sqlite_counts(it['path'], it['counts'])
            elif it['kind'] == 'redis':
                d['size'] = du(it['path'])
                d['facts'] = redis_info(it['host'], it['port'], it['conf'])
            elif it['kind'] == 'files':
                files = [f for f in p.rglob(it.get('match', '*')) if f.is_file()]
                d['size'] = sum(f.stat().st_size for f in files)
                d['facts'] = [{'label': 'Files', 'value': len(files)}]
                if files:
                    d['newest'] = int(max(f.stat().st_mtime for f in files))
        except Exception as e:  # one unreadable store must not hide the rest of the report
            d['error'] = f'{type(e).__name__}: {e}'[:160]
        out.append(d)
    return out


def updates():
    try:
        m = re.search(r'(\d+) updates? can be applied', Path('/var/lib/update-notifier/updates-available').read_text())
        return int(m[1]) if m else 0
    except OSError:
        return None


def slow(cfg):
    try:
        c = json.loads(CACHE.read_text())
        if 0 <= time.time() - c['at'] < SLOW_EVERY and c['config'] == cfg.get('data', []):
            return c['slow']
    except (OSError, ValueError, KeyError):
        pass
    s = {'logins': logins(), 'data': data(cfg.get('data', [])), 'updates': updates()}
    try:
        CACHE.write_text(json.dumps({'at': time.time(), 'config': cfg.get('data', []), 'slow': s}))
    except OSError:
        pass
    return s


def collect(cfg):
    osr = dict(line.split('=', 1) for line in Path('/etc/os-release').read_text().splitlines() if '=' in line)
    return {'vm': cfg['vm'], 'at': int(time.time()), 'hostname': socket.gethostname(),
            'os': osr.get('PRETTY_NAME', '').strip('"'), 'kernel': os.uname().release,
            'reboot_required': Path('/run/reboot-required').exists(),
            'resources': resources(), 'services': services(), 'containers': containers(),
            'failed': failed_units(), 'jobs': jobs(), 'sessions': sessions(), **slow(cfg)}


def send(cfg, report):
    headers = {'Content-Type': 'application/json', 'User-Agent': 'vm-atlas-reporter/1.0',
               'Authorization': 'Bearer ' + os.environ['VM_ATLAS_TOKEN']}
    if os.environ.get('CF_ACCESS_CLIENT_ID'):
        headers['CF-Access-Client-Id'] = os.environ['CF_ACCESS_CLIENT_ID']
        headers['CF-Access-Client-Secret'] = os.environ['CF_ACCESS_CLIENT_SECRET']
    req = urllib.request.Request(cfg['url'], json.dumps(report).encode(), headers, method='POST')

    class NoRedirect(urllib.request.HTTPRedirectHandler):  # a redirect means the Access login page, never follow it
        def redirect_request(self, *a):
            return None
    with urllib.request.build_opener(NoRedirect).open(req, timeout=20) as r:
        r.read()


if __name__ == '__main__':
    config = json.loads(CONFIG.read_text())
    rep = collect(config)
    if '--print' in sys.argv:
        print(json.dumps(rep, indent=1))
    else:
        try:
            send(config, rep)
        except Exception as e:
            sys.exit(f'report not delivered: {e}')
