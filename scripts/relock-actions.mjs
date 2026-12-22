// Regenerates .github/workflows/actions.lock with the full-SHA pins and version comments of the workflows kept.
// `gh actions-lock` rewrites every `uses:` line to a tag and keys the lockfile by tag, so this runs it, puts the workflow
// text back, and re-keys the lockfile by the pinned commit. Run it from the repository root after changing an action:
//   node scripts/relock-actions.mjs
// The extension must be installed at the version zizmor.yml pins (`gh extension install github/gh-actions-lock --pin ...`).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const dir = '.github/workflows';
const lock = `${dir}/actions.lock`;
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.yml'));
const original = new Map(files.map((f) => [f, fs.readFileSync(`${dir}/${f}`, 'utf8')]));

// owner/repo@tag -> owner/repo@sha, from the `uses: owner/repo[/path]@sha # tag` lines.
const bySha = new Map();
for (const text of original.values()) {
  for (const m of text.matchAll(/uses:\s*([\w.-]+\/[\w.-]+)(?:\/[\w./-]+)?@([0-9a-f]{40})\s*#\s*(v[\w.]+)/g)) {
    bySha.set(`${m[1]}@${m[3]}`, `${m[1]}@${m[2]}`);
  }
}

try {
  execFileSync('gh', ['actions-lock', '--no-interactive'], { stdio: 'inherit' });
} finally {
  for (const [f, text] of original) fs.writeFileSync(`${dir}/${f}`, text);
}

let text = fs.readFileSync(lock, 'utf8');
for (const [tag, sha] of bySha) text = text.split(`'${tag}'`).join(`'${sha}'`);

// Re-keying can leave one dependency block twice (a tag and its SHA were both locked); keep the first.
const lines = text.split('\n');
const at = lines.indexOf('dependencies:');
const seen = new Set();
let skip = false;
const out = lines.slice(0, at + 1);
for (const line of lines.slice(at + 1)) {
  if (/^ {4}'/.test(line)) {
    skip = seen.has(line);
    seen.add(line);
  }
  if (!skip) out.push(line);
}
fs.writeFileSync(lock, out.join('\n'));
execFileSync('gh', ['actions-lock', '--verify', '--no-interactive'], { stdio: 'inherit' });
