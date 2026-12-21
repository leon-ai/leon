# Installing and updating Leon

Leon Desktop installs the Leon server separately. **Web app updates ship with the server.** Desktop updates include Electron.

[Desktop releases](RELEASING.md#desktop-delivery) include installers and update metadata. Installed apps use the fixed `updates-main` URL to find the newest version.

On Linux, the AppImage uses Chromium's sandbox when the system allows unprivileged user namespaces. It can launch without Chromium's sandbox on systems that block them. On Ubuntu, the `.deb` installs a Leon-specific AppArmor profile for a sandboxed launch.

Opening the AppImage registers Leon's name and icon for the current user's dock. The entry is hidden from the Applications menu. An AppImage manager can add a visible launcher. Keep the AppImage's versionless filename so updates can replace it in place and keep shortcuts working.

| Case | Steps |
| --- | --- |
| First install | 1. Download and open Desktop.<br>2. Desktop connects to a compatible server or downloads and verifies the server and missing runtimes.<br>3. Leon prepares your profile and opens the web app. |
| Server or web app only | 1. Leon downloads and verifies the update.<br>2. Click the blue cloud marked **New**.<br>3. The server restarts. Desktop relaunches or the browser reloads. |
| Desktop only | 1. Desktop downloads and verifies the update.<br>2. Click **New**.<br>3. Desktop relaunches. The server keeps running. |
| Both | 1. Leon prepares both updates.<br>2. Click **New** once.<br>3. Desktop installs its update only after the new server starts successfully. |

## When Desktop opens

- **New update available.** Desktop opens normally and downloads the update in the background.
- **Already downloaded.** On a fresh launch, Desktop installs verified updates if its managed server is idle. Restoring a hidden window skips installation.
- **Required update.** Leon explains why and enables **Restart now** once active work finishes. There’s no **Later** option.
- **After an update.** The **I’ve grown a little** dialog shows release notes once per profile on this device. First installs and rollbacks skip it.

Leon installs bundled tool and skill dependencies before offering a restart. Missing packages need internet access. Profile migrations and owner extensions wait until the server stops.

If setup or startup fails, Leon keeps the previous server version. Profiles and applied migrations stay in place. Leon removes older versions and unused binaries once they’re no longer needed.

## How Leon checks for updates

The server and Desktop check [`updates-main`](https://github.com/leon-ai/leon/releases/tag/updates-main) at startup and roughly every two hours. Alpha through stable use the same feed. Desktop verifies Leon’s signature over the installer URLs and checksums before downloading. This also protects updates for explicitly unsigned Windows pre-alphas. Windows may still warn about or block the installer. A server protocol change needs a matching Desktop update. An update is required only when Desktop or the server falls below its own [minimum supported version](RELEASING.md#version-and-release-notes).

For source installs, run `pnpm start` from a clean checkout that can fast-forward, then choose **Update Leon**. [External servers](DESKTOP.md#server-compatibility) are updated by their operator.
