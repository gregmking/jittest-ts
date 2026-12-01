export { buildSanitizedEnv, generateNetworkGuardSetupSource } from './env-guard.js';
export {
  LocalWorktreeBackend,
  shouldUseFastNodeModulesLink,
  type FastLinkDecisionInput,
} from './local-worktree-backend.js';
export { generateVitestOverlayConfigSource } from './overlay-config.js';
export { verifyCandidate, type VerifyCandidateOptions } from './verifier.js';
export {
  classifyVitestExecution,
  findTopUserFrame,
  parseStackFrames,
  type ClassifyVitestExecutionInput,
  type VitestJsonAssertionResult,
  type VitestJsonReport,
  type VitestJsonTestResult,
} from './vitest-classifier.js';
