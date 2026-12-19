# Weekly Dependabot patch updates

Every A40 repository with a package manifest carries a `.github/dependabot.yml` that asks
Dependabot, once a week, for **grouped PRs holding patch-level bumps only**: one per ecosystem
and manifest folder (a repository with several `package.json` folders gets one per folder).
Minor and major bumps are ignored there. Dependabot *security* updates are a separate repository
setting, and it stays off in every A40 repository: security fixes belong to agent-ops' CVE patch routine ([`cve-patch-caller.md`](cve-patch-caller.md)),
which reads the same Dependabot alerts.

A repository that may merge these PRs by itself also carries a thin caller of
[`dependabot-patch-merge.yml`](../.github/workflows/dependabot-patch-merge.yml). It checks the PR,
waits until every required check on that commit has reported and passed (a check that has not
appeared yet is waited for; a check bound to an app counts only that app's runs; a check run and a
commit status of the same name must both pass; the required set is read again every five
minutes and after a pass, so checks a ruleset adds or replaces meanwhile are followed), checks the PR again as it then is, and merges exactly the commit it
checked with GitHub's `mergePullRequest` and `expectedHeadOid` (GitHub refuses the merge if the
head moved). It never arms auto-merge and never queues, so nothing is left for a later push or
retarget to ride on, and a newer event on the PR cancels a waiting run. The one remaining window
is a person retargeting the PR in the milliseconds between the last read and the merge call:
GitHub's merge has no expected-base argument.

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

- a person started the run (a re-run, a push to Dependabot's branch, an edit): only a run
  Dependabot itself started may merge;
- any dependency in it is not positively a patch bump (an unclassified one does not qualify);
- it changes `.github/workflows/`, a rename out of it included (so GitHub Actions bumps are
  always reviewed);
- its changed-file list could not be read in full (GitHub lists at most 3,000 files);
- it does not target the default branch, or that branch has no required status checks (branch
  protection or any ruleset);
- its required checks fail;
- the repository is `deploy` or `cloud`;
- the caller did not pass `auto_merge: true`.

It says why in one comment on the PR. A run that finds the PR has moved on (a push, a retarget)
merges nothing and leaves the decision to the newer run. A PR that Dependabot did not open never
starts the job at all. Any GitHub read that fails fails the job, and a failed job merges nothing.

The job waits on one of our runners while the PR's CI runs; after 100 minutes it comments and
stops. Never make the gate itself a required check: it would wait for itself. A repository that
requires a merge queue on `main` cannot use it: the direct merge fails there. The wait reads checks on the PR's head commit,
where `pull_request` workflows report; CI that reports only on GitHub's test merge commit would
time out here and leave the PR for a person.

## A merge it makes starts no workflow

The merge uses `GITHUB_TOKEN`, so `github-actions[bot]` makes it and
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
# Runs a40-labs/.github's patch-merge gate on Dependabot's weekly patch PRs (dependabot.yml beside
# this folder). It merges only a patch-only PR that leaves workflows alone, after its required
# checks pass, bound to the commit it checked; anything else gets a comment and waits for a
# person. a40-labs/.github: docs/dependabot-patch-updates.md
name: dependabot-patch-merge

on:
  pull_request:
    types: [opened, synchronize, reopened, edited]   # edited: a retarget re-decides

permissions:
  contents: read

jobs:
  merge:
    if: github.event.pull_request.user.login == 'dependabot[bot]'
    uses: a40-labs/.github/.github/workflows/dependabot-patch-merge.yml@main
    permissions:
      contents: write
      pull-requests: write
      checks: read
      statuses: read
    with:
      auto_merge: true
```
