/**
 * NODE: Gatekeeper Score and Format   (Code, run once for all items)
 * ---------------------------------------------------------------------------
 * Policy lives here, in deterministic code, NOT in the prompt. The model
 * proposes; this node disposes. Thresholds are environment variables so the
 * review posture can be tuned without touching the workflow graph.
 *
 * Pipeline:
 *   suppress by confidence/severity -> dedupe -> cap per file -> rank -> cap
 *   globally -> split into inline comments vs file-level notes -> render
 *   Markdown -> build the GitHub review payload -> emit metrics.
 *
 * Also builds `fallbackBody`: a summary-only payload used if GitHub rejects the
 * inline positions (HTTP 422), so a review is posted either way.
 */

const env = (k, d = '') => (($env && $env[k] != null ? String($env[k]) : '') || d);
const num = (k, d) => { const n = Number(env(k, String(d))); return Number.isFinite(n) ? n : d; };
const flag = (k, d) => ['true', '1', 'yes'].includes(env(k, d ? 'true' : 'false').toLowerCase());

const MIN_CONFIDENCE = num('REVIEW_MIN_CONFIDENCE', 0.65);
const NIT_MIN_CONFIDENCE = num('REVIEW_NIT_MIN_CONFIDENCE', 0.9);
const ALLOW_NITS = flag('REVIEW_ALLOW_NITS', false);
const MAX_INLINE = num('REVIEW_MAX_INLINE_COMMENTS', 20);
const MAX_PER_FILE = num('REVIEW_MAX_FINDINGS_PER_FILE', 6);
const BLOCKING = flag('REVIEW_BLOCKING', false);
const POST_WHEN_CLEAN = flag('REVIEW_POST_WHEN_CLEAN', true);

const ctx = $('Verify Signature and Route').first().json;
const filterItems = $('Filter Reviewable Files').all().map((i) => i.json);
const stats = (filterItems[0] && filterItems[0].stats) || { filesChanged: 0, filesReviewed: 0, filesSkipped: 0, skipped: [] };
const startedAt = ctx.receivedAt || Date.now();

const results = $input.all().map((i) => i.json).filter((r) => r && (r.ok !== undefined || r.reviewable === false));
const fileResults = results.filter((r) => r.ok === true);
const failedFiles = results.filter((r) => r.ok === false);
const nothingToReview = results.length === 0 || results.every((r) => r.reviewable === false);

const SEV_RANK = { critical: 5, high: 4, medium: 3, low: 2, nit: 1 };
const SEV_ICON = { critical: ':rotating_light:', high: ':red_circle:', medium: ':large_orange_diamond:', low: ':small_blue_diamond:', nit: ':speech_balloon:' };
const CAT_ICON = { security: ':lock:', bug: ':bug:', performance: ':zap:', quality: ':broom:', style: ':art:' };

// --- 1. suppression ---------------------------------------------------------
const normaliseTitle = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

let rawCount = 0;
const suppressed = [];
const kept = [];

for (const file of fileResults) {
  const seen = new Set();
  const perFile = [];

  for (const f of file.findings) {
    rawCount += 1;
    const isNit = f.severity === 'nit' || f.category === 'style';
    const threshold = isNit ? NIT_MIN_CONFIDENCE : MIN_CONFIDENCE;

    if (isNit && !ALLOW_NITS) { suppressed.push({ file: file.file, title: f.title, why: 'nits_disabled' }); continue; }
    if (f.confidence < threshold) { suppressed.push({ file: file.file, title: f.title, why: `confidence_${f.confidence}_below_${threshold}` }); continue; }

    // Same root cause reported twice (common when a model restates a finding
    // at the call site and the definition).
    const key = `${normaliseTitle(f.title)}|${f.category}`;
    if (seen.has(key)) { suppressed.push({ file: file.file, title: f.title, why: 'duplicate' }); continue; }
    seen.add(key);

    perFile.push({ ...f, path: file.file, language: file.language });
  }

  perFile.sort((a, b) => (SEV_RANK[b.severity] - SEV_RANK[a.severity]) || (b.confidence - a.confidence));
  const overflow = perFile.slice(MAX_PER_FILE);
  for (const f of overflow) suppressed.push({ file: file.file, title: f.title, why: 'per_file_cap' });
  kept.push(...perFile.slice(0, MAX_PER_FILE));
}

