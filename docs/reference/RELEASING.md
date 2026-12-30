# Releasing Leon

The Leon server, web app and Desktop share one version and one set of release notes. See [OTA.md](OTA.md) for what happens after publication.

## Release checklist

If the candidate changes the agent loop, we recommend running [Mini Evals](MINI_EVALS.md) locally against a compatible baseline before pushing the release branch. Check for lost task completions first, then compare latency, model calls and token use. This optional check complements Quick Evals in CI.

1. Push the reviewed batch directly to `develop` without a release PR. Bump [package.json](../../package.json) once, match the version in [release.json](../../release.json) and include the reviewed notes.
2. Set the Desktop and Windows options below **before pushing the candidate**. Keep them unchanged through publication.
3. Fetch `origin/develop`, create `release/<version>` from the reviewed commit and push that branch. [Candidate CI](../../.github/workflows/release-candidate.yml) starts on each push. Development can continue independently.
4. Wait for **Verify release candidate** to pass. On the clean release branch, run `pnpm release --dry-run`. It checks the version, notes, remote branch, successful verification of that exact commit and availability of the artifacts.
5. Run `pnpm release`. It repeats the checks and pushes the immutable `v<version>` tag. [Release CI](../../.github/workflows/release.yml) checks the candidate again before signing and publishing. Keep the command running for the Desktop download update.

### Recovering from a failure

- **Before tagging**, diagnose the failed check. Retry a transient failure on the same candidate. For code fixes, keep the version, apply the fix to both `develop` and the release branch and push the corrected candidate. Each new commit needs its own passing run. If artifacts expire, rerun the full candidate workflow.
- **After tagging**, retry failed jobs on the original tag. Repair an interrupted feed upload with the original artifacts. Never move or reuse a pushed tag. Source changes now require a new version.

### README downloads

After a successful Desktop release, `pnpm release` uses the releaser’s Git credentials to push a documentation commit directly to `develop`. It checks the published installer URLs and update feed, updates all three README languages and shows the Windows warning only for an unsigned installer. Server-only releases leave downloads unchanged.

The command uses a temporary checkout of the latest `origin/develop`. A concurrent push that prevents a fast-forward leaves the remote intact. If the command was interrupted or the push failed, run `pnpm release --sync-readmes --dry-run` followed by `pnpm release --sync-readmes` from the published version. These commands never tag or publish. A second sync with matching links creates no commit.

## Version and release notes

- Pre-alpha versions such as `2.0.0-alpha.0.33` are GitHub pre-releases. Numbered milestones from `2.0.0-alpha.1` onward and final releases get **Latest**. Omit `+dev`.
- Use a UTC date, a title without the version and one to three summary paragraphs in Leon’s voice. Group changes by owner benefit, most important first. Start each entry with a bold past-tense sentence, such as **Added support for local models.**
- GitHub shows the title, downloads, **Summary** and **Changes** in that order. CI generates the download links.
- Raise `desktop.minimumServerVersion` only when Desktop needs a newer server. For a required update, set `server.minimumSupportedVersion`, `desktop.minimumSupportedVersion` or both. Include a first-person `requiredUpdateReason` and carry the limits forward while needed.

## What CI publishes

Candidate CI runs lint, builds, tests, Quick Evals, fresh installations, Desktop checks and OTA upgrades. The source upgrade uses a private Git remote with a temporary tag so the public version stays available. Candidate CI retains the verified Leon server archives, notes, evaluations, Linux installers and any explicitly approved unsigned Windows installer.

Tag CI signs and verifies the macOS and signed Windows installers in protected environments. It combines them with the candidate artifacts, checks their commit and originating run, verifies the draft’s assets and hashes, publishes the release and updates `updates-main`.

Each release includes evaluation results, a signed manifest and a server archive for each platform. The public `leon-tool-packages.json` index lists registry pins from official tool locks across platforms so telemetry can label dependency timings. Desktop releases also include the same four YML files served by `updates-main`. The archives include the tagged source so Leon can inspect its code without extra network requests.

## Desktop delivery

**Keep `LEON_RELEASE_DESKTOP` unset** until installation and relaunch pass on every platform. Server-only releases preserve the existing Desktop feed files. Set it to `true` to publish verified installers and enable automatic Desktop updates.

<details>
<summary>Signing and platform checks</summary>

Restrict the `release`, `macos-signing` and `windows-signing` environments to `v*` tags. Use the [Desktop workflow](../../.github/workflows/desktop-build.yml) for platform checks.

Release CI checks the candidate installer, updater download and relaunch. Before enabling delivery, run **Desktop build and tests** on a reviewed branch for a two-version Windows and AppImage upgrade. The separate `test-macos` run checks a Developer ID upgrade. These checks use a temporary app, a local signed feed and a test server. They never publish a release.

- **Server.** Keep `LEON_RUNTIME_SIGNING_KEY` in `release` (Ed25519, PKCS#8 PEM). Before rotating it, ship an update signed by the current key that trusts both public keys.
- **macOS.** Use a Developer ID Application certificate and an App Store Connect team key. To test, temporarily allow the exact `macos-check-<full commit SHA>` tag in `macos-signing`, run only `test-macos`, then remove the permission and tag.
- **Windows.** Use `test-windows` on a reviewed branch with a separate test-only SignPath token. For production, publish the [signing policy](https://signpath.org/terms) and approve both SignPath requests, first for the app and uninstaller, then for the installer.
- **Unsigned Windows pre-alpha.** Only while the certificate is pending, set the repository variable `LEON_UNSIGNED_WINDOWS_TAG` to the exact approved tag (for example, `v2.0.0-alpha.0.34`) before pushing the release branch. CI skips SignPath for that tag, labels the installer and still signs the update manifest. Remove the variable after publication. Signing failures never trigger this exception.
- **Linux.** Run `package-linux` to verify AppImage and Debian packages on x64 and ARM64. The native AppImage upgrade checks Chromium's launch mode against the runner's namespace policy before and after the upgrade.

For a local Windows or AppImage check, run `pnpm test:desktop:ota` after installing dependencies. On a disposable Debian machine, run `sudo -v` then `pnpm test:desktop:ota --deb` to install, upgrade and remove a temporary system package. Use `pnpm dev:setup` separately for a fresh profile with real onboarding.

</details>
