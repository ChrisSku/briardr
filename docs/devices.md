# Connect your devices

Briardr is a web app. Install the server once on the machine running Herdr, then connect each client
device to that server. No native Briardr client is required.

## Before pairing

1. Start Briardr and note its HTTPS URL (`briardr status` or `briardr pair`).
2. Connect the client to the correct network: the same Tailscale tailnet, your WireGuard tunnel,
   or the internet for a public HTTPS deployment.
3. Check HTTPS trust. Tailscale certificates and public Caddy certificates normally need no manual
   trust. A local CA must be installed and trusted on each device; see below.

## iPhone and iPad

1. Open the server's URL in Safari.
2. Choose **Share → Add to Home Screen** and add Briardr.
3. Open Briardr from the Home Screen. Pair here: the installed app may have a separate sign-in from
   Safari, so a Safari pairing may not carry over.
4. On the host, run `briardr pair`, or `scripts/setup-linux.sh pair` for a managed Linux install. On a
   device that is already signed in, Settings → Devices → **Add a device** gives a code too.
5. Enter the one-time code and a device name in Briardr. The code expires after ten minutes.
6. Enable and test notifications in Briardr Settings → Notifications.

If you paired in a browser tab first, Briardr suggests installing it; Settings → Install app has the
steps for each browser. The installed app may then need its own pairing code.

On iPhone and iPad, Web Push requires the Home Screen app. Use a current OS version that supports
Home Screen Web Push (iOS/iPadOS 16.4 or later). Browser automation covers layouts and interactions;
it does not establish real push delivery on a physical device.

On a touch screen, the keyboard key in the key bar opens and closes the on-screen keyboard. A tap on
the terminal opens a link or a file or does nothing, and a swipe scrolls, so you can scroll back while the
keyboard is up. Where a hardware keyboard hides the key bar (on an iPad), a tap puts the focus in the
terminal.

To select text there, hold it (or tap it twice): that selects the word, and dragging on takes in more.
The handles at both ends change the selection, and the bubble over it copies it, takes in the whole line
or everything, or opens the screen's text in a sheet (**As text…**) for the device's own text tools. The
terminal's output waits while text is selected, so nothing moves under your finger, and shows when you
copy, tap elsewhere or type. Holding a link or a file's name offers to open or copy it, or to select from
there.

Files that a program names in the terminal, like `src/main.rs:12` or a hyperlink to a file, open in the Files
tab at that line with a tap or a click; folders open in its tree. With a mouse, a name that can be opened is
underlined. That works for what is in the stream's folder, while the Files plugin is on, and not for a
terminal on another machine.

To write more than a few words, choose **Compose…** from the key bar's + menu. It is a text field of
the device, with its autocorrection, editing and the keyboard's dictation, also with a Linux host.
**Insert** puts the message into the terminal as one paste; Briardr never presses Enter for you. A
message you close without inserting is kept as that stream's draft, and the last messages you inserted
are listed under Recent. Drafts and recent messages stay on the device.

**Select image…** and **Select file…** in the same menu take several at once, and with a mouse or
trackpad you can drop files (not folders) on a terminal you control. You see them all before they are
sent and can remove any. They are uploaded to a private folder on the host, and their paths are
inserted as one paste, never followed by Enter: for an agent each on a line of its own (Claude Code
attaches an image path that has a line to itself), for a shell as arguments. Images can also be
dropped on a note, and text and links in a field you can type in, like a note or Compose; files, links
and text dropped anywhere else are refused, so the browser never opens one in place of Briardr.

With a mouse or trackpad, the terminal works like one on the Mac: a program that asked for the mouse
gets your clicks and drags, and in any program dragging selects text and copies it when you let go.
Hold Shift to select without the program seeing the drag. Briardr can't tell which programs asked for
the mouse, so the selection also shows while a program like that handles the same drag itself.

Briardr is light or dark as the device is. Settings → Appearance keeps it light or dark on that device
whatever its system says, the terminal and the page that says Briardr can't open offline included.

