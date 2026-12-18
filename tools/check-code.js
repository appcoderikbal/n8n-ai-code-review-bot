/**
 * Syntax-checks every n8n Code-node source the same way n8n does: by compiling
 * it as the body of an AsyncFunction. This permits top-level await, which
 * `node --check` rejects.
 *
 *   node tools/check-code.js
 */
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'src', 'code');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const sandboxGlobals = ['$input', '$json', '$env', '$execution', '$', '$workflow', '$now', '$items'];

let failed = 0;
for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort()) {
  const src = fs.readFileSync(path.join(dir, file), 'utf8');
  try {
    new AsyncFunction(...sandboxGlobals, src);
    console.log(`ok    ${file}  (${src.length} bytes)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${file}: ${err.message}`);
  }
}
process.exit(failed ? 1 : 0);
