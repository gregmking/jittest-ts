export const STRONG_MATCHERS: ReadonlySet<string> = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'toMatchObject',
  'toContain',
  'toContainEqual',
  'toHaveLength',
  'toHaveProperty',
  'toMatch',
  'toBeInstanceOf',
  'toBeCloseTo',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeNaN',
  'toSatisfy',
  'toThrow',
  'toThrowError',
  'strictEqual',
  'deepStrictEqual',
  'equal',
  'deepEqual',
  'notEqual',
  'notStrictEqual',
  'throws',
  'rejects',
  'match',
]);

export const WEAK_MATCHERS: ReadonlySet<string> = new Set([
  'toBeDefined',
  'toBeUndefined',
  'toBeNull',
  'toBeTruthy',
  'toBeFalsy',
  'assert',
]);

export const SNAPSHOT_MATCHERS: ReadonlySet<string> = new Set([
  'toMatchSnapshot',
  'toMatchInlineSnapshot',
  'toMatchFileSnapshot',
]);

export const CALL_COUNT_OR_ORDER_MATCHERS: ReadonlySet<string> = new Set([
  'toHaveBeenCalledTimes',
  'toHaveBeenNthCalledWith',
  'toHaveBeenLastCalledWith',
  'toHaveNthReturnedWith',
  'toHaveLastReturnedWith',
]);

export const THRESHOLD_MATCHERS: ReadonlySet<string> = new Set([
  'toBeLessThan',
  'toBeLessThanOrEqual',
  'toBeGreaterThan',
  'toBeGreaterThanOrEqual',
  'toBeCloseTo',
]);

export const EQUALITY_MATCHERS: ReadonlySet<string> = new Set([
  'toBe',
  'toEqual',
  'toStrictEqual',
  'strictEqual',
  'deepStrictEqual',
  'equal',
  'deepEqual',
]);

/** Jest/Vitest chain modifiers between `expect(x)` and the matcher. */
export const JEST_MODIFIERS: ReadonlySet<string> = new Set(['not', 'resolves', 'rejects']);

/** Chai language chains that carry no assertion semantics. */
export const CHAI_LANGUAGE_CHAINS: ReadonlySet<string> = new Set([
  'to',
  'be',
  'been',
  'is',
  'that',
  'which',
  'and',
  'has',
  'have',
  'with',
  'at',
  'of',
  'same',
  'but',
  'does',
  'still',
  'also',
  'deep',
  'nested',
  'own',
  'ordered',
  'any',
  'all',
  'not',
]);

/** Chai call-form assertions mapped onto the equivalent Vitest matcher. */
export const CHAI_CALL_MATCHERS: Readonly<Record<string, string>> = {
  equal: 'toBe',
  equals: 'toBe',
  eq: 'toBe',
  eql: 'toEqual',
  eqls: 'toEqual',
  include: 'toContain',
  includes: 'toContain',
  contain: 'toContain',
  contains: 'toContain',
  members: 'toEqual',
  match: 'toMatch',
  matches: 'toMatch',
  throw: 'toThrow',
  throws: 'toThrow',
  Throw: 'toThrow',
  lengthOf: 'toHaveLength',
  length: 'toHaveLength',
  property: 'toHaveProperty',
  keys: 'toHaveProperty',
  instanceOf: 'toBeInstanceOf',
  instanceof: 'toBeInstanceOf',
  above: 'toBeGreaterThan',
  gt: 'toBeGreaterThan',
  greaterThan: 'toBeGreaterThan',
  below: 'toBeLessThan',
  lt: 'toBeLessThan',
  lessThan: 'toBeLessThan',
  least: 'toBeGreaterThanOrEqual',
  gte: 'toBeGreaterThanOrEqual',
  most: 'toBeLessThanOrEqual',
  lte: 'toBeLessThanOrEqual',
  closeTo: 'toBeCloseTo',
  approximately: 'toBeCloseTo',
  satisfy: 'toSatisfy',
  satisfies: 'toSatisfy',
  a: 'toBeTypeOf',
  an: 'toBeTypeOf',
};

/** Chai property-form assertions (`expect(x).to.be.null;`) mapped onto Vitest matchers. */
export const CHAI_PROPERTY_MATCHERS: Readonly<Record<string, string>> = {
  ok: 'toBeTruthy',
  true: 'toBe',
  false: 'toBe',
  null: 'toBeNull',
  undefined: 'toBeUndefined',
  exist: 'toBeDefined',
  empty: 'toHaveLength',
  NaN: 'toBeNaN',
  finite: 'toSatisfy',
};

export const FS_MODULE_SPECIFIERS: ReadonlySet<string> = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
]);

export const ASSERT_MODULE_SPECIFIERS: ReadonlySet<string> = new Set([
  'node:assert',
  'node:assert/strict',
  'assert',
  'assert/strict',
]);

export const TEST_FRAMEWORK_SPECIFIERS: ReadonlySet<string> = new Set([
  'vitest',
  'node:test',
  ...ASSERT_MODULE_SPECIFIERS,
]);
