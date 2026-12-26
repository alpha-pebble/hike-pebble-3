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
