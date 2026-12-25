# Continuous integration

`workflows/ci.yml` runs on pull requests, `master` pushes and manual dispatches. A newer push cancels the run in progress. Every check is its own job, and all of them run in parallel.

- **Bun** (`lint:ci`, `typecheck`, `test`, `build`): one job per root package script, the same scripts the pre-commit hook calls. They run on every change and time out at 5 minutes. CI caches package downloads, then installs with `--frozen-lockfile`. `.bun-version` and `packageManager` pin Bun; update them together.
- **`web`**: the Playwright browser suite, `bun run test:web`.
- **`proofs`**: the Bend proofs under the Lean kernel, `bun scripts/spec.ts --install`.

The last two sit behind `scripts/changes.ts`, which decides from the diff whether each one's inputs changed. When they did not, the job reports success without running. Manual dispatches, initial pushes and changes under `.github/` run every job. Documentation changes are ignored. A failure in change detection fails those jobs too. Edit `scripts/changes.ts` when a job gains or loses an input.

CI has no Swift job. The pre-push hook runs `swift test` on the Mac.

<!-- Recorded by claude-code/claude-opus-5-6 (unknown) at the user's request of 2026-12-25, for Swift tests in every repo. In two months they caught nothing in 751 finished CI runs, while GitHub cancelled up to 42% of a week's Mac jobs because it had no runner. -->

Actions are pinned to commit SHAs. Dependabot checks for action updates weekly. Keep CI checks read-only.
