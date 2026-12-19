// node --test ".github/scripts/*.test.mjs" — dependabot-patch-merge.yml's "Decide and act" script, read
// as text (no YAML parser: zero dependencies) and run for real under bash against a stubbed `gh`.
// The stub answers each endpoint with representative JSON and applies the script's own `-q` filter
// with jq, so a wrong query fails here too. `gh pr checks` is the wait for the required checks; it
// can be made to fail, and the PR can be made to move (a push, a retarget) while it "runs". Every
// case asserts what the script did: merged (bound to the checked commit), commented, or failed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const wf = readFileSync(join(here, '..', 'workflows', 'dependabot-patch-merge.yml'), 'utf8');
const HEAD = 'a'.repeat(40);

/** The `run: |` block of the "Decide and act" step, de-indented, up to the block's end. */
function decideScript() {
  const start = wf.indexOf('      - name: Decide, wait for the required checks, and merge\n');
  assert.ok(start >= 0, 'no decide step');
  const run = wf.indexOf('        run: |\n', start);
  assert.ok(run >= 0, 'the decide step has no run block');
  const out = [];
  for (const line of wf.slice(run + '        run: |\n'.length).split('\n')) {
    if (line.trim() === '') { out.push(''); continue; }
    if (!line.startsWith('          ')) break; // the block ends at the first shallower line
    out.push(line.slice(10));
  }
  return out.join('\n');
}

// `gh api [--paginate] <endpoint> -q <filter>` → jq -r <filter> over the endpoint's fixture.
// FAIL_<NAME>=1 makes that read fail. Every call is logged, one per line.
const STUB = `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG"
fail() { [ "\${!1:-}" = 1 ] && { echo "stub: $1" >&2; exit 1; }; return 0; }
if [ "$1" = api ]; then
  shift; [ "$1" = --paginate ] && shift
  ep=$1; shift; [ "$1" = -q ] || { echo "stub: no -q" >&2; exit 9; }
  case "$ep" in
    */pulls/*/files*) fail FAIL_FILES; f=files ;;
    */issues/*/comments*) fail FAIL_COMMENTS; f=comments ;;
    */pulls/*) fail FAIL_PR; f=pr ;;
    */rules/branches/*) fail FAIL_RULES; f=rules ;;
    */branches/*) fail FAIL_BRANCH; f=branch ;;
    repos/*/*) f=repo ;;
    *) echo "stub: endpoint $ep" >&2; exit 9 ;;
  esac
  exec jq -r "$2" "$STUB_DIR/$f.json"
fi
if [ "$1 $2" = "pr checks" ]; then
  [ -f "$STUB_DIR/pr.after.json" ] && mv "$STUB_DIR/pr.after.json" "$STUB_DIR/pr.json"
  exit "\${STUB_CHECKS_EXIT:-0}"
fi
case "$1 $2" in "pr comment"|"pr merge") exit 0 ;; esac
echo "stub: unexpected gh $*" >&2; exit 9
`;

function fixtures(o) {
  const files = o.files ?? [{ filename: 'package.json' }, { filename: 'pnpm-lock.yaml' }];
  const pr = (head, base) => ({ head: { sha: head }, base: { ref: base }, state: 'open', changed_files: o.changed ?? files.length });
  return {
    pr: pr(o.liveHead ?? HEAD, o.liveBase ?? 'main'),
    ...(o.afterChecks ? { 'pr.after': pr(o.afterChecks.head ?? HEAD, o.afterChecks.base ?? 'main') } : {}),
    files,
    branch: o.classic === 0 ? { name: 'main', protected: false }
      : { name: 'main', protection: { required_status_checks: { contexts: Array(o.classic ?? 2).fill('ci') } } },
    rules: o.rules ?? [],
    comments: (o.comments ?? []).map(([login, body]) => ({ user: { login }, body })),
    repo: { default_branch: 'main', allow_squash_merge: true, allow_merge_commit: false },
  };
}

function run(env = {}, o = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dependabot-merge-'));
  try {
    writeFileSync(join(dir, 'gh'), STUB);
    chmodSync(join(dir, 'gh'), 0o755);
    for (const [name, body] of Object.entries(fixtures(o))) writeFileSync(join(dir, `${name}.json`), JSON.stringify(body));
    writeFileSync(join(dir, 'decide.sh'), decideScript());
    const log = join(dir, 'log');
    writeFileSync(log, '');
    const r = spawnSync('bash', [join(dir, 'decide.sh')], {
      encoding: 'utf8',
      env: {
        PATH: `${dir}:${process.env.PATH}`, STUB_LOG: log, STUB_DIR: dir,
        REPO: 'a40-labs/shubo', PR: '7', BASE: 'main', HEAD_SHA: HEAD,
        ACTOR: 'dependabot[bot]', TRIGGERING_ACTOR: 'dependabot[bot]',
        DEPS_JSON: JSON.stringify(o.deps ?? [
          { dependencyName: 'vite', updateType: 'version-update:semver-patch' },
          { dependencyName: 'zod', updateType: 'version-update:semver-patch' },
        ]),
        AUTO_MERGE: 'true',
        ...env,
      },
    });
    const calls = readFileSync(log, 'utf8').split('\n');
    return {
      status: r.status, out: r.stdout + r.stderr,
      merges: calls.filter((c) => c.startsWith('pr merge')),
      waited: calls.some((c) => c.startsWith('pr checks')),
      commented: calls.some((c) => c.startsWith('pr comment')),
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a patch-only PR waits for its required checks, then merges exactly the checked commit', () => {
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.ok(r.waited, r.out);
  assert.deepEqual(r.merges, [`pr merge 7 -R a40-labs/shubo --squash --match-head-commit ${HEAD}`], r.out);
  assert.ok(!r.commented, r.out);
});

test('required checks from a ruleset alone count', () => {
  const r = run({}, { classic: 0, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }] } }] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

