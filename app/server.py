#!/usr/bin/env python3
"""VM Atlas: private dashboard for the VMs. Standard library only; binds to 127.0.0.1 behind Cloudflare.

Reading needs a signed Cloudflare Access token for the owner's email (checked here as well as at Cloudflare).
Writing (POST /api/report) needs the VM's own token, and a VM can only write its own report.
"""
import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

ROOT = Path(__file__).resolve().parent
MAX_REPORT = 512 * 1024
SAMPLE_EVERY = 300
KEEP_DAYS = 30
STATIC = {'/': ('index.html', 'text/html'), '/app.js': ('app.js', 'text/javascript'), '/stage.js': ('stage.js', 'text/javascript'),
          '/app.css': ('app.css', 'text/css')}

SCHEMA = """
CREATE TABLE IF NOT EXISTS latest (vm TEXT PRIMARY KEY, received INTEGER, body TEXT);
CREATE TABLE IF NOT EXISTS samples (vm TEXT, at INTEGER, cpu REAL, mem REAL, disk REAL, PRIMARY KEY (vm, at)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY, at INTEGER, vm TEXT, kind TEXT, text TEXT);
"""


def connect(path):
    db = sqlite3.connect(path, timeout=10)
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('PRAGMA synchronous=NORMAL')
    return db


# ---------- Cloudflare Access token (RS256 JWT) ----------

def b64(s):
    return base64.urlsafe_b64decode(s + '=' * (-len(s) % 4))


class Access:
    DIGEST = bytes.fromhex('3031300d060960864801650304020105000420')  # PKCS#1 v1.5 prefix for SHA-256

    def __init__(self, team, aud, email):
        self.issuer, self.aud, self.email = f'https://{team}.cloudflareaccess.com', aud, email.lower()
        self.keys, self.fetched, self.lock = {}, 0, threading.Lock()

    def key(self, kid):
        with self.lock:
            age = time.time() - self.fetched
            if age > 21600 or (kid not in self.keys and age > 30):  # keys rotate; refetch at most every 30 s
                self.fetched = time.time()
                try:
                    req = urllib.request.Request(self.issuer + '/cdn-cgi/access/certs', headers={'User-Agent': 'vm-atlas/1.0'})
                    with urllib.request.urlopen(req, timeout=10) as r:
                        self.keys = {k['kid']: (int.from_bytes(b64(k['n']), 'big'), int.from_bytes(b64(k['e']), 'big'))
                                     for k in json.load(r)['keys'] if k.get('kty') == 'RSA'}
                except (OSError, ValueError, KeyError):
                    pass
            return self.keys.get(kid)

    def allowed(self, token):
        try:
            head, body, sig = token.split('.')
            h, claims, sig = json.loads(b64(head)), json.loads(b64(body)), b64(sig)
            key = self.key(h['kid']) if h.get('alg') == 'RS256' else None
            if not key:
                return False
            n, e = key
            size = (n.bit_length() + 7) // 8
            tail = self.DIGEST + hashlib.sha256(f'{head}.{body}'.encode()).digest()
            want = b'\x00\x01' + b'\xff' * (size - len(tail) - 3) + b'\x00' + tail
            got = pow(int.from_bytes(sig, 'big'), e, n).to_bytes(size, 'big')
            aud = claims.get('aud')
            now = time.time()
            return (len(sig) == size and hmac.compare_digest(got, want)
                    and self.aud in (aud if isinstance(aud, list) else [aud])
                    and claims.get('iss') == self.issuer
                    and claims['exp'] > now and claims.get('nbf', 0) <= now + 60
                    and str(claims.get('email', '')).lower() == self.email)
        except (ValueError, KeyError, TypeError, AttributeError, OverflowError):
            return False


# ---------- reports ----------

def names(report):
    return ({('service', s['unit']): s.get('about') or s['unit'] for s in report.get('services', [])}
            | {('container', c['name']): c['name'] for c in report.get('containers', [])})


def changes(old, new):
    """What changed between two reports, as (kind, sentence)."""
    a, b, out = names(old), names(new), []
    out += [('stopped', f'{a[k]} stopped running') for k in a if k not in b]
    out += [('started', f'{b[k]} started running') for k in b if k not in a]
    out += [('failed', f'{u} failed') for u in new.get('failed', []) if u not in old.get('failed', [])]
    if new['resources']['uptime'] < old['resources']['uptime']:
        out.append(('restarted', 'The VM restarted'))
    was = {(k['user'], k['fingerprint']) for k in old['logins']['keys']}
    now = {(k['user'], k['fingerprint']): k for k in new['logins']['keys']}
    out += [('login', f'New SSH key can log in as {k["user"]}: {k["comment"]}') for i, k in now.items() if i not in was]
    out += [('login', 'An SSH key was removed') for i in was if i not in now]
    return out


def store(db, vm, report):
    now = int(time.time())
    r = report['resources']
    cpu = float(r['cpu'])
    mem = 100 * (1 - r['mem_available'] / r['mem_total'])
    disk = 100 * r['disk_used'] / r['disk_total']
    with db:
        row = db.execute('SELECT body FROM latest WHERE vm=?', (vm,)).fetchone()
        if row:
            db.executemany('INSERT INTO events (at,vm,kind,text) VALUES (?,?,?,?)',
                           [(now, vm, k, t[:300]) for k, t in changes(json.loads(row[0]), report)])
        else:
            db.execute('INSERT INTO events (at,vm,kind,text) VALUES (?,?,?,?)', (now, vm, 'started', 'First status report'))
        db.execute('INSERT OR REPLACE INTO latest VALUES (?,?,?)', (vm, now, json.dumps(report)))
        db.execute('INSERT OR REPLACE INTO samples VALUES (?,?,?,?,?)',
                   (vm, now - now % SAMPLE_EVERY, cpu, round(mem, 1), round(disk, 1)))
        db.execute('DELETE FROM samples WHERE vm=? AND at<?', (vm, now - KEEP_DAYS * 86400))
        db.execute('DELETE FROM events WHERE id <= (SELECT MAX(id) FROM events) - 2000')


