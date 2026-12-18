/**
 * NODE: Build LLM Request   (Code, run once for all items)
 * ---------------------------------------------------------------------------
 * Builds the Google Gemini request for ONE file diff. The HTTP node downstream
 * is deliberately generic - it just sends {url, headers, body} - so the entire
 * provider contract lives here in reviewable code rather than in node settings.
 *
 * SYSTEM_PROMPT and REVIEW_SCHEMA below are injected at build time from
 * prompts/system-prompt.md and prompts/review.schema.json by
 * tools/build_workflows.py, so the documented contract and the deployed
 * contract cannot drift apart.
 */

const SYSTEM_PROMPT = __SYSTEM_PROMPT__;
const REVIEW_SCHEMA = __REVIEW_SCHEMA__;

const env = (k, d = '') => (($env && $env[k] != null ? String($env[k]) : '') || d);
const num = (k, d) => { const n = Number(env(k, String(d))); return Number.isFinite(n) ? n : d; };

const provider = 'gemini';
const temperature = num('LLM_TEMPERATURE', 0.1);
const maxTokens = num('LLM_MAX_OUTPUT_TOKENS', 4096);
const throttleMs = num('LLM_THROTTLE_MS', 0);

const f = $json;
const ctx = f.ctx || {};

// --- free-tier friendliness -------------------------------------------------
// Files are processed one per loop iteration, so a short sleep here is the
// simplest correct client-side rate limiter. It costs wall-clock, not money,
// and it keeps us under the free tier RPM ceiling without 429 churn.
if (throttleMs > 0 && f.index > 1 && typeof setTimeout === 'function') {
  await new Promise((resolve) => { setTimeout(resolve, throttleMs); });
}

const userPrompt = [
  `REPOSITORY: ${ctx.repoFullName || 'unknown'}${ctx.isPrivate ? ' (private)' : ''}`,
  `PULL REQUEST #${ctx.prNumber || 0}: ${ctx.prTitle || ''}`,
  `AUTHOR: ${ctx.prAuthor || 'unknown'}   BASE: ${ctx.baseRef || ''} <- HEAD: ${ctx.headRef || ''}`,
  ctx.prBody ? `PR DESCRIPTION:\n${ctx.prBody}` : 'PR DESCRIPTION: (none provided)',
  '',
  `FILE ${f.index} OF ${f.total}: ${f.path}`,
  `STATUS: ${f.status}   +${f.additions} / -${f.deletions} lines   LANGUAGE: ${f.language}`,
  `APPLICABLE STYLE GUIDE: ${f.styleGuide}`,
  f.previousPath ? `RENAMED FROM: ${f.previousPath}` : '',
  f.truncated ? 'NOTE: this diff was truncated to fit the token budget. Review only the hunks shown.' : '',
  '',
  'ANNOTATED DIFF (the number before "+" is the line number in the new file):',
  '--------------------------------------------------------------------------',
  f.annotatedPatch,
  '--------------------------------------------------------------------------',
  '',
  `Commentable line numbers for this file: ${(f.validLines || []).length ? f.validLines.join(', ') : '(none)'}`,
  'Return only the JSON object defined by the schema.',
].filter((s) => s !== '').join('\n');

/**
 * Gemini accepts an OpenAPI 3.0 schema subset, not full JSON Schema. Unknown
 * keywords are a 400, so we whitelist rather than blacklist.
 */
const GEMINI_KEYS = new Set([
  'type', 'format', 'description', 'nullable', 'enum', 'items',
  'properties', 'required', 'propertyOrdering', 'minItems', 'maxItems',
]);
function toGeminiSchema(node) {
  if (Array.isArray(node)) return node.map(toGeminiSchema);
  if (node === null || typeof node !== 'object') return node;
  const out = {};
  for (const [k, v] of Object.entries(node)) {
    if (!GEMINI_KEYS.has(k)) continue;
    out[k] = (k === 'properties')
      ? Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)]))
      : toGeminiSchema(v);
  }
  if (out.properties) out.propertyOrdering = Object.keys(out.properties);
  return out;
}

const model = env('GEMINI_MODEL', 'gemini-3.8-flash');
const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
const headers = {
  'x-goog-api-key': env('GEMINI_API_KEY'),
  'Content-Type': 'application/json',
};
const body = {
  systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
  contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
  generationConfig: {
    temperature,
    topP: 0.95,
    maxOutputTokens: maxTokens,
    responseMimeType: 'application/json',
    responseSchema: toGeminiSchema(REVIEW_SCHEMA),
  },
  // Code review legitimately discusses exploits. Without this, Gemini
  // intermittently blocks diffs containing SQL injection or shell exec.
  safetySettings: [
    'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH',
    'HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT',
  ].map((category) => ({ category, threshold: 'BLOCK_ONLY_HIGH' })),
};

return [{
  json: {
    url,
    headers,
    body,
    provider,
    model,
    sentAt: Date.now(),
    promptChars: userPrompt.length,
    // Carried forward so the parser does not have to reach back across the loop.
    fileMeta: {
      path: f.path,
      language: f.language,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      validLines: f.validLines || [],
      truncated: f.truncated,
      index: f.index,
      total: f.total,
    },
  },
}];
