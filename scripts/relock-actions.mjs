// Regenerates .github/workflows/actions.lock, keyed by commit, and leaves every workflow file as it is.
// `gh actions-lock` rewrites each `uses:` line to a tag and keys the lockfile by tag. This runs it on a scratch copy of
// .github (the workflows here are never touched), then re-keys every entry by the commit the tool resolved, which is
// what the workflows' full-SHA pins say. The keys come from the lockfile's own `commit:` fields, not from comments in the
// workflows, so a bump to a ref commented `# 4.1`, or to one with no comment, locks the same way. Run it from the
// repository root after changing an action:
//   node scripts/relock-actions.mjs
// The extension must be installed at the version zizmor.yml pins (`gh extension install github/gh-actions-lock --pin ...`).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Takes the lockfile text `gh actions-lock` wrote and returns it keyed by commit: `owner/repo@<ref>` becomes
// `owner/repo@<sha>` everywhere (workflow lists, dependency keys, `uses:` lists); repeated entries collapse to one.
export function rekey(text) {
  const lines = text.split('\n');
  const at = lines.indexOf('dependencies:');
  const first = lines.indexOf('workflows:');
  if (at < 0 || first < 0) throw new Error('the lockfile has no workflows: or dependencies: section');
  const body = lines.slice(at + 1).filter((l) => l !== '');

  // The commit each dependency key resolved to.
  const sha = new Map();
  let key = null;
  for (const line of body) {
    const k = /^ {4}'(.+)':$/.exec(line);
    if (k) key = k[1];
    const c = /^ {8}commit: 'sha1-([0-9a-f]{40})'$/.exec(line);
    if (c && key) sha.set(key, c[1]);
  }
  const rename = (name) => {
    const s = sha.get(name);
    return s ? `${name.slice(0, name.lastIndexOf('@'))}@${s}` : name;
  };

  // Blocks of the dependencies section, re-keyed; the first of two with one key wins.
  const blocks = new Map();
  let current = null;
  for (const line of body) {
    const k = /^ {4}'(.+)':$/.exec(line);
    if (k) {
      const name = rename(k[1]);
      current = blocks.has(name) ? [] : blocks.set(name, [`    '${name}':`]).get(name);
      continue;
    }
    const u = /^( {12}- )'(.+)'$/.exec(line);
    current?.push(u ? `${u[1]}'${rename(u[2])}'` : line);
  }

  // The workflows section: each list re-keyed, sorted, without repeats.
  const wf = [];
  let list = null;
  const flush = () => list && wf.push(list.name, ...[...new Set(list.items)].sort());
  for (const line of lines.slice(first + 1, at)) {
    const i = /^ {8}- '(.+)'$/.exec(line);
    if (/^ {4}'.+':$/.test(line)) {
      flush();
      list = { name: line, items: [] };
    } else if (i && list) list.items.push(`        - '${rename(i[1])}'`);
  }
  flush();

  const sorted = [...blocks.keys()].sort().flatMap((k) => blocks.get(k));
  return [...lines.slice(0, first + 1), ...wf, 'dependencies:', ...sorted, ''].join('\n');
}

function main() {
  const lock = '.github/workflows/actions.lock';
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relock-'));
  try {
    fs.cpSync('.github', path.join(scratch, '.github'), { recursive: true });
    fs.rmSync(path.join(scratch, lock), { force: true });
    execFileSync('gh', ['actions-lock', '--no-interactive'], {
      stdio: 'inherit',
      cwd: scratch,
      env: { ...process.env, GH_ACTIONS_LOCK_REPO_ROOT: scratch },
    });
    fs.writeFileSync(lock, rekey(fs.readFileSync(path.join(scratch, lock), 'utf8')));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  execFileSync('gh', ['actions-lock', '--verify', '--no-interactive'], { stdio: 'inherit' });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
