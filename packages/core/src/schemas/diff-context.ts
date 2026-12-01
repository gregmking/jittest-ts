import { z } from 'zod';
import { LIMITS } from '../util/text.js';
import { SchemaVersionSchema } from './common.js';

export const LineRangeSchema = z
  .object({
    start: z.number().int().min(1),
    end: z.number().int().min(1),
  })
  .refine((r) => r.end >= r.start, {
    message: 'LineRange.end must be >= LineRange.start',
  });

export type LineRange = z.infer<typeof LineRangeSchema>;

export const DiffHunkSchema = z.object({
  oldStart: z.number().int().min(0),
  oldCount: z.number().int().min(0),
  newStart: z.number().int().min(0),
  newCount: z.number().int().min(0),
  addedLines: z.array(z.string()),
  removedLines: z.array(z.string()),
});

export type DiffHunk = z.infer<typeof DiffHunkSchema>;

export const FileCategorySchema = z.enum(['source', 'test', 'config', 'other']);
export type FileCategory = z.infer<typeof FileCategorySchema>;

export const FileChangeStatusSchema = z.enum(['added', 'modified', 'deleted', 'renamed']);
export type FileChangeStatus = z.infer<typeof FileChangeStatusSchema>;

export const ChangedFileSchema = z
  .object({
    path: z.string().min(1),
    previousPath: z.string().min(1).optional(),
    status: FileChangeStatusSchema,
    category: FileCategorySchema,
    hunks: z.array(DiffHunkSchema),
  })
  .superRefine((file, ctx) => {
    if (file.status === 'renamed' && !file.previousPath) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['previousPath'],
        message: 'previousPath is required when status is "renamed"',
      });
    }
    if (file.status !== 'renamed' && file.previousPath !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['previousPath'],
        message: 'previousPath may only be set when status is "renamed"',
      });
    }
  });

export type ChangedFile = z.infer<typeof ChangedFileSchema>;

export const SymbolKindSchema = z.enum([
  'function',
  'method',
  'class',
  'arrow_function',
  'variable',
  'getter',
  'setter',
]);
export type SymbolKind = z.infer<typeof SymbolKindSchema>;

export const SymbolStatusSchema = z.enum(['modified', 'added', 'removed']);
export type SymbolStatus = z.infer<typeof SymbolStatusSchema>;

export const ChangedSymbolSchema = z
  .object({
    name: z.string().min(1),
    qualifiedName: z.string().min(1),
    kind: SymbolKindSchema,
    filePath: z.string().min(1),
    exported: z.boolean(),
    status: SymbolStatusSchema,
    baseSignature: z.string().optional(),
    headSignature: z.string().optional(),
    signatureChanged: z.boolean(),
    baseRange: LineRangeSchema.optional(),
    headRange: LineRangeSchema.optional(),
    /** Bounded source excerpt of the symbol's BASE declaration for catching-test grounding. */
    baseSourceExcerpt: z.string().max(LIMITS.baseSourceExcerptMax).optional(),
    /** True only when the symbol exists on both base and head so a direct base=PASS test can target it. */
    eligibleForCatchingTest: z.boolean(),
  })
  .superRefine((sym, ctx) => {
    if (sym.status === 'added') {
      if (sym.eligibleForCatchingTest) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eligibleForCatchingTest'],
          message:
            'An added symbol does not exist on base and cannot be directly eligibleForCatchingTest',
        });
      }
      if (sym.baseRange !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['baseRange'],
          message: 'An added symbol cannot have a baseRange',
        });
      }
    }
    if (sym.status === 'removed') {
      if (sym.eligibleForCatchingTest) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['eligibleForCatchingTest'],
          message:
            'A removed symbol does not exist on head and cannot be directly eligibleForCatchingTest',
        });
      }
      if (sym.headRange !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['headRange'],
          message: 'A removed symbol cannot have a headRange',
        });
      }
    }
  });

export type ChangedSymbol = z.infer<typeof ChangedSymbolSchema>;

export const TypeDefinitionSnippetSchema = z.object({
  name: z.string().min(1),
  filePath: z.string().min(1),
  declarationText: z.string().min(1),
});

export type TypeDefinitionSnippet = z.infer<typeof TypeDefinitionSnippetSchema>;

export const RelatedTestFileSchema = z.object({
  filePath: z.string().min(1),
  importsTargetModule: z.boolean(),
  excerpt: z.string(),
});

export type RelatedTestFile = z.infer<typeof RelatedTestFileSchema>;

export const PackageManagerSchema = z.enum(['pnpm', 'npm', 'yarn', 'unknown']);
export type PackageManager = z.infer<typeof PackageManagerSchema>;

export const OwningPackageSchema = z.object({
  name: z.string().optional(),
  rootDir: z.string().min(1),
  relativeRootDir: z.string(),
  packageManager: PackageManagerSchema,
  tsconfigPath: z.string().optional(),
  vitestConfigPath: z.string().optional(),
});

export type OwningPackage = z.infer<typeof OwningPackageSchema>;

export const ChangeMetadataSchema = z.object({
  commitMessages: z.array(z.string()),
  prTitle: z.string().optional(),
  prBody: z.string().optional(),
});

export type ChangeMetadata = z.infer<typeof ChangeMetadataSchema>;

export const DiffContextBundleSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  repoRoot: z.string().min(1),
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
  extractedAt: z.string().datetime(),
  changeMetadata: ChangeMetadataSchema.optional(),
  owningPackages: z.array(OwningPackageSchema),
  changedFiles: z.array(ChangedFileSchema),
  changedSymbols: z.array(ChangedSymbolSchema),
  referencedTypes: z.array(TypeDefinitionSnippetSchema),
  relatedTestFiles: z.array(RelatedTestFileSchema),
  lockfileChanged: z.boolean(),
});

export type DiffContextBundle = z.infer<typeof DiffContextBundleSchema>;
