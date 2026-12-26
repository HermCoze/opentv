# Desktop candidates

From the repository root on Linux x64 with Node 24, npm, Bash, GNU make,
a C/C++ toolchain, patch, pkg-config, curl, tar, gzip and xz, run

```sh
npm ci
npm --prefix desktop ci
npm --prefix desktop run typecheck
npm --prefix desktop run test:tools
npm --prefix desktop run test:updates
npm --prefix desktop run media
npm --prefix desktop run pack:linux
```

This produces `desktop/release/linux-unpacked/opentv` and
`desktop/release/OpenTV-0.1.4-linux-x86_64.AppImage`. Use `pack:dir` to skip
the AppImage. The first build downloads Electron and builder tools.
No signing or publishing is required.

The main process launches the packaged Electron binary in Node mode on
loopback. The ESM server, MCP entry and their shared dependencies live
in `resources/app-server` alongside the web build and skills. No system
Node is needed to run the UI. The manual MCP **stdio** command uses Node. The managed launcher
can fall back to Electron in Node mode while the installation is available.

## Video links

Desktop packaging verifies the size and SHA-256 of each upstream input in
`shared/yt-dlp.json`. Windows and Linux use the standalone executables. macOS
uses the official `yt-dlp_macos.zip` directory build so the signing tool can
reach the Python runtime, extension modules and shared libraries. The separate
`darwin` executable pin remains in use for source deployments.

For the macOS archive, `scripts/mac-resolver.mjs` checks duplicate framework
files before restoring the relative symlinks. It keeps the universal launcher
intact and selects each library's target architecture. Update the Python
framework version and native library count when upgrading the pin. The signed
candidate checks the Developer ID and architecture of the launcher and every
library. The packaged smoke test runs the resolver with an empty PATH and
checks the server capabilities. These checks keep library validation enabled.

The resolver is a separate GPL-3.0-or-later program. The package includes
GPL, PyInstaller and upstream third-party license texts in `app-server/resolver`.
The release job assembles `resolver-sources.tar` from SHA-256 pins in
`scripts/release/resolver-sources.lock`. Download the archive from the URL in
`app-server/resolver/NOTICE.txt`. For stable releases, use
`https://releases.open-design.ai/opentv/desktop/stable/<version>/resolver-sources.tar`
with the installed OpenTV version (omit the leading `v`). Test releases use
`test` in place of `stable`. Check the archive against `SHA256SUMS.txt` in
the same directory. It contains the tagged build scripts and source for
the Python packages, runtimes and native libraries listed in the lock.
Recheck the dependencies against all three desktop inputs on each upgrade. To test
the archive locally, run `python3 scripts/release/resolver-sources.py /tmp/resolver-sources.tar` on Linux or macOS.

The resolver is updated only when OpenTV is updated. To upgrade it, verify the
official release, update the version, sizes and SHA-256 values in the manifest,
and rerun the package smoke checks. Pasting a link previews the video without
calling an AI model. A restored draft does not start a download. Source and
self-hosted servers reuse only a digest-matching yt-dlp or prepare the pinned version
during dependency installation, with a retry on the first platform link.

## Sidecar networking

The local server starts with shell and fixed system proxy settings while
Electron resolves the active API host's HTTP and HTTPS routes, including
PAC. IPC readiness, the local UI, settings and project list do not wait.
When Chromium has not answered yet, remote API work and signed configuration
refresh wait for a routing decision. The two-second lookup deadline starts
after Electron is ready. An incomplete first lookup retries immediately
before falling back to available routes and the initial settings.
Electron refreshes routes on focus, resume and once a minute. Changes apply
to new requests and newly launched tools. Already running external tools
keep their launch environment. Live agent updates use the bundled Node
runtime. Older runtimes without the dynamic proxy API and custom
`OPENTV_NODE_BINARY` executables keep the previous bounded startup lookup
(up to two seconds for PAC) and require a restart for proxy changes.

A PAC script that selects different routes by destination cannot be
fully represented by environment variables. Only HTTP and HTTPS proxies are
supported. The address-pinned video importer keeps its direct connections.

Explicit `HTTP_PROXY` and `HTTPS_PROXY` values take priority. `NO_PROXY`
combines OS exceptions with shell exclusions and always bypasses loopback.
Set `OPENTV_NO_SYSTEM_PROXY=1` to skip automatic discovery and keep the
shell settings.

For enterprise certificates, prefer installing your organization's root in
the system trust store (macOS Keychain, the Windows certificate store or
the Linux system CA bundle). The sidecar uses `NODE_USE_SYSTEM_CA=1` by
default. Set `OPENTV_NO_SYSTEM_CA=1` to disable system trust.

