# Backend deployment

You need a small Linux box (Debian or Ubuntu), a host name pointing at it, and ports 80 and 443
reachable. State is plain files in one directory.

```bash
ssh root@YOUR-HOST mkdir -p /root/hike
scp server/server.js server/qr.js server/package.json deploy/setup.sh root@YOUR-HOST:/root/hike/
ssh root@YOUR-HOST 'PUBLIC_HOST=hike.example.com bash /root/hike/setup.sh'
```

`setup.sh` is safe to run again. It installs Node if missing, writes `hike.service`, installs Caddy
with automatic HTTPS and adds your host to its config without touching the rest. Settings go to
`/root/hike/hike.env`, written once and never overwritten: edit it and `systemctl restart hike`.
All variables are listed in the main [README](../README.md).

## A public instance and its admin page

Skip this if the server is only for you: with `SINGLE_USER=1` there is nothing to administer, and
without `ADMIN_TOKEN` the page `/admin` does not exist (404).

To let other people upload, remove `SINGLE_USER` and make up an admin token. On the server:

```bash
cd /root/hike
sed -i '/^SINGLE_USER=/d' hike.env
echo "ADMIN_TOKEN=$(openssl rand -hex 24)" >> hike.env
systemctl restart hike
grep ADMIN_TOKEN hike.env
```

The last line shows the token. Open `https://YOUR-HOST/admin?t=THE-TOKEN` once: the browser gets a
cookie for 30 days, and after that plain `/admin` works. Your own phone is a guest like any other
until you press *make friend* next to its space; friends have no quota and nothing expires.

- **Do this before the first hike.** Hikes uploaded in single-user mode become guest hikes, so
  those older than 7 days are deleted at once. Download the GPX files first.
- The token opens everybody's list. Keep it in `hike.env`, which only root can read, and never in
  the sources or in a commit.
- To change it, edit the line in `hike.env` and `systemctl restart hike`. Old cookies stop working.

## Code-only update

```bash
scp server/server.js server/qr.js root@YOUR-HOST:/root/hike/ && ssh root@YOUR-HOST 'systemctl restart hike'
```

Verify it actually took: the homepage footer shows `hike server vX.Y · server.js: <mtime> UTC`.
If the mtime did not change, the running process is still the old code.

## Health checks

```bash
ssh root@YOUR-HOST 'systemctl is-active hike caddy; ss -lntp | grep -E ":(80|443)"'
curl -sS -o /dev/null -w '%{http_code}\n' https://YOUR-HOST/
ssh root@YOUR-HOST 'journalctl -u hike  -n 50 --no-pager'   # app log
ssh root@YOUR-HOST 'journalctl -u caddy -n 50 --no-pager'   # TLS / proxy log
```

## Things that cost us time — worth knowing

**Never list a hostname in the Caddyfile whose DNS does not point at the box.** Caddy then
retries ACME every 60 s for up to 30 days and floods the journal. Add the name only after the
DNS record is live.

**Check which ports are already in use** before choosing the Node port. On a box that also runs
other services, 8080 in particular is often taken.

**Moving to a different machine:** keep the host name and repoint DNS. The watchapp then needs
no change at all.

**If SSH suddenly stops answering while HTTPS to the same host still works,** suspect the
*client* side — a local firewall or VPN — before diagnosing the server. That exact symptom
(TCP connects, SSH banner never arrives) turned out to be a local firewall, not fail2ban and not
sshd throttling, and no amount of waiting would have fixed it.

## Backups

`DATA_DIR` is the only state; nothing else needs saving. There is no backup mechanism in the
app — if you want the hikes to survive losing the box, sync that directory somewhere yourself.
