/**
 * NODE: Filter Reviewable Files   (Code, run once for all items)
 * ---------------------------------------------------------------------------
 * Deterministic pre-filter. This node is the single biggest lever on both cost
 * and signal-to-noise: nothing an LLM can do makes a review of package-lock.json
 * useful, and every skipped file is free latency and free tokens.
 *
 * It also parses each unified diff hunk to produce:
 *   - annotatedPatch : every line prefixed with its NEW-file line number
 *   - validLines     : the exact set of lines GitHub will accept an inline
 *                      review comment on (added lines on the RIGHT side)
 * Without validLines, GitHub rejects the whole review with HTTP 422.
 */

const ctx = $('Verify Signature and Route').first().json;
const env = (k, d = '') => (($env && $env[k] != null ? String($env[k]) : '') || d);
const num = (k, d) => { const n = Number(env(k, String(d))); return Number.isFinite(n) ? n : d; };

const MAX_FILES = num('REVIEW_MAX_FILES', 25);
const MAX_PATCH_CHARS = num('REVIEW_MAX_PATCH_CHARS', 24000);

// --- deny-lists -------------------------------------------------------------
const LOCKFILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'npm-shrinkwrap.json', 'bun.lockb',
  'composer.lock', 'gemfile.lock', 'poetry.lock', 'pipfile.lock', 'cargo.lock',
  'go.sum', 'mix.lock', 'gradle.lockfile', 'packages.lock.json', 'podfile.lock',
  'flake.lock', '.terraform.lock.hcl', 'pdm.lock', 'uv.lock', 'conan.lock',
]);

const BINARY_EXT = new Set([
  'png','jpg','jpeg','gif','bmp','ico','webp','tiff','svg','avif','heic',
  'pdf','zip','gz','tgz','tar','bz2','xz','7z','rar','jar','war','ear','class',
  'exe','dll','so','dylib','a','o','bin','wasm','pyc','pyo','pyd','node',
  'woff','woff2','ttf','eot','otf','mp3','mp4','mov','avi','mkv','webm','wav','flac',
  'psd','ai','sketch','fig','xd','blend','db','sqlite','sqlite3','parquet','avro',
  'xls','xlsx','doc','docx','ppt','pptx','onnx','pt','pth','h5','pkl','joblib','safetensors',
]);

const GENERATED_SUFFIX = [
  '.min.js', '.min.css', '.min.mjs', '.map', '.bundle.js', '.chunk.js',
  '.generated.ts', '.generated.js', '.gen.go', '.pb.go', '_pb2.py', '_pb2_grpc.py',
  '.pb.ts', '.g.dart', '.freezed.dart', '.g.cs', '.designer.cs', '.snap',
  '.lock', '-lock.json', '.tsbuildinfo', '.d.ts.map',
];

const DENY_SEGMENTS = [
  'node_modules', 'vendor', 'bower_components', 'dist', 'build', 'out', '.next',
  '.nuxt', '.svelte-kit', '.output', 'coverage', '.venv', 'venv', 'env',
  'site-packages', '__pycache__', '.mypy_cache', '.pytest_cache', '.tox',
  'target', 'bin', 'obj', 'pods', '.terraform', '.gradle', '.idea', '.vscode',
  '__snapshots__', '__generated__', 'generated', 'third_party', 'externals',
];

const LANGUAGES = {
  py: 'Python', pyi: 'Python', js: 'JavaScript', jsx: 'JavaScript (React)',
  mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript (React)',
  go: 'Go', rb: 'Ruby', java: 'Java', kt: 'Kotlin', kts: 'Kotlin', scala: 'Scala',
  php: 'PHP', cs: 'C#', c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++',
  rs: 'Rust', swift: 'Swift', m: 'Objective-C', dart: 'Dart', ex: 'Elixir',
  exs: 'Elixir', erl: 'Erlang', clj: 'Clojure', hs: 'Haskell', lua: 'Lua',
  r: 'R', pl: 'Perl', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell',
  sql: 'SQL', vue: 'Vue SFC', svelte: 'Svelte', html: 'HTML', css: 'CSS',
  scss: 'SCSS', tf: 'Terraform', yml: 'YAML', yaml: 'YAML', json: 'JSON',
  toml: 'TOML', dockerfile: 'Dockerfile', graphql: 'GraphQL', proto: 'Protobuf',
};

// Style guide hint injected into the user prompt, per language family.
const STYLE_GUIDE = {
  Python: 'PEP 8 / PEP 257, type hints on public functions, no bare except, no mutable default args.',
  JavaScript: 'ESLint recommended + eslint-plugin-security: no var, strict equality, no floating promises.',
  TypeScript: 'ESLint + @typescript-eslint: no implicit any, explicit return types on exports, no non-null assertions on untrusted data.',
  Go: 'Effective Go + golangci-lint: wrapped errors, no ignored error returns, context propagation.',
  SQL: 'Parameterised statements only; explicit column lists; index-bearing predicates.',
};

const lower = (s) => String(s || '').toLowerCase();
const basename = (p) => p.split('/').pop() || p;
const extOf = (p) => { const b = lower(basename(p)); const i = b.lastIndexOf('.'); return i > 0 ? b.slice(i + 1) : ''; };

