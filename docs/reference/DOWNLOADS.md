# Download sources

Leon prefers verified Chinese mirrors when the downloading machine's network exit is in China. Explicit registries, mirrors, credentials and proxy settings take precedence. Pinned versions, integrity checks and the **36-hour registry dependency cooldown** remain enforced.

Set `LEON_DOWNLOAD_REGION` before starting pnpm or Leon: `auto` (default), `cn` or `global`. For example, `LEON_DOWNLOAD_REGION=cn pnpm install`; in PowerShell, set `$env:LEON_DOWNLOAD_REGION = 'cn'` first. `global` retains original defaults without removing explicit mirror settings.

Automatic detection uses a bounded, cached request to `https://ipapi.co/country/`. Only the country decision is stored; no IP address is saved. A VPN/proxy affects the result. Profile location, language and timezone do not select mirrors. Failed detection retains original sources.

| Download | Chinese source |
| --- | --- |
| Public npm packages | `registry.npmmirror.com`, selected before package fetching; private/custom registries stay unchanged. |
| Managed uv's Python dependencies | Tsinghua PyPI, then original PyPI when eligible mirror artifacts or upload timestamps are unavailable. |
| Playwright browsers and its FFmpeg, Electron, Node.js/headers | npmmirror binaries through each installer's native configuration. |
| Standalone Python | npmmirror's exact upstream release asset, verified against upstream SHA-256. |
| Tagged public GitHub release assets | GH-Proxy when GitHub's public release metadata lists the exact file and either GitHub or the caller supplies its SHA-256. |
| Public Hugging Face weights | `hf-mirror.com`, verified against original LFS SHA-256 metadata; authenticated/custom endpoints stay unchanged. |
| Desktop icon converter | Verified npmmirror artifact, preserving the converter's pinned integrity checks. |

Setup and on-demand tool downloads use the shared downloader. It checks mirror downloads against the expected SHA-256 and retries the original URL if the mirror fails. If GitHub cannot confirm the asset or its digest conflicts with a caller's pin, Leon uses the original URL and preserves the pin. URLs with credentials, queries or fragments go directly to the original source. [Shared downloader](../../bridges/runtime/nodejs/file-downloader.ts)

Managed uv retries an automatically selected mirror installation once against original PyPI; missing timestamps never bypass the cooldown. Owner-defined indexes/strategies retain their own behavior. Other external installers select verified native mirror settings and keep their retry behavior; availability checks cannot guarantee every artifact or network connection.

Docker pulls and initial system Node.js/pnpm installation happen before Leon's hooks and require separate bootstrap configuration. Source selection lives in [download-sources.js](../../bridges/runtime/nodejs/download-sources.js); region detection lives in [download-region.js](../../bridges/runtime/nodejs/download-region.js).

## Cua Driver

The Node SDK and its six native packages for macOS, Linux GNU and Windows
on x64 and ARM64 have matching integrity metadata on npmmirror. GH-Proxy
serves the six CLI archives with the SHA-256 digests in the Cua manifest.
Keep the nested macOS application and Windows executable paths intact.
The GNOME helper files use pinned raw GitHub URLs outside release-asset
proxy selection.

## Vibes artwork

Each profile selects its view with `vibes_view` in its `config.yml`, which defaults to `fr/my-hometown/main-view`. For example, a pack showing the Futian skyline from the summit of Lianhua Hill would use `cn/shenzhen/lianhua-hill-summit`. If the selected view has no pack for a season, Leon uses the default view for that season.

Setup installs the current season under `$LEON_HOME/cache/vibes/`. All profiles in that instance reuse installed packs. Separate processes can download a missing pack concurrently and reuse the first verified copy installed. Opening vibes downloads the remaining seasons for the active view in the background. The web app includes a light and dark fallback for offline use. Leon checks each downloaded ZIP against its pinned SHA-256 and reuses installed packs with the same digest across collection releases.

Community artists can open an issue with a preview, credit, and a link to their pack. Name each archive `<country>.<locality>.<view>.<season>.zip` and preserve `img/vibes/scenes/<country>/<locality>/<view>/<season>/<weather>/<phase>[.light].webp` inside it. Use `national` for a country-wide view. Optional `.sources.zip` archives hold editable originals, layers, and proofs for artists to download manually. [Leon vibes releases](https://github.com/leon-ai/leon-vibes/releases)

The collection has its own release tags. Add a view or season in a minor release, correct artwork in a patch release, and change an incompatible archive layout in a major release. Carry unchanged ZIPs into the new release byte-for-byte to preserve their checksums.
