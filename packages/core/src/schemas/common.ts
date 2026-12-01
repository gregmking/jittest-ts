import { z } from 'zod';

/** Schema version stamped on every persisted jittest-ts artifact (bundles, receipts, verdicts). */
export const SCHEMA_VERSION = '1.0' as const;
export const SchemaVersionSchema = z.literal(SCHEMA_VERSION);

/** The two revisions under comparison. */
export const RevisionSchema = z.enum(['base', 'head']);
export type Revision = z.infer<typeof RevisionSchema>;
