# Releasing Leon

The Leon server, web app and Desktop share **one version and one set of release notes**. For installation and updates, see [OTA.md](OTA.md).

## Release checklist

1. **Prepare on `develop`.** Review the changes. Bump the version once in [package.json](../../package.json), match it in [release.json](../../release.json) and write the release notes. Push both files together.
2. **Cut the release branch.** Create and push `release/<version>` from the reviewed `origin/develop` commit. Work can continue on `develop`.
3. **Run `pnpm release --dry-run`** from the clean release branch to check versions, tags and notes without making changes.
4. **Run `pnpm release`** to push `v<version>` and start [release CI](../../.github/workflows/release.yml). If it prepares `release.json` and stops, review, commit and push the notes, then rerun the command.

**If CI fails**, retry the failed job on the original tag. If the code needs a fix, cut a new version. Never move or reuse a pushed tag.

<details>
<summary>Choosing a version</summary>

| Stage | Version | GitHub |
| --- | --- | --- |
| Pre-alpha | `2.0.0-alpha.0`, `2.0.0-alpha.0.1`, … | Pre-release |
| Public announcement | `2.0.0-alpha.1` | Latest |
| Subsequent releases | `2.0.0-alpha.2`, `2.0.0-beta.1`, `2.0.0-rc.1`, `2.0.0`, … | Latest |

