# Releasing Leon

The Leon server, web and Desktop share **one version and set of release notes**. Match root `package.json`, `release.json` and tag `v<version>`. Tools, skills and bridges version independently. Use one pending bump per batch. Published versions and used tags are immutable. [Versioning policy](../../AGENTS.md#releases-publishing-and-distribution)

Preview installs get eligible prereleases and stable releases. Stable installs get stable releases only. Advance through `2.0.0-alpha.0`, `.0.1`, `.0.2`, and so on before the announcement, reserving `2.0.0-alpha.1` for it. Changed distributions need a higher SemVer version. SemVer ignores `+dev` for ordering.

## Work in parallel

Branch each distinct change from up-to-date `origin/develop`. Use `<type>/<short-kebab-case-description>`, such as `fix/session-search`. Reuse the same topic branch for related follow-ups and sync it across computers. Merge reviewed changes as they're ready into `develop` for daily source builds.

The web app displays the canonical version for builds from `develop`, detached checkouts and source archives. Other named branches append `+dev.<short-sha>` so contributors can identify the commit. A `release/<version>` branch with a full SemVer version uses that target in the sidebar label. Updates use the version declared in `package.json`. Rebuild the web app after switching branches to refresh the label.

## Prepare a version

The release maintainer selects the batch, reviews its commits and pushes the bump and notes together to `develop`. Revise the notes when the batch changes.

- Set `date` to the release day in UTC using `YYYY-MM-DD`, for example `2026-12-11`.
- Group commits by owner outcome and write the title and summary in plain English. Write `summary` as an array of one to three Markdown paragraphs, with one paragraph per item. Give a brief overview of what the release lets owners do.
- Put the most important changes first within each category. Start each `changes` entry with a short, bold sentence beginning with a past-tense verb. Follow with why it matters and the details owners need.

  > **Added a web search fallback.** If your model's search is unavailable or comes up short, I can look for public sources with Keenable.

- Check the previous version before calling a capability new. Check upstream notes and Leon's code for package or runtime changes. Name the package or runtime, exact version and owner benefit. Substantiate speed and quality claims.
- List prebuilt binaries, supported platforms and architectures, and corresponding runtime versions. Use a Markdown table in the relevant change entry when versions differ by platform.

Set `desktop.minimumServerVersion` in `release.json` to the oldest compatible server version in the same major. Desktop embeds it for startup and updates. Carry it forward until a newer server capability is required.

Once the batch, version bump and notes are ready on `develop`, cut and push `release/<version>` from that reviewed `origin/develop` commit. Keep merging reviewed work into `develop` while the release proceeds from the frozen candidate.

**Planned release media.** Keep draft screenshots and clips in local version folders outside the checkout. The publisher will attach them to the GitHub release draft for display in the update dialog before installation.

## Publish a version

1. Check out the reviewed release branch at its pushed tip with a clean working tree. Run `pnpm release --dry-run` for a read-only check. Discovery can use `GH_TOKEN` or `GITHUB_TOKEN`.
2. Run `pnpm release` to check published releases and remote tags, then push the immutable tag that starts CI. If it creates or updates `release.json`, review, commit and push the notes, then rerun. The maintainer bumps `package.json` and makes the commits.

Publication requires build, lint, tests, Desktop builds, cold installs, Quick Evals and source/archive OTA checks for profile preservation, restart and live inference. Verify server archives and Desktop builds natively on `darwin-arm64`, `linux-x64`, `linux-arm64` and `win32-x64`. Windows ARM64 is unverified. macOS Intel is outside the matrix. Public upgrade verification requires a predecessor. Otherwise CI records a bootstrap baseline. [Release CI](../../.github/workflows/release.yml) · [Quick Evals](../../.github/workflows/quick-evals.yml)

CI matches receipts and hashes to the exact commit and run, uploads assets to a draft and publishes notes, `leon-release.json`, `leon-runtime-assets.json`, `leon-quick-evals.json` and `leon-server-<version>-<platform>.tar.gz`. Only stable releases can be marked latest. Failed or skipped gates block publication. Retry failed jobs with the original tag. Quick Evals keeps run history in `eval-history`.

Quick Evals reports the median and range of each metric across three attempts per scenario. Insights combines matching attempts across scenarios before computing suite medians and ranges. Two overruns of the same total-input, peak-input or model-call budget trigger three confirmation attempts for that scenario. These attempts do not change the reported measurements. The same metric must exceed its budget in at least two of three attempts in each of two batches to block release. A scenario assertion failure on any attempt also blocks release. Cache misses and latency can produce warnings.

To review budgets, run `pnpm exec oxnode scripts/ci/quick-evals.ts --calibrate` on a reviewed reference commit with `LEON_DEEPSEEK_API_KEY` configured. The detailed report contains a proposed baseline with the median and range of each gated metric across five attempts. Compare the proposal with archived measurements and confirmed overruns before updating the checked-in budget. [Runner](../../scripts/ci/quick-evals.ts) · [Release budgets](../../scripts/ci/quick-evals-baseline.json)

## Updates

The server checks GitHub at startup and every six hours with up to 15 minutes of jitter. Cached metadata, ETags and rate-limit backoff bound requests. OTA offers published releases only, and owners choose whether to install. The first published archive enables fresh installs. Later releases enable public upgrades.

| Installation | Update behavior |
| --- | --- |
| Source checkout | Start a clean, fast-forwardable checkout with `pnpm start`. Pin the release, stop the server, install, set up, build and restart. |
| Prebuilt server | Stage the archive and verify size and SHA-256 while serving. Stop for shared profile setup and atomic version selection. Preserve profile isolation and previous code for recovery. |
| Desktop | The shared dialog updates the server first. After success, `electron-updater` handles native app replacement separately. |

Updates can interrupt active turns. Closing the update view asks for confirmation where supported. Accepted installs run in the background. Code rollback preserves applied profile migrations. [Desktop mechanisms](DESKTOP.md) · [Download policy](DOWNLOADS.md)

If a Git update restores the previous revision and reports that recovery needs attention, run `pnpm install --frozen-lockfile` in the restored checkout. This reinstalls the dependencies and runs setup for that revision before restarting with `pnpm start`.

## Desktop delivery

Desktop delivery is pending. The build workflow verifies unsigned builds of the release commit and supports manual runs in Actions. Local builds disable automatic replacement. Signing and publication helpers are ready. Delivery requires protected publishing, native verification and signing secrets in protected CI. macOS needs Developer ID, hardened runtime and notarization. Windows needs timestamped Authenticode signing. Linux targets AppImage and Debian packages. [Desktop build workflow](../../.github/workflows/desktop-build.yml)

Match installers to the server release's version and commit. Attach verified installers before advancing the shared release's `desktop-preview` or `desktop-stable` feeds. Server-only releases keep existing Desktop pointers. Enable Desktop OTA after publishing installers and verifying replacement and relaunch.