Packaged apps ignore `NODE_EXTRA_CA_CERTS` because Electron's security
hardening clears it before startup. On all three platforms you can instead
set `OPENTV_EXTRA_CA_CERTS` to the absolute path of a readable PEM bundle.
Fully quit the app before changing it. For example, on macOS launch the GUI
from Terminal using your installed app’s path.

```sh
open --env OPENTV_EXTRA_CA_CERTS="/absolute path/company roots.pem" "/Applications/OpenTV.app"
```

The main process reserves this setting for the local service. The service
adds the extra roots to its existing trust store, even when system trust
is disabled. Source and development runs can still use `NODE_EXTRA_CA_CERTS`
when the runtime preserves it. Vela, local agents and model tools inherit
the standard Node variable. Their runtimes decide whether to use it.
HTTP MCP runs in the service. Standalone stdio MCP uses its host's
environment and does not save the path in host settings.

## API environment

The **Desktop candidates** workflow defaults to `api_env=prod`. Release
builds pin Prod and omit the switching capability. Changing the environment
variable or editing a Vela profile after packaging cannot select Test.

Choose `api_env=test` for QA. Check the **TEST** badge before testing
payments. **Settings → General → API environment** lets you switch after
confirmation. **Prod can incur real charges.** Switching saves the canvas,
interrupts active tasks and restarts the app. The candidate remembers your
selection, requires a new login on every switch, and keeps its Vela session,
settings and browser storage separate from release builds. Signed release builds default to
`update_channel=auto`, selecting test for the test API and stable for prod.
You can also select test with prod. The test API cannot select stable.
The test feed uses its own Electron profile, logs and updater cache.
The Windows installers use separate app IDs and shortcuts. Both keep the
same executable names for signing. Use a disposable VM for installer tests.

For source development, run `OPENTV_API_ENV=test npm run dev`. For a local
candidate, run `OPENTV_API_ENV=test npm --prefix desktop run pack:dir`.
Export `OPENTV_TEST_ENDPOINTS` in the same shell before either command.
Use a JSON object with the five Test keys below, each a non-production
HTTPS origin without a trailing slash. For example,

```sh
export OPENTV_TEST_ENDPOINTS='{"api":"https://api.example.invalid","link":"https://link.example.invalid","web":"https://web.example.invalid","go":"https://go.example.invalid","prism":"https://prism.example.invalid"}'
```

Replace these placeholders with your QA services. For the optional source
`feature-test` profile, also supply `featureApi`, `featureLink` and `featureWeb`.
The candidate workflow reads the repository secret of the same name only for
test builds. The URLs become visible to recipients of the build. Never include
credentials. Production desktop builds ignore these overrides.

| Destination | Prod | Test |
| --- | --- | --- |
| Vela API, media, billing | amr-api.open-design.ai | `api` |
| Link models and generation | amr-link.open-design.ai | `link` |
| Activation, pricing, dashboard and top-up | open-design.ai | `web` |
| Go | go.open-design.ai | `go` |
| Prism templates | r.open-design.ai | `prism` |
| Release-only template files | releases.open-design.ai | Blocked |
| Hosted skill catalog | releases.open-design.ai | Use bundled skills |
| OpenTV Tracert | tracert-analytics.com | Disabled |

Test has no configured R2 release mirror. Templates that depend on
production-only downloads may be unavailable. OpenTV does not substitute
production links when a Test service is unavailable.

## Profiles, storage and activation

Release builds keep the original `OpenTV` Electron profile and the default
`~/.opentv/runtime.json`. The CLI and release app respect a live owner's PID
when publishing or removing this file. Use `OPENTV_RUNTIME_PATH` for a
dedicated CLI discovery file when running both.

A binary built with `OPENTV_API_ENV=test` or `OPENTV_UPDATE_CHANNEL=test`
uses the `OpenTV Test` profile,
a separate single-instance lock and an ephemeral loopback port. The sidecar
and bundled MCP read `~/.opentv/desktop-candidate/<test|prod>/runtime.json`.
Switching the API environment keeps the candidate identity. Both apps can
still access the same projects and local weights. Avoid editing the same
project in both windows. On macOS, keep the candidate in a separate folder or
rename its app bundle before copying it into Applications. The test installer
script uses `OpenTV Candidate.app` for the new bundle identifier.

**Settings → General → Storage and cache** scans the configured projects
folder, default MiniMax H3 directory, template bundles, Vision binaries,
logs and crash dumps. Refresh to update logical file sizes. Projects are
read-only. The native confirmation shows the eligible byte count for the
selected group. Only recognized files can be removed. H3 cleanup requires
a valid verification receipt or legacy completion marker and idle workers. Stop any independent
H3 processes first. Externally linked weights are skipped. To use existing
weights on another disk, follow the [offline installation instructions](../scripts/local-h3/README.md).

