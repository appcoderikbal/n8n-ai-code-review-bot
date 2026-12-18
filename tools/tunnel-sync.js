#!/usr/bin/env node
/**
 * Re-point everything at the current Cloudflare quick-tunnel URL.
 *
 *   node tools/tunnel-sync.js <owner/repo>
 *
 * A free quick tunnel gets a brand new hostname every time the cloudflared
 * container restarts, which silently breaks the GitHub webhook: deliveries go
 * red and no review ever runs. This reads the live URL from the container log,
 * rewrites .env, recreates n8n so it advertises the right base URL, then
 * creates or updates the repository webhook to match.
 *
 * Run it after every `docker compose up`.
 */
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ENV_PATH = path.join(ROOT, '.env');
const repoArg = process.argv[2];
if (!repoArg || !/^[^/]+\/[^/]+$/.test(repoArg)) {
  console.error('usage: node tools/tunnel-sync.js <owner/repo>');
  process.exit(1);
}
const [owner, repo] = repoArg.split('/');
const sh = (cmd) => execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const readEnv = () => {
  const e = {};
  for (const l of fs.readFileSync(ENV_PATH, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(l.trim());
    if (m) e[m[1]] = m[2];
  }
  return e;
};

// --- 1. current tunnel hostname --------------------------------------------
let logs = '';
try { logs = sh('docker compose logs cloudflared'); } catch (e) { logs = ''; }
const urls = logs.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g) || [];
if (!urls.length) {
  console.error('No trycloudflare URL in the cloudflared logs.');
  console.error('Start it first:  docker compose --profile tunnel up -d cloudflared');
  process.exit(1);
}
const url = urls[urls.length - 1];
const host = url.replace('https://', '');
console.log(`tunnel   ${url}`);

// --- 2. rewrite .env, recreate n8n -----------------------------------------
const before = readEnv();
if (before.WEBHOOK_URL === url) {
  console.log('env      already current, skipping n8n restart');
} else {
  let env = fs.readFileSync(ENV_PATH, 'utf8');
  env = env.replace(/^WEBHOOK_URL=.*$/m, `WEBHOOK_URL=${url}`)
    .replace(/^N8N_HOST=.*$/m, `N8N_HOST=${host}`)
    .replace(/^N8N_PROTOCOL=.*$/m, 'N8N_PROTOCOL=https');
  fs.writeFileSync(ENV_PATH, env);
  console.log(`env      updated (was ${before.WEBHOOK_URL || 'unset'})`);
  console.log('n8n      recreating so it advertises the new base URL...');
  sh('docker compose up -d --force-recreate n8n');
}

const ENV = readEnv();
const hookUrl = `${url}/webhook/github-pr-review`;
const gh = async (method, p, body) => {
  const res = await fetch(`https://api.github.com${p}`, {
    method,
    headers: {
      Authorization: `Bearer ${ENV.GITHUB_TOKEN}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'prr-tunnel-sync',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
};

(async () => {
  // --- 3. wait for n8n to answer through the tunnel -------------------------
  process.stdout.write('n8n      waiting for health via tunnel');
  let ok = false;
  for (let i = 0; i < 40; i += 1) {
    try {
      const r = await fetch(`${url}/healthz`);
      if (r.ok) { ok = true; break; }
    } catch (_) { /* still starting */ }
    process.stdout.write('.');
    await new Promise((r) => setTimeout(r, 3000));
  }
  console.log(ok ? ' ok' : ' TIMED OUT');
  if (!ok) { console.error('n8n is not reachable through the tunnel.'); process.exit(1); }

  // --- 4. create or update the repository webhook ---------------------------
  const list = await gh('GET', `/repos/${owner}/${repo}/hooks`);
  if (list.status !== 200) {
    console.error(`GitHub ${list.status}: ${list.json.message}`);
    process.exit(1);
  }
  const mine = list.json.find((h) => (h.config.url || '').includes('/webhook/github-pr-review'));
  const config = { url: hookUrl, content_type: 'json', secret: ENV.GITHUB_WEBHOOK_SECRET, insecure_ssl: '0' };

  let hook;
  if (mine) {
    const r = await gh('PATCH', `/repos/${owner}/${repo}/hooks/${mine.id}`,
      { active: true, events: ['pull_request'], config });
    if (r.status !== 200) { console.error(`GitHub ${r.status}: ${r.json.message}`); process.exit(1); }
    hook = r.json;
    console.log(`webhook  updated #${hook.id}`);
  } else {
    const r = await gh('POST', `/repos/${owner}/${repo}/hooks`,
      { name: 'web', active: true, events: ['pull_request'], config });
    if (r.status !== 201) { console.error(`GitHub ${r.status}: ${r.json.message}`); process.exit(1); }
    hook = r.json;
    console.log(`webhook  created #${hook.id}`);
  }

  // --- 5. prove the whole path works ----------------------------------------
  const ping = await gh('POST', `/repos/${owner}/${repo}/hooks/${hook.id}/pings`);
  console.log(`ping     requested (HTTP ${ping.status})`);
  await new Promise((r) => setTimeout(r, 6000));
  const del = await gh('GET', `/repos/${owner}/${repo}/hooks/${hook.id}/deliveries?per_page=3`);
  const last = Array.isArray(del.json) ? del.json[0] : null;
  if (last) console.log(`delivery ${last.event} -> ${last.status} (${last.status_code})`);

  const allowed = (ENV.GITHUB_ALLOWED_REPOS || '').toLowerCase().split(',').map((s) => s.trim());
  if (ENV.GITHUB_ALLOWED_REPOS && !allowed.includes(repoArg.toLowerCase())) {
    console.log(`\nWARNING  ${repoArg} is not in GITHUB_ALLOWED_REPOS - deliveries will be rejected.`);
  }
  console.log(`\nReady. Open a PR in ${repoArg} and it will be reviewed automatically.`);
  console.log(`Editor: ${url}  (or http://localhost:5678)`);
})().catch((e) => { console.error(`\n${e.message}`); process.exit(1); });
