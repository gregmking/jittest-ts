import type { DiffContextBundle, GenerationStrategy } from '@jittest-ts/core';

export interface EphemeralImportHint {
  sourcePath: string;
  importSpecifier: string;
}

function normalizePosix(p: string): string {
  return p.replaceAll('\\', '/').replace(/^\/+/, '');
}

function toEsmJsExtension(posixPath: string): string {
  if (/\.mts$/i.test(posixPath)) return posixPath.replace(/\.mts$/i, '.mjs');
  if (/\.cts$/i.test(posixPath)) return posixPath.replace(/\.cts$/i, '.cjs');
  return posixPath.replace(/\.[jt]sx?$/i, '.js');
}

/**
 * Computes exact relative import specifiers from `<owningPackageRoot>/__ephemeral_catch__/<id>.test.ts`
 * to each changed source file inside the target package.
 */
export function computeEphemeralImportHints(
  diffContext: DiffContextBundle,
  packageRelativeDir = '',
): EphemeralImportHint[] {
  const pkgPrefix = normalizePosix(packageRelativeDir).replace(/\/+$/, '');
  const hints: EphemeralImportHint[] = [];

  for (const file of diffContext.changedFiles) {
    if (file.category !== 'source' || file.status === 'deleted') continue;
    const normPath = normalizePosix(file.path);
    let withinPkg = normPath;
    if (pkgPrefix.length > 0) {
      if (normPath.startsWith(`${pkgPrefix}/`)) {
        withinPkg = normPath.slice(pkgPrefix.length + 1);
      } else {
        continue;
      }
    }
    hints.push({
      sourcePath: file.path,
      importSpecifier: `../${toEsmJsExtension(withinPkg)}`,
    });
  }

  return hints;
}

function formatDiffHunks(diffContext: DiffContextBundle): string {
  const sections: string[] = [];
  for (const file of diffContext.changedFiles) {
    if (file.category !== 'source') continue;
    const header = `### File: ${file.path} (${file.status})`;
    const hunkLines: string[] = [];
    for (const h of file.hunks) {
      hunkLines.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
      for (const rem of h.removedLines) {
        hunkLines.push(`- ${rem}`);
      }
      for (const add of h.addedLines) {
        hunkLines.push(`+ ${add}`);
      }
    }
    sections.push(`${header}\n\`\`\`diff\n${hunkLines.join('\n')}\n\`\`\``);
  }
  return sections.join('\n\n') || '(no source hunks)';
}

function formatSymbols(diffContext: DiffContextBundle): string {
  const sorted = [...diffContext.changedSymbols].sort((a, b) => {
    const scoreA = (a.eligibleForCatchingTest ? 2 : 0) + (!a.signatureChanged ? 1 : 0);
    const scoreB = (b.eligibleForCatchingTest ? 2 : 0) + (!b.signatureChanged ? 1 : 0);
    return scoreB - scoreA || a.qualifiedName.localeCompare(b.qualifiedName);
  });

  if (sorted.length === 0) return '(none extracted)';

  return sorted
    .map((s) => {
      const flags = [
        `status=${s.status}`,
        `exported=${s.exported}`,
        `eligible=${s.eligibleForCatchingTest}`,
        `signatureChanged=${s.signatureChanged}`,
      ].join(', ');
      const sig =
        s.baseSignature || s.headSignature
          ? `\n  baseSig: ${s.baseSignature ?? 'n/a'}\n  headSig: ${s.headSignature ?? 'n/a'}`
          : '';
      const baseBody = s.baseSourceExcerpt
        ? `\n  baseImplementation:\n\`\`\`ts\n${s.baseSourceExcerpt.slice(0, 2500)}\n\`\`\``
        : '';
      return `- ${s.qualifiedName} (${s.kind} in ${s.filePath}; ${flags})${sig}${baseBody}`;
    })
    .join('\n');
}

function formatReferencedTypes(diffContext: DiffContextBundle): string {
  if (diffContext.referencedTypes.length === 0) return '(none)';
  return diffContext.referencedTypes
    .map((t) => `// ${t.filePath}: ${t.name}\n${t.declarationText}`)
    .join('\n\n');
}

function formatRelatedTests(diffContext: DiffContextBundle): string {
  if (diffContext.relatedTestFiles.length === 0) return '(none)';
  return diffContext.relatedTestFiles
    .slice(0, 2)
    .map((t) => `### ${t.filePath}\n\`\`\`ts\n${t.excerpt.slice(0, 1500)}\n\`\`\``)
    .join('\n\n');
}

export interface BuildGenerationPromptInput {
  strategy: GenerationStrategy;
  diffContext: DiffContextBundle;
  maxCandidates: number;
  packageRelativeDir?: string;
}

export interface BuiltPrompt {
  systemPrompt: string;
  userPrompt: string;
  importHints: EphemeralImportHint[];
}

const SHARED_RULES = `Hard rules for every generated Vitest catching test:
1. The test MUST PASS cleanly on the BASE revision and FAIL on the HEAD revision via a genuine behavioral assertion failure or uncaught SUT runtime crash.
2. Each test file will be executed at <packageRoot>/__ephemeral_catch__/<candidateId>.test.ts. Use the exact relative import paths provided below (or owning package barrel imports).
3. Target symbols marked eligible=true and exported=true (prefer signatureChanged=false). Do NOT target removed or newly added symbols that do not exist on BASE.
4. Write clean black-box Vitest tests using value/structural/error-class assertions (toBe, toEqual, toStrictEqual, toMatchObject, toContain, toThrow(ErrorClass)).
5. NEVER use snapshot matchers, source-text/stack inspection, vi.mock() on the changed SUT module, timing assertions (Date.now/performance.now), null as any / @ts-ignore casts, or .skip/.only modifiers.
6. Keep any internal reasoning concise and focused; emit the JSON promptly.
7. Return STRICT JSON ONLY matching:
{
  "candidates": [
    {
      "title": "short descriptive test title",
      "targetSymbol": "qualified symbol name",
      "hypothesis": "concise explanation of why BASE passes and HEAD may regress",
      "code": "complete self-contained Vitest TypeScript test file importing from 'vitest'"
    }
  ]
}`;

