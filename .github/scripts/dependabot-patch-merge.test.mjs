// node --test ".github/scripts/*.test.mjs" — dependabot-patch-merge.yml's "Decide and act" script, read
// as text (no YAML parser: zero dependencies) and run for real under bash against a stubbed `gh`.
// Every case asserts what the script did: turned on auto-merge, commented, or failed the job.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const wf = readFileSync(join(here, '..', 'workflows', 'dependabot-patch-merge.yml'), 'utf8');

/** The `run: |` block of the "Decide and act" step, de-indented. */
function decideScript() {
  const start = wf.indexOf('      - name: Decide and act\n');
  assert.ok(start >= 0, 'no Decide and act step');
  const run = wf.indexOf('        run: |\n', start);
  assert.ok(run >= 0, 'Decide and act has no run block');
  return wf.slice(run + '        run: |\n'.length)
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line.trim() === '' ? '' : line))
    .join('\n');
}

// The stub answers by endpoint. FAIL_<NAME>=1 makes that read fail; each call is logged.
const STUB = `#!/bin/bash
echo "$*" >> "$STUB_LOG"
fail() { [ "\${!1:-}" = 1 ] && { echo "stub: $1" >&2; exit 1; }; return 0; }
case "$*" in
  "api --paginate repos/"*"/pulls/"*"/files"*) fail FAIL_FILES; printf '%s\\n' $STUB_FILES ;;
  "api repos/"*"/pulls/"*)          fail FAIL_PR; echo "\${STUB_CHANGED:-1}" ;;
  "api repos/"*"/branches/"*)       fail FAIL_BRANCH; echo "\${STUB_CLASSIC:-0}" ;;
  "api --paginate repos/"*"/rules/"*) fail FAIL_RULES; echo "\${STUB_RULED:-0}" ;;
  "api --paginate repos/"*"/comments"*) fail FAIL_COMMENTS; printf '%s\\n' "\${STUB_COMMENTS:-}" ;;
  "api repos/"*)                    echo "--squash" ;;
  "pr comment"*|"pr merge"*)        echo "DID $*" ;;
  *) echo "unexpected gh $*" >&2; exit 9 ;;
esac
`;

function run(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dependabot-merge-'));
  try {
    writeFileSync(join(dir, 'gh'), STUB);
    chmodSync(join(dir, 'gh'), 0o755);
    writeFileSync(join(dir, 'decide.sh'), decideScript());
    const log = join(dir, 'log');
    writeFileSync(log, '');
    const r = spawnSync('bash', [join(dir, 'decide.sh')], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`, STUB_LOG: log,
        REPO: 'a40-labs/shubo', PR: '7', BASE: 'main', TRIGGERING_ACTOR: 'dependabot[bot]',
        UPDATE_TYPE: 'version-update:semver-patch', DEPS: 'vite', AUTO_MERGE: 'true',
        STUB_FILES: 'package.json pnpm-lock.yaml', STUB_CHANGED: '2', STUB_CLASSIC: '2',
        ...env,
      },
    });
    const calls = readFileSync(log, 'utf8');
    return {
      status: r.status, out: r.stdout,
      merged: /^pr merge 7 -R \S+ --auto --squash$/m.test(calls),
      commented: /^pr comment 7 /m.test(calls),
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a patch-only PR with required checks turns on auto-merge', () => {
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.ok(r.merged && !r.commented, r.out);
});

test('required checks from a ruleset alone count', () => {
  const r = run({ STUB_CLASSIC: '0', STUB_RULED: '1' });
  assert.ok(r.merged, r.out);
});

for (const [name, env, why] of [
  ['a minor bump (also a group whose largest bump is minor)', { UPDATE_TYPE: 'version-update:semver-minor' }, /not a patch/],
  ['missing metadata', { UPDATE_TYPE: '' }, /`unknown`, not a patch/],
  ['a re-run a person started', { TRIGGERING_ACTOR: 'someone' }, /started by someone/],
  ['a workflow change', { STUB_FILES: 'package.json .github/workflows/ci.yml', STUB_CHANGED: '2' }, /\.github\/workflows/],
  ['a truncated file list', { STUB_CHANGED: '3001' }, /only 2 of its 3001/],
  ['deploy', { REPO: 'a40-labs/deploy' }, /is an apply/],
  ['cloud', { REPO: 'a40-labs/cloud' }, /is an apply/],
  ['no required checks anywhere', { STUB_CLASSIC: '0', STUB_RULED: '0' }, /no required checks/],
  ['a repository that has not opted in', { AUTO_MERGE: 'false' }, /not switched on/],
]) {
  test(`leaves the PR with one comment: ${name}`, () => {
    const r = run(env);
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.merged && r.commented, r.out);
    assert.match(r.out, why);
  });
}

test('comments only once per PR', () => {
  const r = run({ AUTO_MERGE: 'false', STUB_COMMENTS: 'x <!-- dependabot-patch-merge --> y' });
  assert.ok(!r.merged && !r.commented, r.out);
});

for (const failing of ['FAIL_PR', 'FAIL_FILES', 'FAIL_BRANCH', 'FAIL_RULES']) {
  test(`a failed GitHub read fails the job and merges nothing: ${failing}`, () => {
    const r = run({ [failing]: '1' });
    assert.notEqual(r.status, 0, r.out);
    assert.ok(!r.merged, r.out);
  });
}

test('a failed comment lookup fails the job instead of commenting blindly', () => {
  const r = run({ AUTO_MERGE: 'false', FAIL_COMMENTS: '1' });
  assert.notEqual(r.status, 0, r.out);
  assert.ok(!r.commented && !r.merged, r.out);
});

test('the job runs only on our own runner, one decision per PR at a time', () => {
  assert.match(wf, /\n {4}runs-on: a40-runner\n/);
  assert.doesNotMatch(wf, /inputs\.runner/);
  assert.match(wf, /\n {6}group: dependabot-patch-merge-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \}\}\n/);
});
