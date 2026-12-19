// node --test ".github/scripts/*.test.mjs" — dependabot-patch-merge.yml's "Decide and act" script, read
// as text (no YAML parser: zero dependencies) and run for real under bash against a stubbed `gh`.
// The stub answers each endpoint with representative JSON and applies the script's own `-q` filter
// with jq, so a wrong query fails here too. The checked commit's check runs and statuses are a
// sequence of snapshots, one per poll, so a wait can be pending, then pass or fail; the PR can be
// made to move (a push, a retarget) after the first poll. Every case asserts what the script did:
// merged through mergePullRequest bound to the checked head, commented, or failed.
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
args="$*"; printf '%s\\n' "\${args//$'\\n'/ }" >> "$STUB_LOG"
fail() { [ "\${!1:-}" = 1 ] && { echo "stub: $1" >&2; exit 1; }; return 0; }
if [ "$1 $2" = "api graphql" ]; then
  fail FAIL_MERGE; echo "\${STUB_MERGED:-true}"; exit 0
fi
if [ "$1" = api ]; then
  shift; [ "$1" = --paginate ] && shift
  ep=$1; shift; [ "$1" = -q ] || { echo "stub: no -q" >&2; exit 9; }
  case "$ep" in
    */pulls/*/files*) fail FAIL_FILES; f=files ;;
    */issues/*/comments*) fail FAIL_COMMENTS; f=comments ;;
    */pulls/*) fail FAIL_PR; f=pr ;;
    */commits/*/check-runs*|*/commits/*/status*)
      fail FAIL_CHECKS
      n=$(cat "$STUB_DIR/polls" 2>/dev/null || echo 0)
      case "$ep" in */check-runs*) kind=runs ;; *) kind=statuses; echo $((n + 1)) > "$STUB_DIR/polls" ;; esac
      [ "$n" -ge "\${STUB_SWAP_AT:-1}" ] && [ -f "$STUB_DIR/pr.after.json" ] && mv "$STUB_DIR/pr.after.json" "$STUB_DIR/pr.json" \\
        && { [ ! -f "$STUB_DIR/files.after.json" ] || mv "$STUB_DIR/files.after.json" "$STUB_DIR/files.json"; }
      [ -f "$STUB_DIR/rules.after.json" ] && mv "$STUB_DIR/rules.after.json" "$STUB_DIR/rules.json"
      last=$(ls "$STUB_DIR" | grep -c "^$kind\\.")
      i=$(( n < last ? n : last - 1 )); f="$kind.$i" ;;
    */rules/branches/*) fail FAIL_RULES; f=rules ;;
    */branches/*) fail FAIL_BRANCH; f=branch ;;
    repos/*/*) f=repo ;;
    *) echo "stub: endpoint $ep" >&2; exit 9 ;;
  esac
  exec jq -r "$2" "$STUB_DIR/$f.json"
