# Releasing Leon

The Leon server, web app and Desktop share **one version and one set of release notes**. Use the same version in the root `package.json`, `release.json` and Git tag `v<version>`. Bump the version once per release batch. Never reuse a published version or a pushed tag. Tools, skills and bridges have their own versions. [Versioning policy](../../AGENTS.md#releases-publishing-and-distribution)

Before the public announcement, use `2.0.0-alpha.0`, `2.0.0-alpha.0.1`, `2.0.0-alpha.0.2` and so on. Reserve `2.0.0-alpha.1` for the announcement. Each release must advance the version. SemVer ignores build metadata such as `+dev` when comparing versions.

## Work in parallel

Branch each distinct change from up-to-date `origin/develop`. Use `<type>/<short-kebab-case-description>`, such as `fix/session-search`. Reuse the same topic branch for related follow-ups and sync it across computers. Merge reviewed changes as they're ready into `develop` for daily source builds.

The web app displays the canonical version for builds from `develop`, detached checkouts and source archives. Other named branches append `+dev.<short-sha>` so contributors can identify the commit. A `release/<version>` branch with a full SemVer version uses that target in the sidebar label. Updates use the version declared in `package.json`. Rebuild the web app after switching branches to refresh the label.

## Prepare a version

Review the commits for this release, update `package.json` and write the release notes in `release.json`. Push both files together to `develop`. Revise the notes if the batch changes.

- Set `date` to the release day in UTC using `YYYY-MM-DD`, for example `2026-12-11`.
- Group changes by what they let owners do. Write the title and summary in plain English. Use Leon’s voice (“I”, “me”, “my”) when speaking to owners. Put one to three Markdown paragraphs in the `summary` array, one per item.
- Put the most important changes first within each category. Start each `changes` entry with a short, bold sentence beginning with a past-tense verb. Follow with why it matters and the details owners need.

  > **Added a web search fallback.** If your model's search is unavailable or comes up short, I can look for public sources with Keenable.

- Check the previous version before calling a capability new. Check upstream notes and Leon's code for package or runtime changes. Name the package or runtime, exact version and owner benefit. Substantiate speed and quality claims.
- List prebuilt binaries, supported platforms and architectures, and corresponding runtime versions. Use a Markdown table in the relevant change entry when versions differ by platform.

Set `desktop.minimumServerVersion` in `release.json` to the oldest compatible server release in the same major version. Desktop checks this minimum at startup and before updates. Raise it only when Desktop needs a newer server capability.

Once the version and notes are ready, create and push `release/<version>` from the reviewed `origin/develop` commit. Keep merging reviewed work into `develop` while CI verifies the tagged commit.

**Planned release media.** Keep draft screenshots and clips in local version folders outside the checkout. The publisher will attach them to the GitHub release draft for display in the update dialog before installation.

## Publish a version

1. Check out `release/<version>`. Make sure the working tree is clean and the branch matches its tip on `origin`.
2. Run `pnpm release --dry-run` to check published releases, remote tags and release metadata without changing files or pushing a tag. The command can use `GH_TOKEN` or `GITHUB_TOKEN` for GitHub requests.
3. Run `pnpm release`. If `release.json` is missing or its version differs from `package.json`, the command prepares the file and stops. Review, commit and push the notes, then rerun the command.
4. Once the checks pass, the command pushes `v<version>` and starts [release CI](../../.github/workflows/release.yml). If a job fails, retry it on the original tag.

### What CI verifies

Publication requires passing builds, lint, tests, [Quick Evals](../../.github/workflows/quick-evals.yml), fresh installs and over-the-air (OTA) update checks. A failed or skipped check blocks publication.

- CI verifies server archives and Desktop builds on `darwin-arm64`, `linux-x64`, `linux-arm64` and `win32-x64`. Windows ARM64 remains unverified. CI excludes Intel Macs.
- For both source and archive installs, CI checks that updates preserve profiles, restart the server and run live inference. If the channel has no previous release to upgrade from, CI records the first release as the baseline.

### Signing and publishing

Desktop and the Leon server verify manifests with the Ed25519 public key in [signatures.js](../../scripts/distribution/signatures.js). The publish step reads the matching PKCS#8 PEM private key from the `LEON_RUNTIME_SIGNING_KEY` secret in the GitHub Actions `release` environment. Restrict that environment to `v*` tags. Missing or mismatched keys block publication.

Keep the same key pair across releases. Before rotating it, ship support for the new public key in an update signed with the current key so existing installations can still update.

1. CI checks the platform receipts, hashes, tagged commit and workflow run. It signs `leon-runtime-assets.json`, which binds the version and Desktop protocol to each archive's filename, platform, size and SHA-256.
2. CI creates a draft with the release notes, `leon-release.json`, `leon-quick-evals.json`, the signed manifest and one `leon-server-<version>-<platform>.tar.gz` per platform. When Desktop delivery is enabled, the same draft includes the installers and block maps.
3. CI compares GitHub's uploaded files and digests with the verified files before publishing. Only stable releases can be marked latest. Desktop feeds advance after publication.

Archives contain the compiled server, web app, native dependencies and Python bridge packages. CI records the versions and checksums of Node.js, pnpm, Python, uv and jq from `bin/*/versions.json` inside each archive. The installer downloads those binaries separately.

### Why we ship source code

We ship the tagged source for Leon’s self-awareness. Leon can inspect its source code locally without extra network requests.

### Quick Evals

Quick Evals reports the median and range of each metric across three attempts per scenario. Insights combines matching attempts across scenarios before computing suite medians and ranges. Run history lives in `eval-history`.

If a scenario exceeds the same budget for total input tokens, peak input tokens or model calls in at least two attempts, CI runs three more attempts. These confirm the result without changing the reported measurements. The overrun blocks publication if the same metric exceeds its budget in at least two of the three confirmation attempts. An assertion failure on any attempt also blocks publication. Cache misses and latency can trigger warnings.

To review budgets, run `pnpm exec oxnode scripts/ci/quick-evals.ts --calibrate` on a reviewed reference commit with `LEON_DEEPSEEK_API_KEY` configured. The detailed report contains a proposed baseline with the median and range of each gated metric across five attempts. Compare the proposal with archived measurements and confirmed overruns before updating the checked-in budget. [Runner](../../scripts/ci/quick-evals.ts) · [Release budgets](../../scripts/ci/quick-evals-baseline.json)

## Desktop delivery

The [Desktop workflow](../../.github/workflows/desktop-build.yml) builds and tests unsigned packages for the release commit. You can also run it manually in GitHub Actions. **CI does not yet publish installers.** Local and CI builds have automatic Desktop updates disabled.

Before publishing installers, configure protected CI jobs and signing secrets. macOS requires a Developer ID certificate, the hardened runtime and notarization. Windows requires a timestamped Authenticode signature. Linux targets AppImage and Debian packages.

Keep the repository variable `LEON_RELEASE_DESKTOP` unset for server-only releases. Set it to `true` only when the signing jobs produce one `desktop-release-<platform>` artifact per platform in the release run. Each artifact must include the installers, generated `.blockmap` files, updater metadata and `desktop-verification.json` from the [native verification script](../../apps/desktop/scripts/verify-release.mjs). Missing platforms or invalid receipts block the entire release. Block maps let the updater download just the parts that changed.

Both feeds use `latest.yml`, `latest-mac.yml`, `latest-linux.yml` and `latest-linux-arm64.yml`. Each file points to installers under the version tag. The feed releases must allow asset replacement.

- Prereleases advance `desktop-preview` only.
- Stable releases advance `desktop-stable` and any older preview feed.
- Server-only releases leave both feeds unchanged.

If a feed write fails, retry the publish job with the original artifacts. CI checks that the public files are identical before retrying the feeds. Verify installation and relaunch on every platform before enabling automatic Desktop updates.

See [Installing and updating Leon](OTA.md) for what happens after publication.
