# Leon Desktop

[Leon Desktop](../../apps/desktop/) runs the shared web app in Electron. It connects to a compatible Leon server or prepares one locally. See [installation and updates](OTA.md).

## Run from source

After [repository setup](../../README.md#set-up-leon), run these commands from the repository root.

```sh
pnpm build:server
pnpm build:desktop
pnpm start:desktop
```

For daily development, use `pnpm dev:server` and `pnpm dev:web-app`. Rebuild Desktop when you change the Electron host or its bundled files.

Run `pnpm dev:setup` to try a first install from your checkout. Each run builds Desktop and a local Leon server archive, then downloads runtimes and dependencies into a temporary `LEON_HOME` with its own profile, ports and Electron data. Model checks use real providers. The ready screen previews the anonymous metrics notice. This test installation sends no telemetry by default.

Quit Desktop to stop the test server and remove the temporary home. Use `pnpm dev:setup --keep` to keep the installation at the printed path. It may contain credentials. The next run still starts fresh.

Run `pnpm dev:personalization` to start at Leon’s greeting with the active model from your last-used profile. Set `LEON_PROFILE` to choose another profile. Replies use real inference and may incur charges. Quitting Desktop removes the temporary credentials, conversation and `OWNER.md`.

Use `pnpm test:desktop` for host tests. For native checks, run `pnpm --filter leon-desktop build:diagnostics` followed by `pnpm check:desktop`.

## Server compatibility

Desktop and the server must share a major version and Desktop protocol. The server must meet `desktop.minimumServerVersion` in [release.json](../../release.json).

To use a server you manage separately, set `LEON_DESKTOP_SERVER` to its HTTPS origin or run `pnpm start:desktop --server http://127.0.0.1:5366`. HTTP is allowed only on loopback. Desktop uses its bundled web app with an external server.

## Local installation

Prebuilt installs need no system Git, Node.js, pnpm or Python. Desktop [downloads and verifies](DOWNLOADS.md) missing runtimes on first use.

Quitting Desktop leaves the server running. Use the **Server** menu to stop it, open logs, cancel setup or enable startup at sign-in.

Under `~/.leon/` (or `LEON_HOME`), `profiles/` holds owner data, `runtimes/core/` holds server versions and shared binaries, and `desktop/` holds settings and logs.

Open the installed app to use the released server. Run `pnpm start:desktop` to use your checkout. Both use the same profiles by default. Desktop asks before switching a running server.

## Device tools

Leon Desktop and the web app can use Cua and Browser Use directly when connected to the Leon server on localhost. This works even if the server was already running. On Linux the server needs a graphical session. Explicit tool routes, saved device grants and a chat’s paired computer take precedence. On a fresh profile, Leon can help you choose a browser and approve access before the first browser action.

In Desktop, **Devices → Revoke this computer** disables automatic access for that server and profile. **Devices → Use this computer** restores it. These controls apply to Desktop, independently of the web app.

Remote servers use Satellite. At sign-in select **Allow computer use on this computer**, or choose **Enable computer use** in chat and confirm the native dialog. The Devices menu can also grant access to the configured signed-in browser. If Desktop quits or the paired device goes offline, active Satellite work is canceled. Start a new conversation to direct paired device actions to a different computer.

On macOS, grant Accessibility and Screen Recording. Windows and Linux need an active graphical session.