On a new download or compilation, the default caches retain recent files
for up to 30 days within 2 GiB (templates) and 64 MiB (Vision), keeping the
current artifact. H3 rotates a log of at least 8 MiB on the next launch.
The sidecar writes to stderr. Each Electron profile records current paths in
`layout.json` with `formatVersion: 1`. The app never migrates files at startup.
Unknown versions and malformed manifests disable manual cleanup.

### Project folders and migration

In **Settings → General → Storage and cache → Projects and media**, choose
**Switch only** to use a different library without copying projects, or
**Migrate to a new folder** to copy the entire current library. Migration
is available only in the standalone desktop app with a default or saved
location. Remove `OPENTV_PROJECTS_DIR` and restart to use these controls.
Pause sync and close external writers first.

Choose a new empty folder on a fixed local drive. Existing `desktop.ini`,
`Thumbs.db` and `.DS_Store` files stay in place, including on a name
conflict. Review the source, destination, counts, required space and free
space. Resolve file problems before starting. Editing pauses until the copy
is verified and OpenTV restarts, or until cancellation restores the original
library. External linked folders stay where they are.

After an interruption, check the unfinished migration at launch or in
Settings. Resume rechecks the library. Abandon removes only verifiable
unchanged copies with intact originals. **Remove record only** leaves all
files in place and ends automatic recovery. If a registered library is
offline, reconnect it and reopen the pending migration to refresh the
available actions. Otherwise only record removal is available.

