# Desktop

**Leon (Alpha)** is an Electron host in `apps/desktop/` using the shared web app. It opens the root/new-session page, automatically connects to a compatible Leon server or prepares one, and shows progress, details and retry controls when needed.

| Operation | Runtime and behavior |
| --- | --- |
| Download the server | Electron's built-in Node.js runs Leon's shared downloader. It verifies the release manifest's Ed25519 signature, selects the archive for this computer and checks its size and SHA-256 before extraction. |
| Prepare profiles | The pinned Node.js runtime runs compiled setup, sharing `scripts/setup/setup-profile.js` with source installations. Profiles, credentials and migrations follow the same setup sequence. |
| Start the server | Electron spawns the managed Node.js binary, which runs a detached supervisor and launches the compiled server. A compatible running server is reused. |

**Prebuilt installations need no system Git, Node.js, pnpm or Python.** Before profile setup, Desktop downloads missing builds of Node.js, pnpm, Python, uv and jq through the [shared downloader](DOWNLOADS.md). It verifies each download against the SHA-256 in the archive and reuses matching builds across server versions. Keeping the server's Node.js separate allows it to run and update independently of Electron.

Leon stores these files under `~/.leon/` unless you set `LEON_HOME`.

- `runtimes/core/active.json` selects the current and previous server versions.
- `runtimes/core/versions/<version>/` contains the server, web app, dependencies and links to its pinned binaries.
- `runtimes/core/binaries/<sha256>/` holds one extracted build per download checksum.
- `runtimes/core/downloads/` holds temporary server archives.
- `profiles/<profile>/` holds profile data across updates.
- `desktop/` holds installation settings, supervisor configuration and logs.

On macOS, the red cross hides the window and preserves its draft; the Dock restores it. **Cmd+Q** quits Desktop. The server survives quitting Desktop. The native **Server** menu provides start/stop, logs and opt-in startup at sign-in, using launchd, systemd user services or Windows Task Scheduler. Native turn-completion notifications work while Desktop runs, including hidden/minimized; they contain no answer content and reject cross-profile events and replay.

UI preferences use the renderer's `localStorage`, backed by `servers/<server-hash>/preferences.json` under Electron's user-data directory (`~/Library/Application Support/Leon/` on macOS). Theme, accent, sidebar, sound and recent-model preferences are isolated per server; regular browsers keep their own copies. The server stores its settings in the profile. Credential persistence initializes OS encryption lazily through async APIs; local ad-hoc macOS builds keep authentication in memory while retaining preferences on disk.

Electron retains the main window's size, position and display state across launches. The draggable title bar follows Leon's saved Light/Dark/System preference, keeps native window controls and shares the sidebar border color. The macOS Dock icon follows the OS appearance independently.

Desktop uses Cmd/Ctrl+O for a new session (Shift+O remains an alias), Cmd/Ctrl+K for search and Cmd/Ctrl+, for settings. Cmd/Ctrl+W hides the main window on macOS or minimizes it on Windows/Linux. Native menus retain editing, zoom and full-screen controls. Browser new-session shortcuts keep Shift to leave Open to the browser.

Account sign-in opens in the system browser. The provider returns to the server, and Desktop rechecks connection status in the conversation that began sign-in. The owner can cancel the wait in Desktop.

## Server compatibility

Desktop checks compatibility before connecting or installing a server update. The server must meet `desktop.minimumServerVersion` from `release.json`, share Desktop’s major version and use the same Desktop protocol. Downloads must also match your operating system and processor.

If Desktop manages an incompatible local server, it can start a compatible build from your checkout or download a verified server archive. If the new prebuilt server fails to start, Leon restores the previous version.

To connect to a server you manage separately, set `LEON_DESKTOP_SERVER` before launching Desktop. Use an HTTPS origin such as `https://leon.example.com`. Desktop also accepts HTTP on the loopback interface. The server operator handles startup and updates.

[Installing and updating Leon](OTA.md) · [Download sources](DOWNLOADS.md)

## Device tools

Device tools default to the computer running Leon Desktop. Desktop starts its local Satellite automatically for the server it manages. For an external server, **Allow computer use on this computer** appears below the server address at sign-in. Owners who skip it can choose **Enable computer use** in chat when a task needs it, then confirm in the native dialog. Desktop remembers access for that server and profile. **Devices → Use this computer** can adjust the grant, including optional access to the configured signed-in browser. **Revoke this computer** disconnects the device and disables automatic enrollment. If Desktop quits or the selected device goes offline, active tool work is canceled. Start a new conversation to direct device actions to a different computer.

When the browser opens the web app directly on localhost, computer use runs on the Leon server's desktop. On Linux the server needs a graphical session. Explicit profile routes and a chat's paired computer take precedence.

Set `execution_target` in a tool manifest to `device` or `core` when placement is required. Otherwise, Leon uses profile routing. In the profile’s `satellite.tools` map, assign each tool to a paired device ID or use `$core` to run it on the server host. For example, choose `$core` for a browser whose CDP endpoint runs there.

On macOS, grant Accessibility and Screen Recording to the responsible Leon process. On Windows, keep the device in the signed-in interactive desktop. On GNOME Wayland, Cua uses the WinRects helper for window discovery and capture. Fresh installs require a helper that lists the running Shell version. The bundled helper lists GNOME Shell 45–49.

After repository setup, run `pnpm build:server`, `pnpm build:desktop`, then `pnpm start:desktop`. The repository launcher supplies its checkout through `LEON_CODEBASE_PATH`; `pnpm start:desktop --server http://127.0.0.1:5366` connects without managing that server. Desktop has its own workspace manifest and shares the root version/lockfile.

On Linux, if AppArmor prevents Electron from initializing its sandbox, run `pnpm start:desktop` from an interactive terminal. The launcher offers to install an AppArmor profile with `sudo` and retries as your regular user. The profile applies to the built executable's exact path and continues to work across rebuilds in the same checkout.

`pnpm test:desktop` checks host contracts. After building diagnostics with `node apps/desktop/scripts/build.mjs --diagnostics`, `pnpm check:desktop` runs hidden checks with disposable profiles. `pnpm bench:desktop --runs 3` measures macOS host resources, excluding server/models; it does not establish visible GPU performance or other-platform results. Generated output and signing material stay out of Git.

Linux and Windows use the black-background app icon. The Linux artwork fills its icon canvas, with dock padding supplied by the desktop shell. macOS uses layered `packaging/Leon.icon` artwork with Xcode 26+; local fallback builds select full-resolution light/dark images with a static shiny rim. Their bundled ICNS matches macOS appearance at build time to prevent a different icon on exit; rebuild that fallback after changing OS appearance. The native layered source has no baked lighting. OS icon rendering, notification delivery and signed installer/update behavior require native verification.
