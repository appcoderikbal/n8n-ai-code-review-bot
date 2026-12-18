/**
 * NODE: Verify Signature and Route   (Code, run once for all items)
 * ---------------------------------------------------------------------------
 * 1. Recomputes the GitHub HMAC-SHA256 signature over the RAW request bytes.
 * 2. Parses the payload and decides whether this delivery deserves a review.
 * 3. Emits one normalised context item that every downstream node reads from.
 *
 * Never throws on untrusted input: a malformed or unsigned delivery must return
 * a clean "rejected" item, not an execution failure (which would page on-call).
 */

const env = (k, d = '') => (($env && $env[k] != null ? String($env[k]) : '') || d);
const flag = (k, d = false) => {
  const v = env(k, d ? 'true' : 'false').toLowerCase();
  return v === 'true' || v === '1' || v === 'yes';
};

const SECRET = env('GITHUB_WEBHOOK_SECRET').trim();
const ALLOWED_REPOS = env('GITHUB_ALLOWED_REPOS')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const REVIEWABLE_ACTIONS = new Set(['opened', 'synchronize', 'reopened', 'ready_for_review']);

const item = $input.first();
const headers = item.json.headers || {};
const hdr = (n) => headers[n] || headers[n.toLowerCase()] || '';

const event = hdr('x-github-event');
const delivery = hdr('x-github-delivery');
const signature = hdr('x-hub-signature-256');

