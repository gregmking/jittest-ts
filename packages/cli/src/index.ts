import { readFileSync } from 'node:fs';
import { COMMANDS, renderGlobalHelp, type CliDeps, type CliIo } from './commands.js';
import { CliUsageError } from './options.js';

export {
  COMMANDS,
  inferCandidatePackage,
  renderGlobalHelp,
  type CliDeps,
  type CliIo,
} from './commands.js';
export {
  DEFAULT_CONFIG_FILENAME,
  JittestConfigSchema,
  loadJittestConfig,
  readGitHubPullRequestEvent,
  type JittestConfig,
} from './config.js';
export {
  appendGitHubStepSummary,
  isOwnStickyComment,
  upsertGitHubPrComment,
  type CommentMode,
  type UpsertGitHubPrCommentInput,
  type UpsertGitHubPrCommentResult,
} from './github-comment.js';
export { CliUsageError, parseOpenRouterProviders } from './options.js';
export { checkModel, type ModelCheckResult } from './check-models.js';
export { RUN_DEFAULTS } from './defaults.js';
export { resolveModelClients, type ResolvedModelClients } from './models.js';
export {
  SANDBOX_HELP,
  createSandboxBackend,
  resolveSandboxSettings,
  type SandboxSettings,
} from './sandbox-settings.js';
export { runPrVerificationPipeline, splitBudget } from './pipeline.js';
export type { PipelineProvenanceInput, RunPrPipelineInput } from './pipeline.js';
export { PROVIDERS, createLlmClientFromSpec, parseModelSpec } from './providers.js';
export type { ResolvedModelSpec } from './providers.js';
export {
  VIEWER_CSP_HEADER,
  isAllowedViewerHost,
  openUrlInBrowser,
  startReceiptViewerServer,
  type RunningReceiptViewer,
  type StartReceiptViewerOptions,
} from './viewer.js';

const DEFAULT_IO: CliIo = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
};

/** Injected by `scripts/bundle-action.mjs` when the CLI is bundled for the GitHub Action. */
declare const __JITTEST_VERSION__: string | undefined;

/** Version of the CLI package (bundle-injected, else read from its package.json). */
export function cliVersion(): string {
  if (typeof __JITTEST_VERSION__ === 'string') return __JITTEST_VERSION__;
  try {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: unknown;
    };
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export async function runCli(
  argv: readonly string[],
  io: CliIo = DEFAULT_IO,
  deps: CliDeps = {},
): Promise<number> {
  const [command, ...rest] = argv;
  const version = cliVersion();

  if (!command || command === '-h' || command === '--help') {
    io.stdout(renderGlobalHelp(version));
    return 0;
  }
  if (command === '-v' || command === '--version') {
    io.stdout(`${version}\n`);
    return 0;
  }

  const definition = COMMANDS[command];
  if (!definition) {
    io.stderr(`Error: unknown command "${command}". Run with --help for usage.\n`);
    return 1;
  }

  try {
    return await definition.run(rest, { io, deps, version });
  } catch (err) {
    if (isAbortError(err) || deps.signal?.aborted) {
      io.stderr('Aborted; temporary worktrees were cleaned up.\n');
      return 130;
    }
    const message = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${message}\n`);
    if (!(err instanceof CliUsageError) && process.env.JITTEST_DEBUG && err instanceof Error) {
      io.stderr(`${err.stack ?? ''}\n`);
    }
    return 1;
  }
}
