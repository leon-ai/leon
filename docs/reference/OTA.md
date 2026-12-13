# Installing and updating Leon

Leon Desktop installs the Leon server separately. **Web app changes ship with the server.** Desktop loads the web app from the local server installation it manages. With an [external server](DESKTOP.md#server-compatibility), Desktop uses its own copy.

You can [install Leon from source](../../README.md#set-up-leon) today. The Desktop flows below depend on [publishing installers and update feeds](RELEASING.md#desktop-delivery).

| Case | Steps |
| --- | --- |
| **First install** | 1. Download the Desktop installer for your computer.<br>2. Install and open Desktop.<br>3. Desktop connects to a compatible server if one is running. Otherwise, it starts the local server, downloading and verifying the archive and any missing binaries first.<br>4. Leon prepares your profile as needed and opens the web app. |
| **Server or web app update only** | 1. Choose **Update Leon**.<br>2. Leon verifies the signed manifest and downloads the archive and any changed binaries while the server runs.<br>3. Leon stops the server, prepares profiles and starts the new version.<br>4. The web app reloads. Desktop stays open. |
| **Desktop update only** | 1. Choose **Update Leon**.<br>2. Desktop verifies and installs the downloaded package.<br>3. Desktop relaunches and reconnects. The server keeps running. |
| **Server and Desktop updates** | 1. Choose **Update Leon** once.<br>2. Desktop can download its update while Leon updates the server.<br>3. After the server restarts successfully, Desktop installs the verified package and relaunches once. |

**Planned restart.** Desktop will also relaunch once after a server-only update you start in Desktop. During startup and restart, a small square window will show a wave of light across the Leon icon on a black or white background to match your theme. One line below will show the current step and a percentage when available. Desktop will restore your window size and position once the server and web app are ready.

## Update checks and recovery

The server checks GitHub for over-the-air (OTA) updates at startup and every six hours, plus a random delay of up to 15 minutes. Both channels offer stable releases. Preview also offers eligible prereleases. Desktop checks a separate feed and can download updates before you approve installation.

After the new server is ready, Leon keeps the current version, the previous version for recovery and any version still in use by the launcher. It removes older versions and unused binaries. Your profiles live separately.

A restart can interrupt an active turn. Server updates continue if you close the app. If the new prebuilt server fails to start, Leon restores the previous version, keeps applied profile migrations and skips the Desktop update.

For source updates, run `pnpm start` from a clean checkout that Git can fast-forward to the release. If setup fails and Leon reports that recovery needs attention, run `pnpm install --frozen-lockfile` in the restored checkout, then `pnpm start`.