// --- raw body recovery ------------------------------------------------------
// The Webhook node runs with rawBody=true, so the exact bytes GitHub signed are
// in binary.data. Falling back to a re-serialised JSON body would change key
// order and whitespace, which breaks HMAC - so that path is marked unverifiable.
function b64ToBytes(b64) {
  if (typeof globalThis.Buffer !== 'undefined') return new Uint8Array(globalThis.Buffer.from(b64, 'base64'));
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

let rawBytes = null;
let rawText = '';
let rawBodyAvailable = false;
const bin = item.binary && item.binary.data;
if (bin && bin.data) {
  rawBytes = b64ToBytes(bin.data);
  rawText = new TextDecoder('utf-8').decode(rawBytes);
  rawBodyAvailable = true;
} else {
  rawText = typeof item.json.body === 'string'
    ? item.json.body
    : JSON.stringify(item.json.body == null ? {} : item.json.body);
  rawBytes = new TextEncoder().encode(rawText);
}

// --- HMAC-SHA256 -------------------------------------------------------------
// n8n's task-runner sandbox exposes neither the WebCrypto global nor, reliably,
// require('crypto') - NODE_FUNCTION_ALLOW_BUILTIN only applies to some runner
// modes. Rather than depend on deployment configuration for a security control,
// SHA-256 is implemented here. It is ~50 lines, has no dependencies, and is
// verified against Node's own createHmac in tools/simulate.js.
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(bytes) {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const bitLen = bytes.length * 8;
  const padded = new Uint8Array((((bytes.length + 8) >> 6) + 1) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 4, bitLen >>> 0, false);
  dv.setUint32(padded.length - 8, Math.floor(bitLen / 4294967296), false);

  const w = new Uint32Array(64);
  const rotr = (x, n) => (x >>> n) | (x << (32 - n));

  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  new DataView(out.buffer).setUint32(0, h[0], false);
  for (let i = 0; i < 8; i += 1) new DataView(out.buffer).setUint32(i * 4, h[i], false);
  return out;
}

/** RFC 2104 HMAC-SHA256. Returns lowercase hex. */
function hmacSha256Hex(keyStr, msgBytes) {
  const BLOCK = 64;
  let key = new TextEncoder().encode(keyStr);
  if (key.length > BLOCK) key = sha256(key);

  const ipad = new Uint8Array(BLOCK);
  const opad = new Uint8Array(BLOCK);
  for (let i = 0; i < BLOCK; i += 1) {
    const kb = i < key.length ? key[i] : 0;
    ipad[i] = kb ^ 0x36;
    opad[i] = kb ^ 0x5c;
  }

  const inner = new Uint8Array(BLOCK + msgBytes.length);
  inner.set(ipad); inner.set(msgBytes, BLOCK);
  const innerHash = sha256(inner);

  const outer = new Uint8Array(BLOCK + 32);
  outer.set(opad); outer.set(innerHash, BLOCK);

  return Array.from(sha256(outer)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Length-independent, constant-time-ish comparison. */
function timingSafeEqual(a, b) {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}

const reject = (reason, extra = {}) => [{
  json: {
    verified: false, shouldReview: false, reason, event, delivery,
    receivedAt: Date.now(), executionId: $execution.id, ...extra,
  },
}];

// --- 1. signature -----------------------------------------------------------
let verified = false;
let signatureMode = 'enforced';

if (!SECRET) {
  // Dev escape hatch. Loud, deliberate, and recorded on the item.
  verified = true;
  signatureMode = 'skipped-no-secret-configured';
} else if (!signature.startsWith('sha256=')) {
  return reject('missing_signature');
} else if (!rawBodyAvailable) {
  return reject('raw_body_unavailable_cannot_verify');
} else {
  const expected = `sha256=${hmacSha256Hex(SECRET, rawBytes)}`;
  verified = timingSafeEqual(expected, signature);
  if (!verified) return reject('invalid_signature');
}

// --- 2. payload -------------------------------------------------------------
let payload;
try {
  payload = JSON.parse(rawText);
} catch (e) {
  return reject('unparseable_json', { verified: true, signatureMode });
}

if (event === 'ping') {
  return [{
    json: {
      verified: true, shouldReview: false, reason: 'ping', event, delivery,
      zen: payload.zen || '', signatureMode,
      receivedAt: Date.now(), executionId: $execution.id,
    },
  }];
}
if (event !== 'pull_request') return reject('unsupported_event', { verified: true, signatureMode });

const action = payload.action || '';
const pr = payload.pull_request || {};
const repo = payload.repository || {};
const repoFullName = repo.full_name || '';
const base = { verified: true, signatureMode, event, delivery, action, repoFullName,
  prNumber: pr.number || 0, receivedAt: Date.now(), executionId: $execution.id };

// --- 3. deterministic gating ------------------------------------------------
if (!REVIEWABLE_ACTIONS.has(action)) {
  return [{ json: { ...base, shouldReview: false, reason: `action_not_reviewable:${action}` } }];
}
if (ALLOWED_REPOS.length && !ALLOWED_REPOS.includes(repoFullName.toLowerCase())) {
  return [{ json: { ...base, shouldReview: false, reason: 'repo_not_allowlisted' } }];
}
if (pr.state !== 'open') {
  return [{ json: { ...base, shouldReview: false, reason: 'pr_not_open' } }];
}
if (pr.draft && action !== 'ready_for_review' && !flag('REVIEW_DRAFT_PRS')) {
  return [{ json: { ...base, shouldReview: false, reason: 'draft_pr' } }];
}
const author = (pr.user || {}).login || 'unknown';
const isBot = (pr.user || {}).type === 'Bot' || /\[bot\]$/i.test(author);
if (isBot && !flag('REVIEW_BOT_PRS')) {
  return [{ json: { ...base, shouldReview: false, reason: 'bot_authored_pr' } }];
}

// --- 4. normalised review context ------------------------------------------
const truncate = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}\n...[truncated]` : (s || ''));

return [{
  json: {
    ...base,
    shouldReview: true,
    reason: 'accepted',

    owner: (repo.owner || {}).login || repoFullName.split('/')[0] || '',
    repo: repo.name || repoFullName.split('/')[1] || '',
    defaultBranch: repo.default_branch || 'main',
    isPrivate: !!repo.private,
    language: repo.language || '',

    prTitle: pr.title || '',
    prBody: truncate(pr.body, 1500),
    prAuthor: author,
    prUrl: pr.html_url || '',
    isDraft: !!pr.draft,
    headSha: (pr.head || {}).sha || '',
    headRef: (pr.head || {}).ref || '',
    baseSha: (pr.base || {}).sha || '',
    baseRef: (pr.base || {}).ref || '',
    changedFiles: pr.changed_files || 0,
    additions: pr.additions || 0,
    deletions: pr.deletions || 0,
    labels: (pr.labels || []).map((l) => l.name),
  },
}];
