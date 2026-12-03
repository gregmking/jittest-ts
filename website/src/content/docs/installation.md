---
title: Installation
description: Requirements and ways to run jittest-ts via npm, GitHub Actions, or from source.
---

## Requirements

- **Node.js 22+**
- **Git** (needed to create detached base and head worktrees)
- A target **TypeScript + Vitest** repository with its dependencies installed (or installable in
  Docker)
- **Docker** (optional locally; default on Linux GitHub Actions runners for untrusted PRs)
- At least one LLM provider API key (or a local Ollama server)

## Option 1: npm CLI (`npx` or global install)

Run directly without installing:

```bash
npx jittest-ts --version
```

Or install globally:

```bash
npm install -g jittest-ts
jittest-ts --help
```

The npm package bundles the CLI and its internal workspace packages into one ES module and installs
only `typescript` so compiler symbol extraction matches a standard install.

## Option 2: GitHub Action

Reference the floating major tag in your workflow:

```yaml
- uses: gregmking/jittest-ts@v0
```

Tagged releases (`@v0`, `@v0.x.y`) include a pre-built Action bundle (`dist/action/jittest.mjs`)
with vendored TypeScript, so the runner only needs Node.js 22+. See the
[GitHub Actions guide](/jittest-ts/guides/github-actions/) for full workflow examples and fork-PR
rules.

## Option 3: From source

```bash
git clone https://github.com/gregmking/jittest-ts.git
cd jittest-ts
pnpm install && pnpm build
node packages/cli/dist/bin.js --help
```

## Provider credentials

`jittest-ts` reads API keys from environment variables only. It never reads `.env` files on its
own, because an untrusted PR checkout could include a `.env` file that redirects `*_BASE_URL` to
an attacker-controlled host.

| Provider | Model spec prefix | Environment variable(s) |
| :--- | :--- | :--- |
| Anthropic | `anthropic:<model>` | `ANTHROPIC_API_KEY` (optional `ANTHROPIC_BASE_URL`) |
| OpenAI | `openai:<model>` | `OPENAI_API_KEY` (optional `OPENAI_BASE_URL`) |
| Google Gemini | `gemini:<model>` | `GEMINI_API_KEY` or `GOOGLE_API_KEY` |
| OpenRouter | `openrouter:<model>` | `OPENROUTER_API_KEY` |
| Ollama | `ollama:<model>` | Local server (optional `OLLAMA_BASE_URL`) |

If you keep keys in a local `.env` file outside the target repository, pass `--env-file` to Node
explicitly when running from source, or export them in your shell before running `jittest-ts`.
