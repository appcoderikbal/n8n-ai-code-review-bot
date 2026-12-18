/**
 * NODE: Build Metrics Row   (Code, run once for all items)
 * ---------------------------------------------------------------------------
 * Flattens the gatekeeper metrics into an ordered parameter array for a
 * parameterised INSERT. Values are never interpolated into SQL text, so a
 * repository or branch name containing a quote cannot break the statement.
 *
 * Reached from BOTH the success and the 422-fallback branch of the review POST,
 * so it must infer the outcome rather than assume it.
 */

const gate = $('Gatekeeper Score and Format').first().json;
const m = gate.metrics;

// $json here is whatever the POST branch produced: a GitHub review object on
// success, or an n8n error envelope if even the fallback failed.
const resp = $json || {};
const postedOk = !!(resp.id && resp.html_url);
const postAttempted = gate.shouldPost;

let status = m.status;
if (postAttempted && !postedOk) status = status === 'ok' ? 'post_failed' : `${status}+post_failed`;

const values = [
  m.repoFullName,            // $1
  m.prNumber,                // $2
  m.prAction,                // $3
  m.prAuthor,                // $4
  m.headSha,                 // $5
  m.deliveryId,              // $6
  m.filesChanged,            // $7
  m.filesReviewed,           // $8
  m.filesSkipped,            // $9
  m.findingsRaw,             // $10
  m.findingsPosted,          // $11
  m.findingsSuppressed,      // $12
  m.sevCritical,             // $13
  m.sevHigh,                 // $14
  m.sevMedium,               // $15
  m.sevLow,                  // $16
  m.sevNit,                  // $17
  m.catSecurity,             // $18
  m.catBug,                  // $19
  m.catQuality,              // $20
  m.catPerformance,          // $21
  m.reviewEvent,             // $22
  m.llmProvider,             // $23
  m.llmModel,                // $24
  m.llmCalls,                // $25
  m.llmErrors,               // $26
  m.promptTokens,            // $27
  m.completionTokens,        // $28
  m.totalTokens,             // $29
  m.llmLatencyMs,            // $30
  m.totalLatencyMs,          // $31
  status,                    // $32
  postedOk,                  // $33
  postedOk ? resp.html_url : '',   // $34
  String(m.executionId || ''),     // $35
  JSON.stringify({ ...m.details, postError: postedOk ? null : (resp.error || null) }), // $36
];

return [{ json: { values, postedOk, status, reviewUrl: postedOk ? resp.html_url : '', summary: `${m.repoFullName}#${m.prNumber} ${status} ${m.findingsPosted} finding(s) ${m.totalTokens} tokens` } }];
