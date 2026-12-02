# `jittest-ts-benchmark-v1` captured run

The run behind [docs/benchmarks/v1-results.md](../../../docs/benchmarks/v1-results.md): one
`PrVerificationReport` per case (`cases/`), the keyed LLM recording for each case
(`recordings/`), and the runner's `summary.json`.

- **Captured with:** `jittest-ts` `v0.1.0` + `7eb19d8`, `openrouter:deepseek/deepseek-v4.1-flash-1017` as generator and judge, `--max-candidates 4 --confirm 1 --concurrency 4 --assess-killed` (see the results document for the reasoning-setting disclosure).
- **Edits after capture:** absolute paths of the capturing machine's temp directory were replaced with `<capture-tmp>`, and `summary.json` entry paths were made relative. Recordings store only request hashes and responses, so replay keys are unaffected.
- **Report schema:** 1.1 (before per-role usage), so offline ablations show full-run token totals for every arm.

Reproduce the offline analysis (no LLM calls, no network):

```bash
jittest-ts benchmark ablate --manifest benchmarks/v1/manifest.json --run-dir benchmarks/v1/run --format markdown
jittest-ts benchmark calibrate --manifest benchmarks/v1/manifest.json --run-dir benchmarks/v1/run --format markdown
jittest-ts view benchmarks/v1/run
```

Replaying the full pipeline (`jittest-ts benchmark run --replay-dir benchmarks/v1/run/recordings ...`)
additionally needs local clones of the four repositories at the manifest's commits, and the
capturing tool version (`7eb19d8`): recordings are keyed by the exact request, so later prompt or
RubFake changes produce requests the recording does not contain.
