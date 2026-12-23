# Set up Briardr on macOS

Run Briardr alongside Herdr as your normal Mac user. Your repositories and agent processes stay on
the Mac. Your phone, tablet, or other computer connects to Briardr over HTTPS.

## Before you start

- Pick a network path: Tailscale below, or [an existing WireGuard VPN](networking.md#wireguard-through-an-existing-lan).
- For Tailscale, connect the Mac and clients to the same tailnet. Ensure the `tailscale` CLI is on
  your PATH and `tailscale status --json` succeeds as the user who runs Briardr.

The core app does not require dictation. Optional on-device dictation needs macOS 26, the Swift
toolchain (`xcode-select --install`), and an available speech model for the selected language.

## Install

```sh
curl -fsSL https://briardr.dev/install.sh | sh
```

The installer downloads the latest release for your Mac (Apple silicon or Intel), checks it against
the release's `SHA256SUMS`, puts it in `~/.local/lib/briardr`, and links `briardr` into `~/.local/bin`;
add that folder to your PATH if it says so. Then it runs `briardr setup`, which checks for
[Herdr](https://herdr.dev) and, when it's missing, offers to install Herdr 0.9.5 into `~/.local/bin`.
Briardr is tested with Herdr 0.9.3 to 0.9.5. A Herdr you already have stays as it is, and setup warns
when it's another version: replacing Herdr can restart live agents. Setup also reports Git (for the
Changes tab), Tailscale and Swift, and says what's next. Run `briardr setup` again any time.

Herdr must be running for Briardr to show anything: start it in a terminal with `herdr`, and check it
with `herdr status`. With Herdr 0.9.4 or newer, its server and agents keep running when you close that
terminal; with Herdr 0.9.3, closing it can stop them, so keep it open or upgrade Herdr.

## Configure and start

For Tailscale HTTPS, enable MagicDNS and HTTPS certificates using
[Tailscale's instructions](https://tailscale.com/docs/how-to/set-up-https-certificates). The Briardr
user must be able to run `tailscale cert`; use Tailscale's documented permissions if it is refused.
Then:

```sh
briardr configure --mode tailscale --listen tailscale
briardr serve
```

Briardr starts on port 7443 and obtains a certificate for the Mac's tailnet DNS name. Without
Tailscale HTTPS, skip the `configure` step: Briardr then uses its own local CA, which each device has to
[trust once](devices.md#trust-briardrs-local-ca). Leave this terminal running. In another terminal:

```sh
briardr pair
```

Open the URL it prints, or [scan its QR code](devices.md#pair-with-a-qr-code). On an iPhone or iPad,
[install the Home Screen app](devices.md#iphone-and-ipad) before entering the code. Codes work once and
expire after ten minutes.

If Herdr is installed outside PATH, configure its absolute path and restart Briardr:

```sh
briardr configure --herdr-path /absolute/path/to/herdr
```

## Use the Herdr app

Briardr also works with the Herdr desktop app, through herdr-core (`hc`), the runtime it runs on and
keeps updated. Choose **Herdr app** in Settings → Herdr, or run `briardr configure --herdr-backend core`;
**Herdr TUI** switches back. The switch takes effect at once, and open terminals close, since they belong
to the other Herdr. Briardr connects to the core's socket the way `hc` finds it, and never starts a core:
open the Herdr app, and Briardr connects when its core is up. On a core that doesn't answer, look for a
macOS privacy prompt for Herdr Core.

With the Herdr app:

- Workspaces and projects are its spaces and tabs. Renaming them, and new ones, change its layout as the
  app would; a new stream goes beside the tab's last pane. Its terminals have no names, so streams can't
  be renamed. A new stream offers Claude Code and Codex: herdr-core has no list of agents (the app keeps
  its agent menu to itself).
- An agent shows as needing you, working, finished or idle as it reports itself to the app. Opening a
  finished one in Briardr marks it seen in the app too (and **Mark as not seen** makes it finished again
  everywhere).
- The terminal you type in gets your device's size; when you leave, it goes back to the Herdr app's.
- Images Claude Code shows in a terminal appear on your devices, also when they were shown before you opened
  it, as long as Briardr was running then. It keeps them in the data directory (`state/terminal-images`,
  readable only by you) until their terminal closes.
  Tap one to see it full screen; with a mouse, right-click it and choose **View Image**.
- Terminals on machines the app added (`hc machine ls`) are there too, marked with their machine. Their
  files aren't on this Mac, so Changes, Docs, Files, Preview and uploads aren't offered for them.

## Start at login

Stop the foreground Briardr server with Ctrl-C, then:

```sh
briardr install-agent
```

This writes `~/Library/LaunchAgents/app.briardr.server.plist` and prints the `launchctl bootstrap`
command to start it. Run the printed command. It uses the current binary's path and captures your
PATH, so run it from a shell where `herdr` and `tailscale` work. Herdr must also be running; this
LaunchAgent starts Briardr only.

For status, pairing, and device management:

```sh
briardr status
briardr pair
briardr devices
briardr revoke DEVICE_ID
```

To stop the LaunchAgent, use
`launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/app.briardr.server.plist`.
The CLI's `uninstall-agent` command removes its plist and prints the stop command.

## Keep the Mac reachable

Settings → Mac power → **Always on** holds idle sleep with `caffeinate`. Keeping a closed laptop lid
from sleeping also needs the narrow sudoers rule installed by:

```sh
briardr install-power
```

Review [`scripts/install-power.sh`](../scripts/install-power.sh), which it runs, first: it requests sudo
and writes `/etc/sudoers.d/briardr-power` for `pmset disablesleep`. This is optional. Keep the laptop
ventilated and avoid running another keep-awake tool alongside it.

On battery, Briardr warns at 20%. At 10% it warns again, lets go of Always on, and schedules sleep after
30 seconds; plugging in cancels that sleep. Always on comes back once the battery is above 10%. Turning Always on off, quitting Briardr, or choosing Sleep Mac releases the
keep-awake setting. The Mac must be awake and online for remote terminals and alerts to work.

## Configuration, updates, and troubleshooting

Data is in `~/Library/Application Support/Briardr`, including `config.json`, owner-only `secrets/`,
`state/`, and `logs/`. Back up this directory privately; it includes keys and personal state.
See [configuration](configuration.md) for overrides.

Briardr asks GitHub once a day whether a newer release is out, and Settings → About shows it with its
release notes (turn **Check for updates daily** off there, or set `updates.check` to `false`). Before
updating, read the [release notes](https://github.com/ChrisSku/briardr/releases) and back up your data.
Then tap **Update** in Settings → About, or run `briardr update` on the Mac (`--check` only says whether
there's a newer release). Either downloads the release for this Mac, checks it against the release's
checksums and replaces `~/.local/lib/briardr`, then restarts the LaunchAgent on it; a `briardr serve` in
a terminal needs a restart by hand. Restarting Briardr leaves Herdr and your agents running, and devices
reconnect and load the new client. Running the installer again does the same (`BRIARDR_VERSION=0.2.0`
picks a release).

## From source

To run a checkout instead (to work on Briardr, or to make plugins), install
[mise](https://mise.jdx.dev/getting-started.html), Git and Apple's Command Line Tools, then:

```sh
git clone --branch v0.3.34 https://github.com/ChrisSku/briardr.git
cd briardr
mise trust
mise install
mise run install
mise run build          # the web client, into web/dist
mise run build:server
mise run install-cli    # links ~/.local/bin/briardr to this checkout's build
```

`briardr` then runs the checkout's build, and the steps above are the same. A checkout doesn't update
itself: Settings → About and `briardr update` show the command for a newer release. To update, switch to the new release's tag and rebuild:
`git fetch --tags && git checkout vX.Y.Z && mise install && mise run install && mise run build && mise run build:server`.
See [development](development.md) for the rest.

- **No remote URL:** check `tailscale status --json`, tailnet membership, and `briardr status`.
- **Certificate failure:** check the TLS mode, Tailscale HTTPS settings, and the CLI's permissions.
  Access the tailnet DNS name printed by pairing, rather than its IP, for a Tailscale certificate.
- **Herdr unavailable:** `briardr setup` says what's wrong; check `herdr status`, `herdrPath`, and the
  configured Herdr session.
- **Cannot reach previews:** allow the client to reach ports 7444–7459 over the chosen private
  network, and ensure any local CA is trusted. See [networking](networking.md).
- **Alerts missing:** follow the [notification checks](devices.md#test-notifications).
