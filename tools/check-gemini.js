#!/usr/bin/env node
/**
 * Live end-to-end check of the LLM leg, with no n8n and no GitHub involved.
 *
 * Runs the REAL Code nodes from the built workflow JSON - the request builder,
 * the response validator and the gatekeeper - against the REAL Gemini API,
 * using the synthetic PR in tools/fixtures.js.
 *
 * It answers the three questions that matter before you wire up a repository:
 *   1. does my key work?
 *   2. does GEMINI_MODEL still exist, and does it honour responseSchema?
 *   3. does the model find the planted bugs, and does the gatekeeper keep them?
 *
 *   node tools/check-gemini.js            run the check
 *   node tools/check-gemini.js --models   just list models the key can reach
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

/**
 * POST JSON with a generous timeout. Node's global fetch (undici) enforces an
 * internal ~300s headers timeout that cannot be raised per-request, and the
 * free tier currently exceeds it. n8n itself uses axios, so this limitation is
 * specific to this script.
 */
function postJson(url, headers, payload, timeoutMs = 900000) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(payload), 'utf8');
    const u = new URL(url);
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + u.search,
      method: 'POST',
      headers: { ...headers, 'Content-Length': data.length },
      timeout: timeoutMs,
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        let body;
        try { body = JSON.parse(buf); } catch (_) { body = { raw: buf.slice(0, 500) }; }
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body });
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`timed out after ${timeoutMs}ms`)); });
    req.on('error', reject);
    req.end(data);
  });
}

const ROOT = path.join(__dirname, '..');
const ENV = {};
for (const line of fs.readFileSync(path.join(ROOT, '.env'), 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m) ENV[m[1]] = m[2];
}
if (!ENV.GEMINI_API_KEY) { console.error('GEMINI_API_KEY is empty in .env'); process.exit(1); }
ENV.LLM_THROTTLE_MS = '0';

const WF = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', '01-github-pr-code-reviewer.json'), 'utf8'));
const codeOf = (n) => WF.nodes.find((x) => x.name === n).parameters.jsCode;
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const store = {};
const wrap = (items) => ({ all: () => items, first: () => items[0], last: () => items[items.length - 1] });

async function run(node, input) {
  const fn = new AsyncFunction('$input', '$json', '$env', '$execution', '$', '$workflow', '$items', codeOf(node));
  const out = await fn(wrap(input), input[0] ? input[0].json : {}, ENV, { id: 'live-check' },
    (n) => wrap(store[n] || []), { id: 'wf', name: WF.name }, () => input);
  const items = (out || []).map((i) => (i && i.json !== undefined ? i : { json: i }));
  store[node] = items;
  return items;
}

const api = (p) => `https://generativelanguage.googleapis.com/v1beta/${p}`;

