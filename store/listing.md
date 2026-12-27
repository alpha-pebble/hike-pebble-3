# Appstore listing: Hike Pebble 3

**Name:** Hike Pebble 3
**Category:** Health & Fitness
**Version:** 3.1
**Source code:** https://github.com/alpha-pebble/hike-pebble-3

## Description (paste as plain text)

A GPS hike tracker with the number that matters on a hill: how much you have climbed.

Three big numbers on your Pebble Time 2: elevation gain, distance and walking time. Two corners show what you pick: pace, altitude, steps, pulse, time to sunset, speed, calories, the way back to the start, grade or an elevation profile. When you are done, the track goes to a web page with a map, ready to download as GPX.

BUTTONS
- SELECT: start, pause, resume
- UP: drop a marker (hold: export the track so far)
- DOWN: settings
- BACK: stop

IT ALSO
- Suggests a pause when you stand still, and finishing when you are back at the start
- Warns you before sunset and when GPS is lost
- Buzzes every mile or kilometre, and every 100 ft or 50 m of climb
- Carries on if the watch or the phone restarts in the middle of a hike
- Keeps a finished hike when there is no network, and sends it later

YOUR HIKES
On the watch, Settings > My link shows a QR code and an address. That page is your list. There is no account.

THE SERVER IS A DEMO
No guarantees and no support. Hikes are deleted after 7 days, and the server may be shut down at any time. Download the GPX if you want to keep it. Better: run your own server, it is two small files. Instructions and source code are linked on this page.

GOOD TO KNOW
- Pebble Time 2 only
- The phone provides the GPS: allow location for the Pebble app and take the phone with you
- Tested with iPhone. Android has not been tested
- Do not rely on it as your only means of navigation

PRIVACY
There are no accounts, no analytics and no ads. Your location stays on your phone until you export a hike or turn on Auto upload (it is off by default). Then the track, with times and markers, is sent to the demo server, which also logs your IP address. Anyone who has the link to your list can see all your hikes, and anyone who has the link to one hike can see that hike. You can delete a hike on its page at any time; otherwise it is deleted after 7 days. If you ask for a terrain correction, the track's coordinates are sent to opentopodata.org or open-meteo.com. The map page loads its map from openstreetmap.org and a script from unpkg.com, so those servers see your IP address, and OpenStreetMap also sees the area you are viewing. Nothing is shared with anyone else.

## Release notes for 3.1

First public release.

## Images

| Field | File |
|---|---|
| Small icon 48x48 | `icon_small_48.png` |
| Icon 80x80, if asked for | `icon_80.png` |
| Large icon 144x144 | `icon_large_144.png` |
| Banner 720x320 | `banner_720x320.png`, the map page with a made-up hike in Grand Teton |
| Screenshots 200x228, up to 5 | `screen_ready.png`, `screen_hike.png`, `screen_settings.png`, `screen_waiting.png` |

`web_map.png` and `title_720x320.png` are for the README. The description is plain text and
screenshots must be watch captures, so the banner is the only place for the map page. Never show
a real hike in either picture.

When taking new ones, skip the **My link** screen: its QR code and address open your own list to everyone.
