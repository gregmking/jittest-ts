import type { ChangeMetadata, DiffContextBundle } from '../schemas/diff-context.js';
import { LIMITS, truncate } from './text.js';

/** Renders changed source-file hunks as fenced `diff` blocks for LLM prompts. */
export function formatSourceHunks(diffContext: DiffContextBundle): string {
  const sections: string[] = [];
  for (const file of diffContext.changedFiles) {
    if (file.category !== 'source') continue;
    const hunkLines: string[] = [];
    for (const h of file.hunks) {
      hunkLines.push(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`);
      for (const rem of h.removedLines) hunkLines.push(`- ${rem}`);
      for (const add of h.addedLines) hunkLines.push(`+ ${add}`);
    }
    sections.push(
      `### File: ${file.path} (${file.status})\n\`\`\`diff\n${hunkLines.join('\n')}\n\`\`\``,
    );
  }
  return sections.join('\n\n') || '(no source hunks)';
}

/** Renders PR title/description/commit messages; `null` when nothing is available. */
export function formatChangeMetadata(meta: ChangeMetadata | undefined): string | null {
  if (!meta) return null;
  const lines: string[] = [];
  if (meta.prTitle) lines.push(`PR Title: ${meta.prTitle}`);
  if (meta.prBody) lines.push(`PR Description:\n${truncate(meta.prBody, LIMITS.promptPrBody)}`);
  if (meta.commitMessages.length > 0) {
    lines.push(`Commit Messages:\n${meta.commitMessages.map((m) => `- ${m}`).join('\n')}`);
  }
  return lines.length > 0 ? lines.join('\n\n') : null;
}
