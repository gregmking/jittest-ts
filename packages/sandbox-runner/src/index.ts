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
