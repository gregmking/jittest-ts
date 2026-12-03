---
title: Quick start
description: Verify your first branch locally or wire jittest-ts into GitHub Actions in five minutes.
---

## 1. Check your models and API keys

`check-models` sends one tiny request to each configured provider so you catch bad model names or
missing keys before running a full diff:

```bash
export ANTHROPIC_API_KEY="..."
export OPENAI_API_KEY="..."

npx jittest-ts check-models \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol
```

Using a different model family for `--judge` than `--generator-model` avoids self-preference bias.
If you omit `--judge`, the generator model judges its own catches with a warning.

## 2. Verify a local branch

Point `jittest-ts run` at any TypeScript + Vitest git repository with a `--base` ref and `--head`
ref:

```bash
npx jittest-ts run \
  --repo . \
  --base main \
  --head my-feature-branch \
  --generator-model anthropic:claude-opus-5-5 \
  --judge openai:gpt-6.2-sol \
  --out jittest-report.json \
  --html-out jittest-report.html
```

What happens:

1. `jittest-ts` extracts changed TypeScript symbols and signatures between `main` and
   `my-feature-branch`.
2. It generates candidate Vitest tests using both `dodgy-diff` (code diff only) and `intent-aware`
   (diff + PR metadata).
3. Each candidate runs inside isolated worktrees of both revisions. Only tests that pass on `base`
   and fail on `head` repeatedly move on.
4. RubFake filters out hollow or brittle catches, and the judge ensemble scores the rest.
5. Results are written to stdout, `jittest-report.json`, and a self-contained
   `jittest-report.html`.

## 3. Inspect the receipt

Open `jittest-report.html` directly in any browser (it works offline with no external assets), or
start the local loopback viewer:

```bash
npx jittest-ts view jittest-report.json
```

## 4. Add a base-branch config file

Commit a `jittest.config.json` on your default branch so local runs and CI share the same
settings. `jittest-ts` always reads this file from `--base`, never from `--head`:

```json
{
  "generatorModel": "anthropic:claude-opus-5-5",
  "judges": ["openai:gpt-6.2-sol", "gemini:gemini-4-hydrogen"],
  "maxCandidates": 6,
  "generatorEffort": "high",
  "judgeEffort": "medium"
}
```

Next: wire the check into pull requests with the
[GitHub Actions guide](/jittest-ts/guides/github-actions/).