/** @returns {string|null} skip reason, or null when the file should be reviewed. */
function skipReason(f) {
  const p = f.filename || '';
  const lp = lower(p);
  const bn = lower(basename(p));

  // Classify by identity BEFORE by payload, so the skip reason tells you why a
  // file is uninteresting rather than merely that GitHub sent no patch for it.
  if (f.status === 'removed') return 'deleted';
  if (LOCKFILES.has(bn)) return 'lockfile';
  if (BINARY_EXT.has(extOf(p))) return 'binary_asset';
  if (GENERATED_SUFFIX.some((s) => lp.endsWith(s))) return 'generated_or_minified';
  if (lp.split('/').slice(0, -1).some((seg) => DENY_SEGMENTS.includes(seg))) return 'vendored_or_build_artifact';
  if (f.status === 'renamed' && !f.patch) return 'renamed_without_changes';
  if (!f.patch) return 'no_patch_binary_or_too_large';
  if ((f.additions || 0) === 0) return 'deletions_only';
  // Note: dotfiles such as .env or .npmrc are deliberately NOT skipped - a
  // committed credential file is one of the highest-value findings there is.
  if ((f.changes || 0) > 3000) return 'change_too_large';
  return null;
}

/**
 * Walks a unified diff and rebuilds NEW-file line numbers from the hunk headers.
 *
 *   @@ -oldStart,oldCount +newStart,newCount @@ optional section heading
 *
 * Returns the annotated text handed to the model plus the set of line numbers
 * GitHub will accept an inline comment on (added lines, RIGHT side).
 */
function annotatePatch(patch, maxChars) {
  const out = [];
  const validLines = [];
  let newLine = 0;
  let truncated = false;
  let chars = 0;
  let added = 0;

  for (const raw of patch.split('\n')) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      newLine = parseInt(hunk[1], 10);
      out.push(`      ${raw}`);
      chars += raw.length + 7;
      continue;
    }
    if (raw.startsWith('\\')) continue;            // "\ No newline at end of file"

    let rendered;
    if (raw.startsWith('+')) {
      rendered = `${String(newLine).padStart(5, ' ')} + ${raw.slice(1)}`;
      validLines.push(newLine);
      newLine += 1;
      added += 1;
    } else if (raw.startsWith('-')) {
      rendered = `      - ${raw.slice(1)}`;
    } else {
      rendered = `${String(newLine).padStart(5, ' ')}   ${raw.slice(1)}`;
      newLine += 1;
    }

    if (chars + rendered.length > maxChars) { truncated = true; break; }
    out.push(rendered);
    chars += rendered.length + 1;
  }

  if (truncated) out.push('      [... diff truncated for token budget; review the visible hunks only ...]');
  return { annotated: out.join('\n'), validLines, truncated, addedLineCount: added };
}

// --- main ------------------------------------------------------------------
const incoming = $input.all().map((i) => i.json).filter((f) => f && f.filename);
const reviewable = [];
const skipped = [];

for (const f of incoming) {
  const reason = skipReason(f);
  if (reason) { skipped.push({ path: f.filename, reason, changes: f.changes || 0 }); continue; }
  reviewable.push(f);
}

// Risk-first ordering, so that if MAX_FILES truncates the batch we drop the
// least interesting files rather than an arbitrary tail.
const RISK_HINT = /(auth|login|session|token|secret|crypt|password|admin|permission|role|payment|billing|sql|query|api|route|controller|handler|middleware|upload|deserial|exec|shell)/i;
reviewable.sort((a, b) => {
  const score = (f) => (RISK_HINT.test(f.filename) ? 1000 : 0) + Math.min(f.changes || 0, 500);
  return score(b) - score(a);
});

const overflow = reviewable.slice(MAX_FILES);
for (const f of overflow) skipped.push({ path: f.filename, reason: 'file_cap_reached', changes: f.changes || 0 });
const selected = reviewable.slice(0, MAX_FILES);

const stats = {
  filesChanged: incoming.length,
  filesReviewed: selected.length,
  filesSkipped: skipped.length,
  skipped,
};

// Sentinel item so the "nothing to review" path still reaches the gatekeeper,
// still posts a short summary, and still records metrics.
if (selected.length === 0) {
  return [{ json: { reviewable: false, ctx, stats, index: 0, total: 0 } }];
}

return selected.map((f, i) => {
  const ext = extOf(f.filename);
  const language = LANGUAGES[ext] || LANGUAGES[lower(basename(f.filename))] || 'Unknown';
  const family = language.split(' ')[0];
  const { annotated, validLines, truncated, addedLineCount } =
    annotatePatch(f.patch, MAX_PATCH_CHARS);

  return {
    json: {
      reviewable: true,
      index: i + 1,
      total: selected.length,
      path: f.filename,
      previousPath: f.previous_filename || '',
      status: f.status,
      additions: f.additions || 0,
      deletions: f.deletions || 0,
      changes: f.changes || 0,
      sha: f.sha || '',
      blobUrl: f.blob_url || '',
      language,
      styleGuide: STYLE_GUIDE[family] || 'Idiomatic, readable code with clear separation of concerns.',
      annotatedPatch: annotated,
      validLines,
      addedLineCount,
      truncated,
      ctx,
      stats,
    },
  };
});