// --- 2. global ranking and cap ---------------------------------------------
kept.sort((a, b) => (SEV_RANK[b.severity] - SEV_RANK[a.severity])
  || (b.confidence - a.confidence)
  || a.path.localeCompare(b.path)
  || (a.line - b.line));

const inlineCandidates = kept.filter((f) => f.inlineable);
const fileLevelNotes = kept.filter((f) => !f.inlineable);
const inline = inlineCandidates.slice(0, MAX_INLINE);
for (const f of inlineCandidates.slice(MAX_INLINE)) {
  fileLevelNotes.push(f);
  suppressed.push({ file: f.path, title: f.title, why: 'inline_cap_moved_to_summary' });
}

// --- 3. rendering -----------------------------------------------------------
const fence = (code, lang) => ['```' + (lang || ''), code, '```'].join('\n');
const cweLink = (cwe) => (cwe ? ` ([${cwe}](https://cwe.mitre.org/data/definitions/${cwe.replace(/\D/g, '')}.html))` : '');
const langTag = (language) => {
  const map = { Python: 'python', JavaScript: 'javascript', 'JavaScript (React)': 'jsx', TypeScript: 'typescript', 'TypeScript (React)': 'tsx', Go: 'go', Ruby: 'ruby', Java: 'java', 'C#': 'csharp', 'C++': 'cpp', Rust: 'rust', PHP: 'php', SQL: 'sql', Shell: 'bash' };
  return map[language] || '';
};

/** Body of a single inline review comment. */
function renderInline(f) {
  const out = [
    `${SEV_ICON[f.severity]} **${f.severity.toUpperCase()} · ${f.category}** — ${f.title}${cweLink(f.cwe)}`,
    '',
    f.explanation,
  ];
  if (f.suggestion) {
    out.push('', '<details><summary>Suggested change</summary>', '', fence(f.suggestion, langTag(f.language)), '</details>');
  }
  out.push('', `<sub>confidence ${Math.round(f.confidence * 100)}% · automated review, verify before applying</sub>`);
  return out.join('\n');
}

/** A finding that could not be anchored to a diff line. */
function renderNote(f) {
  const where = f.lineHallucinated
    ? `${f.path} (model suggested line ${f.line}, which is not in this diff)`
    : f.path;
  const out = [
    `<details><summary>${SEV_ICON[f.severity]} <b>${f.severity.toUpperCase()}</b> · <code>${where}</code> — ${f.title}</summary>`,
    '',
    f.explanation,
  ];
  if (f.suggestion) out.push('', fence(f.suggestion, langTag(f.language)));
  out.push('', `<sub>confidence ${Math.round(f.confidence * 100)}%${cweLink(f.cwe)}</sub>`, '</details>');
  return out.join('\n');
}

// --- 4. summary body --------------------------------------------------------
const counts = { critical: 0, high: 0, medium: 0, low: 0, nit: 0 };
const catCounts = { security: 0, bug: 0, quality: 0, performance: 0, style: 0 };
for (const f of kept) { counts[f.severity] += 1; catCounts[f.category] += 1; }

const totalTokens = fileResults.reduce((a, r) => a + (r.usage.totalTokens || 0), 0);
const promptTokens = fileResults.reduce((a, r) => a + (r.usage.promptTokens || 0), 0);
const completionTokens = fileResults.reduce((a, r) => a + (r.usage.completionTokens || 0), 0);
const llmLatency = fileResults.reduce((a, r) => a + (r.latencyMs || 0), 0);
const provider = (fileResults[0] || failedFiles[0] || {}).provider || 'gemini';
const model = (fileResults[0] || failedFiles[0] || {}).model || '';

