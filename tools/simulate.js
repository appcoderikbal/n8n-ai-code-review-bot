/**
 * Offline end-to-end simulation of the review pipeline.
 *
 * Runs every Code node from the BUILT workflow JSON (not from src/, so the
 * artifact that gets imported is what is actually exercised) against a
 * synthetic GitHub webhook delivery and a stubbed LLM response. No containers,
 * no network, no API keys.
 *
 *   node tools/simulate.js
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const WF = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', '01-github-pr-code-reviewer.json'), 'utf8'));
const codeOf = (name) => {
  const n = WF.nodes.find((x) => x.name === name);
  if (!n) throw new Error(`node not found: ${name}`);
  return n.parameters.jsCode;
};

const SECRET = 'test-webhook-secret';
const ENV = {
  GITHUB_WEBHOOK_SECRET: SECRET,
  GITHUB_TOKEN: 'ghp_fake',
  GEMINI_API_KEY: 'fake-key',
  GEMINI_MODEL: 'gemini-3.8-flash',
  LLM_THROTTLE_MS: '0',
  REVIEW_MIN_CONFIDENCE: '0.65',
  REVIEW_NIT_MIN_CONFIDENCE: '0.9',
  REVIEW_ALLOW_NITS: 'false',
  REVIEW_MAX_INLINE_COMMENTS: '20',
  REVIEW_MAX_FINDINGS_PER_FILE: '6',
  REVIEW_MAX_FILES: '25',
  REVIEW_MAX_PATCH_CHARS: '24000',
  REVIEW_BLOCKING: 'true',
  REVIEW_POST_WHEN_CLEAN: 'true',
};

// --- minimal n8n Code-node runtime ------------------------------------------
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const store = {};   // node name -> output items

function wrap(items) {
  return {
    all: () => items,
    first: () => items[0],
    last: () => items[items.length - 1],
  };
}

async function runCode(nodeName, inputItems) {
  const fn = new AsyncFunction(
    '$input', '$json', '$env', '$execution', '$', '$workflow', '$items',
    codeOf(nodeName),
  );
  const out = await fn(
    wrap(inputItems),
    inputItems[0] ? inputItems[0].json : {},
    ENV,
    { id: 'exec-sim-001' },
    (name) => wrap(store[name] || []),
    { id: 'wf-sim', name: WF.name },
    () => inputItems,
  );
  const items = (out || []).map((i) => (i && i.json !== undefined ? i : { json: i }));
  store[nodeName] = items;
  return items;
}

// --- stubbed LLM responses ---------------------------------------------------
const LLM_STUBS = {
  'app/api/users.py': {
    file: 'app/api/users.py',
    summary: 'Adds a user lookup and an orders listing helper, and introduces a module-level API token.',
    risk_level: 'critical',
    findings: [
      { category: 'security', severity: 'critical', confidence: 0.97, line: 14,
        title: 'Hardcoded live API token committed to source',
        explanation: 'API_TOKEN is assigned a literal secret beginning sk_l... Anyone with repository read access, including CI logs and forks, obtains a production credential.',
        suggestion: 'API_TOKEN = os.environ["API_TOKEN"]', cwe: 'CWE-798' },
      { category: 'security', severity: 'critical', confidence: 0.95, line: 18,
        title: 'Interpolating user_id into raw SQL',
        explanation: 'query concatenates str(user_id) directly into a SELECT, replacing a parameterised call. A request with id=1 OR 1=1 returns every row.',
        suggestion: 'return conn.execute("SELECT * FROM users WHERE id = %s", (user_id,)).fetchone()', cwe: 'CWE-89' },
      { category: 'performance', severity: 'high', confidence: 0.88, line: 24,
        title: 'N+1 query in list_orders',
        explanation: 'One SELECT is issued per user id inside the loop. For a 500-id request this is 500 round trips.',
        suggestion: 'conn.execute("SELECT * FROM orders WHERE user_id = ANY(%s)", (user_ids,)).fetchall()', cwe: '' },
      { category: 'style', severity: 'nit', confidence: 0.95, line: 21,
        title: 'Prefer a list comprehension', explanation: 'Minor readability preference.', suggestion: '', cwe: '' },
      { category: 'quality', severity: 'low', confidence: 0.4, line: 20,
        title: 'Missing type hints', explanation: 'Low confidence, below threshold.', suggestion: '', cwe: '' },
      { category: 'bug', severity: 'medium', confidence: 0.8, line: 9999,
        title: 'Hallucinated line number', explanation: 'This line is not in the diff and must be demoted to a file-level note.', suggestion: '', cwe: '' },
    ],
  },
  'web/src/profile.js': {
    file: 'web/src/profile.js',
    summary: 'Switches profile bio rendering from textContent to innerHTML.',
    risk_level: 'high',
    findings: [
      { category: 'security', severity: 'high', confidence: 0.93, line: 6,
        title: 'Assigning user.bio to innerHTML enables stored XSS',
        explanation: 'user.bio is attacker-controlled profile text. innerHTML parses it as markup, so an img onerror payload executes in every viewer session.',
        suggestion: 'el.textContent = user.bio;', cwe: 'CWE-79' },
    ],
  },
};

function geminiEnvelope(obj) {
  const text = JSON.stringify(obj);
  return {
    candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }],
    usageMetadata: {
      promptTokenCount: 1800,
      candidatesTokenCount: Math.ceil(text.length / 4),
      totalTokenCount: 1800 + Math.ceil(text.length / 4),
    },
  };
}

// --- assertions --------------------------------------------------------------
let passed = 0;
let failed = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}\n          expected ${JSON.stringify(expected)}\n          actual   ${JSON.stringify(actual)}`); }
}
function checkTrue(label, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label} ${detail}`); }
}

(async () => {
  const { PR_PAYLOAD, PR_FILES } = require('./fixtures');

  // ===== 1. webhook ingress =================================================
  console.log('\n[1] Webhook signature verification and routing');
  const raw = JSON.stringify(PR_PAYLOAD);
  const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`;
  const webhookItem = (signature, body = raw) => [{
    json: { headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'd-001', 'x-hub-signature-256': signature }, params: {}, query: {}, body: {} },
    binary: { data: { data: Buffer.from(body, 'utf8').toString('base64'), mimeType: 'application/json' } },
  }];

  const bad = await runCode('Verify Signature and Route', webhookItem('sha256=deadbeef'));
  check('forged signature is rejected', [bad[0].json.verified, bad[0].json.reason], [false, 'invalid_signature']);

  const ctxItems = await runCode('Verify Signature and Route', webhookItem(sig));
  const ctx = ctxItems[0].json;
  check('valid signature accepted', [ctx.verified, ctx.shouldReview, ctx.reason], [true, true, 'accepted']);
  check('PR context extracted', [ctx.repoFullName, ctx.prNumber, ctx.headSha.slice(0, 6)], ['acme/widgets', 42, 'a1b2c3']);

  // ===== 2. deterministic filter ============================================
  console.log('\n[2] Deterministic file filter and patch annotation');
  const filtered = await runCode('Filter Reviewable Files', PR_FILES.map((json) => ({ json })));
  const paths = filtered.map((i) => i.json.path);
  check('only source files survive', paths.sort(), ['app/api/users.py', 'web/src/profile.js']);
  const reasons = filtered[0].json.stats.skipped.map((s) => s.reason).sort();
  check('skip reasons are explicit', reasons, ['binary_asset', 'deleted', 'generated_or_minified', 'lockfile']);
  // Hunk header is @@ -10,6 +10,18 @@, so the first added line is 13.

  const py = filtered.find((i) => i.json.path === 'app/api/users.py').json;
  checkTrue('added lines are the only commentable ones', py.validLines.every((n) => Number.isInteger(n) && n > 0));
  check('validLines computed from hunk header', py.validLines, [13, 14, 15, 17, 18, 19, 20, 21, 22, 23, 24, 25]);
  checkTrue('patch annotated with new-file line numbers', /^ {3}13 \+ API_TOKEN/m.test(py.annotatedPatch), py.annotatedPatch.slice(0, 200));
  checkTrue('removed lines carry no line number', /^ {6}- {5}return conn\.execute/m.test(py.annotatedPatch));
  check('risk-ranked ordering puts the API file first', filtered[0].json.path, 'app/api/users.py');

  // ===== 3. per-file LLM round trip =========================================
  console.log('\n[3] Provider request build and response validation');
  const parsedPerFile = [];
  for (const fileItem of filtered) {
    const req = await runCode('Build LLM Request', [fileItem]);
    const r = req[0].json;
    checkTrue(`request targets Gemini for ${r.fileMeta.path}`, r.url.includes('generativelanguage.googleapis.com'));
    checkTrue('API key travels in a header, never the URL', !r.url.includes('fake-key') && r.headers['x-goog-api-key'] === 'fake-key');
    // Collect SCHEMA KEYWORDS only - names under `properties` are field names,
    // not keywords, and are allowed to be called "title" or "type".
    const keysOf = (o, acc = new Set()) => {
      if (Array.isArray(o)) o.forEach((v) => keysOf(v, acc));
      else if (o && typeof o === 'object') {
        for (const [k, v] of Object.entries(o)) {
          acc.add(k);
          if (k === 'properties') Object.values(v).forEach((pv) => keysOf(pv, acc));
          else keysOf(v, acc);
        }
      }
      return acc;
    };
    const schemaKeys = keysOf(r.body.generationConfig.responseSchema);
    checkTrue('schema sanitised to the Gemini OpenAPI subset',
      !['additionalProperties', '$schema', 'minimum', 'maximum', 'maxLength', 'title'].some((k) => schemaKeys.has(k)),
      [...schemaKeys].join(','));
    checkTrue('schema still carries the enforceable parts', ['type', 'properties', 'required', 'enum'].every((k) => schemaKeys.has(k)));
    checkTrue('annotated diff reaches the model', r.body.contents[0].parts[0].text.includes('ANNOTATED DIFF'));

    const stub = geminiEnvelope(LLM_STUBS[r.fileMeta.path]);
    parsedPerFile.push((await runCode('Parse and Validate Review', [{ json: stub }]))[0]);
  }

  const pyParsed = parsedPerFile.find((i) => i.json.file === 'app/api/users.py').json;
  check('all six findings coerced', [pyParsed.ok, pyParsed.findings.length], [true, 6]);
  check('hallucinated line demoted, not dropped',
    pyParsed.findings.filter((f) => f.lineHallucinated).map((f) => f.line), [9999]);
  check('real line marked inlineable',
    pyParsed.findings.find((f) => f.cwe === 'CWE-89').inlineable, true);
  check('token usage captured', pyParsed.usage.promptTokens, 1800);
  check('risk level reconciled with findings', pyParsed.riskLevel, 'critical');

  // malformed output must degrade, never throw
  const junk = await runCode('Parse and Validate Review', [{ json: geminiEnvelope({}) }]);
  check('empty object yields zero findings, not a crash',
    [junk[0].json.ok, junk[0].json.findings.length], [true, 0]);
  const fenced = { candidates: [{ content: { parts: [{ text: 'Sure!\n```json\n{"file":"x","summary":"s","risk_level":"low","findings":[{"category":"bug","severity":"low","confidence":"85","line":13,"title":"T","explanation":"E","suggestion":"","cwe":""}]}\n```' }] }, finishReason: 'STOP' }] };
  const f2 = await runCode('Parse and Validate Review', [{ json: fenced }]);
  check('prose-wrapped fenced JSON recovered and 0-100 confidence normalised',
    [f2[0].json.ok, f2[0].json.findings[0].confidence], [true, 0.85]);
  const httpFail = await runCode('Parse and Validate Review', [{ json: { error: { message: 'HTTP 429 rate limit' } } }]);
  check('transport failure degrades the file only', [httpFail[0].json.ok, httpFail[0].json.stage], [false, 'http']);

  // ===== 4. gatekeeper ======================================================
  console.log('\n[4] Deterministic gatekeeper');
  const gate = (await runCode('Gatekeeper Score and Format', parsedPerFile))[0].json;
  const m = gate.metrics;

  check('raw findings counted before filtering', m.findingsRaw, 7);
  check('low-confidence and nit findings suppressed', m.findingsPosted, 5);
  checkTrue('every suppression is explained',
    m.details.suppressed.every((s) => typeof s.why === 'string' && s.why.length > 0));
  check('suppression reasons', [...new Set(m.details.suppressed.map((s) => s.why))].sort(),
    ['confidence_0.4_below_0.65', 'nits_disabled']);

  const inlineLines = gate.reviewPayload.comments.map((c) => `${c.path}:${c.line}`);
  check('inline comments only on lines present in the diff', inlineLines,
    ['app/api/users.py:14', 'app/api/users.py:18', 'web/src/profile.js:6', 'app/api/users.py:24']);
  checkTrue('no inline comment targets the hallucinated line',
    !gate.reviewPayload.comments.some((c) => c.line === 9999));
  checkTrue('hallucinated finding still reaches the human in the summary',
    gate.reviewPayload.body.includes('Hallucinated line number'));
  check('blocking policy escalates the review event', gate.reviewPayload.event, 'REQUEST_CHANGES');
  check('review is anchored to the head commit', gate.reviewPayload.commit_id, PR_PAYLOAD.pull_request.head.sha);
  checkTrue('body stays under the GitHub 65536 cap', gate.reviewPayload.body.length < 65536);
  checkTrue('secrets are not echoed back into the PR',
    !gate.reviewPayload.body.includes('sk_live_EXAMPLE_not_a_real_key_do_not_use'));
  check('metrics carry severity and category breakdown',
    [m.sevCritical, m.sevHigh, m.sevMedium, m.catSecurity, m.catPerformance], [2, 2, 1, 3, 1]);
  check('skipped files recorded for the audit trail', m.filesSkipped, 4);
  checkTrue('token accounting rolls up', m.totalTokens > 3000);

  // ===== 5. metrics row =====================================================
  console.log('\n[5] Metrics persistence');
  store['Gatekeeper Score and Format'] = [{ json: gate }];
  const row = (await runCode('Build Metrics Row', [{ json: { id: 987, html_url: 'https://github.com/acme/widgets/pull/42#pullrequestreview-987' } }]))[0].json;
  check('36 ordered parameters for 36 columns', row.values.length, 36);
  check('post outcome detected', [row.postedOk, row.status], [true, 'ok']);
  checkTrue('details column is valid JSON', (() => { JSON.parse(row.values[35]); return true; })());
  const failedRow = (await runCode('Build Metrics Row', [{ json: { error: 'boom' } }]))[0].json;
  check('failed post is recorded, not hidden', failedRow.status, 'post_failed');

  // ===== 6. clean PR path ===================================================
  console.log('\n[6] Clean pull request and empty-PR paths');
  const clean = (await runCode('Gatekeeper Score and Format',
    [{ json: { ...pyParsed, findings: [], riskLevel: 'none' } }]))[0].json;
  check('clean PR still posts a COMMENT review', [clean.shouldPost, clean.reviewPayload.event], [true, 'COMMENT']);
  checkTrue('clean verdict is stated plainly', clean.reviewPayload.body.includes('No blocking issues found'));

  // The gatekeeper reads filter stats from the Filter node, exactly as it does
  // in production, so the sentinel has to be that node's output here too.
  const sentinel = { json: { reviewable: false, ctx, stats: { filesChanged: 3, filesReviewed: 0, filesSkipped: 3, skipped: [{ path: 'yarn.lock', reason: 'lockfile' }] } } };
  store['Filter Reviewable Files'] = [sentinel];
  const none = (await runCode('Gatekeeper Score and Format', [sentinel]))[0].json;
  check('no reviewable files still reports and logs', [none.shouldPost, none.metrics.filesReviewed], [true, 0]);
  checkTrue('explains why nothing was reviewed', none.reviewPayload.body.includes('no files that warrant'));

  // ===== 7. error handler ===================================================
  console.log('\n[7] Global error handler');
  const EWF = JSON.parse(fs.readFileSync(path.join(ROOT, 'workflows', '02-global-error-handler.json'), 'utf8'));
  const efn = new AsyncFunction('$input', '$json', '$env', '$execution', '$', '$workflow', '$items',
    EWF.nodes.find((n) => n.name === 'Format Alert').parameters.jsCode);
  const alert = (await efn(wrap([]), {
    execution: { id: '1234', url: 'https://n8n.local/execution/1234', mode: 'webhook', lastNodeExecuted: 'LLM Review File',
      error: { name: 'NodeApiError', message: 'Bad request - <script>x</script>', stack: 'Error: boom\n  at a\n  at b' } },
    workflow: { id: 'wf1', name: '01 - Autonomous GitHub PR and Code-Quality Reviewer' },
  }, { ...ENV, ALERT_CHANNEL: 'both', TELEGRAM_BOT_TOKEN: 't', ALERT_EMAIL_TO: 'me@example.com' },
  { id: 'x' }, () => wrap([]), {}, () => []))[0].json;
  check('both channels routed', [alert.sendTelegram, alert.sendEmail], [true, true]);
  checkTrue('HTML escaped for Telegram', alert.telegramText.includes('&lt;script&gt;'));
  checkTrue('stack trace included', alert.telegramText.includes('at a'));
  checkTrue('telegram text under the 4096 cap', alert.telegramText.length <= 4096);
  checkTrue('fingerprint derived for grouping', /^01-autonomous/.test(alert.fingerprint));

  const triggerShape = (await efn(wrap([]), { trigger: { error: { message: 'trigger died' } }, workflow: { name: 'W' } },
    ENV, { id: 'x' }, () => wrap([]), {}, () => []))[0].json;
  check('trigger-failure payload shape also handled', triggerShape.errorMessage, 'trigger died');

  console.log(`\n${'='.repeat(60)}\n  ${passed} passed, ${failed} failed\n${'='.repeat(60)}`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