/**
 * Builds strategy-specific catching test generation prompts (ADR-007).
 * - `dodgy-diff` strictly withholds PR title, PR body, and commit messages.
 * - `intent-aware` includes PR metadata to separate intended changes from regressions.
 */
export function buildGenerationPrompt(input: BuildGenerationPromptInput): BuiltPrompt {
  const { strategy, diffContext, maxCandidates, packageRelativeDir } = input;
  const importHints = computeEphemeralImportHints(diffContext, packageRelativeDir);

  const importLines =
    importHints.length > 0
      ? importHints
          .map((h) => `- ${h.sourcePath} => import { ... } from '${h.importSpecifier}';`)
          .join('\n')
      : '(use package barrel import)';

  const systemPrompt =
    strategy === 'dodgy-diff'
      ? [
          'You are a Catching JiTTest generator running in DODGY-DIFF mode.',
          'Inspect ONLY the raw code diff below (without PR descriptions) for suspicious behavioral regressions: dropped boundary/null guards, flipped conditionals, off-by-one bugs, lost defaults, mutated inputs, or unhandled edge cases.',
          `Generate up to ${maxCandidates} high-precision Vitest catching test(s) that PASS on BASE and FAIL on HEAD.`,
          SHARED_RULES,
        ].join('\n\n')
      : [
          'You are a Catching JiTTest generator running in INTENT-AWARE mode.',
          'Compare the PR intent metadata (title, description, commit messages) against the actual code diff.',
          'Do NOT write tests that merely reject the stated intentional feature or refactor. Instead, target UNINTENDED regressions, broken invariants, or collateral edge-case bugs introduced alongside the intended change.',
          `Generate up to ${maxCandidates} high-precision Vitest catching test(s) that PASS on BASE and FAIL on HEAD.`,
          SHARED_RULES,
        ].join('\n\n');

  const sections: string[] = [];

  // CRITICAL ISOLATION: Only include changeMetadata for `intent-aware`, NEVER for `dodgy-diff`.
  if (strategy === 'intent-aware' && diffContext.changeMetadata) {
    const meta = diffContext.changeMetadata;
    const metaLines: string[] = [];
    if (meta.prTitle) metaLines.push(`PR Title: ${meta.prTitle}`);
    if (meta.prBody) metaLines.push(`PR Description:\n${meta.prBody.slice(0, 2000)}`);
    if (meta.commitMessages.length > 0) {
      metaLines.push(`Commit Messages:\n${meta.commitMessages.map((m) => `- ${m}`).join('\n')}`);
    }
    if (metaLines.length > 0) {
      sections.push(`## PR Intent Metadata\n${metaLines.join('\n\n')}`);
    }
  }

  sections.push(
    `## Precomputed Import Paths (from __ephemeral_catch__/<id>.test.ts)\n${importLines}`,
  );
  sections.push(`## Changed Symbols\n${formatSymbols(diffContext)}`);
  sections.push(`## Changed Source Diff Hunks\n${formatDiffHunks(diffContext)}`);
  sections.push(
    `## Referenced TypeScript Types\n\`\`\`ts\n${formatReferencedTypes(diffContext)}\n\`\`\``,
  );
  sections.push(`## Nearby Existing Test Idioms\n${formatRelatedTests(diffContext)}`);

  return {
    systemPrompt,
    userPrompt: sections.join('\n\n'),
    importHints,
  };
}

export interface BuildBaseCompileRepairPromptInput {
  candidateCode: string;
  baseErrorExcerpt: string;
  importHints: readonly EphemeralImportHint[];
}

/**
 * Builds a strict `base`-only 1-shot compile/setup repair prompt (ADR-007).
 * Type-level invariant: accepts ZERO `head` execution artifacts, errors, or stacks.
 */
export function buildBaseCompileRepairPrompt(input: BuildBaseCompileRepairPromptInput): {
  systemPrompt: string;
  userPrompt: string;
} {
  const importLines =
    input.importHints.length > 0
      ? input.importHints
          .map((h) => `- ${h.sourcePath} => import { ... } from '${h.importSpecifier}';`)
          .join('\n')
      : '(verify relative import path from __ephemeral_catch__/)';

  const systemPrompt = [
    'You are repairing a TypeScript/Vitest test that failed to compile, import, or collect on the BASE revision.',
    'Fix ONLY the mechanical compilation, import path, syntax, or setup error so the test compiles and runs cleanly on BASE.',
    'Preserve the original behavioral hypothesis and assertions. Do NOT weaken assertions into tautologies or add as any / @ts-ignore.',
    'Return STRICT JSON ONLY: { "code": "complete repaired TypeScript Vitest test file" }.',
  ].join('\n\n');

  const userPrompt = [
    `## Valid Import Paths (from __ephemeral_catch__/<id>.test.ts)\n${importLines}`,
    `## Original Candidate Code\n\`\`\`ts\n${input.candidateCode}\n\`\`\``,
    `## BASE Revision Collection/Compile Error\n\`\`\`text\n${input.baseErrorExcerpt.slice(0, 3000)}\n\`\`\``,
  ].join('\n\n');

  return { systemPrompt, userPrompt };
}