Workspaces, projects (Herdr's tabs) and streams can be renamed and closed from their menus in Workspaces,
and streams from their ⋯ menu anywhere. Closing asks first, because it stops what runs inside on the host.

**New stream** in a project's menu starts a shell, Claude Code or Codex, and with Herdr TUI, under
**Other**, any other agent it can start (Gemini, OpenCode, Copilot and more). Claude Code and Codex can
start with a **Prompt**: one line of up to 2,000 characters, which they get as their prompt argument
when they start, and begin on at once. That is your own submission, made with **Start** (or Enter in the
field): nothing is typed into the agent for it. With Herdr TUI, the agent's command, prompt included, is
typed into the new pane's shell, so the prompt is handed over only in sh, bash, zsh, dash or ksh; in
another shell (fish, for one) the agent starts without it, and Briardr says so.

The iPad layout makes room for navigation beside a stream. To give a stream the whole screen, choose
Full screen in its ⋯ menu (or press ⇧⌘↩ with a keyboard): the header, the tabs and the navigation
beside it hide until you tap the button in the top right corner or press ⇧⌘↩ again. For dictation, the
keyboard's built-in dictation works in text fields, such as Compose. Briardr's separate host-side
dictation feature requires a compatible Mac host; it is unavailable with a Linux host.

On a Mac, Briardr can have several windows: New Window in the sidebar, in a stream's ⋯ menu or with ⌥⌘N,
Open in New Window on a stream, or the browser's or installed app's own New Window command. Each window
controls its own stream. A stream can only have one controller, so a second window on it watches, with
Take Over to move control there. As on other devices, a window that is minimized or completely covered
releases control and takes it back when you return to it.

On iPad and Mac, the button at the top of the sidebar (or ⌘B) collapses it to its icons, and the button
next to Back in a stream's header (or ⌥⌘B) hides the list beside the stream. Both are remembered on the
device.

## Mac desktop client

Open the HTTPS URL in Safari or another modern browser. In Safari versions supporting web apps,
choose **File → Add to Dock**, then open the Dock app and pair there. A browser tab works too.

The Mac used as a client does not have to be the host. Notification permissions belong to the
browser or installed app in which you enabled them.

## Android, Windows, and Linux desktop clients

Open the URL in a modern browser and pair. If the browser offers **Install app** or **Add to Home
screen**, use it and pair inside that installation. These client combinations need additional
device testing; please report the OS, browser, access mode, and observed behavior when helping test.
Windows hosting is a separate concern and is not currently supported.

## Pair with a QR code

`briardr pair` in a terminal and Settings → Devices → **Add a device** show a QR code beside the
one-time code. Scanning it with the new device's camera opens Briardr with the code filled in; you still
name the device and choose **Sign in**. The code is in the part of the link after `#`, which browsers
send to no server or proxy, and Briardr takes it out of the address as soon as it has read it. It's the
same code, so it still works once and expires after ten minutes.

The QR code opens the address `briardr pair` prints. In Settings it opens the address the signed-in
device uses, unless that's the host itself (`localhost`). The new device needs the same network and
certificate trust as for typing the address: with Briardr's local CA, [trust it](#trust-briardrs-local-ca)
first. On an iPhone or iPad the camera opens Safari, and the Home Screen app signs in separately: scan
to get to Briardr, add it to the Home Screen, and enter the code in the installed app.

## Trust Briardr's local CA

Only do this for a Briardr installation you control. A trusted root CA can sign certificates your
device will accept. Use the CA from your own host and remove it when retiring that installation.

### iPhone or iPad

1. Connect the VPN if applicable. In Safari, open your server URL with
   `/api/ca.mobileconfig` appended, for example `https://10.8.0.1:7443/api/ca.mobileconfig`.
2. The initial visit may warn about the untrusted certificate. Confirm that this is your server
   before proceeding to download the profile.
3. Install the downloaded profile in **Settings → General → VPN & Device Management**.
4. Open **Settings → General → About → Certificate Trust Settings** and enable full trust for
   **Briardr Local CA**. Profile installation alone does not enable TLS trust; see
   [Apple's instructions](https://support.apple.com/en-us/102390).
5. Reopen Briardr and confirm the HTTPS warning is gone before pairing.

### macOS

Copy the public CA certificate from the host's data directory, `secrets/tls/ca.crt`, to the client
using a trusted channel. Import it with Keychain Access into the appropriate keychain, then configure
trust for that certificate. Remove it when it is no longer needed. Never copy `ca.key`.

### Other clients

Import the public `ca.crt` into the OS or browser's trusted certificate store using that platform's
instructions. Some browsers use a separate trust store, and some mobile apps do not trust user-added
CAs. These paths need device testing; publicly trusted HTTPS avoids the manual trust step.

## Test notifications

In Settings → Notifications, choose **Allow notifications**, then **Send test**. On iPhone and iPad,
do this from the Home Screen app. Briardr distinguishes acceptance by the push service from confirmed
delivery to the device. An accepted message alone does not prove it arrived.

Settings → Notifications also says when the permission, this device's subscription, and the host's
record of it disagree, and repairs what it can (Repair renews an expired subscription). Where the
platform supports badges, the app icon shows how many agents need you.

Each device chooses its own alerts there, under **This device**: Needs you, Finished, Ready for input,
low battery and **Include names** (workspace and stream names in them), and **Quiet hours**, a span of
its day without any. A choice a device never made follows the host's `notifications` setting. The host
keeps the choices until the device is revoked, so they stay when alerts are turned off and on again or
repaired. Quiet hours follow the device's clock, summer time included; after a trip to another time
zone, they follow the new one once Briardr is opened there. Alerts in quiet hours are dropped, not sent
later, so the app icon's badge catches up with the next alert or when Briardr opens; while Briardr is
open on screen, its own banners still show.

Then close or background the app, trigger an agent needing attention, and check that the alert
arrives and opens the correct stream. Test once on Wi-Fi and once on mobile data with the VPN
connected if needed. Notifications need the host to remain awake and online, and require outbound
access to the browser's push service even when Briardr itself is private.

Real iPhone push and Home Screen behavior on a WireGuard **IP-address origin with a private CA**
are still unverified. The [Linux guide](linux-deployment.md#add-a-phone) records the known checks
and a hostname fallback to try; the fallback itself is not a guarantee of push delivery.

## Offline and updates

The installed app opens without a connection: a launch waits at most 3 seconds for the network (or
a proxy's 502/503/504) before opening the cached app, labeled stale, and reconnects by itself. When
the host gets a new build, open clients install the new offline shell first and then reload. While
an upload runs, a sheet holds unsaved text, or you typed in the terminal in the last 30 seconds, the
reload waits and an "update ready" bar offers it instead.

Settings → Diagnostics shows whether Briardr opens offline and whether the browser keeps its
storage. **Repair offline app** removes the service worker and its caches and installs them again;
notes, drafts, pairing, and settings stay. A device keeps this build's offline shell and the previous
one, the 200 most recent plugin files, and cached terminal screens of streams opened in the last 30
days (at most 100).

## Device names

Settings → Devices and `briardr devices` list every signed-in device by the name it got at pairing.
The pencil beside a device renames it, from any signed-in device; the device stays signed in. A name
keeps at most 60 characters.

## Lost device or changed URL

Revoke a lost device in Settings → Devices, or run `briardr devices` followed by
`briardr revoke DEVICE_ID` on the host. Either way it is signed out at once, whether or not Briardr is
running: its next request is refused, its open pages disconnect, and it gets no more alerts. For managed
WireGuard, also run `scripts/setup-linux.sh wg-remove NAME`. Deleting the Home Screen icon does not
revoke the device.
If Briardr cannot save the revocation, it reports an error and the device keeps access. Restore write
access to the data directory (or free disk space), then retry the revocation.

Changing the server's hostname, scheme, or port creates a different browser origin. Install again,
pair again, and enable notifications there; remove the old installation and revoke unused devices.
