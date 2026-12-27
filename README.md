# Hike Pebble 3

A GPS hike tracker for the **Pebble Time 2** and the phone in your pocket. Three big numbers on
the watch: **elevation gain**, distance, walking time. Two corners you choose yourself. At the
end, a GPX on a server you run yourself.

![Hike Pebble 3](store/title_720x320.png)

Tested with an iPhone. Android should work and has not been tried.

## On the watch

<p>
<img src="store/screen_waiting.png" width="24%" alt="Start screen, waiting for GPS">
<img src="store/screen_ready.png" width="24%" alt="Start screen, ready">
<img src="store/screen_hike.png" width="24%" alt="A hike in progress">
<img src="store/screen_settings.png" width="24%" alt="Settings">
</p>

| | |
|---|---|
| **Select** | start, pause, resume |
| **Up** | drop a marker; hold: export the track so far |
| **Down** | settings, also in the middle of a hike |
| **Back**, or hold Select | stop (asks first) |

Corners: pace, altitude, steps, pulse, sunset, speed, calories, way back to the start, grade,
elevation profile. It suggests a pause when you stand still, a resume when you walk on, and
finishing when you are back where you started. If the watch or the phone restarts in the middle
of a hike, the hike goes on.

## On your server

![The map page of one hike](store/web_map.png)

Every hike gets a page with the track and the elevation profile coloured by grade, your markers,
and the GPX to download. The hike in the picture is made up: Jordan Pond in Acadia National Park.

## How it is put together

The Pebble Time 2 has no GPS and no barometer, so the phone does that part:

```
  phone (PebbleKit JS, inside the Pebble app)      watch (C)
  navigator.geolocation                            time, steps, pulse, buttons
    filters, distance, gain, grade, sunset    ->   big numbers and corners
    the track, kept across restarts           <-   start / pause / marker / export
    GPX, sent to your server
```

```
src/c/main.c          the watchapp
src/pkjs/index.js     the phone side
server/               the backend: server.js and qr.js, no dependencies, no database
deploy/               a setup script for a small Linux box
store/                icons, their generator, screenshots, the appstore text
test/                 node test/run.js
```

## Run your own server

**Please do.** The appstore build talks to a demo server: it deletes hikes after 7 days, comes
with no guarantees and no support, and may be gone tomorrow. Your own takes a few minutes and
keeps your hikes for good.

Try it on your computer: `SINGLE_USER=1 node server/server.js`, then open http://localhost:8080.

For real use, take any small Debian or Ubuntu machine, point a host name at it, then:

```bash
ssh root@YOUR-HOST mkdir -p /root/hike
scp server/server.js server/qr.js server/package.json deploy/setup.sh root@YOUR-HOST:/root/hike/
ssh root@YOUR-HOST 'PUBLIC_HOST=hike.example.com bash /root/hike/setup.sh'
```

That installs Node, a systemd service and Caddy with automatic HTTPS. More in
[deploy/README.md](deploy/README.md).

`SINGLE_USER=1`, which the script sets, means one list at `/`, nothing expires, no quotas.
There is no login: **whoever knows the address can see and delete your hikes.** Keep the name to
yourself, or put Caddy's `basic_auth` in front of everything except `/upload` and `/qr/*`. To
stop strangers from uploading, set `UPLOAD_TOKEN` on the server and the same value in `index.js`.