On restart, OpenTV either confirms the new library or reports the reason
for returning to the original. Dismissing the result records its copy ID
and revision in `projects-location.json.seen` independently of the server
port. Open the old folder from the success dialog. Check projects,
canvases and media before manually removing the old folder to reclaim
space. OpenTV never deletes the old library. Packaged Windows C: to D:
and macOS checks are listed in [desktop QA](../docs/qa/desktop-parity.md#p08).

Release installers associate `.odtv` with the existing ZIP import format.
To use it, rename an exported `.opendesign-tv.zip` archive to end in `.odtv`.
Some OS handlers match only the final extension of legacy double suffixes.
Use Open With or the in-app importer in that case. Generic ZIP files keep
their usual handler. Candidates can import the same files manually.

The release protocol supports `opendesign-tv://open?project=<id>` and
`opendesign-tv://template?id=<id>`. The latter opens a preview. Replace
the scheme with `opendesign-tv-candidate` for QA. IDs allow ASCII letters,
digits, underscores and hyphens, up to 128 characters. Other parameters,
paths and fragments are rejected.

## OpenDesign Cloud connector

Keep npm optional dependencies enabled. The root lock pins
`@powerformer/vela-cli` 0.1.15. Native builds for macOS arm64/x64, Windows
x64 and Linux x64 copy its platform-specific vela executable into
`resources/app-server/connector`. The prebuild check fails before Vite if a native package is missing.
To recover from `npm ci --omit=optional`, run `npm ci --include=optional`
in the repository root. Account commands use the binary directly, without a Node shim or
the unrelated OpenCode payload. OPENTV_VELA_BIN and VELA_BIN still take
precedence.

The desktop server also bundles `@powerformer/prism-client` for Pricing.
Its npm metadata declares `UNLICENSED`. The notices generator records the
reviewed version separately and rejects unknown private dependencies.
Confirm redistribution permission for both Prism and the connector before
distributing a release.

The Linux smoke test checks the real local account status and connector
version with a temporary home and empty PATH. It holds the settings login
POST at the renderer boundary, checks the busy state and responds locally.
It does not authorize an account or exercise live OAuth.

## Media tools

Build natively for each target. The media step verifies SHA-256 before
extracting FFmpeg 8.1.4, OpenH264 2.7.0 and zlib 1.4. It builds standalone
LGPL 2.1+ FFmpeg programs with GPL, nonfree, version3, network protocols
and external library autodetection disabled. OpenH264 replaces x264
for H.264 output. The MP4 pipeline also uses native AAC and mov_text.
On x86-64, install `patch` for the [FFmpeg vertical scaling fix](https://github.com/FFmpeg/FFmpeg/commit/62285be0096319310d7012bbab1739db79926c4d).
The build script verifies the patched file and ships the patch with the sources.
Set MEDIA_JOBS for compiler parallelism (default 4). Build macOS with
Xcode command-line tools and pkg-config. Both Mac builds set
`MACOSX_DEPLOYMENT_TARGET=12.0` for all media dependencies, ffmpeg and
ffprobe. [Electron's platform changes](https://www.electronjs.org/docs/latest/breaking-changes/)
put the minimum at macOS 12 starting with Electron 38 and raise it to
macOS 13 in Electron 44. This project pins Electron 43. Verify both binaries
with `xcrun vtool -show-build` on each Mac architecture before distribution.

On Windows use MSYS2 UCRT64,
GNU make, GCC, pkgconf and the archive utilities above. Build from
a directory and temporary path without spaces. Installed paths can contain spaces.

In resources/app-server/media see MEDIA.txt, SOURCES.txt, the license
texts, and sources/ with corresponding build sources and build script.
OpenTV uses FFmpeg under [LGPL 2.1+](https://ffmpeg.org/legal.html).
Keep all notices and sources in distributed packages. Review H.264/AAC
patent licensing before distribution. [Cisco's binary program](https://www.openh264.org/faq.html)
does not cover our self-built OpenH264. Inventory the exact artifacts
and provide source access alongside public downloads.

Resolution order for each tool is an explicit FFMPEG_PATH or FFPROBE_PATH,
then the packaged tool, then local installations. Restart after overriding.
Tool overrides and PATH entries must be absolute. On Windows use local
drive paths. Use an override with libx264 or libopenh264 and amix normalize
support. Encoder detection is cached per executable for the server lifetime.
The OpenH264 video bitrate is limited to 0.5–50 Mbps.

## Headless verification

See [installed desktop checks](e2e/README.md) for the shared Playwright suite, NSIS and DMG lifecycle, and controlled upgrades.

Use a Linux host with Electron's shared libraries (including GTK 3, NSS
and ALSA). The smoke test uses Chromium's headless Ozone backend, a
temporary home and an empty PATH. It checks the packaged renderer, folder
picker button and bridge, HTTP and stdio MCP handshakes, runtime state,
media status in Settings → Privacy, project API
and canvas, then closes the window, checks the sidecar PID and repeats
with the saved project after a full restart.

Run twice. Each run exports an MP4 through the packaged stitch endpoint
and probes H.264, AAC and timed text, with an empty PATH and no overrides.

```sh
npm --prefix desktop run smoke:linux
npm --prefix desktop run smoke:linux
```

On hosts without system FFmpeg, add `-- --missing` to test the warning and
non-media operations after removing the tools from the temporary copy.
To check overrides, supply both absolute paths

```sh
FFMPEG_PATH=/path/to/ffmpeg FFPROBE_PATH=/path/to/ffprobe npm --prefix desktop run smoke:linux -- --media
```

On an isolated test machine that disallows unprivileged user namespaces,
append `-- --no-sandbox` to the default test or `--no-sandbox` after
`--media`. This flag applies only to the test launch. Keep sandboxing on
for distribution. The test does not interact with a native file dialog.

The packaging hook on every platform checks that the sidecar uses the
bundled FFmpeg and ffprobe, then sends a black 320×180 clip through the
packaged stitch endpoint. It decodes the first 1080×1920 frame and checks
every Y, U and V sample against limited-range black (16, 128, 128) with
a tolerance of four levels for H.264 compression.

## Startup budgets

Run the PR checks locally after installing both sets of dependencies.

```sh
npm --prefix desktop run build
node --experimental-strip-types --test desktop/scripts/startup.test.mjs
node --experimental-strip-types desktop/scripts/check-budgets.mjs
```

The budget script reports JSON in the job log and fails on missing or over-budget
measurements. The table shows the larger of the production and candidate
measurements on Linux x64 with desktop recovery, proxy support and native
translations and crash diagnostics. The build emits UTF-8 directly. The main
build shortens local identifiers and preserves function
and class names for diagnostics.
The main startup budget counts the bootstrap, main module, update tracking and
their static imports. The total includes the lazy YAML parser used to verify
the Windows installer publisher and the 135 KB JSZip module for diagnostics.
The total limit allows about 10% over the new baseline. Exporting diagnostics
works without a running sidecar, so the shell needs its own ZIP code. It loads
only after the user chooses a destination, keeping the startup limit unchanged.

| Uncompressed JavaScript or CSS | Baseline bytes | Limit |
| --- | ---: | ---: |
| Scripts and module preloads in index.html | 1,041,121 | 1,140,000 |
| Stylesheets in index.html | 230,510 | 255,000 |
| Main process startup modules | 206,001 | 210,000 |
| All main process modules | 460,565 | 510,000 |
| Sidecar entry | 994,254 | 1,270,000 |
| Sidecar entry and transitive static imports | 3,282,008 | 3,680,000 |
| All shared and lazy sidecar chunks | 13,927,593 | 15,450,000 |

The PR probe measures fork through IPC readiness with an isolated profile.
Each platform's packaging hook measures process entry through listen inside
Electron's Node runtime. Both allow 5 s and 250 MiB RSS at startup. Installed Linux, macOS and Windows
renderer smoke also measures launch through the full health response (6 s)
and visible home (9 s), on fresh and reused profiles. Sidecar RSS limits
are 250 MiB on home and 384 MiB on canvas. Renderer processes together
have a 512 MiB limit at each checkpoint. Time and memory warn above 80%.
These are initial safety ceilings for heterogeneous runners. Review job
logs and explain any intentional increase alongside the corresponding change.

Before attestation and upload, `node desktop/scripts/check-package.mjs`
checks every DMG (236 MB), updater ZIP (230 MB), NSIS installer (204 MB),
AppImage (243 MB) and the packaged ASAR (1.85 MB). These decimal limits
include one bundled resolver (see Video links above), about 5% over the previous 0.1.3-test.3 downloads and
about 11% for the ASAR. The AppImage and ASAR references were built on
Linux x64 at a25a4215. The Actions summary compares unpacked resources
with `scripts/package-resources.json` from the same build. Review changes
to shared resources separately from expected platform differences in media,
Vela and H3. To refresh after review, serialize the result of
`inventory('release/linux-unpacked/resources')` from the same script.

Only an external development API uses HTTP readiness checks. The bundled
sidecar announces its bound origin over IPC. A single supervisor starts
the service while Electron initializes and checks its PID every 15 seconds
using `/api/health?media=0` to skip media tool discovery. The Linux AppImage
warms static server imports on FUSE. AppImage, portable Windows builds and macOS App Translocation
skip the path-dependent Node cache. Other installations keep a per-version
cache in the profile, with a separate profile for test builds.

Node 24 flushes new compile-cache entries synchronously, including at exit.
A cold desktop leaves the cache disabled in both live processes. After the
first visible workspace frame, a disposable Electron-as-Node process compiles
the bundled modules. It stops at the first import in each esbuild banner,
before evaluation. Keep the `node:module` import first in both banners.
Only a complete generation is renamed into place for subsequent launches.
Closing the app or installing an update cancels the writer
and waits up to 1.5 seconds for it to exit, in parallel with service shutdown.
Interrupted writes stay outside the active directory and are retried on a
later launch. In local startup logs, `main.compile_cache` measures the
background process lifetime. Missing timings can indicate an already warm
cache, an interrupted write or unavailable storage.
See [desktop telemetry](../docs/TRACKING.md#48-桌面启动与内存) for the
runtime sampling boundaries.

## Other platforms still to verify

- macOS — sign the app and helpers with Developer ID, check hardened
  runtime entitlements for Electron's JIT and the Node-mode helper,
  verify the RunAsNode fuse, notarize, staple and test both architectures.
- Windows — build and test NSIS installation, upgrade and uninstall,
  verify sidecar shutdown and paths with spaces. Unsigned packages can
  trigger SmartScreen and unknown-publisher warnings.

## Updates

Production builds check the stable R2 feed 12 seconds after the first window loads,
every four hours and 30 seconds after waking from sleep. Background failures
are silent. Development builds and packages with `update_channel=none` skip checks.

- Developer ID signed Macs and installed Windows NSIS builds download
  updates in the background. A silent notification appears once per
  version when ready. A changed or withdrawn offer invalidates the download.
  **Later** hides the reminder but still installs on quit. **Skip this version**
  in the card or restart dialog saves the exact version in the Electron profile
  (`deferred-update.txt`). It suppresses automatic installation on quit and
  Windows startup, including recovery after a power loss. A newer offer appears
  normally. Use **Check for Updates** to install a skipped version explicitly.
  A feed or signed minimum above the running version takes precedence.
  Installation requires a fresh online check. Quit normally to install the update, or click the
  notification to restart now. Both paths use the existing canvas save
  and sidecar shutdown sequence. Once a background update is verified,
  the macOS application menu also offers **Restart to Install** with the
  staged version, even if notifications are off. Closing the last Mac
  window can install a pending update when idle. Otherwise the app stays open.
  On Windows and Linux, closing the main window requests a full quit.
- OpenTV checks the running Mac app once per process with `codesign` and waits for Squirrel
  to verify and stage the update only after that final check. Unsigned and ad-hoc Mac builds skip checks.
  Keep the main executable named `OpenTV` in both the DMG and ZIP. ShipIt
  updates the installed bundle in place. Check both the current `OpenTV.app`
  path and the older `OpenDesign TV.app` path. Both display OpenTV.
  Ship the signed `OpenTV Helper` and the compatibility copy
  `OpenDesign TV Helper` so an existing Agent can run
  `~/.opentv/run-mcp.mjs` even after an update on quit, before first launch.
- The per-user Windows installer runs silently on exit. For new downloads,
  electron-updater checks the SHA-512 digest and verifies the Authenticode
  signer against `publisherName` in the installed `resources/app-update.yml`.
  Older clients without that field gain the signer check only after upgrading.
  Every check disables downgrades, including when the feed points to 0.1.0.
- Portable Windows and Linux AppImage builds only prompt. Opening the
  fixed R2 installer link, deferring, or skipping a version does not
  trigger automatic installation. Unpacked Linux builds skip checks.

On Windows, select **Settings → About & Updates → Check for Updates**.
You can also search Settings for “updates”. The custom Windows title bar
has no visible native Help menu. On macOS and Linux, use **Settings → About**
or select **Check for Updates…** in the macOS application menu or Linux Help
menu. About shows the running desktop version until you restart.

If a canvas save fails or takes longer than 7.5 seconds, **Stay** keeps
the editor open. **Keep draft and leave** is available only when the desktop
can read a valid recovery draft for the editor. This snapshot can be older
than the latest edit. Reopen the same profile, account and project folder
to restore it. **Discard permanently and leave** removes the draft.
Without a verified draft, leaving can permanently lose unsaved changes.

Quit and relaunch ask before interrupting active work or proceeding with
unknown task status. Update restarts require an idle service. The sidecar
checks jobs, workflows, agent turns and pending writes before pausing new
API and MCP writes. A cancelled installation resumes writes.

Below the minimum supported version, the app waits for generation and agent
turns to finish, leaving the canvas available to review or cancel work. Once
idle it prompts for a save and restart, manual download or quit. A withdrawn
offer, offline check or failed verification cancels a requested restart and
leaves the window and local service running.

A manual check shares any pending background request,
reports the current version or a brief failure reason, and offers **Restart
now** when an update is ready. Prompt-only builds show available releases
even if previously skipped.

Run `npm --prefix desktop run test:updates` for offline simulations.
The candidate builds never publish. For future release testing, retain the
matching installers, block maps, signed Mac ZIPs and latest*.yml metadata.
Combine both Mac ZIP entries in one latest-mac.yml before distribution.
Validate an upgrade from an older installed version on each OS with a
controlled feed before enabling public distribution.

## Windows x64 acceptance checklist

Use the [macOS and Windows release checklist](../docs/qa/desktop-parity.md) for signed builds, cross-platform comparisons and known regressions.

After native media preparation run `npm --prefix desktop run pack:win`.
This builds assisted NSIS with a stable app ID and a distinct setup name.
The optional portable target has its own filename and only prompts for updates.

- Check an unsigned installer in a clean VM. Record any SmartScreen or
  unknown-publisher warning. Install as a standard user into a writable
  directory containing spaces and non-ASCII characters.
- Open both shortcuts without system Node or FFmpeg. Check the folder
  picker, create a project, export and reopen it. Verify the bundled
  executables and FFmpeg concatenation with spaces in the temp path.
- Close the window. Verify the sidecar exits, the port is released and
  runtime.json is removed. Repeat while upgrading from the previous
  version using the manually downloaded NSIS installer. Confirm shortcuts,
  the chosen install path and projects survive without duplicate entries.
- Install a build from #416 per user, create a project and exit. Run
  `pwsh -File desktop/e2e/windows.ps1 VerifyProtocol -Root "<install directory>" -Scope HKCU`.
  Install the new build for all users under the same account without manually
  uninstalling first. Repeat with the new directory and `-Scope HKLM` before
  and after launching the app. Both commands must resolve through HKCR to the
  new executable, with neither key left in HKCU. Open
  `opendesign-tv://open?project=<id>` from Run and check the project opens.
  Repeat for a candidate with `$env:OPENTV_UPDATE_CHANNEL = 'test'` in the
  verification shell and `opendesign-tv-candidate` in the URL.
- In a separate disposable account, append ` --extra` to the old deep-link
  command under `HKCU\Software\Classes\<scheme>\shell\open\command` before
  switching scope. Inspect the keys directly. The modified command should
  remain unchanged and continue to override HKLM. The update command should
  still migrate. Uninstall and verify the modified command survives.
- Start with the new NSIS build installed as the **running** version and
  stage a higher version in the background. Let the banner expire, then
  click the retained card in Notification Center. Expect a brief second
  OpenTV process with an `opentv-update://restart/` URI (or
  `opentv-update-candidate://restart/` for isolated builds), one canvas save
  and one restart into the new version. Repeat with the live banner.
  During generation, expect one busy warning and no restart, even if both
  a native callback and a second process deliver the click.
  Check that stale, mixed-case and multi-argument protocol launches never
  focus the window, navigate or install. With the app closed, a protocol
  launch must exit without a window or sidecar. If the handler cannot be
  verified, Electron's foreground/COM behavior applies.
  Use the default project directory
  for the relaunch check. A process-local `OPENTV_PROJECTS_DIR` override is
  not a saved preference and may be absent from the installer-launched app.
- Uninstall while open and after a normal exit. Confirm shortcuts and
  program files and both protocol keys are removed, projects survive and no sidecar remains.

## Manual candidate workflow

Protected release tags dispatch Desktop candidates at the tagged commit.
Previews and nightlies call the same workflow with a pinned preview SHA. It creates Actions
artifacts for Apple silicon and Windows x64 NSIS by default. Enable
`include_mac_x64` for Intel Macs or `include_linux` for the Linux x64
AppImage. Both options default to false. The workflow never tags or
publishes releases.

Apple silicon builds default to GitHub-hosted `macos-15`. Stable releases
can also use `macos-26`. Before checkout and signing, the attested jobs
require `runner.environment` to be `github-hosted`, so every public
attestation passes `gh attestation verify --deny-self-hosted-runners`.
The persistent `opentv-macos-arm64` Mac minis can build unsigned candidates
but cannot sign builds, mint public attestations or write the R2 release cache.
PR previews use GitHub’s `macos-15`. [Verify release attestations](../docs/releasing-desktop.md#验证安装包来源和-sbom)
against the candidate workflow and the protected release tag.
Intel builds use GitHub's `macos-15-intel` so media tools, the Vela CLI and
packaged smoke tests all run on the target architecture.

For a single internal download, choose `profile=test` and `test_platform`
(`windows`, `mac-arm64` or `linux`). Windows skips signing and approval.
Mac requires signing, including the `APPLE_TEAM_ID` secret, and skips
notarization. Intel is excluded. This choice is independent of `api_env`.
A newer dispatch replaces the previous candidate on the same non-main
branch, even when the platforms differ.

The following settings apply to the default `profile=release`. Stable releases
require `include_mac_x64`, `sign` and `notarize` enabled. Both signing options
default to true. Windows signing also requires the repository setting below.
Notarization is macOS only. Run signed builds only on trusted
revisions. For an unsigned internal build, turn off both options.
Without notarization, the macOS job summary includes first-launch instructions
for internal testers.

| `sign` | `notarize` | macOS package | Required Apple secrets |
| --- | --- | --- | --- |
| false | false | Unsigned | None |
| true | false | Developer ID signed | `APPLE_SIGNING_CERTIFICATE_BASE64`, `APPLE_SIGNING_CERTIFICATE_PASSWORD`, `APPLE_TEAM_ID` |
| true | true | Signed and notarized | All three signing secrets plus `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` |

Set `APPLE_TEAM_ID` as a repository secret so signed test builds and
test-channel sync can also read it outside a GitHub environment. The
Team ID must contain exactly ten uppercase letters or digits.

Requesting notarization without signing fails before any platform builds.
Both signed modes use the hardened runtime and verify the Developer ID
signature and JIT permission on the main app and Node-mode Helper.
Without notarization, Gatekeeper may reject the download. The workflow
logs the `spctl` assessment without failing the build. With notarization,
the app must pass `xcrun stapler validate` and Gatekeeper must report
`Notarized Developer ID`. Signed builds also verify the packaged binaries'
architecture and check that FFmpeg and ffprobe target macOS 12.0.
Check Gatekeeper on a fresh Mac
and test the actual downloaded DMG and extracted ZIP on both chips.

### Windows signing

Windows builds warn and produce an unsigned installer when `sign=false`
or the repository variable `WINDOWS_SIGNER` is unset or `none`. To enable
signing, configure these settings in order.

1. Restrict the GitHub environment `windows-signing` to `main` and protected
   `v*` tags without required reviewers. Review the commit before tagging.
   The `desktop-production-release` environment requires approval before publication.
2. Add environment secrets `CERTUM_EMAIL` and `CERTUM_OTP`. The latter is a
   TOTP seed, never a one-time code. Check the authenticator URI. A bare
   Base32 secret means SHA-256, six digits and 30 seconds in ssign v0.1.12.
   For different parameters, store the complete URI with explicit
   `algorithm` (SHA1, SHA256 or SHA512), `digits` and `period` as the secret.
3. Set repository variable `WINDOWS_PUBLISHER` to a PowerShell wildcard
   pattern matching the expected certificate Subject. Include the full
   publisher name and field delimiters, for example `CN=Example Corp, *`.
4. Set repository variable `WINDOWS_SIGNER` to `ssign` last. With `sign=true`,
   missing configuration, login failures and verification errors now fail
   the Windows job. Signing runs are serialized.

Signing requires an ephemeral GitHub-hosted Windows runner. The workflow
requires a valid Microsoft signature on the x64 SignTool from Windows SDK
`10.0.26100.0`.

`scripts/windows-signing/signing.json` pins ssign by source commit and by the
SHA-256 of its Windows release ZIP and its crates.io source. The job uses the
ZIP from the Actions cache, the GitHub release or the optional repository
variable `SSIGN_MIRROR_URL`, a copy of the same ZIP. If none matches, it builds
the pinned crate with `cargo build --locked` after checking that it was
published from the pinned commit. Every source is checked before it runs.

The same file lists the RFC 3161 timestamp servers, Certum first, then DigiCert
and Sectigo. ssign signs a copy in a private directory. SignTool must verify
the copy with a timestamp (`/pa /all /tw`) before it replaces the original.
A timestamp failure or a failed check retries on the next server after
5, 15 and 30 seconds. Later files start on the server that last worked.
ssign reports a TSA failure as the first cause under `Error: signing failed`.
A Certum login or remote signing failure fails at once.

**Session storage exception.** ssign v0.1.12 derives codes locally but has
no switch to disable its disk cache or keep the session in memory only.
It writes the account email, certificate details and a signing-capable
bearer token in plaintext to `ssign/session.json`. The TOTP seed stays out
of the file. Only ssign receives the fresh session path under `RUNNER_TEMP`.
Its Windows ACL grants access only to the runner account. Other processes
running as that account could still read it, so sign only trusted code.
The directory is outside all caches and artifact uploads. An always-run step
removes it and checks that it is gone, even after a packaging failure.

Microsoft SignTool verifies the installer and every installed EXE and DLL.
Trusted third-party files retain their signatures and must match their
pre-install SHA-256 hashes. OpenTV, its bundled tools and the NSIS installer
and uninstaller must share one Certum certificate matching `WINDOWS_PUBLISHER`.
SignTool must find a valid timestamp on each (`/tw`). The timestamp
certificate's issuer organization must be listed for a server in
`signing.json`. Matching the organization, not one CA name, survives routine
TSA intermediate rotation. Update the list before adding a timestamp server.
The signed candidate job runs `scripts/windows-signing/Verify-Installer.ps1`
after packaging. It installs the NSIS package and compares the signer CN
with both `resources/app-update.yml` and the per-user uninstall Publisher.
Builder 26.18.1 reads `win.signtoolOptions.publisherName` for the custom hook.
If the CN changes, ship a transition release signed by the current signer
with both reviewed names in the list. Update the exact-list assertion in
`verify-windows-publisher.mjs` and the tests before switching certificates.

#### Signed Windows update acceptance

1. Check that the signed candidate job passed the installer verification step.
   On a clean Windows 11 VM, inspect the UAC dialog and cancel it. Expect
   **OpenTV** and **上海智启心源人工智能科技有限公司**. Install per user and
   confirm the same publisher in Installed apps.
2. Start from a signed release-profile build that already contains the pin.
   Test-profile builds disable updates. In an isolated VM, serve the stable
   HTTPS URL through a trusted local test proxy with no production writes.
   Save a clean snapshot before launch. Serve a higher signed version with
   its version-relative setup file, block map and matching `latest.yml`.
   Check for updates in Settings, restart and verify the new version.
3. Restore the snapshot for each negative case. Serve an unsigned or
   differently signed installer with its own correct SHA-512 and size.
   Expect a download failure, no restart offer and no installation on quit.
   Serve an older signed version and confirm the app reports it is current
   without downloading the installer.

#### Manual fallback on Windows

Install the Windows SDK and Certum SimplySign Desktop on a trusted Windows
machine. Log in interactively and select the code signing certificate from
`Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert`. After preparing media
and building the desktop app, run electron-builder from `desktop` with
`--win nsis --x64 --publish never` and a local custom signing hook. In that
hook, skip verified third-party files and run the following commands on
each remaining file, including both NSIS executables. Use the selected
certificate thumbprint and the file path supplied by electron-builder.

```powershell
signtool sign /sha1 $thumbprint /fd SHA256 /tr http://time.certum.pl /td SHA256 $file
if ($LASTEXITCODE) { throw 'Signing failed.' }
signtool verify /pa /all /tw $file
if ($LASTEXITCODE) { throw 'Verification failed.' }
```

Check the installed files and publisher, then disconnect SimplySign Desktop.
