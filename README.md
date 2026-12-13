# xBloom Studio Grinder plugin for Decaid

A [Decaid](https://github.com/decentespresso/decaid) plugin that drives an
xBloom Studio grinder over Bluetooth: grind size (1 to 80), RPM (60 to 120,
in steps of 10), and start/stop.

> **Unofficial test build.** This is a copy of
> [tadelv/decaid-xbloom-grinder](https://github.com/tadelv/decaid-xbloom-grinder),
> the original plugin by [tadelv](https://github.com/tadelv). Version 1.2.x
> is an unofficial test build of start/stop, which the original's releases
> do not include yet. Use it at your own risk, and stay near the grinder
> while testing. For the supported plugin, install from the original
> repository.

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

## How it connects

The plugin matches Bluetooth devices whose name starts with `XBLOOM`, sends
the vendor session handshake, and then accepts grind size, RPM, start and
stop. It answers Decaid's grinder API and exposes a **Defaults** settings
page.

The plugin setting **Mock grinder** simulates a connected grinder without
hardware, for working on skins and dashboards.

## Repository layout

| Path | What it is |
|---|---|
| `xbloom-grinder.reaplugin/manifest.json` | Plugin metadata, permissions and grinder driver declaration |
| `xbloom-grinder.reaplugin/plugin.js` | The plugin |
| `scripts/check.mjs` | Validates the manifest and checks `plugin.js` parses |
| `.github/workflows/check.yml` | Runs the check on every push and pull request |
| `.github/workflows/release.yml` | Builds and publishes a release when a version tag is pushed |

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
or "Stopped" when a stop was sent.
