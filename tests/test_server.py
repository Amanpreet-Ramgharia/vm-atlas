"""python3 -m unittest discover tests"""
import hashlib, json, os, subprocess, sys, tempfile, threading, time, unittest, urllib.error, urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path[:0] = [str(ROOT), str(ROOT / 'app')]
import demo, server

TOKEN = 'a' * 40


class Deny:
    allowed = staticmethod(lambda token: False)


class ServerTest(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        path = str(Path(self.dir.name) / 't.sqlite3')
        db = server.connect(path); db.executescript(server.SCHEMA); db.close()
        s = self.s = ThreadingHTTPServer(('127.0.0.1', 0), server.Handler)
        s.db_path, s.access, s.fleet = path, None, json.loads((ROOT / 'app/fleet.example.json').read_text())
        s.tokens, s.links = {'web-01': hashlib.sha256(TOKEN.encode()).hexdigest()}, server.Links([])
        threading.Thread(target=s.serve_forever, daemon=True).start()

    def tearDown(self):
        self.s.shutdown(); self.s.server_close(); self.dir.cleanup()

    def ask(self, path, body=None, token=None):
        req = urllib.request.Request(f'http://127.0.0.1:{self.s.server_port}{path}', None if body is None else json.dumps(body).encode(),
                                     {'Authorization': f'Bearer {token}'} if token else {})
        try:
            with urllib.request.urlopen(req, timeout=5) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read()

    def test_report_is_stored_and_shown(self):
        self.assertEqual(self.ask('/api/report', demo.report('web-01', time.time()), TOKEN)[0], 200)
        vms = {v['id']: v for v in json.loads(self.ask('/api/state')[1])['vms']}
        self.assertEqual(vms['web-01']['report']['hostname'], 'web-01')
        self.assertIsNone(vms['db-01']['report'])
        self.assertEqual(len(json.loads(self.ask('/api/history?vm=web-01')[1])), 1)

    def test_bad_reports_are_refused(self):
        good = demo.report('web-01', time.time())
        self.assertEqual(self.ask('/api/report', good)[0], 401)
        self.assertEqual(self.ask('/api/report', good, 'b' * 40)[0], 401)
        self.assertEqual(self.ask('/api/report', demo.report('db-01', time.time()), TOKEN)[0], 403)
        self.assertEqual(self.ask('/api/report', {'vm': 'web-01'}, TOKEN)[0], 400)

    def test_reading_needs_a_login(self):
        self.s.access = Deny
        for path in ('/', '/app.js', '/api/state', '/api/history?vm=web-01'):
            self.assertEqual(self.ask(path)[0], 403, path)
        self.assertEqual(self.ask('/healthz')[0], 200)

    def test_a_malformed_login_token_is_refused(self):
        a = server.Access('team', 'aud', 'you@example.com')
        a.fetched = time.time()   # do not go online for keys
        for t in ('', 'x', 'a.b.c', 'e30.e30.e30'):
            self.assertFalse(a.allowed(t))

    def test_changes_are_noticed(self):
        old, new = demo.report('web-01', time.time()), demo.report('web-01', time.time())
        new['containers'] = new['containers'][1:]
        new['logins'] = {'keys': []}
        self.assertEqual([t for _, t in server.changes(old, new)], ['shop-web stopped running', 'An SSH key was removed'])

    def test_server_will_not_start_without_login_settings(self):
        env = {k: v for k, v in os.environ.items() if not k.startswith('ACCESS_')}
        (Path(self.dir.name) / 'tok.json').write_text('{}')
        r = subprocess.run([sys.executable, str(ROOT / 'app/server.py'), '--db', self.dir.name + '/x.sqlite3', '--tokens', self.dir.name + '/tok.json',
                            '--fleet', str(ROOT / 'app/fleet.example.json'), '--port', '0'], env=env, capture_output=True, text=True, timeout=10)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('ACCESS_TEAM', r.stderr)


if __name__ == '__main__':
    unittest.main()
