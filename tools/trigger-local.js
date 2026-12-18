#!/usr/bin/env node
/**
 * Fire a correctly-signed `pull_request` webhook at your LOCAL n8n, built from
 * a REAL pull request fetched through the GitHub API.
 *
 * This is the whole point: you get an end-to-end run against your own code -
 * real diffs, a real Gemini review, a real review posted back to the PR -
 * without a tunnel, without registering a webhook, and without exposing
 * anything on your machine to the internet.
 *
 *   node tools/trigger-local.js <owner/repo> <pr-number> [--test] [--dry-run]
 *
 *   --test      send to the n8n TEST url (/webhook-test/...). Click
 *               "Execute workflow" in the editor first. Lets you watch the
 *               data flow node by node without activating the workflow.
 *   --dry-run   print what would be sent, contact nobody.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// --- .env ---------------------------------------------------------------
const envPath = path.join(__dirname, '..', '.env');
if (!fs.existsSync(envPath)) {
  console.error('No .env found. Copy .env.example to .env first.');
  process.exit(1);
}
const ENV = {};
for (const line of fs.readFileSync(envPath, 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m) ENV[m[1]] = m[2];
}

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const [repoArg, prArg] = args.filter((a) => !a.startsWith('--'));

if (!repoArg || !prArg || !/^[^/]+\/[^/]+$/.test(repoArg)) {
  console.error('usage: node tools/trigger-local.js <owner/repo> <pr-number> [--test] [--dry-run]');
  console.error('   eg: node tools/trigger-local.js acme/widgets 42');
  process.exit(1);
}
const [owner, repo] = repoArg.split('/');
const prNumber = Number(prArg);

const TOKEN = ENV.GITHUB_TOKEN;
const SECRET = ENV.GITHUB_WEBHOOK_SECRET;
const PORT = ENV.N8N_PUBLIC_PORT || '5678';
const target = `http://localhost:${PORT}/${flags.has('--test') ? 'webhook-test' : 'webhook'}/github-pr-review`;

if (!TOKEN) { console.error('GITHUB_TOKEN is empty in .env'); process.exit(1); }
if (!SECRET) { console.error('GITHUB_WEBHOOK_SECRET is empty in .env'); process.exit(1); }

const gh = async (url) => {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'n8n-pr-reviewer-local-trigger',
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`GitHub ${res.status} on ${url}\n${body.slice(0, 400)}`);
  }
  return res.json();
};

(async () => {
  console.log(`Fetching ${owner}/${repo} PR #${prNumber} ...`);
  const pr = await gh(`https://api.github.com/repos/${owner}/${repo}/pulls/${prNumber}`);
  const repository = await gh(`https://api.github.com/repos/${owner}/${repo}`);

  // The real delivery shape, assembled from real API objects. The workflow
  // only reads action / pull_request / repository, and all three are genuine.
  const payload = {
    action: 'opened',
    number: pr.number,
    pull_request: pr,
    repository,
    sender: pr.user,
  };

  const raw = JSON.stringify(payload);
  const signature = `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`;
  const delivery = crypto.randomUUID();

  console.log(`  title        ${pr.title}`);
  console.log(`  author       ${pr.user.login}${pr.draft ? '  (DRAFT)' : ''}`);
  console.log(`  state        ${pr.state}`);
  console.log(`  changes      ${pr.changed_files} files  +${pr.additions} / -${pr.deletions}`);
  console.log(`  head sha     ${pr.head.sha}`);
  console.log(`  payload      ${raw.length.toLocaleString()} bytes, signed`);
  console.log(`  target       ${target}`);

  if (pr.state !== 'open') console.log('\n  ! PR is not open - the workflow will skip it (reason: pr_not_open)');
  if (pr.draft && ENV.REVIEW_DRAFT_PRS !== 'true') console.log('\n  ! PR is a draft and REVIEW_DRAFT_PRS is not true - it will be skipped');
  if (/\[bot\]$/i.test(pr.user.login) && ENV.REVIEW_BOT_PRS !== 'true') console.log('\n  ! Bot-authored PR and REVIEW_BOT_PRS is not true - it will be skipped');

  if (flags.has('--dry-run')) { console.log('\n--dry-run: nothing sent.'); return; }

  const started = Date.now();
  const res = await fetch(target, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-GitHub-Event': 'pull_request',
      'X-GitHub-Delivery': delivery,
      'X-Hub-Signature-256': signature,
      'User-Agent': 'GitHub-Hookshot/local',
    },
    body: raw,
  });
  const text = await res.text();
  console.log(`\n  -> HTTP ${res.status} in ${Date.now() - started}ms`);
  console.log(`     ${text.slice(0, 400)}`);

  if (res.status === 202) {
    console.log('\nAccepted. The review runs in the background - watch it in n8n:');
    console.log(`  http://localhost:${PORT}/  ->  Executions`);
    console.log('\nThen check the PR, and the metrics row:');
    console.log('  docker compose exec -T postgres psql -U n8n -d n8n -c "SELECT repo_full_name, pr_number, files_reviewed, findings_posted, total_tokens, status FROM review.pr_reviews ORDER BY id DESC LIMIT 5;"');
  } else if (res.status === 401) {
    console.log('\n401 = signature rejected. GITHUB_WEBHOOK_SECRET in .env must match the one n8n is running with.');
    console.log('If you edited .env after starting: docker compose up -d --force-recreate n8n');
  } else if (res.status === 404) {
    console.log('\n404 = no webhook registered at that path.');
    console.log('  production url -> the workflow must be ACTIVE');
    console.log('  --test flag    -> click "Execute workflow" in the editor first');
  }
})().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
