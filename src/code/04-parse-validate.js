/**
 * NODE: Parse and Validate Review   (Code, run once for all items)
 * ---------------------------------------------------------------------------
 * The hard boundary between a probabilistic model and a deterministic pipeline.
 * Everything downstream may assume a well-formed, type-correct object.
 *
 * Responsibilities:
 *   1. Unwrap the Gemini response envelope.
 *   2. Survive an upstream HTTP failure (the LLM node is set to
 *      onError=continueRegularOutput so one bad file cannot kill the run).
 *   3. Extract JSON even when the model wrapped it in prose or a code fence.
 *   4. Validate and COERCE against the schema - never trust, always clamp.
 *
 * This node must not throw. A failure here is recorded as a degraded file, so
 * the PR still gets whatever review the other files produced.
 */

const req = $('Build LLM Request').first().json;
const meta = req.fileMeta || {};
const resp = $json || {};
const latencyMs = Math.max(0, Date.now() - (req.sentAt || Date.now()));

const SEVERITIES = ['critical', 'high', 'medium', 'low', 'nit'];
const CATEGORIES = ['security', 'bug', 'quality', 'performance', 'style'];
const RISKS = ['none', 'low', 'medium', 'high', 'critical'];

const degraded = (stage, message) => [{
  json: {
    ok: false,
    stage,
    error: String(message || 'unknown').slice(0, 800),
    file: meta.path || 'unknown',
    language: meta.language || '',
    validLines: meta.validLines || [],
    summary: '',
    riskLevel: 'none',
    findings: [],
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    provider: req.provider,
    model: req.model,
    latencyMs,
  },
}];

// --- 1. transport-level failure --------------------------------------------
if (resp.error && !resp.candidates) {
  const e = resp.error;
  return degraded('http', typeof e === 'string' ? e : (e.message || JSON.stringify(e)));
}

// --- 2. envelope normalisation ---------------------------------------------
let text = '';
let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
let finishReason = '';

if (Array.isArray(resp.candidates)) {
  const cand = resp.candidates[0] || {};
  finishReason = cand.finishReason || '';
  text = ((cand.content || {}).parts || []).map((p) => p.text || '').join('');
  const u = resp.usageMetadata || {};
  usage = {
    promptTokens: u.promptTokenCount || 0,
    completionTokens: u.candidatesTokenCount || 0,
    totalTokens: u.totalTokenCount || 0,
  };
  const blocked = (resp.promptFeedback || {}).blockReason;
  if (blocked) return degraded('safety_block', `Gemini blocked the prompt: ${blocked}`);
} else {
  return degraded('envelope', `Unrecognised response shape: ${JSON.stringify(resp).slice(0, 300)}`);
}

if (!text.trim()) {
  return degraded('empty', `Model returned no text (finishReason=${finishReason || 'n/a'})`);
}

// --- 3. tolerant JSON extraction -------------------------------------------
/** Pulls the first balanced {...} out of a string, ignoring braces in strings. */
function firstJsonObject(s) {
  const start = s.indexOf('{');
  if (start === -1) return '';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i += 1) {
    const ch = s[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return s.slice(start, i + 1); }
  }
  return s.slice(start);
}

function parseLoose(s) {
  const attempts = [];
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(s);
  if (fenced) attempts.push(fenced[1]);
  attempts.push(s);
  attempts.push(firstJsonObject(s));

  for (const raw of attempts) {
    const candidate = String(raw || '').trim();
    if (!candidate) continue;
    try { return JSON.parse(candidate); } catch (_) { /* try the next strategy */ }
    try {
      // Repair the two failure modes small models actually produce: trailing
      // commas, and stray control characters from a truncated generation.
      const repaired = candidate
        .replace(/,\s*([}\]])/g, '$1')
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
      return JSON.parse(repaired);
    } catch (_) { /* give up after this */ }
  }
  return null;
}

const parsed = parseLoose(text);
if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
  return degraded('json_parse', `Could not parse JSON (finishReason=${finishReason}): ${text.slice(0, 300)}`);
}

// --- 4. validate and coerce -------------------------------------------------
const str = (v, max) => (typeof v === 'string' ? v : (v == null ? '' : String(v))).trim().slice(0, max);
const oneOf = (v, allowed, fallback) => {
  const s = String(v || '').toLowerCase().trim();
  return allowed.includes(s) ? s : fallback;
};

const rejected = [];
const findings = [];
const rawFindings = Array.isArray(parsed.findings) ? parsed.findings.slice(0, 20) : [];

for (const raw of rawFindings) {
  if (!raw || typeof raw !== 'object') { rejected.push('not_an_object'); continue; }

  const title = str(raw.title, 120);
  const explanation = str(raw.explanation, 1800);
  if (!title || !explanation) { rejected.push('missing_title_or_explanation'); continue; }

  // Confidence: accept 0-1 or a stray 0-100 percentage, then clamp.
  let confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence)) confidence = 0.5;
  if (confidence > 1 && confidence <= 100) confidence /= 100;
  confidence = Math.min(1, Math.max(0, Math.round(confidence * 100) / 100));

  let line = Math.trunc(Number(raw.line));
  if (!Number.isFinite(line) || line < 0) line = 0;

  const severity = oneOf(raw.severity, SEVERITIES, 'low');
  const category = oneOf(raw.category, CATEGORIES, 'quality');

  // A line the model invented cannot be commented on inline. Demote to a
  // file-level note rather than discarding real signal - and let GitHub
  // reject nothing, because we never send an invalid position.
  const inlineable = line > 0 && (meta.validLines || []).includes(line);

  findings.push({
    category,
    severity,
    confidence,
    line,
    inlineable,
    lineHallucinated: line > 0 && !inlineable,
    title,
    explanation,
    suggestion: str(raw.suggestion, 1200),
    cwe: /^CWE-\d+$/i.test(str(raw.cwe, 20)) ? str(raw.cwe, 20).toUpperCase() : '',
  });
}

// Risk level must be consistent with the findings actually returned.
const RANK = { none: 0, low: 1, medium: 2, high: 3, critical: 4 };
const SEV_TO_RISK = { nit: 'low', low: 'low', medium: 'medium', high: 'high', critical: 'critical' };
let riskLevel = oneOf(parsed.risk_level, RISKS, 'none');
const impliedRisk = findings.reduce(
  (acc, f) => (RANK[SEV_TO_RISK[f.severity]] > RANK[acc] ? SEV_TO_RISK[f.severity] : acc),
  'none',
);
if (RANK[impliedRisk] > RANK[riskLevel]) riskLevel = impliedRisk;
if (findings.length === 0) riskLevel = 'none';

return [{
  json: {
    ok: true,
    stage: 'parsed',
    error: '',
    file: meta.path || str(parsed.file, 400),
    language: meta.language || '',
    status: meta.status || '',
    additions: meta.additions || 0,
    deletions: meta.deletions || 0,
    truncated: !!meta.truncated,
    validLines: meta.validLines || [],
    summary: str(parsed.summary, 600),
    riskLevel,
    findings,
    findingsRejected: rejected.length,
    rejectionReasons: rejected,
    usage,
    finishReason,
    provider: req.provider,
    model: req.model,
    latencyMs,
  },
}];