| variable | meaning |
|---|---|
| `PUBLIC_URL` | your https address; what the watch and the phone are told |
| `PORT`, `DATA_DIR` | default `8080` and `./data` |
| `SINGLE_USER=1` | self-hosting, described above |
| `UPLOAD_TOKEN` | uploads must send the same value in `X-Token` |
| `TTL_HOURS` | expiry; `0` (default) keeps hikes forever |
| `TILE_URL`, `TILE_ATTRIB` | another map; OpenStreetMap by default |
| `STRAVA_CLIENT_ID`, `STRAVA_CLIENT_SECRET` | a Strava button (single user only) |
| `ADMIN_TOKEN` | a password you make up; turns on `/admin`. Only for a public instance, [how to set it](deploy/README.md#a-public-instance-and-its-admin-page) |
| `OWNER_SPACE`, `SRC_URL` | for a public instance: the space that is yours, and a link to the sources on the front page |

Maps come from OpenStreetMap's own servers, which are run by volunteers. A handful of hikes is
fine under their [tile policy](https://operations.osmfoundation.org/policies/tiles/); for a crowd,
point `TILE_URL` at a provider that expects one.

### As a public instance

Without `SINGLE_USER` the same server takes hikes from anyone. The first upload mints a
10-character **space**, the phone keeps it, and `/u/<space>` is that person's list. There are no
accounts: the space in the address *is* the credential. A single hike lives at `/t/<id>`, so
sharing one shows neither the rest of the list nor the buttons to rename or delete it. Guests get
7 days, 20 hikes, 10 MB; `/admin` can promote, block or drop a space. How to switch it on:
[deploy/README.md](deploy/README.md#a-public-instance-and-its-admin-page).

## Build the watchapp

1. Put your server's address at the top of `src/pkjs/index.js`:
   ```js
   var UPLOAD_HOSTS = ["https://hike.example.com"];
   ```
   Leave the placeholder and the watch says **NO BACKEND** at the first export, on purpose: a
   build that was never configured should not look like a network problem.
2. `pebble build`, or paste `main.c` and `index.js` into
   [CloudPebble](https://cloudpebble.repebble.com): platform emery, capabilities location, health
   and configurable, and the message keys from `package.json`.

The `uuid` in `package.json` is not the one of the appstore app, on purpose: your build installs
next to it, and a store update never replaces yours. Publishing a fork? Generate another one.

The version is written in four places: `main.c`, `index.js`, `server.js`, `package.json`. The
tests compare them; the start screen, the JS console and the page footer print them, which is
how you spot a file that was not re-pasted.

## Getting to your hikes

**Settings -> My link** shows a QR code and the same address as text. It also appears once by
itself after your first finished hike. The QR is drawn by the server and sent to the watch as a
bitmap, so neither the phone nor the watch contains any QR code.

**Settings -> Auto upload** (Off by default, or every 5 / 10 / 30 minutes) sends the track while
you are still walking, in case the phone dies. Each copy replaces the previous one. It re-sends
the whole track every time: about 2 MB of mobile data for a 4-hour hike at 10 minutes.

If there is no network at the finish, the phone keeps the hike and tries again every 2 minutes
while the app is open, and each time you open it, until your server has it.

## Elevation

The altitude comes from the phone. An iPhone fuses its own barometer into it, so it is far
steadier than GPS alone: about 2.4 m of noise instead of 10-20 m. Summed as it is, even that much
noise turns into climb that never happened, so it is filtered first: **median of 5, EMA, 3 m
deadband**. Only fixes with a sane position are used, and climb is counted only after 10 m of
real movement.

The map page can also re-derive elevation from a terrain model (`⛰ DEM correct`) and draw raw
against corrected, so you can check the numbers on your own hikes.

## Platform constraints worth knowing before you change anything

- **The PKJS geolocation bridge gives you six fields.** Read from the Pebble app's own source:
  `{ latitude, longitude, accuracy, altitude, heading, speed }`. There is **no
  `altitudeAccuracy`** and **no `pos.timestamp`** — `CLLocation.verticalAccuracy` is never even
  read. Any gate written against those fields is dead code that silently always passes. Vertical
  quality has to come from robust statistics instead.
- **`maximumAge: 0` is ignored.** The first fix after `watchPosition` starts is a cached
  last-known location that can be many kilometres away and hours old. Nothing may be anchored or logged
  until fixes prove themselves fresh, and with no timestamps that means consistency between
  fixes plus arrival time.
- **watchPosition is change-triggered.** A stationary phone gets no callbacks at all, so warm-up
  polls `getCurrentPosition` while it waits.
- **PebbleKit iOS is discontinued**, so there is no native companion, no phone battery reading,
  and no access to CoreMotion.
- **No barometer on this watch.** The only Pebble with one is the 2 Duo, and even there the
  pressure API is an unmerged pull request.

## Tests

```bash
node test/run.js
```

Six suites, no framework, no watch, no SDK, no network. `sim.js` stands in for the phone, so the
suite drives the real `index.js`; the server suites start the real server. `check_source.js`
catches what a C compiler would complain about first, for when the only compiler is on the other
side of a web form. The recorded hikes in `test/fixtures` are moved to the middle of the Atlantic.

## License

[I DO NOT CARE LICENSE](LICENSE). It covers the code, not any server someone happens to run.
Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
