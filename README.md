# xBloom Studio Grinder plugin for Decaid

A [Decaid](https://github.com/decentespresso/decaid) plugin that drives an
xBloom Studio grinder over Bluetooth: grind size (1 to 80), RPM (60 to 120,
in steps of 10), and start/stop.

> **Unofficial build.** This is a copy of
> [tadelv/decaid-xbloom-grinder](https://github.com/tadelv/decaid-xbloom-grinder),
> the original plugin by [tadelv](https://github.com/tadelv). Version 1.2.x
> adds start/stop, which the original's releases do not include yet.
> Start/stop is tested on a physical xBloom Studio (see
> [Verified](#verified)), but this build is not supported by the original
> author. For the supported plugin, install from the original repository.

## Install on a tablet

In Decaid, open **Settings → Plugins**, choose **Install plugin → GitHub
Release**, and enter:

```
jabclaw1-gif/xbloom-grinder-plugin
```

Decaid then checks this repository for new releases and offers updates.

Or, from a computer on the same network:

```bash
curl -X POST http://<tablet-ip>:8080/api/v1/plugins/install/github-release \
  -H 'content-type: application/json' \
  -d '{"repo": "jabclaw1-gif/xbloom-grinder-plugin"}'
```

### After installing or updating

Decaid drops the plugin's Bluetooth session when it loads a new version, so
the grinder comes back as discovered, not connected. **Reconnect it** (in
Decaid's device management, or with the control page's Connect button) before
using it.

To update by hand, open **Settings → Plugins**, tap the cogwheel next to the
plugin and choose **Check for updates**.

## How it connects

The plugin matches Bluetooth devices whose name starts with `XBLOOM` (the
grinder advertises `XBLOOM` followed by the last six digits of its serial
number), sends the vendor session handshake, and then accepts grind size, RPM,
start and stop. The xBloom coffee machine advertises `XBLOOM` too; the plugin
was written for the Studio grinder, firmware `V12.0D.500`, and its Bluetooth
service IDs were read from that firmware.

The plugin owns the device protocol. Decaid owns discovery, the Bluetooth
connection and the device list.

## Protocol provenance

From the original project: the protocol was derived by observing Bluetooth
communications between an xBloom Studio grinder and software running on an
Android device, using Android's HCI snoop logging, and then validating the
observed behaviour against the live device. No vendor protocol specification,
SDK, source code, firmware or integration documentation was used or is
included in this repository.

## Two frames in one notification

The grinder sends a heartbeat every tenth of a second, and now and then puts a
report into the same Bluetooth notification as a heartbeat. A run log from a
physical grinder (1.2.5) showed four such notifications in two runs, one of
them with the "grinding" status behind a heartbeat. Up to 1.2.5 the plugin
read only the first frame of a notification, so a report behind a heartbeat
was lost; had it been the report that ends a run, the page would have gone on
saying that the grinder runs. From 1.2.6 every frame in a notification is
read: a frame's sixth byte is its whole length, and the notification is cut
there.

## Driver type

The plugin declares Decaid's `grinder` driver type with three capabilities.
Decaid exposes the grinder through `/api/v1/grinder/*` and
`/ws/v1/grinder/snapshot`.

| Capability | Handler | Control |
|---|---|---|
| `startStop` | `start()`, `stop()` | starts on the grind and RPM last set |
| `grindSetting` | `setGrindSetting(setting)` | 1 to 80, step 1 |
| `rpmControl` | `setRpm(rpm)` | 60 to 120, step 10 |

Setting the grind or RPM only stores the target on the grinder. The burr moves
when a grind starts.

## Snapshot

The driver publishes `{state, setting, rpm}` to Decaid:

| Field | Source | Meaning |
|---|---|---|
| `state` | the grinder's reports | `busy` while the burr moves to the target, `grinding` once grinding starts, `idle` when stopped or at rest |
| `setting` | last set, or the stored default | grind size |
| `rpm` | last set, or the stored default | RPM |

If the installed Decaid does not accept `busy` as a grinder state, the plugin
reports `idle` in its place automatically.

## Start and stop

**Start** sends the grind and RPM, waits for the grinder to open its grind
page, then sends START and waits for the grinder to report movement. If it
does not, START is sent once more; after that the start fails with a message
saying whether the grinder acknowledged it. A grinder that reported itself
asleep is sent the handshake first to wake it.

**Stop** sends STOP and waits for the grinder's stop report. A STOP that
arrives while the burr is still moving can be acknowledged and then ignored,
so the plugin checks that the grinder stayed stopped and sends STOP once more
if it did not. If the stop is never confirmed, the page says to stop the
grinder with its knob.

**How a run ended** is shown on the control page and in the plugin's `state`
answer (`finished`):

| Page says | `finished` | When |
|---|---|---|
| Grinding done | `done` | the grinder was grinding and stopped without the plugin sending a stop |
| Grinding done · hopper empty | `empty` | the grinder gave its "no beans" report, as it does 30 seconds into a run with an empty hopper |
| Stopped | `stopped` | the plugin sent a stop |
| Stopped after 60 s · check the hopper | `limit` | the run passed the time limit and the plugin stopped it |

A run stopped with the knob on the grinder reads as "Grinding done", because
the grinder reports it the same way as a run it ended by itself.

## Time limit

The grinder ends its runs by itself. With beans it stops when they have gone
through. Started with an **empty hopper** it runs for 30 seconds, then reports
"no beans" and stops (recorded on a physical grinder, see
[Verified](#verified)). The time limit is a backstop for a run that does
neither: from 1.2.5 the plugin stops a run that is still going after a set
time.

- The plugin setting **Stop after (seconds)** sets the limit. It is **60** by
  default. **0** switches it off; other values are kept between 5 and 600.
  Set it longer than your longest normal grind, or a full dose will be cut
  short.
- It counts from when grinding begins, and covers every run the plugin can
  see: started from the page, from Decaid, or with the knob on the grinder.
- When it stops a run, the page says "Stopped after 60 s · check the hopper",
  and says so again the next time the page is opened.
- If the grinder does not confirm the stop, the plugin tries again every few
  seconds, five times in all.
- It needs the Bluetooth link. If the link drops during a run, the plugin
  cannot stop the grinder; use the knob.

## Run log

The plugin keeps what it and the grinder said to each other during the last
four runs: every frame in both directions, with its time, plus a count of each
kind of frame. It was added to find out what the grinder sends when it runs
empty. The answer, from a physical grinder: while it grinds it sends only its
heartbeats, the same with and without beans, so an empty run cannot be told
from a normal one before the grinder's own "no beans" report.

- On the control page, **Run log** shows it as text, and **Copy the log**
  copies it.
- From another computer on the same network, open
  `http://<tablet address>:8080/api/v1/plugins/xbloom-grinder.reaplugin/recording`
  (add `?format=json` for JSON).

A frame that came in the same Bluetooth notification as the one before it is
marked as such.

The log is kept in memory only: it is lost when the plugin reloads or Decaid
restarts, so read it before changing a plugin setting. It holds Bluetooth
frames and times, nothing else.

## Control page

The plugin serves its own page (`ui`), which the Streamline skin opens over the
dashboard from its Grinder button. It shows the grinder's state, takes a
grind and an RPM, and has **Start grinding**, **Stop**, **Connect**,
**Run log** and **Close**. Start sends the values on the page with the
request, so what is shown is what is ground. A run that is already going when
the page opens is followed too.

**Connect** asks Decaid to connect or disconnect the paired grinder
(`PUT /api/v1/devices/connect` and `disconnect`), so a dropped grinder can be
brought back without leaving the dashboard. It is disabled until a grinder has
been paired.

## Dashboard surfaces

On the [Streamline](https://github.com/allofmeng/streamline_project) skin the
plugin adds three pieces to the dashboard, through the skin's plugin-surfaces
protocol. No plugin code runs in the skin.

| Surface | Where | Shows |
|---|---|---|
| RPM line | under the Grind label | the current RPM (`90 rpm`), highlighted while the grinder is running; a tap opens the skin's numpad and sets it |
| Grind pill | under the Grind value | the current grind (`Grind 45`); a tap opens the skin's numpad and sets the grinder's grind |
| Grinder button | the dashboard header | the current grind and RPM, or that the grinder is offline; opens the control page |

The plugin tells the skin whenever its view of the grinder changes (connect,
disconnect, a new grind or RPM, a run starting or ending), so these stay
current without waiting for the skin's once-a-minute check. They are built
from the plugin's memory of the grinder, so they show "Grinder offline" before
any grinder is connected.

## Mock grinder

For working on skins and dashboards with no grinder. Turn on the plugin
setting **Mock grinder** and the control page shows a **Mock** button; the
button switches a simulated grinder on and off. With the setting off the
button is hidden (from 1.2.4), so it cannot be pressed by mistake in a cafe.
If a mock is still running when the setting is turned off, the button stays
until the mock is switched off.

The simulated grinder answers the real protocol frames (a START moves the
burr, reaches the target, grinds for 8 seconds and then runs out of
beans), so the plugin's own logic runs unchanged. The time limit applies to it
as well: with a limit under 8 seconds the mock run is stopped by the limit. The page and the dashboard
mark it `MOCK`. Decaid's own grinder device stays disconnected while it is on.

## Defaults per grinder

Decaid's device management opens a small **Defaults** form for the grinder:
the grind and RPM applied when it connects, stored per grinder.

## Tests

```bash
node scripts/check.mjs
```

```bash
node scripts/check_plugin.mjs
```

Both run offline: no Decaid, no hardware, no dependencies. The first validates
the manifest, checks that `plugin.js` parses and that it carries the
manifest's version. The second is the original
project's suite, adapted to this build: it loads `plugin.js` against a fake
grinder and checks the frames it writes, the reported states, the defaults
form, the dashboard surfaces and the control page. For this build it also
covers start and stop (including a grinder that does not answer, and a STOP
that is ignored), the ways a run ends, waking a sleeping grinder, the hidden
Mock button, the time limit (including a grinder that never confirms the
stop), the run log, and notifications that carry more than one frame, with
frames copied from a physical grinder's run log. GitHub runs both on every push and before every
release.

## Verified

- **On a physical xBloom Studio**, by this repository's owner, from the
  control page: start, stop, and the "Grinding done" and "Stopped" messages
  (1.2.3).
- **On a physical xBloom Studio**, from a run log its owner sent (1.2.5): the
  run log itself, and two runs at grind 50, 60 rpm that the grinder ended by
  itself. With an empty hopper it gave its "no beans" report 30.2 s after
  grinding began and the page read "hopper empty". With beans it stopped
  after grinding for 35.7 s.
- **In Decaid's simulator with the mock grinder**: the control page end to
  end, including the Mock button appearing and disappearing with the setting
  (1.2.4); a mock run stopped by a 5 second limit, 5.0 s after grinding
  began, with the page's message and the run log, in the Streamline skin
  (1.2.5).
- **Offline**: everything in [Tests](#tests).

Not yet seen on a physical grinder: the time limit stopping a run (both
recorded runs ended before it), and 1.2.6's reading of joined frames, which is
tested against frames copied from that log.

Known limits, from testing on the grinder:

- Started with an empty hopper, the grinder runs empty for 30 seconds before
  it stops itself. The plugin cannot shorten that: nothing the grinder sends
  in that time differs from a normal run, and a normal dose grinds for longer
  than 30 seconds, so a shorter [time limit](#time-limit) would cut it short.
- A stop with the knob reads as "Grinding done", not "Stopped".
- Starting a grinder that has gone to sleep has not been tested on hardware.

## Repository layout

| Path | What it is |
|---|---|
| `xbloom-grinder.reaplugin/manifest.json` | Plugin metadata, permissions and grinder driver declaration |
| `xbloom-grinder.reaplugin/plugin.js` | The plugin |
| `scripts/check.mjs` | Validates the manifest and checks `plugin.js` parses |
| `scripts/check_plugin.mjs` | The offline tests (see [Tests](#tests)) |
| `.github/workflows/check.yml` | Runs both checks on every push and pull request |
| `.github/workflows/release.yml` | Runs both checks, then builds and publishes a release |

## Releasing a new version

1. Change `version` in `xbloom-grinder.reaplugin/manifest.json`, for example
   to `1.2.1`, and commit it to `main`.
2. Publish the release, either way:
   - **On GitHub:** open **Actions → Release → Run workflow** and run it on
     `main`. It creates the tag `v1.2.1` from the manifest version.
   - **From a computer:** push a tag that matches the manifest version:

     ```bash
     git tag v1.2.1
     git push origin v1.2.1
     ```

The release workflow validates the plugin, refuses a tag that doesn't match
the manifest version or a release that already exists, zips the plugin folder
as `xbloom-grinder.reaplugin-1.2.1.zip`, and publishes it as the release's only
`.zip`, which is what Decaid's installer requires. Tablets that installed from
this repository pick up the update on their next update check.

## Licence

**GPL-3.0**, the same as the original plugin,
[tadelv/decaid-xbloom-grinder](https://github.com/tadelv/decaid-xbloom-grinder).
This program is free software: you can redistribute it and/or modify it under
the terms of the GNU General Public License as published by the Free Software
Foundation, either version 3 of the License, or (at your option) any later
version. It is distributed in the hope that it will be useful, but WITHOUT ANY
WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A
PARTICULAR PURPOSE. The full text is in [LICENSE](LICENSE).

Changes from the original: this build adds start/stop (1.2.0), removes the
Apply button from the control page (1.2.1), and says on the control page how a
run ended (1.2.2, corrected in 1.2.3): "Grinding done" when the grinder was
grinding and stopped without being told to, as it does when the beans run out,
or "Stopped" when a stop was sent. 1.2.4 hides the control page's Mock button
unless the plugin's Mock grinder setting is on, fixes a run that needed a
second STOP reading as "Grinding done", and adapts the original's offline
tests to this build. 1.2.5 adds the time limit on a run and the run log.
1.2.6 reads every frame of a Bluetooth notification that carries more than
one.
