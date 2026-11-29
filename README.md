# BuildPulse artifact storage

Upload and download workflow artifacts to BuildPulse storage instead of GitHub's.
A drop-in for `actions/upload-artifact` and `actions/download-artifact` on
[BuildPulse runners](https://buildpulse.io/runners).

```yaml
jobs:
  build:
    runs-on: bp-ubuntu-latest-x64-2x
    steps:
      - uses: actions/checkout@v4
      - run: make dist
      - uses: buildpulse/upload-artifact@v1
        with:
          name: dist
          path: dist/
          retention-days: 7

  test:
    needs: build
    runs-on: bp-ubuntu-latest-x64-2x
    steps:
      - uses: buildpulse/download-artifact@v1
        with:
          name: dist
          path: dist/
```

## Why

- **No GitHub storage quota.** GitHub Free includes 500 MB of artifact storage and
  Team 2 GB; once it is full, every upload fails until GitHub recounts usage,
  6 to 12 hours later. BuildPulse storage has no hard quota.
- **Fast.** Artifacts are stored in the same AWS region as the runner, so they do
  not leave it on the way up or down.
- **Executable bits survive.** File modes are kept, so a binary uploaded by one job
  runs in the next without a `chmod`.
- **No token for other runs.** Downloading from another run or another repository
  of your organization needs `run-id` and `repository`, not a `github-token`.

## Inputs

Upload (`buildpulse/upload-artifact`): `name`, `path`, `if-no-files-found`,
`retention-days` (1 to 90, default 90), `compression-level`, `overwrite`,
`include-hidden-files`. Outputs: `artifact-id`, `artifact-url`, `artifact-digest`.

Download (`buildpulse/download-artifact`): `name`, `artifact-ids`, `path`, `pattern`,
`merge-multiple`, `repository`, `run-id` (`github-token` is accepted and not needed).
Output: `download-path`.

They behave like GitHub's v4 actions: same path and glob rules, hidden files left
out unless asked for, one zip per artifact, names unique within a run unless
`overwrite: true`.

## Where to see them

The upload step prints a link to the run's artifacts in BuildPulse
(Runners > Artifacts). Members of your organization can download them there.

## Limits

- Jobs on BuildPulse runners only, for now. A job on a GitHub-hosted runner gets a
  clear error; keep GitHub's actions for those jobs.
- Retention is at most 90 days. A requested number of days is honoured exactly for
  downloads; storage is cleaned up on the next of 1, 3, 7, 14, 30, 60 or 90 days.
- An artifact is readable only by jobs and members of the organization that uploaded
  it.

## Repository layout

This repository holds the code: `upload/` and `download/` are the actions
(`buildpulse/artifact/upload@v1`, `buildpulse/artifact/download@v1` also work).
`wrappers/` is what is published as `buildpulse/upload-artifact` and
`buildpulse/download-artifact`, which pass every input through to this repository.
