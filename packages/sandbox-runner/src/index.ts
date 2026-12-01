export {
  DEFAULT_DOCKER_CPUS,
  DEFAULT_DOCKER_IMAGE,
  DEFAULT_DOCKER_ISOLATION,
  DEFAULT_DOCKER_MEMORY,
  DEFAULT_DOCKER_PIDS_LIMIT,
  DEFAULT_DOCKER_TMPFS_MB,
  DockerSandboxBackend,
  buildDockerInstallArgs,
  buildDockerRunArgs,
  isDockerAvailable,
  type DockerCommandResult,
  type DockerCommandRunner,
  type DockerInstallArgSpec,
  type DockerRunArgSpec,
  type DockerSandboxOptions,
} from './docker-backend.js';
export {
  buildSanitizedEnv,
  generateNetworkGuardSetupSource,
  type NetworkGuardOptions,
} from './env-guard.js';
export {
  LocalWorktreeBackend,
  buildPermissionExecArgv,
  shouldUseFastNodeModulesLink,
  withRealpathVariants,
  type FastLinkDecisionInput,
} from './local-worktree-backend.js';
export {
  generateVitestOverlayConfigSource,
  type GenerateOverlayConfigInput,
} from './overlay-config.js';
export {
  generateStructuredReporterSource,
  isStructuredVitestReport,
  type StructuredTestError,
  type StructuredTestResult,
  type StructuredVitestReport,
} from './structured-reporter.js';
export { verifyCandidate, type VerifyCandidateOptions } from './verifier.js';
export {
  classifyStructuredError,
  classifyVitestExecution,
  createPathRedactor,
  isVitestJsonReport,
  findTopUserFrame,
  parseStackFrames,
  type ClassifyVitestExecutionInput,
  type PathRedaction,
  type VitestJsonAssertionResult,
  type VitestJsonReport,
  type VitestJsonTestResult,
} from './vitest-classifier.js';
