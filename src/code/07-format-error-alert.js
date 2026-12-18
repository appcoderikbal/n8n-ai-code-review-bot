/**
 * NODE: Format Alert   (Code, run once for all items) - ERROR HANDLER WORKFLOW
 * ---------------------------------------------------------------------------
 * The Error Trigger fires for ANY workflow that names this one as its error
 * workflow, so this node must be defensive about shape. n8n emits two variants:
 *   - execution failure : { execution: {...}, workflow: {...} }
 *   - trigger failure   : { trigger:   {...}, workflow: {...} }
 *
 * Produces one item carrying every channel representation (Telegram HTML,
 * email HTML, plain text) plus a stable fingerprint for grouping.
 */

const env = (k, d = '') => (($env && $env[k] != null ? String($env[k]) : '') || d);

const data = $json || {};
const wf = data.workflow || {};
const exec = data.execution || data.trigger || {};
const err = exec.error || data.error || {};

const channel = env('ALERT_CHANNEL', 'telegram').toLowerCase();
const now = new Date().toISOString().replace('T', ' ').slice(0, 19);

const workflowName = wf.name || 'unknown workflow';
const workflowId = wf.id || '';
const executionId = exec.id || '';
const executionUrl = exec.url || '';
const mode = exec.mode || 'unknown';
const lastNode = exec.lastNodeExecuted || err.node || 'unknown';
const retryOf = exec.retryOf || '';

const errorName = err.name || err.errorName || 'Error';
const errorMessage = String(err.message || err.description || 'No message provided');
const errorDescription = String(err.description || '');
const stack = String(err.stack || '').split('\n').slice(0, 12).join('\n');

// Group identical recurring failures without needing a hash function.
const fingerprint = [workflowName, lastNode, errorName, errorMessage.slice(0, 80)]
  .join('|').toLowerCase().replace(/[^a-z0-9|]+/g, '-').slice(0, 200);

const esc = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const trim = (s, n) => (s.length > n ? `${s.slice(0, n)}\n...[truncated]` : s);

const subject = `[n8n] ${workflowName} failed at "${lastNode}"`;

// Telegram: parse_mode=HTML supports only b/i/u/s/a/code/pre. 4096 char cap.
const telegramText = trim([
  `\u{1F6A8} <b>n8n workflow failure</b>`,
  '',
  `<b>Workflow:</b> ${esc(workflowName)}`,
  `<b>Failed node:</b> <code>${esc(lastNode)}</code>`,
  `<b>Error:</b> ${esc(errorName)}`,
  `<b>Execution:</b> <code>${esc(executionId)}</code> (${esc(mode)})`,
  retryOf ? `<b>Retry of:</b> <code>${esc(retryOf)}</code>` : '',
  `<b>Time:</b> ${now} UTC`,
  '',
  `<b>Message</b>`,
  `<pre>${esc(trim(errorMessage, 700))}</pre>`,
  stack ? `<b>Stack</b>\n<pre>${esc(trim(stack, 1500))}</pre>` : '',
  executionUrl ? `<a href="${esc(executionUrl)}">Open execution in n8n</a>` : '',
].filter(Boolean).join('\n'), 4000);

const emailHtml = [
  '<div style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;line-height:1.55;color:#111">',
  '<h2 style="margin:0 0 4px;font-family:system-ui,-apple-system,sans-serif">&#128680; n8n workflow failure</h2>',
  `<p style="margin:0 0 16px;color:#666">${now} UTC</p>`,
  '<table cellpadding="6" cellspacing="0" style="border-collapse:collapse;border:1px solid #e1e4e8;width:100%;max-width:760px">',
  `<tr style="background:#f6f8fa"><td><b>Workflow</b></td><td>${esc(workflowName)} <code>${esc(workflowId)}</code></td></tr>`,
  `<tr><td><b>Failed node</b></td><td><code>${esc(lastNode)}</code></td></tr>`,
  `<tr style="background:#f6f8fa"><td><b>Error</b></td><td>${esc(errorName)}</td></tr>`,
  `<tr><td><b>Execution</b></td><td><code>${esc(executionId)}</code> (${esc(mode)})${retryOf ? ` &mdash; retry of <code>${esc(retryOf)}</code>` : ''}</td></tr>`,
  '</table>',
  '<h3 style="font-family:system-ui,sans-serif">Message</h3>',
  `<pre style="background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:12px;white-space:pre-wrap">${esc(trim(errorMessage, 2000))}</pre>`,
  errorDescription ? `<p>${esc(trim(errorDescription, 800))}</p>` : '',
  stack ? `<h3 style="font-family:system-ui,sans-serif">Stack trace</h3><pre style="background:#f6f8fa;border:1px solid #e1e4e8;border-radius:6px;padding:12px;overflow:auto;white-space:pre-wrap">${esc(trim(stack, 4000))}</pre>` : '',
  executionUrl ? `<p><a href="${esc(executionUrl)}" style="background:#2da44e;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none;display:inline-block">Open execution in n8n</a></p>` : '',
  '</div>',
].filter(Boolean).join('\n');

const plainText = [
  `n8n workflow failure (${now} UTC)`,
  `Workflow:    ${workflowName} ${workflowId}`,
  `Failed node: ${lastNode}`,
  `Error:       ${errorName}: ${trim(errorMessage, 500)}`,
  `Execution:   ${executionId} (${mode})`,
  executionUrl ? `Link:        ${executionUrl}` : '',
  '',
  stack,
].filter(Boolean).join('\n');

return [{
  json: {
    // routing
    sendTelegram: ['telegram', 'both'].includes(channel) && !!env('TELEGRAM_BOT_TOKEN'),
    sendEmail: ['email', 'both'].includes(channel) && !!env('ALERT_EMAIL_TO'),
    channel,

    // rendered payloads
    subject,
    telegramText,
    emailHtml,
    plainText,

    // structured fields for review.error_log
    workflowId,
    workflowName,
    executionId: String(executionId),
    executionUrl,
    mode,
    lastNode,
    errorName,
    errorMessage: trim(errorMessage, 4000),
    errorDescription: trim(errorDescription, 2000),
    stack,
    retryOf: String(retryOf || ''),
    fingerprint,
    raw: JSON.stringify(data).slice(0, 20000),
  },
}];
