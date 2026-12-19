# Weekly Dependabot patch updates

Every A40 repository with a package manifest carries a `.github/dependabot.yml` that asks
Dependabot, once a week, for **grouped PRs holding patch-level bumps only**: one per ecosystem
and manifest folder (a repository with several `package.json` folders gets one per folder).
Minor and major bumps are ignored there. Dependabot *security* updates are a separate repository
setting, and it stays off in every A40 repository: security fixes belong to agent-ops' CVE patch routine ([`cve-patch-caller.md`](cve-patch-caller.md)),
which reads the same Dependabot alerts.

A repository that may merge these PRs by itself also carries a thin caller of
[`dependabot-patch-merge.yml`](../.github/workflows/dependabot-patch-merge.yml), which turns on
GitHub auto-merge once it has checked the PR, so the PR merges when the required checks pass.

## Which repositories merge themselves

Auto-merge follows the owner's per-repository choice for the CVE patch routine (19 December 2026):

| Merges itself | A person merges |
|---|---|
| `models`, `shubo`, `shubo.ai`, `pingbo.ai`, `schoolrange`, `gtm` | `backend`, `pingbo` (a merge restarts dev: the walk, lock and merge-gap checks come first) |
| | `buckle` (a merge self-installs on every Mac), `admin`, `data`, `roadmap` (CVE auto-merge is off) |
| | `deploy`, `cloud` (a merge is an apply; refused in the workflow itself) |
| | `a40.ai`, `founders`, `pingbo-bench`, `.github` (no required checks on `main`) |

To move a repository to the left column, add the caller below with `auto_merge: true`.

## The workflow leaves a PR for a person when

- a person started the run (a re-run, or a push to Dependabot's branch): only a run Dependabot
  itself started may merge;
- any bump in it is larger than a patch;
- it changes `.github/workflows/`, a rename out of it included (so GitHub Actions bumps are
  always reviewed);
- its changed-file list could not be read in full (GitHub lists at most 3,000 files);
- `main` has no required status checks, from branch protection or from any ruleset;
- the repository is `deploy` or `cloud`;
- the caller did not pass `auto_merge: true`.

It says why in one comment on the PR, and withdraws any auto-merge an earlier run turned on, so
a later refusal always wins. Auto-merge is bound to the head commit that was checked; a run that
finds the PR has moved on leaves the decision to the run for the newer commit. A PR that
Dependabot did not open never starts the job at all. Any GitHub read that fails fails the job,
so nothing is merged on a guess.

A repository that calls it must allow auto-merge (Settings → General → Allow auto-merge; every
A40 repository does today) and must not require a merge queue on `main`: `GITHUB_TOKEN` cannot
put a PR in a merge queue.

## A merge it makes starts no workflow

Auto-merge is switched on with `GITHUB_TOKEN`, so `github-actions[bot]` makes the merge and
GitHub starts no workflow for that push to `main`. A patch bump therefore deploys nothing,
publishes nothing and rebuilds no image by itself; it goes out with the next merge a person makes.

## `.github/dependabot.yml`

One `updates` entry per ecosystem, each like this (list the real manifest folders in
`directories`):

```yaml
version: 2
updates:
  - package-ecosystem: npm
    directories: ["/"]
    schedule: { interval: weekly, day: monday, time: "06:00", timezone: Europe/London }
    open-pull-requests-limit: 2
    groups:
      patch:
        patterns: ["*"]
        update-types: [patch]
    ignore:
      - dependency-name: "*"
        update-types: [version-update:semver-minor, version-update:semver-major]
```

## The caller

`.github/workflows/dependabot-patch-merge.yml`:

```yaml
name: dependabot-patch-merge

on:
  pull_request:

permissions:
  contents: read

jobs:
  merge:
    if: github.event.pull_request.user.login == 'dependabot[bot]'
    uses: a40-labs/.github/.github/workflows/dependabot-patch-merge.yml@main
    permissions:
      contents: write
      pull-requests: write
    with:
      auto_merge: true
```
