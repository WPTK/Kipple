// node --test scripts/relock-actions.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rekey } from './relock-actions.mjs';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const C = 'c'.repeat(40);

// What `gh actions-lock` writes: tag-keyed entries, plus one already keyed by commit (a transitive dependency).
const written = `# header
version: 'v0.0.3'
workflows:
    '.github/workflows/ci.yml':
        - 'zed/tool@v2'
        - 'acme/one@v4.1'
        - 'acme/two@${C}'
    '.github/workflows/x.yml':
        - 'acme/one@v4.1'
dependencies:
    'acme/one@v4.1':
        ref: 'v4.1'
        commit: 'sha1-${A}'
        owner_id: 1
        repo_id: 2
        uses:
            - 'acme/two@${C}'
    'acme/one@${A}':
        ref: 'v4.1'
        commit: 'sha1-${A}'
        owner_id: 1
        repo_id: 2
    'acme/two@${C}':
        ref: 'v1.0.0'
        commit: 'sha1-${C}'
        owner_id: 1
        repo_id: 3
    'zed/tool@v2':
        ref: 'v2'
        commit: 'sha1-${B}'
        owner_id: 4
        repo_id: 5
`;

test('every key becomes owner/repo@commit, whatever the ref looked like', () => {
  const out = rekey(written);
  assert.ok(!/@v\d/.test(out), out);
  assert.match(out, new RegExp(`'zed/tool@${B}'`));
  assert.match(out, new RegExp(`- 'acme/one@${A}'`));
});

test('a commit locked under two keys is written once, and the workflow lists are sorted', () => {
  const out = rekey(written);
  assert.equal(out.split(`    'acme/one@${A}':`).length, 2);
  const ci = out.slice(out.indexOf('ci.yml'), out.indexOf('x.yml')).split('\n').filter((l) => l.startsWith('        - '));
  assert.deepEqual(ci, [...ci].sort());
  assert.equal(ci.length, 3);
});

test('rekeying an already keyed lockfile changes nothing', () => {
  const once = rekey(written);
  assert.equal(rekey(once), once);
});

test('a lockfile without its sections is refused', () => {
  assert.throws(() => rekey('version: 1\n'), /no workflows/);
});
