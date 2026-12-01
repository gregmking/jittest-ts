export {
  buildBaseCompileRepairPrompt,
  buildGenerationPrompt,
  computeEphemeralImportHints,
  type BuildBaseCompileRepairPromptInput,
  type BuildGenerationPromptInput,
  type BuiltPrompt,
  type EphemeralImportHint,
} from './prompts.js';
export {
  deduplicateCandidates,
  normalizeCodeForDedup,
  parseGeneratedCandidatesResponse,
  parseRepairedCodeResponse,
  type ParsedCandidateDraft,
} from './parser.js';
export {
  DodgyDiffGenerator,
  IntentAwareGenerator,
  generateCandidates,
  verifyCandidateWithBaseRepair,
  type CandidateGenerator,
  type GenerateCandidatesInput,
  type GenerateCandidatesResult,
  type GenerateStrategyInput,
  type GenerateStrategyResult,
  type GenerationStrategyMode,
  type VerifyWithBaseRepairInput,
  type VerifyWithBaseRepairResult,
} from './generator.js';
