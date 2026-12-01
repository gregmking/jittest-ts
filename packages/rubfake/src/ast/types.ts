export interface ImportRecord {
  specifier: string;
  line: number;
  namedImports: { imported: string; local: string }[];
  defaultLocal?: string;
  namespaceLocal?: string;
}

export interface ModuleMockRecord {
  specifier: string;
  line: number;
}

export interface SignalSite {
  line: number;
  evidence: string;
}

export interface FsReadSignal {
  line: number;
  evidence: string;
  pathLiterals: string[];
  usesSourceDirAnchor: boolean;
}

export interface TsDirectiveComment {
  directive: string;
  line: number;
  isNocheck: boolean;
}

export interface AssertionRecord {
  line: number;
  /** Normalized (Jest/Vitest-style) matcher name, e.g. chai `.to.deep.equal` -> `toEqual`. */
  matcherName: string;
  negated: boolean;
  isStrong: boolean;
  isWeak: boolean;
  isTautological: boolean;
  isSnapshot: boolean;
  isCallCountOrOrder: boolean;
  isThreshold: boolean;
  isBrittleErrorMessage: boolean;
  inspectsStackOrToString: boolean;
  evidence: string;
}

export interface SutImportBinding {
  imported: string;
  specifier: string;
}

export interface AstAnalysisResult {
  activeTestCount: number;
  skippedOrOnlyCount: number;
  hasExpectAssertionsZero: boolean;
  expectAssertionsZeroLine?: number;
  imports: ImportRecord[];
  /** Local identifier names bound from non-test, non-vitest, non-node:* modules. */
  sutImportedLocals: Map<string, SutImportBinding>;
  /** All identifier and property-access names referenced in executable code. */
  referencedNames: Set<string>;
  /** All CallExpression 1-based line numbers (for matching @ts-ignore directives). */
  callLines: Set<number>;
  assertions: AssertionRecord[];
  moduleMocks: ModuleMockRecord[];
  mockCallCount: number;
  spyOnCount: number;
  hasFakeTimers: boolean;
  hasClockOrRandomStub: boolean;
  hasEnvStub: boolean;
  typeEscapeHatches: SignalSite[];
  nullishUnsafeCasts: SignalSite[];
  tsDirectiveComments: TsDirectiveComment[];
  privateMemberAccesses: SignalSite[];
  timerCalls: SignalSite[];
  wallClockOrRandomCalls: SignalSite[];
  envReads: SignalSite[];
  callCountOrOrderSignals: SignalSite[];
  sourceTextInspectionSignals: SignalSite[];
  fsReadSignals: FsReadSignal[];
}
