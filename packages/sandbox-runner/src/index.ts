export {
  DEFAULT_DOCKER_CPUS,
  DEFAULT_DOCKER_IMAGE,
  DEFAULT_DOCKER_ISOLATION,
  DEFAULT_DOCKER_MEMORY,
  DEFAULT_DOCKER_PIDS_LIMIT,
  DEFAULT_DOCKER_TMPFS_MB,
  DOCKER_SANDBOX_ERROR_CODES,
  DockerSandboxBackend,
  FOREIGN_CONTAINER_SWEEP_AGE_MS,
  PACKAGE_MANAGER_CONFIG_PATHS,
  alignPackageManagerConfig,
  bindMountArg,
  buildDockerInstallArgs,
  buildDockerRunArgs,
  buildInstallCommand,
  dockerHostLabel,
  isDockerAvailable,
  isYarnBerry,
  selectStaleContainers,
  worktreeChownTarget,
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
  posixPathToFileUrl,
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
