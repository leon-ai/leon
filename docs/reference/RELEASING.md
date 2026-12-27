# Releasing Leon

The Leon server, web app and Desktop share one version and one set of release notes. See [OTA.md](OTA.md) for what happens after publication.

## Release checklist

1. On `develop`, bump [package.json](../../package.json) once. Match the version in [release.json](../../release.json), write the notes and push both files.
2. Create and push `release/<version>` from the reviewed `origin/develop` commit.
3. On the clean release branch, run `pnpm release --dry-run` to check the version, tag and notes.
4. Run `pnpm release` to push `v<version>` and start [release CI](../../.github/workflows/release.yml). If the command prepares `release.json` and stops, review, commit and push it, then rerun.

**If CI fails**, retry the failed job on the original tag. Code changes need a new version. Never move or reuse a pushed tag.

## Version and release notes

- Pre-alpha versions such as `2.0.0-alpha.0.33` are GitHub pre-releases. Numbered milestones from `2.0.0-alpha.1` onward and final releases get **Latest**. Omit `+dev`.
- Use a UTC date, a title without the version and one to three summary paragraphs in Leon’s voice. Group changes by owner benefit, most important first. Start each entry with a bold past-tense sentence, such as **Added support for local models.**
- GitHub shows the title, downloads, **Summary** and **Changes** in that order. CI generates the download links.
- Raise `desktop.minimumServerVersion` only when Desktop needs a newer server. For a required update, set `server.minimumSupportedVersion`, `desktop.minimumSupportedVersion` or both. Include a first-person `requiredUpdateReason` and carry the limits forward while needed.

## What CI publishes

After builds, lint, tests, Quick Evals, fresh installs and OTA checks pass, CI verifies the draft’s assets and hashes, publishes the release, then updates `updates-main`. If the feed upload fails, retry publication with the original artifacts.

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
- **Unsigned Windows pre-alpha.** Only while the certificate is pending, set the repository variable `LEON_UNSIGNED_WINDOWS_TAG` to the exact approved tag (for example, `v2.0.0-alpha.0.34`). CI skips SignPath for that tag, labels the installer and still signs the update manifest. Remove the variable after publication. Signing failures never trigger this exception.
- **Linux.** Run `package-linux` to verify AppImage and Debian packages on x64 and ARM64. The native AppImage upgrade checks Chromium's launch mode against the runner's namespace policy before and after the upgrade.

For a local Windows or AppImage check, run `pnpm test:desktop:ota` after installing dependencies. On a disposable Debian machine, run `sudo -v` then `pnpm test:desktop:ota --deb` to install, upgrade and remove a temporary system package. Use `pnpm dev:setup` separately for a fresh profile with real onboarding.

</details>