for (const [name, env, o, why] of [
  ['a minor bump', {}, { deps: [{ dependencyName: 'vite', updateType: 'version-update:semver-minor' }] }, /vite \(version-update:semver-minor\)/],
  ['a group with a patch and an unclassified bump', {}, { deps: [{ dependencyName: 'vite', updateType: 'version-update:semver-patch' }, { dependencyName: 'odd' }] }, /odd \(unknown\)/],
  ['missing metadata', { DEPS_JSON: '' }, {}, /no dependency metadata/],
  ['a re-run a person started', { TRIGGERING_ACTOR: 'someone' }, {}, /started by someone/],
  ['a push a person made to the branch', { ACTOR: 'someone', TRIGGERING_ACTOR: 'someone' }, {}, /started by someone/],
  ['a workflow change', {}, { files: [{ filename: 'package.json' }, { filename: '.github/workflows/ci.yml' }] }, /\.github\/workflows/],
  ['a workflow renamed out of .github/workflows', {}, { files: [{ filename: 'docs/ci.yml', previous_filename: '.github/workflows/ci.yml' }] }, /\.github\/workflows/],
  ['a truncated file list', {}, { changed: 3001 }, /only 2 of its 3001/],
  ['a PR that targets another branch', { BASE: 'release' }, { liveBase: 'release' }, /targets `release`, not `main`/],
  ['deploy', { REPO: 'a40-labs/deploy' }, {}, /is an apply/],
  ['cloud', { REPO: 'a40-labs/cloud' }, {}, /is an apply/],
  ['no required checks anywhere', {}, { classic: 0 }, /no required checks/],
  ['a ruleset rule that requires no checks', {}, { classic: 0, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [] } }] }, /no required checks/],
  ['a repository that has not opted in', { AUTO_MERGE: 'false' }, {}, /not switched on/],
  ['failed required checks', { STUB_CHECKS_EXIT: '1' }, {}, /required checks did not pass/],
]) {
  test(`leaves the PR with one comment: ${name}`, () => {
    const r = run(env, o);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.merges, [], r.out);
    assert.ok(r.commented, r.out);
    assert.match(r.out, why);
  });
}

test('a refusal is decided before waiting for CI', () => {
  const r = run({ AUTO_MERGE: 'false' });
  assert.ok(!r.waited, r.out);
});

test('comments only once per PR, counting only the bot\'s own comment', () => {
  const marker = 'x <!-- dependabot-patch-merge --> y';
  const mine = run({ AUTO_MERGE: 'false' }, { comments: [['github-actions[bot]', marker]] });
  assert.equal(mine.status, 0, mine.out);
  assert.ok(!mine.commented, mine.out);
  const quoted = run({ AUTO_MERGE: 'false' }, { comments: [['someone', marker]] });
  assert.ok(quoted.commented, quoted.out);
});

for (const [name, o] of [
  ['a PR that moved on before the run started', { liveHead: 'b'.repeat(40) }],
  ['a push while the checks ran', { afterChecks: { head: 'b'.repeat(40) } }],
  ['a retarget while the checks ran', { afterChecks: { base: 'release' } }],
]) {
  test(`merges nothing and leaves it to the newer run: ${name}`, () => {
    const r = run({}, o);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.merges, [], r.out);
    assert.ok(!r.commented, r.out);
  });
}

for (const failing of ['FAIL_FILES', 'FAIL_BRANCH', 'FAIL_RULES']) {
  test(`a failed GitHub read fails the job and merges nothing: ${failing}`, () => {
    const r = run({ [failing]: '1' });
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(r.merges, [], r.out);
  });
}

test('a failed PR read merges nothing', () => {
  const r = run({ FAIL_PR: '1' });
  assert.deepEqual(r.merges, [], r.out);
});

test('a failed comment lookup fails the job instead of commenting blindly', () => {
  const r = run({ AUTO_MERGE: 'false', FAIL_COMMENTS: '1' });
  assert.notEqual(r.status, 0, r.out);
  assert.ok(!r.commented, r.out);
  assert.deepEqual(r.merges, [], r.out);
});

test('the job runs on every Dependabot PR, on our own runner, and a newer event cancels a waiting run', () => {
  assert.match(wf, /\n {4}if: github\.event\.pull_request\.user\.login == 'dependabot\[bot\]'\n/);
  assert.match(wf, /\n {4}runs-on: a40-runner\n/);
  assert.doesNotMatch(wf, /inputs\.runner/);
  assert.doesNotMatch(wf, /--auto\b/);
  assert.match(wf, /\n {6}group: dependabot-patch-merge-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \}\}\n {6}cancel-in-progress: true\n/);
});