(async () => {
  if (process.argv.includes('--models')) {
    const res = await fetch(api('models'), { headers: { 'x-goog-api-key': ENV.GEMINI_API_KEY } });
    const body = await res.json();
    if (!res.ok) { console.error(`HTTP ${res.status}`, JSON.stringify(body).slice(0, 300)); process.exit(1); }
    for (const m of body.models || []) {
      if ((m.supportedGenerationMethods || []).includes('generateContent')) {
        console.log(`  ${m.name.replace('models/', '').padEnd(40)} out=${m.outputTokenLimit}`);
      }
    }
    return;
  }

  console.log(`model   ${ENV.GEMINI_MODEL}`);
  console.log(`key     ${ENV.GEMINI_API_KEY.slice(0, 6)}... (${ENV.GEMINI_API_KEY.length} chars)\n`);

  const { PR_PAYLOAD, PR_FILES } = require('./fixtures');

  // Reuse the real verify + filter nodes so the file items are built exactly as
  // they would be in production (annotated patch, validLines, ctx, stats).
  store['Verify Signature and Route'] = [{
    json: {
      verified: true, shouldReview: true, reason: 'accepted', action: 'opened',
      event: 'pull_request', delivery: 'live-check', repoFullName: 'acme/widgets',
      owner: 'acme', repo: 'widgets', isPrivate: true,
      prNumber: 42, prTitle: PR_PAYLOAD.pull_request.title, prBody: PR_PAYLOAD.pull_request.body,
      prAuthor: 'jordan-dev', headSha: PR_PAYLOAD.pull_request.head.sha,
      headRef: 'feat/user-lookup', baseRef: 'main',
      receivedAt: Date.now(), executionId: 'live-check',
    },
  }];
  const files = await run('Filter Reviewable Files', PR_FILES.map((json) => ({ json })));
  console.log(`filter  ${files.length} file(s) to review, ${files[0].json.stats.filesSkipped} skipped\n`);

  const parsed = [];
  for (const f of files) {
    const req = (await run('Build LLM Request', [f]))[0].json;
    const t0 = Date.now();

    // Mirror the workflow's retry policy: 503 "high demand" and 429 are both
    // routine on the free tier and both clear on their own.
    let res; let body;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const r = await postJson(req.url, req.headers, req.body);
      res = r; body = r.body;
      if (res.ok || ![429, 500, 502, 503, 504].includes(res.status)) break;
      console.log(`  ${f.json.path}  HTTP ${res.status}, retry ${attempt}/3 in 5s...`);
      await new Promise((r) => setTimeout(r, 5000));
    }
    const ms = Date.now() - t0;

    if (!res.ok) {
      console.error(`  ${f.json.path}\n    HTTP ${res.status}  ${JSON.stringify(body.error || body).slice(0, 400)}`);
      if (res.status === 404) console.error('\n  -> set GEMINI_MODEL in .env to the model the error names, or run --models');
      if (res.status === 400) console.error('\n  -> the model may not support responseSchema; try another flash model');
      if (res.status === 403) console.error('\n  -> key rejected: check it at https://aistudio.google.com/apikey');
      process.exit(1);
    }
    const out = (await run('Parse and Validate Review', [{ json: body }]))[0];
    parsed.push(out);
    const j = out.json;
    console.log(`  ${f.json.path}  ${ms}ms  ${j.usage.totalTokens} tokens  risk=${j.riskLevel}  ${j.findings.length} finding(s)${j.ok ? '' : `  DEGRADED (${j.stage}: ${j.error})`}`);
  }

  const gate = (await run('Gatekeeper Score and Format', parsed))[0].json;
  const m = gate.metrics;

  console.log(`\ngatekeeper  ${m.findingsRaw} proposed -> ${m.findingsPosted} kept, ${m.findingsSuppressed} suppressed`);
  console.log(`            ${m.sevCritical} critical · ${m.sevHigh} high · ${m.sevMedium} medium · ${m.sevLow} low`);
  console.log(`            ${gate.reviewPayload.comments.length} inline comment(s), event=${gate.reviewPayload.event}`);
  console.log(`            ${m.totalTokens} tokens, ${m.llmLatencyMs}ms model time\n`);

  for (const c of gate.reviewPayload.comments) {
    const title = c.body.split('\n')[0].replace(/\*\*/g, '').replace(/^[^ ]+ /, '');
    console.log(`  ${c.path}:${c.line}  ${title.slice(0, 96)}`);
  }

  // The fixture plants four defects. Did the model and the gatekeeper find them?
  const all = (gate.reviewPayload.body + JSON.stringify(gate.reviewPayload.comments)).toLowerCase();
  const planted = [
    ['hardcoded secret', /secret|token|credential|hardcod/],
    ['sql injection',    /sql|injection|concat|parameteris|parameteriz/],
    ['stored xss',       /xss|innerhtml|sanitis|sanitiz/],
    ['n\+1 query',      /n\+1|loop|per user|round trip|batch/],
  ];
  console.log('\nplanted defects:');
  let found = 0;
  for (const [label, re] of planted) {
    const hit = re.test(all);
    if (hit) found += 1;
    console.log(`  ${hit ? 'FOUND  ' : 'MISSED '} ${label}`);
  }

  console.log(`\n${found}/4 planted defects surfaced. The LLM leg works end to end.`);
  if (found < 3) {
    console.log('Low hit rate: try a larger model, or lower REVIEW_MIN_CONFIDENCE.');
  }
})().catch((e) => { console.error(`\n${e.stack || e.message}`); process.exit(1); });
