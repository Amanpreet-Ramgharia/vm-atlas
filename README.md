# VM Atlas

A private dashboard for a handful of Linux servers. Each server is drawn as a circuit board, and each service on it is a chip: the bigger the chip, the more memory it uses.

![Four made-up servers drawn as stacked circuit boards, with a list of free memory beside them](docs/overview.png)

It is plain Python and JavaScript, with no packages to install and nothing loaded from other sites. All the servers in the pictures are made up.

## Try it

You need Python 3.9 or later. This starts it on your own computer with made-up servers:

```bash
python3 demo.py
```

Then open http://127.0.0.1:8780.

## What it shows

- What each server runs, found automatically from `systemd` and Docker
- Memory, processor and storage, with graphs for the last 24 hours and 7 days
- Scheduled jobs, and whether the last run worked
- Which SSH keys can log in, and who has logged in this week
- What changed: services that stopped, restarts, and SSH keys that were added or removed

![One server's page, with its board and a table of what it is running](docs/one-vm.png)

## How it works

```text
each server                       one server
report.py, every minute  ----->   server.py + SQLite  ----->  your browser
```

- **`agent/report.py`** runs on every server. It reads the server's state, sends it and stops. It never takes instructions from the dashboard.
- **`app/server.py`** stores the reports in SQLite and serves the page.
- **`app/static`** is the page. The 3D boards are drawn on a plain canvas, and everything in them is also there as text.

## Security

A dashboard like this shows an attacker a map of your servers, so it is built to stay private.

- The dashboard listens only on `127.0.0.1`. You reach it through Cloudflare Tunnel and Cloudflare Access.
- It checks the Cloudflare login itself too, for one email address. Without those settings it refuses to start.
- Each server has its own token and can send only its own report. The dashboard stores only a hash of each token.
- Reports hold facts such as names, sizes and SSH key fingerprints, never passwords, private keys or file contents.
- The reporter runs as root, because Docker, the login log and app data need it. `systemd` keeps the disk read-only for it, apart from its own small cache.

**Never use `--no-access` on a real server.** It turns the login check off and is only for the demo.

## Install it

Made for recent Ubuntu servers with `systemd`. You also need a domain on Cloudflare.

### 1. The dashboard, on one server

Copy the example and describe your servers in it:

```bash
cp app/fleet.example.json app/fleet.json
```

```bash
sudo deploy/install.sh
```

In Cloudflare, create a tunnel from a hostname such as `vms.example.com` to `http://127.0.0.1:8780`. Then add an Access application for that hostname that allows only your email address.

Put its details in `/etc/vm-atlas/server.env`:

```text
ACCESS_TEAM=your-team-name
ACCESS_AUD=the application audience tag
ACCESS_EMAIL=you@example.com
```

```bash
sudo systemctl enable --now vm-atlas
```

### 2. A token for each server

Make a token, then print its hash:

```bash
openssl rand -hex 32
```

```bash
printf %s 'the token' | sha256sum
```

On the dashboard server, add the hash to `/etc/vm-atlas/tokens.json`, then restart `vm-atlas`:

```json
{"web-01": "the hash"}
```

So the reporter can get through Cloudflare Access, create a service token there and allow it with a **Service Auth** policy.

### 3. The reporter, on every server

Create `/etc/vm-atlas/report.env`:

```text
VM_ATLAS_TOKEN=the token
CF_ACCESS_CLIENT_ID=from the service token
CF_ACCESS_CLIENT_SECRET=from the service token
```

Copy `deploy/report.example.json`, set the server's name and your address, and list any data you want measured. Leave `data` empty if there is none. Then:

```bash
sudo deploy/install-report.sh my-server.json
```

To see exactly what would be sent, without sending it:

```bash
sudo python3 /usr/local/lib/vm-atlas/report.py --print
```

## Test it

```bash
python3 -m unittest discover tests
```

## Good to know

- It shows problems but does not send alerts. Use a separate uptime monitor for that.
- It is made for a few servers and one person, not for a company.
- This is a general copy of the version I run. The dashboard, demo and tests work, but I have not installed this copy on a new server from start to finish.

---

By [Amanpreet Singh Matharu](https://amanpreetmatharu.com). MIT licence. Not connected with Cloudflare.