fi
case "$1 $2" in "pr comment") exit 0 ;; esac
echo "stub: unexpected gh $*" >&2; exit 9
`;

function fixtures(o) {
  const files = o.files ?? [{ filename: 'package.json' }, { filename: 'pnpm-lock.yaml' }];
  const pr = (head, base) => ({ node_id: 'PR_node7', head: { sha: head }, base: { ref: base }, state: 'open', changed_files: o.changed ?? files.length });
  // Snapshots of the checked commit, one per poll: [check runs, statuses]. Default: both required
  // checks ("ci" twice in protection) pass at once.
  const polls = o.polls ?? [[[{ name: 'ci', id: 1, status: 'completed', conclusion: 'success' }], []]];
  return {
    pr: pr(o.liveHead ?? HEAD, o.liveBase ?? 'main'),
    ...(o.afterChecks ? { 'pr.after': pr(o.afterChecks.head ?? HEAD, o.afterChecks.base ?? 'main') } : {}),
    files,
    branch: o.classic === 0 ? { name: 'main', protected: false }
      : { name: 'main', protection: { required_status_checks: { contexts: Array(o.classic ?? 2).fill('ci') } } },
    rules: o.rules ?? [],
    ...(o.rulesAfter ? { 'rules.after': o.rulesAfter } : {}),
    ...(o.filesAfter ? { 'files.after': o.filesAfter } : {}),
    comments: (o.comments ?? []).map(([login, body]) => ({ user: { login }, body })),
    repo: { default_branch: 'main', allow_squash_merge: true, allow_merge_commit: false },
    ...Object.fromEntries(polls.flatMap(([runs, statuses], i) => [
      [`runs.${i}`, { total_count: runs.length, check_runs: runs }],
      [`statuses.${i}`, { state: 'x', statuses }],
    ])),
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
        AUTO_MERGE: 'true', CHECK_INTERVAL_SECONDS: '0', STUB_SWAP_AT: String(o.afterChecks?.at ?? 1),
        ...env,
      },
    });
    const calls = readFileSync(log, 'utf8').split('\n');
    return {
      status: r.status, out: r.stdout + r.stderr,
      merges: calls.filter((c) => c.startsWith('api graphql')),
      polls: calls.filter((c) => c.includes('/check-runs')).length,
      commented: calls.some((c) => c.startsWith('pr comment')),
    };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const MERGE = `api graphql -F id=PR_node7 -F head=${HEAD} -F method=SQUASH -f query=`;
const PENDING = [[{ name: 'ci', id: 1, status: 'in_progress', conclusion: null }], []];
const PASSED = [[{ name: 'ci', id: 1, status: 'completed', conclusion: 'success' }], []];
const ok = (name, id = 1) => ({ name, id, status: 'completed', conclusion: 'success' });
const running = (name, id = 1) => ({ name, id, status: 'in_progress', conclusion: null });

test('a patch-only PR waits for its required checks, then merges exactly the checked commit', () => {
  const r = run();
  assert.equal(r.status, 0, r.out);
  assert.equal(r.merges.length, 1, r.out);
  assert.ok(r.merges[0].startsWith(MERGE) && r.merges[0].includes('mergePullRequest') && r.merges[0].includes('expectedHeadOid: $head'), r.merges[0]);
  assert.ok(!r.commented, r.out);
});

test('it keeps waiting while a required check is running or has not appeared yet', () => {
  const r = run({}, { classic: 0, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'ci' }, { context: 'deploy-preview' }] } }],
    polls: [[[], []], [[running('ci')], []], [[ok('ci')], [{ context: 'deploy-preview', state: 'pending' }]], [[ok('ci')], [{ context: 'deploy-preview', state: 'success' }]]] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.polls, 4, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

const ruleset = (...contexts) => [{ type: 'required_status_checks', parameters: { required_status_checks: contexts.map((c) => (typeof c === 'string' ? { context: c } : c)) } }];

test('required checks added while waiting (a new ruleset) are waited for too', () => {
  const r = run({}, { classic: 0, rules: ruleset('ci'), rulesAfter: ruleset('ci', 'lint'),
    polls: [[[ok('ci')], []], [[ok('ci')], []], [[ok('ci'), ok('lint', 2)], []]] });
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /required checks changed/);
  assert.equal(r.polls, 3, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

test('an app-bound requirement counts only that app\'s check runs', () => {
  // Another app's passing "ci" does not satisfy it; the run waits until the bound app reports.
  const r = run({}, { classic: 0, rules: ruleset({ context: 'ci', integration_id: 15368 }),
    polls: [[[{ ...ok('ci'), app: { id: 999 } }], []], [[{ ...ok('ci'), app: { id: 999 } }, { ...ok('ci', 2), app: { id: 15368 } }], []]] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.polls, 2, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

test('an app-bound check also waits for a pending commit status of the same name', () => {
  const r = run({}, { classic: 0, rules: ruleset({ context: 'ci', integration_id: 15368 }),
    polls: [[[{ ...ok('ci'), app: { id: 15368 } }], [{ context: 'ci', state: 'pending' }]],
            [[{ ...ok('ci'), app: { id: 15368 } }], [{ context: 'ci', state: 'success' }]]] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.polls, 2, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

test('a pending check that a ruleset replaces during the wait is no longer waited for', () => {
  const r = run({ RECHECK_EVERY_POLLS: '1', CHECK_DEADLINE_SECONDS: '5' }, { classic: 0, rules: ruleset('ci'), rulesAfter: ruleset('build'),
    polls: [[[running('ci'), ok('build', 2)], []]] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

test('a passing check run does not hide a failed commit status of the same name', () => {
  const r = run({}, { polls: [[[ok('ci')], [{ context: 'ci', state: 'failure' }]]] });
  assert.deepEqual(r.merges, [], r.out);
  assert.match(r.out, /did not pass \(ci\)/);
});

test('a pass that arrives after the deadline does not merge', () => {
  const r = run({ CHECK_DEADLINE_SECONDS: '0' });
  assert.deepEqual(r.merges, [], r.out);
  assert.match(r.out, /did not finish in time/);
});

test('only the latest run of a re-run check counts', () => {
  const r = run({}, { polls: [[[{ name: 'ci', id: 1, status: 'completed', conclusion: 'failure' }, ok('ci', 2)], []]] });
  assert.equal(r.status, 0, r.out);
  assert.equal(r.merges.length, 1, r.out);
});

test('a refused merge (head moved at the last moment, or a merge queue) fails the job', () => {
  const r = run({ STUB_MERGED: 'false' });
  assert.notEqual(r.status, 0, r.out);
  const f = run({ FAIL_MERGE: '1' });
  assert.notEqual(f.status, 0, f.out);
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
  ['a failed required check', {}, { polls: [[[running('ci')], []], [[{ name: 'ci', id: 1, status: 'completed', conclusion: 'failure' }], []]] }, /did not pass \(ci\)/],
  ['a cancelled required check', {}, { polls: [[[{ name: 'ci', id: 1, status: 'completed', conclusion: 'cancelled' }], []]] }, /did not pass \(ci\)/],
  ['a failed required status', {}, { classic: 0, rules: [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'lint' }] } }], polls: [[[], [{ context: 'lint', state: 'error' }]]] }, /did not pass \(lint\)/],
  ['required checks that never finish', { CHECK_DEADLINE_SECONDS: '0' }, { polls: [[[running('ci')], []]] }, /did not finish in time/],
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
  assert.equal(r.polls, 0, r.out);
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
  // Second of three polls: the PR changes while its checks are still pending.
  ['a push while the checks ran', { polls: [PENDING, PENDING, PASSED], afterChecks: { head: 'b'.repeat(40), at: 1 } }],
  ['a retarget while the checks ran', { polls: [PENDING, PENDING, PASSED], afterChecks: { base: 'release', at: 1 } }],
  // On the poll that passes: the PR changes after the wait, before the merge call.
  // A push that adds a workflow file lands with the passing poll: the old run must not comment on it.
  ['a push just before the merge', { polls: [PENDING, PASSED], afterChecks: { head: 'b'.repeat(40), at: 1 },
    filesAfter: [{ filename: '.github/workflows/new.yml' }] }],
  ['a retarget just before the merge', { polls: [PENDING, PASSED], afterChecks: { base: 'release', at: 1 } }],
]) {
  test(`merges nothing and leaves it to the newer run: ${name}`, () => {
    const r = run({}, o);
    assert.equal(r.status, 0, r.out);
    assert.deepEqual(r.merges, [], r.out);
    assert.ok(!r.commented, r.out);
  });
}

for (const failing of ['FAIL_PR', 'FAIL_FILES', 'FAIL_BRANCH', 'FAIL_RULES', 'FAIL_CHECKS']) {
  test(`a failed GitHub read fails the job and merges nothing: ${failing}`, () => {
    const r = run({ [failing]: '1' });
    assert.notEqual(r.status, 0, r.out);
    assert.deepEqual(r.merges, [], r.out);
  });
}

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
  assert.doesNotMatch(wf, /--auto\b|gh pr merge|gh pr checks/);
  assert.match(wf, /\n {6}group: dependabot-patch-merge-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \}\}\n {6}cancel-in-progress: true\n/);
});