# ---------- links ----------

class Links(threading.Thread):
    """Checks the linked apps every two minutes. Any answer below 500 means the app is up."""

    def __init__(self, links):
        super().__init__(daemon=True)
        self.links, self.state = links, {}

    def check(self, url):
        class Stay(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *a):
                return None
        try:
            req = urllib.request.Request(url, headers={'User-Agent': 'vm-atlas/1.0'})
            with urllib.request.build_opener(Stay).open(req, timeout=15) as r:
                return r.status < 500
        except urllib.error.HTTPError as e:
            return e.code < 500
        except OSError:
            return False

    def run(self):
        while True:
            for link in self.links:
                if link.get('check'):
                    self.state[link['name']] = {'up': self.check(link['check']), 'at': int(time.time())}
            time.sleep(120)


# ---------- web ----------

class Handler(BaseHTTPRequestHandler):
    server_version, sys_version = 'VMAtlas/1.0', ''
    timeout = 30

    def log_message(self, *a):
        pass

    def send(self, code, body, ctype='application/json'):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        for k, v in {'Content-Type': ctype + '; charset=utf-8', 'Content-Length': str(len(data)), 'Cache-Control': 'no-store',
                     'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
                     'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                                                "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}.items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        u, s = urlsplit(self.path), self.server
        if u.path == '/healthz':
            return self.send(200, {'ok': True})
        if s.access and not s.access.allowed(self.headers.get('Cf-Access-Jwt-Assertion') or ''):
            return self.send(403, {'error': 'Sign in through Cloudflare Access'})
        if u.path in STATIC:
            name, ctype = STATIC[u.path]
            return self.send(200, (ROOT / 'static' / name).read_bytes(), ctype)
        db = connect(s.db_path)
        try:
            if u.path == '/api/state':
                got = {vm: (at, json.loads(body)) for vm, at, body in db.execute('SELECT vm,received,body FROM latest')}
                return self.send(200, {
                    'now': int(time.time()), 'known_ips': s.fleet['known_ips'],
                    'links': [{k: v for k, v in x.items() if k != 'check'} | {'state': s.links.state.get(x['name'])}
                              for x in s.fleet['links']],
                    'vms': [v | {'received': got.get(v['id'], (None,))[0], 'report': got.get(v['id'], (0, None))[1]}
                            for v in s.fleet['vms']],
                    'events': [dict(zip(('at', 'vm', 'kind', 'text'), r)) for r in
                               db.execute('SELECT at,vm,kind,text FROM events ORDER BY id DESC LIMIT 150')]})
            if u.path == '/api/history':
                vm = (parse_qs(u.query).get('vm') or [''])[0]
                rows = db.execute('SELECT at,cpu,mem,disk FROM samples WHERE vm=? AND at>? ORDER BY at',
                                  (vm, int(time.time()) - 7 * 86400)).fetchall()
                return self.send(200, rows)
        finally:
            db.close()
        self.send(404, {'error': 'not found'})

    def do_POST(self):
        if self.path != '/api/report':
            return self.send(404, {'error': 'not found'})
        m = re.fullmatch(r'Bearer ([\w-]{20,100})', self.headers.get('Authorization') or '')
        digest = hashlib.sha256(m[1].encode()).hexdigest() if m else ''
        vm = next((v for v, h in self.server.tokens.items() if hmac.compare_digest(h, digest)), None)
        if not vm:
            return self.send(401, {'error': 'unknown token'})
        n = self.headers.get('Content-Length') or ''
        if not n.isdigit() or int(n) > MAX_REPORT:
            return self.send(413, {'error': 'too large'})
        try:
            report = json.loads(self.rfile.read(int(n)))
            if report.get('vm') != vm:
                return self.send(403, {'error': 'this token belongs to another VM'})
            db = connect(self.server.db_path)
            try:
                store(db, vm, report)
            finally:
                db.close()
        except (ValueError, KeyError, TypeError, AttributeError, ZeroDivisionError):
            return self.send(400, {'error': 'bad report'})
        self.send(200, {'ok': True})


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--db', required=True)
    p.add_argument('--port', type=int, default=8780)
    p.add_argument('--fleet', default=str(ROOT / 'fleet.json'))
    p.add_argument('--tokens', required=True, help='JSON: VM id -> sha256 of its token')
    p.add_argument('--no-access', action='store_true', help='local testing only: skip the Cloudflare Access check')
    a = p.parse_args()
    db = connect(a.db)
    db.executescript(SCHEMA)
    db.close()
    srv = ThreadingHTTPServer(('127.0.0.1', a.port), Handler)
    srv.daemon_threads = True
    srv.db_path, srv.fleet = a.db, json.loads(Path(a.fleet).read_text())
    srv.tokens = json.loads(Path(a.tokens).read_text())
    # Missing settings stop the server rather than leaving it open.
    srv.access = None if a.no_access else Access(os.environ['ACCESS_TEAM'], os.environ['ACCESS_AUD'], os.environ['ACCESS_EMAIL'])
    srv.links = Links(srv.fleet['links'])
    srv.links.start()
    srv.serve_forever()


if __name__ == '__main__':
    main()
