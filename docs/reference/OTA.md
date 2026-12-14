# Installing and updating Leon

Leon Desktop installs the Leon server separately. **Web app changes ship with the server.** Desktop loads the web app from its local server. With an [external server](DESKTOP.md#server-compatibility), Desktop uses its own copy.

[Source installations](../../README.md#set-up-leon) work today. Native Desktop updates depend on [verified installers and update metadata](RELEASING.md#desktop-delivery).

## Installation and updates

| Case | Steps |
| --- | --- |
| **First install** | 1. Download and install Leon Desktop.<br>2. Open Desktop. It connects to a compatible server or downloads and verifies the server and missing binaries.<br>3. Leon prepares your profile and opens the web app. |
| **Server or web app only** | 1. Leon downloads and verifies the update in the background.<br>2. Click the blue cloud marked **New**.<br>3. Leon restarts the server. Desktop relaunches or the browser reloads. |
| **Desktop only** | 1. Desktop downloads and verifies the package, including any Electron changes.<br>2. Click the blue cloud.<br>3. Desktop installs the update and relaunches. The server keeps running. |
| **Server and Desktop** | 1. Leon prepares both updates.<br>2. Click the blue cloud once both are ready.<br>3. After the server restarts successfully, Desktop installs its update and relaunches once. |

The cloud animates during preparation. **New** appears only when the update is ready. Hover for **Restart now**. A restart can interrupt an active turn.

## When Desktop opens

The launcher shows the current step below the Leon logo. Choose **Server → Cancel setup** to stop setup. Desktop restores your window once Leon is ready.

| Situation | Behavior |
| --- | --- |
| Compatible and up to date | Open immediately. |
| New update available | Open normally. Download and verify in the background. |
| Update already verified | Keep **New** available. Automatic installation on a fresh launch is planned once Leon can confirm the server is idle. |
| Active task | Leave the server running. Reopening a hidden window does not start an installation. |
| Offline | Use a compatible local installation if all required files are present. |
| Missing or incompatible server | Prepare a compatible local server before opening. An external server must be updated by its operator. |
| Required update (planned) | Explain why the update is needed and wait for active work to finish before installing. |
| First launch after a successful update (planned) | Show the release notes once under **I’ve grown a little** with a **Got it** button. Skip first installs and rollbacks. |

## How Leon checks for updates

The server checks GitHub at startup. Desktop checks ten seconds after launch when native updates are enabled. Both repeat their checks every two hours, with up to 15 minutes of jitter.

Desktop and the server use one feed, [`updates-main`](https://github.com/leon-ai/leon/releases/tag/updates-main). Owners move from pre-alpha through alpha, beta and RC to stable automatically. GitHub’s **Latest** badge has no effect on update checks. Nightly builds stay off this feed.

The server verifies the signed manifest and caches it for five minutes. Desktop reads its platform’s `latest*.yml`. The web app reads the server’s status. Source checkouts require **Update Leon**.

On first install, Desktop reads the signed server manifest directly. If the server is incompatible, Desktop searches recent GitHub releases for a compatible version. A failed signature check stops installation.

`desktop.minimumServerVersion` is the oldest server a Desktop build can use. Both must also share a major version and Desktop protocol. For required updates, the plan is to sign a separate `minimumSupportedVersion` for each component so a server fix can leave Desktop unchanged.

## Recovery

Leon keeps the active server, the previous version for recovery, a prepared update and any version still in use by the launcher. It removes older versions and unused binaries. Profiles live separately.

Server updates continue if you close Desktop. If the new server fails to start, Leon restores the previous version, keeps applied profile migrations and skips the Desktop update.

For source updates, run `pnpm start` from a clean checkout that Git can fast-forward to the release. If setup fails and Leon reports that recovery needs attention, run `pnpm install --frozen-lockfile` in the restored checkout, then `pnpm start`.
