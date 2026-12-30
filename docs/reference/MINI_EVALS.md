# Mini Evals

Use Mini Evals to check how an agent loop change affects completed tasks, latency and inference usage on a fixed panel. Quick Evals still runs in CI. A full local run makes three attempts at each of 16 scenarios per commit (48 attempts). A paired comparison schedules 96 attempts and alternates which build runs first.

## Setup

Use a Linux checkout with Git, tar, jq, Bubblewrap with user namespaces enabled, the project's installed dependencies, built Aurora, managed ripgrep, DuckDB and the QMD model files, and the browser tool's Python environment and Chromium. Use a Codex CLI signed in with ChatGPT and a file-backed login. The default is GPT-6.2 Sol with medium reasoning and Fast requested. Choose a different catalog model with `--model openai/<model>` or `LEON_MINI_MODEL`. Check the returned model and service tier when reading results.

```sh
pnpm eval:mini -- --list
pnpm eval:mini -- --preflight --baseline release --ref HEAD
```

Preflight checks startup through the first attempted inference with provider access disabled. It cannot establish task success. Each runtime comes from a committed Git snapshot and uses the same controller, fixtures and graders. Dependencies must match the checkout. Scenarios have synthetic profiles, isolated workspaces, local fixture services and no external network. A host relay sends inference requests through the subscription. Scenario processes have no access to the owner's profile or credentials.

## Measure and compare

```sh
pnpm eval:mini -- --baseline release --ref HEAD
pnpm eval:mini -- --reference tmp/mini-evals/<timestamp>/<baseline-sha>.json --ref HEAD
```

The first command measures the pinned reference (`v2.0.0-alpha.0.44`, commit `0ead686ba`) and the candidate together. Use another commit or tag in place of `release` for a different reference. The second command reuses a completed report and spends quota only on the candidate. Keep the reference JSON for future runs. Compare the same suite, environment and inference settings. Re-establish the baseline when changing models or the scenario panel.

The `memory` pair checks temporary expiry and corrections to stored facts. The `personalization` pair checks whether Leon uses an applicable fact without an explicit memory request and preserves a lasting preference across conversations.

For diagnostics, select `--dimension memory` or `--scenario expired-stay` and optionally `--samples 1`. Partial runs stay out of Insights. The default weekly reserve is 72%. Choose an agreed reserve with `--reserve-percent`. Allowance readings are shared for 15 seconds, so requests in flight can consume additional quota. Resume an interrupted run with the same arguments and `--resume <timestamp>` from the checkpoint directory. Completed attempts, including failures, are retained.

## Read the results

Full reports appear in **Insights → Evaluations → Mini Evals** for the last used profile or `LEON_PROFILE`. The output directory contains a report per commit and a paired `comparison.json` when comparing builds.

- Check every scenario's pass count first. One missed attempt fails the scenario. A warning means the task passed despite a failed model call.
- The paired table totals only matching successful attempts. Compare the number of matched attempts before interpreting any savings. Turn time sums Leon's measured turns. Wall time sums worker durations including startup, which can overlap.
- Quick Evals counters include maintenance calls. Cache share divides total cached input by total input. Estimated USD uses fixed comparison rates for GPT-6.2 Sol of $4 per million uncached input tokens, $0.20 per million cached input tokens and $20 per million output tokens. This estimate is independent of subscription billing. Missing rates or failed calls leave it unavailable.

## Publish separately

Review the report and verify it with `pnpm eval:mini:publish -- --dry-run <report.json>`. Only publish an approved full report from a clean checkout with `pnpm eval:mini:publish -- <report.json>`. This writes to the `eval-history` branch of `origin`. The public schema allows build and inference metadata, scenario identifiers, outcomes and measurements. Keep prompts, answers, account data, traces and diagnostics out of the archive.