const blockers = kept.filter((f) => ['critical', 'high'].includes(f.severity)
  && ['security', 'bug'].includes(f.category)
  && f.confidence >= 0.8);

const verdict = nothingToReview
  ? ':white_circle: No reviewable source changes'
  : (counts.critical ? ':rotating_light: Critical issues found'
    : (counts.high ? ':red_circle: High-severity issues found'
      : (kept.length ? ':large_orange_diamond: Minor issues found'
        : ':white_check_mark: No blocking issues found')));

const lines = [];
lines.push('## :robot: Automated Code Review');
lines.push('');
lines.push(`**${verdict}**`);
lines.push('');
lines.push('| | |');
lines.push('|---|---|');
lines.push(`| Files reviewed | ${stats.filesReviewed} of ${stats.filesChanged} changed |`);
lines.push(`| Findings surfaced | ${kept.length} (${rawCount} proposed, ${suppressed.length} filtered) |`);
lines.push(`| Severity | ${counts.critical} critical · ${counts.high} high · ${counts.medium} medium · ${counts.low} low${ALLOW_NITS ? ` · ${counts.nit} nit` : ''} |`);
lines.push(`| Category | ${catCounts.security} security · ${catCounts.bug} bug · ${catCounts.performance} perf · ${catCounts.quality} quality |`);
lines.push(`| Model | \`${provider}/${model}\` · ${totalTokens.toLocaleString()} tokens |`);
lines.push('');

if (nothingToReview) {
  lines.push('This pull request contains no files that warrant an automated review.');
  lines.push('Lockfiles, build artifacts, binaries, generated code and pure deletions are filtered out before any model call is made.');
} else if (blockers.length) {
  lines.push(`> [!CAUTION]`);
  lines.push(`> ${blockers.length} high-confidence security or correctness issue(s) should be resolved before merge.`);
  lines.push('');
}

if (inline.length) {
  lines.push(`:pushpin: **${inline.length} inline comment(s)** have been attached to the relevant lines.`);
  lines.push('');
}

if (fileLevelNotes.length) {
  lines.push('### Additional observations');
  lines.push('');
  lines.push(...fileLevelNotes.map(renderNote));
  lines.push('');
}

if (fileResults.length) {
  lines.push('<details><summary>Per-file summary</summary>');
  lines.push('');
  lines.push('| File | Risk | Findings | Summary |');
  lines.push('|---|---|---|---|');
  for (const r of fileResults) {
    const n = kept.filter((f) => f.path === r.file).length;
    const summary = (r.summary || '-').replace(/\|/g, '\|').slice(0, 180);
    lines.push(`| \`${r.file}\`${r.truncated ? ' :scissors:' : ''} | ${r.riskLevel} | ${n} | ${summary} |`);
  }
  lines.push('');
  lines.push('</details>');
  lines.push('');
}

if (stats.skipped && stats.skipped.length) {
  lines.push(`<details><summary>${stats.skipped.length} file(s) skipped by the deterministic filter</summary>`);
  lines.push('');
  lines.push('| File | Reason |');
  lines.push('|---|---|');
  for (const s of stats.skipped.slice(0, 40)) lines.push(`| \`${s.path}\` | ${s.reason} |`);
  if (stats.skipped.length > 40) lines.push(`| … | ${stats.skipped.length - 40} more |`);
  lines.push('');
  lines.push('</details>');
  lines.push('');
}

if (failedFiles.length) {
  lines.push(`> [!WARNING]`);
  lines.push(`> ${failedFiles.length} file(s) could not be analysed (${[...new Set(failedFiles.map((f) => f.stage))].join(', ')}). The review below is partial.`);
  lines.push('');
}

