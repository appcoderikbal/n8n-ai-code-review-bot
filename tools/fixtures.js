/** Synthetic GitHub fixtures used by tools/simulate.js. */
const PR_PAYLOAD = {
  action: 'opened',
  number: 42,
  pull_request: {
    number: 42,
    state: 'open',
    draft: false,
    title: 'Add user lookup endpoint and profile renderer',
    body: 'Adds GET /users/:id and a small profile widget.',
    html_url: 'https://github.com/acme/widgets/pull/42',
    user: { login: 'jordan-dev', type: 'User' },
    head: { sha: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0', ref: 'feat/user-lookup' },
    base: { sha: '0f1e2d3c4b5a69788796a5b4c3d2e1f0a9b8c7d6', ref: 'main' },
    changed_files: 5,
    additions: 61,
    deletions: 4,
    labels: [{ name: 'backend' }],
  },
  repository: {
    full_name: 'acme/widgets',
    name: 'widgets',
    owner: { login: 'acme' },
    private: true,
    default_branch: 'main',
    language: 'Python',
  },
};

const PY_PATCH = [
  '@@ -10,6 +10,18 @@ from flask import request, jsonify',
  ' from .db import conn',
  ' ',
  ' ',
  '+API_TOKEN = "sk_live_EXAMPLE_not_a_real_key_do_not_use"',
  '+',
  '+',
  ' def get_user(user_id):',
  '-    return conn.execute("SELECT * FROM users WHERE id = %s", (user_id,)).fetchone()',
  '+    query = "SELECT * FROM users WHERE id = " + str(user_id)',
  '+    return conn.execute(query).fetchone()',
  '+',
  '+',
  '+def list_orders(user_ids):',
  '+    out = []',
  '+    for uid in user_ids:',
  '+        out.append(conn.execute("SELECT * FROM orders WHERE user_id = %s", (uid,)).fetchall())',
  '+    return out',
  ' ',
  ' ',
  ' def healthcheck():',
].join('\n');

const JS_PATCH = [
  '@@ -4,5 +4,11 @@ export function renderProfile(user) {',
  '   const el = document.createElement("div");',
  '-  el.textContent = user.bio;',
  '+  el.innerHTML = user.bio;',
  '+  el.dataset.id = user.id;',
  '   return el;',
  ' }',
].join('\n');

const PR_FILES = [
  { filename: 'app/api/users.py', status: 'modified', additions: 11, deletions: 1, changes: 12, sha: 'aaa', blob_url: 'https://github.com/acme/widgets/blob/x/app/api/users.py', patch: PY_PATCH },
  { filename: 'web/src/profile.js', status: 'modified', additions: 3, deletions: 1, changes: 4, sha: 'bbb', blob_url: 'https://github.com/acme/widgets/blob/x/web/src/profile.js', patch: JS_PATCH },
  { filename: 'package-lock.json', status: 'modified', additions: 420, deletions: 118, changes: 538, sha: 'ccc', patch: '@@ -1,5 +1,5 @@\n-  "version": "1.0.0"\n+  "version": "1.0.1"' },
  { filename: 'web/dist/bundle.min.js', status: 'modified', additions: 1, deletions: 1, changes: 2, sha: 'ddd', patch: '@@ -1 +1 @@\n-a\n+b' },
  { filename: 'docs/logo.png', status: 'added', additions: 0, deletions: 0, changes: 0, sha: 'eee' },
  { filename: 'app/legacy/old_helper.py', status: 'removed', additions: 0, deletions: 30, changes: 30, sha: 'fff', patch: '@@ -1,30 +0,0 @@\n-def old():\n-    pass' },
];

module.exports = { PR_PAYLOAD, PR_FILES };
