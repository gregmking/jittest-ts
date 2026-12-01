export {
  analyzeCandidateAst,
  type AssertionRecord,
  type AstAnalysisResult,
  type ImportRecord,
} from './ast-analyzer.js';
export {
  analyzeDiffCoupling,
  extractHeadErrorFrames,
  framePathMatchesChangedFile,
  importScopeDir,
  isLineInChangedHunkOrSymbol,
  isOwningPackageOrBarrelImport,
  resolveRelativeBarrelDir,
  specifierMatchesChangedFile,
  type DiffCouplingResult,
} from './coupling.js';
export {
  evaluateRubFake,
  validateRubFakeConfig,
  type EvaluateRubFakeInput,
  type RubFakeConfig,
} from './evaluator.js';
export {
  RUBFAKE_RULES,
  RUBFAKE_RULE_IDS,
  type RuleContext,
  type RuleDefinition,
  type RuleHit,
} from './rules.js';
