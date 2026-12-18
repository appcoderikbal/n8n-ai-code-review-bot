#!/usr/bin/env node
/**
 * Open a demo pull request containing deliberately planted defects, so there is
 * something real for the reviewer to review.
 *
 *   node tools/create-demo-pr.js <owner/repo> [--branch name] [--dry-run]
 *
 * It adds four files: two with genuine, classic defects, and two that the
 * deterministic filter must silently drop (a lockfile and a minified bundle).
 * A good run reviews exactly 2 of 4 files.
 *
 * Everything is reversible: close the PR and delete the branch.
 * Secret-like strings are obviously fake so GitHub secret scanning stays quiet.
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

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const positional = args.filter((a) => !a.startsWith('--'));
const repoArg = positional[0];
if (!repoArg || !/^[^/]+\/[^/]+$/.test(repoArg)) {
  console.error('usage: node tools/create-demo-pr.js <owner/repo> [--branch name] [--dry-run]');
  process.exit(1);
}
const bIdx = args.indexOf('--branch');
const BRANCH = bIdx !== -1 ? args[bIdx + 1] : 'prr-demo/insecure-user-endpoint';

const api = async (method, p, body) => {
  const res = await fetch(`https://api.github.com${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'prr-demo-pr',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const need = res.headers.get('x-accepted-github-permissions');
    throw new Error(`${method} ${p} -> ${res.status} ${json.message || ''}`
      + (need ? `\n  required permission: ${need}` : ''));
  }
  return json;
};
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

// Payload lives in build-tmp/, written by the staging step. Keeping it on disk
// rather than inline means the planted defects are reviewable in a real file.
const STAGE = path.join(__dirname, '..', 'build-tmp');
const FILES = [
  { target: 'app/api/users.py',         src: 'users.py',      note: 'reviewed' },
  { target: 'app/utils/validators.py',  src: 'validators.py', note: 'reviewed' },
  { target: 'poetry.lock',              src: 'poetry.lock',   note: 'filtered: lockfile' },
  { target: 'static/js/vendor.min.js',  src: 'vendor.min.js', note: 'filtered: minified' },
];

(async () => {
  const [owner, repo] = repoArg.split('/');
  const info = await api('GET', `/repos/${owner}/${repo}`);
  const base = info.default_branch;
  console.log(`repo    ${info.full_name}  (base: ${base})`);
  console.log(`branch  ${BRANCH}`);
  for (const f of FILES) {
    const bytes = fs.statSync(path.join(STAGE, f.src)).size;
    console.log(`  + ${f.target.padEnd(30)} ${String(bytes).padStart(6)} bytes   ${f.note}`);
  }
  if (flags.has('--dry-run')) { console.log('\n--dry-run: nothing created.'); return; }

  const baseRef = await api('GET', `/repos/${owner}/${repo}/git/ref/heads/${base}`);
  console.log(`\nbase sha ${baseRef.object.sha.slice(0, 10)}`);

  try {
    await api('POST', `/repos/${owner}/${repo}/git/refs`,
      { ref: `refs/heads/${BRANCH}`, sha: baseRef.object.sha });
    console.log('branch created');
  } catch (e) {
    if (!/Reference already exists/.test(e.message)) throw e;
    console.log('branch already exists, reusing');
  }

  for (const f of FILES) {
    const content = fs.readFileSync(path.join(STAGE, f.src), 'utf8');
    let sha;
    try {
      const existing = await api('GET', `/repos/${owner}/${repo}/contents/${f.target}?ref=${BRANCH}`);
      sha = existing.sha;
    } catch (_) { /* new file */ }
    await api('PUT', `/repos/${owner}/${repo}/contents/${f.target}`, {
      message: `demo: add ${f.target}`,
      content: b64(content),
      branch: BRANCH,
      ...(sha ? { sha } : {}),
    });
    console.log(`  committed ${f.target}`);
  }

  const body = [
    'Demo pull request for the autonomous code reviewer.',
    '',
    'Contains deliberately planted defects so the reviewer has something real to find:',
    '',
    '| File | Planted |',
    '|---|---|',
    '| `app/api/users.py` | hardcoded API token, SQL string concatenation, MD5 for a cache key, mutable default argument, swallowed exception |',
    '| `app/utils/validators.py` | `shell=True` command injection, `eval` on input, `random` for a reset token, path traversal on a filename |',
    '| `poetry.lock` | nothing - must be filtered out before any model call |',
    '| `static/js/vendor.min.js` | nothing - must be filtered out before any model call |',
    '',
    'A correct run reviews **2 of 4** files.',
    '',
    'Secret-like strings are fake placeholders.',
  ].join('\n');

  const pr = await api('POST', `/repos/${owner}/${repo}/pulls`, {
    title: 'Demo: add user lookup endpoints and validation helpers',
    head: BRANCH,
    base,
    body,
    draft: false,
  });

  console.log(`\nPR #${pr.number} created`);
  console.log(`  ${pr.html_url}`);
  console.log(`\nReview it:`);
  console.log(`  node tools/trigger-local.js ${owner}/${repo} ${pr.number}`);
  console.log(`\nClean up when done:`);
  console.log(`  close the PR on GitHub, then delete the branch '${BRANCH}'`);
})().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