lines.push('---');
lines.push(`<sub>:gear: Generated by a self-hosted n8n workflow · ${provider}/${model} · ${(llmLatency / 1000).toFixed(1)}s of model time · execution \`${ctx.executionId || 'n/a'}\`<br>`);
lines.push('Thresholds: confidence ≥ ' + MIN_CONFIDENCE + (ALLOW_NITS ? '' : ', nits suppressed') + `, max ${MAX_INLINE} inline comments. This is advisory tooling — a human still owns the merge.</sub>`);

const body = lines.join('\n');

// --- 5. GitHub payloads -----------------------------------------------------
// GitHub hard-caps a review body at 65536 characters.
const clip = (s) => (s.length > 65000 ? `${s.slice(0, 64800)}\n\n<sub>…review truncated…</sub>` : s);

const event = (BLOCKING && blockers.length) ? 'REQUEST_CHANGES' : 'COMMENT';

const comments = inline.map((f) => ({
  path: f.path,
  line: f.line,
  side: 'RIGHT',
  body: renderInline(f),
}));

const reviewPayload = {
  commit_id: ctx.headSha,
  event,
  body: clip(body),
  comments,
};

// Used by the 422 fallback branch: identical review, no inline positions.
const fallbackBody = clip([
  body,
  '',
  '---',
  '<sub>:information_source: Inline comments could not be attached (the diff positions were rejected by the GitHub API), so every finding is listed above.</sub>',
  '',
  ...(inline.length ? ['### Inline findings', '', ...inline.map(renderNote)] : []),
].join('\n'));

const shouldPost = kept.length > 0 || failedFiles.length > 0 || POST_WHEN_CLEAN;

// --- 6. metrics -------------------------------------------------------------
const status = failedFiles.length === 0
  ? 'ok'
  : (fileResults.length === 0 ? 'failed' : 'degraded');

return [{
  json: {
    // routing
    shouldPost,
    repoFullName: ctx.repoFullName,
    owner: ctx.owner,
    repo: ctx.repo,
    prNumber: ctx.prNumber,

    // github payloads
    reviewPayload,
    fallbackPayload: { event: 'COMMENT', body: fallbackBody },
    fallbackBody,

    // metrics row
    metrics: {
      repoFullName: ctx.repoFullName,
      prNumber: ctx.prNumber,
      prAction: ctx.action,
      prAuthor: ctx.prAuthor,
      headSha: ctx.headSha,
      deliveryId: ctx.delivery,
      filesChanged: stats.filesChanged,
      filesReviewed: stats.filesReviewed,
      filesSkipped: stats.filesSkipped,
      findingsRaw: rawCount,
      findingsPosted: kept.length,
      findingsSuppressed: suppressed.length,
      sevCritical: counts.critical,
      sevHigh: counts.high,
      sevMedium: counts.medium,
      sevLow: counts.low,
      sevNit: counts.nit,
      catSecurity: catCounts.security,
      catBug: catCounts.bug,
      catQuality: catCounts.quality,
      catPerformance: catCounts.performance,
      reviewEvent: shouldPost ? event : 'SKIPPED',
      llmProvider: provider,
      llmModel: model,
      llmCalls: fileResults.length + failedFiles.length,
      llmErrors: failedFiles.length,
      promptTokens,
      completionTokens,
      totalTokens,
      llmLatencyMs: llmLatency,
      totalLatencyMs: Math.max(0, Date.now() - startedAt),
      status,
      executionId: ctx.executionId,
      details: {
        suppressed: suppressed.slice(0, 50),
        skipped: (stats.skipped || []).slice(0, 50),
        failures: failedFiles.map((f) => ({ file: f.file, stage: f.stage, error: f.error })),
        thresholds: { MIN_CONFIDENCE, NIT_MIN_CONFIDENCE, ALLOW_NITS, MAX_INLINE, MAX_PER_FILE, BLOCKING },
        hallucinatedLines: kept.filter((f) => f.lineHallucinated).length,
      },
    },
  },
}];
