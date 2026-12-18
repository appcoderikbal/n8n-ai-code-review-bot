#!/usr/bin/env node
/**
 * Verify the GitHub token can do everything the reviewer needs, BEFORE you
 * spend fifteen minutes of model time only to fail on the final POST.
 *
 *   node tools/check-github.js [owner/repo]
 *
 * The write check is non-destructive: it POSTs a pull request with a branch
 * name that cannot exist. GitHub answers 403 when the permission is missing and
 * 422 when the permission is present but the payload is nonsense. Nothing is
 * ever created.
 */
const fs = require('fs');
const path = require('path');

const ENV = {};
for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m) ENV[m[1]] = m[2];
}
const TOKEN = ENV.GITHUB_TOKEN;
if (!TOKEN) { console.error('GITHUB_TOKEN is empty in .env'); process.exit(1); }

const call = async (method, p, body) => {
  const res = await fetch(`https://api.github.com${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'prr-check-github',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, needs: res.headers.get('x-accepted-github-permissions') || '' };
};

const PASS = 'PASS';
const FAIL = 'FAIL';
let failures = 0;
const line = (verdict, label, detail = '') => {
  if (verdict === FAIL) failures += 1;
  console.log(`  ${verdict}  ${label.padEnd(34)} ${detail}`);
};

(async () => {
  const kind = TOKEN.startsWith('github_pat_') ? 'fine-grained'
    : TOKEN.startsWith('ghp_') ? 'classic' : 'unknown format';
  console.log(`token   ${kind}, ${TOKEN.length} chars\n`);

  const me = await call('GET', '/user');
  if (me.status !== 200) {
    line(FAIL, 'authentication', `HTTP ${me.status} ${me.json.message || ''}`);
    console.log('\n  -> the token is invalid, revoked or expired.');
    process.exit(1);
  }
  line(PASS, 'authentication', `as ${me.json.login}`);

  const rl = await call('GET', '/rate_limit');
  line(PASS, 'rate limit', `${rl.json.resources.core.remaining}/${rl.json.resources.core.limit} per hour`);

  const repos = await call('GET', '/user/repos?per_page=100');
  const names = Array.isArray(repos.json) ? repos.json.map((r) => r.full_name) : [];
  line(PASS, 'repositories in scope', `${names.length}`);

  const target = process.argv[2] || ENV.GITHUB_ALLOWED_REPOS.split(',')[0].trim() || names[0];
  if (!target) { console.log('\n  pass a repo: node tools/check-github.js owner/repo'); return; }
  console.log(`\nchecking ${target}\n`);
  const [owner, repo] = target.split('/');

  const info = await call('GET', `/repos/${owner}/${repo}`);
  if (info.status !== 200) {
    line(FAIL, 'repository reachable', `HTTP ${info.status} ${info.json.message || ''}`);
    console.log(`\n  -> the token is not scoped to ${target}. Edit the token's repository access.`);
    process.exit(1);
  }
  line(PASS, 'repository reachable', `default branch ${info.json.default_branch}`);

  // ---- Pull requests: read  (GET /pulls) -----------------------------------
  const pulls = await call('GET', `/repos/${owner}/${repo}/pulls?state=all&per_page=5`);
  if (pulls.status === 200) {
    line(PASS, 'Pull requests: read', `${pulls.json.length} PR(s) visible`);
  } else {
    line(FAIL, 'Pull requests: read', `HTTP ${pulls.status}${pulls.needs ? ` needs ${pulls.needs}` : ''}`);
  }

  // ---- Pull requests: write  (non-destructive probe) -----------------------
  const probe = await call('POST', `/repos/${owner}/${repo}/pulls`, {
    title: 'permission probe - never created',
    head: '__prr_permission_probe_branch__',
    base: info.json.default_branch,
  });
  if (probe.status === 403) {
    line(FAIL, 'Pull requests: write', 'HTTP 403 - the review CANNOT be posted');
  } else if (probe.status === 422) {
    line(PASS, 'Pull requests: write', 'authorised (422 = bad payload, as designed)');
  } else if (probe.status === 201) {
    line(PASS, 'Pull requests: write', 'a PR was created unexpectedly - close it!');
  } else {
    line(FAIL, 'Pull requests: write', `unexpected HTTP ${probe.status} ${probe.json.message || ''}`);
  }

  // ---- Contents: write - only tools/create-demo-pr.js needs this ----------
  // The sha must be well-formed (40 hex) or GitHub rejects the payload before
  // it checks permissions, which would mask a 403 as a 422. It does not exist,
  // so an authorised token gets 422 and no branch is ever created.
  //
  // Do NOT use the `permissions` object from GET /repos for this: on a
  // fine-grained PAT it reports the USER's rights on the repo, not the token's.
  const refs = await call('POST', `/repos/${owner}/${repo}/git/refs`, {
    ref: 'refs/heads/__prr_probe__',
    sha: '0000000000000000000000000000000000000000',
  });
  const contentsWrite = refs.status !== 403;
  console.log(`  note  ${'Contents: write'.padEnd(34)} `
    + `${contentsWrite ? 'granted' : 'NOT granted'} - only tools/create-demo-pr.js needs it`);

  const allowed = ENV.GITHUB_ALLOWED_REPOS.trim();
  console.log(`\n  note  ${'GITHUB_ALLOWED_REPOS'.padEnd(34)} ${allowed || 'empty - every repo is accepted'}`);
  if (allowed && !allowed.toLowerCase().split(',').map((s) => s.trim()).includes(target.toLowerCase())) {
    line(FAIL, 'allow-list includes target', `${target} is not in GITHUB_ALLOWED_REPOS`);
  }

  if (failures) {
    console.log(`\n${failures} check(s) failed.\n`);
    console.log('A fine-grained token has TWO separate settings. Granting access to');
    console.log('all repositories does NOT grant any permission on them.');
    console.log('');
    console.log('  GitHub -> Settings -> Developer settings -> Personal access tokens');
    console.log('        -> Fine-grained tokens -> your token -> Edit');
    console.log('');
    console.log('  1) "Repository access"       which repos        <- you set this');
    console.log('  2) "Repository permissions"  what you may DO    <- this is the one');
    console.log('         Pull requests ....... Read and write     <- REQUIRED');
    console.log('         Contents ............ Read and write     <- for create-demo-pr.js');
    console.log('');
    console.log('Expand "Repository permissions", find Pull requests in the list, and');
    console.log('change its dropdown from "No access"/"Read-only" to "Read and write".');
    console.log('');
    console.log('Alternative, if that UI keeps fighting you: create a CLASSIC token');
    console.log('(Tokens (classic) -> Generate new token) and tick the single "repo"');
    console.log('scope. It is broader than needed but works immediately.');
    console.log('\nSave, paste the token into .env, then:');
    console.log('  docker compose up -d --force-recreate n8n');
    process.exit(1);
  }
  console.log('\nAll required permissions present. The reviewer can fetch diffs and post reviews.');
})().catch((e) => { console.error(`\n${e.stack || e.message}`); process.exit(1); });
