export {
  escapeHtml,
  escapeJsonForScript,
  renderBenchmarkViewerHtml,
  renderReportHtml,
  withContentSecurityPolicy,
  type BenchmarkViewerCaseEntry,
  type BenchmarkViewerIndex,
  type RenderHtmlOptions,
} from './html.js';
export {
  STICKY_COMMENT_MARKER,
  mdCode,
  mdInline,
  renderReportMarkdown,
  type RenderMarkdownOptions,
} from './markdown.js';
export {
  renderContextSummary,
  renderReceiptSummary,
  renderReportText,
  renderRubFakeSummary,
} from './text.js';
export { collectReportNotices, type ReportNotice } from './notices.js';