Keep the stage in the tag and omit build metadata such as `+dev`. [Tools, skills and bridges](../../AGENTS.md#releases-publishing-and-distribution) have their own versions.

Set `desktop.minimumServerVersion` to the oldest compatible server in the same major version. Raise it only when Desktop needs a newer capability.

Updates use `package.json`. Rebuild the web app after switching branches to refresh its [version label](../../apps/web/vite/development-version.ts).

</details>

<details>
<summary>Writing release notes</summary>

- Use the UTC release date (`YYYY-MM-DD`). Write a plain-English title without the version. CI adds the version and stage on GitHub, for example **Leon 2.0 Alpha 1 — Introducing the new Leon**. Write one to three Markdown paragraphs in Leon’s voice, one per `summary` item.
- Group changes by what owners can do. Lead each category with the most important change. Start each entry with a bold sentence beginning with a past-tense verb, then explain the benefit.

  > **Added a web search fallback.** If your model’s search comes up short, I can look for public sources with Keenable.

- Check previous releases before calling something new. Verify dependency changes against upstream notes and Leon’s code. Give exact versions and evidence for performance claims.
- List prebuilt binaries, supported architectures and runtime versions. Use a table when versions differ by platform.
- CI puts a download table below the GitHub release title, followed by **Summary** and **Changes**. It links verified Desktop installers or, for server-only releases, server archives. Leave download links out of `release.json`.

</details>

## What CI publishes

Builds, lint, tests, Quick Evals, fresh installs and OTA checks must all pass.

CI prepares a GitHub draft with release notes, evaluation results, a signed manifest and one server archive per platform. It verifies every file and SHA-256 hash before publishing.

After publication, [CI](../../scripts/release/publish-distribution.js) updates the signed manifest on `updates-main`. This technical GitHub pre-release never takes **Latest**. Keep its assets replaceable. If the upload fails, retry the publish job with the original artifacts. Nightly builds are excluded from the feed and **Latest**.

<details>
<summary>Server archives and signing</summary>

CI builds `leon-server-<version>-<platform>.tar.gz` for `darwin-arm64`, `linux-x64`, `linux-arm64` and `win32-x64`. Each archive includes the compiled server, web app, native dependencies and Python bridge packages. The installer downloads Node.js, pnpm, Python, uv and jq separately using the versions and checksums from [bin/](../../bin/).

We ship the tagged source for Leon’s self-awareness. Leon can inspect its source code locally without extra network requests.

CI tests source and archive upgrades from the previous eligible release, including RC to stable. It checks profile preservation, server restart and live inference.

The publish step signs `leon-runtime-assets.json` with `LEON_RUNTIME_SIGNING_KEY` (Ed25519, PKCS#8 PEM). Restrict the GitHub Actions `release` environment to `v*` tags. Desktop and the server verify the signature with the [public key](../../scripts/distribution/signatures.js).

Keep the key pair across releases. Before rotation, use the current key to sign an update that accepts both public keys.

</details>

<details>
<summary>Quick Evals and budget failures</summary>

[Quick Evals](../../.github/workflows/quick-evals.yml) reports medians and ranges over three attempts per scenario. Any assertion failure blocks publication. If the same metric exceeds its budget in two attempts, CI runs three more. The limits cover total input tokens, peak input tokens and model calls. Two more breaches of that budget block publication. Latency and cache misses can trigger warnings.

To recalibrate, set `LEON_DEEPSEEK_API_KEY` and run `pnpm exec oxnode scripts/ci/quick-evals.ts --calibrate` on a reviewed commit. Compare the five-attempt proposal with `eval-history` and confirmed overruns before changing the [budgets](../../scripts/ci/quick-evals-baseline.json).

</details>

## Desktop delivery

**Keep `LEON_RELEASE_DESKTOP` unset.** The [Desktop workflow](../../.github/workflows/desktop-build.yml) tests unsigned builds by default. Installer publication and automatic Desktop updates are disabled.

Enable `package-linux` in a manual Desktop run to check x64 and ARM64 installers. Each Linux job verifies the AppImage and Debian package against the update metadata and saves them in GitHub Actions. The AppImage contains its blockmap.

<details>
<summary>Checking macOS signing without publishing</summary>

Restrict the `macos-signing` environment to `v*` tags. Store the Developer ID Application certificate and private key as a base64-encoded `.p12` in `CSC_LINK`, with `CSC_KEY_PASSWORD` and `APPLE_TEAM_ID`. For notarization, add the App Store Connect team key contents as `APPLE_API_KEY_P8`, plus `APPLE_API_KEY_ID` and `APPLE_API_ISSUER`.

Run the Desktop workflow on an existing version tag with `sign-macos` enabled. CI verifies the signed, notarized DMG and the app inside the ZIP. Only the ZIP needs a blockmap for updates.

To check a reviewed commit before tagging a release, create a lightweight tag named `macos-check-<full commit SHA>` at that commit. Temporarily allow that exact tag in `macos-signing` and run the Desktop workflow with only `test-macos` enabled. CI uses the same Apple credentials and skips the installer upload. Remove the temporary permission and tag after the run.

</details>

<details>
<summary>Checking Windows signing without publishing</summary>

For a branch check, select only `test-windows` in the Desktop workflow. Restrict `windows-test-signing` to the reviewed branch. Use a separate `SIGNPATH_API_TOKEN` with Submitter access only to `test-signing`. Use the settings below with that policy and replace `SIGNPATH_PUBLISHER` with `SIGNPATH_TEST_CERTIFICATE`, the public DER certificate encoded as base64. CI checks the signatures and update metadata without producing a release receipt or uploading the signed installer.

Restrict the `windows-signing` environment to `v*` tags. Store a [SignPath](https://docs.signpath.io/trusted-build-systems/github) submitter token as `SIGNPATH_API_TOKEN`. Set these environment variables.

| Variable | Value |
| --- | --- |
| `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG`, `SIGNPATH_SIGNING_POLICY_SLUG` | Organization ID, Leon project slug and release policy slug |
| `SIGNPATH_PUBLISHER` | Full Windows signing certificate subject |
| `SIGNPATH_APP_CONFIGURATION` | [`desktop-app`](../../apps/desktop/packaging/signpath/desktop-app.xml) for the app and uninstaller |
| `SIGNPATH_INSTALLER_CONFIGURATION` | [`desktop-installer`](../../apps/desktop/packaging/signpath/desktop-installer.xml) for the installer |

Run the Desktop workflow on a version tag with `sign-windows` enabled. Review and approve two requests in SignPath. CI verifies the signed app and uninstaller before packaging them, then verifies the signed installer and rebuilds its blockmap and update hashes.

Before distributing signed builds, publish the [required code signing policy](https://signpath.org/terms) on the project and download pages.

</details>

<details>
<summary>Enabling installers and Desktop updates</summary>

Verify installation and relaunch on each platform first. Set `LEON_RELEASE_DESKTOP=true` only when the release run produces a verified `desktop-release-<platform>` artifact for every target. Include installers, generated `.blockmap` files, updater metadata and [desktop-verification.json](../../apps/desktop/scripts/verify-release.mjs). A missing or invalid artifact blocks publication.

macOS and Windows use the signing checks above.

The same switch enables automatic downloads in release builds. Owners choose when to restart. CI adds [Desktop metadata](../../apps/desktop/scripts/publish-release.mjs) to `updates-main`. Server-only releases preserve the existing Desktop files.

</details>
