# Decisions

- Read [`docs/decisions/README.md`](docs/decisions/README.md) and the area files your work touches before starting.
- Whenever a new concept, goal, paradigm, or high-level system decision comes up, record it in the matching area file under `docs/decisions/` in the same PR as the work. Add a new file and list it in the index when no area fits.

# Workflow

Full rules in [`docs/decisions/workflow.md`](docs/decisions/workflow.md).

- One PR per thread, never stacked. Rebase only when GitHub reports a real conflict.
- After opening a PR: In a main T3 thread, wait with `watch_pull_request` (`until: "merged"`) and run `pr-ship --once --merge` (shared, from `~/code/scripts`) on each wake; a delegated child can't watch, so it runs `pr-ship --merge` in the foreground until it exits 0. Its exit code names the next step.
- Never skip git hooks. Fix the failure instead.
- Run only the relevant tests locally; CI runs the full suite.
- `packages/client-web/web.test.ts` is the browser-runtime exception the `tests` skill allows: sync logic that runs only in a page, a worker and OPFS. It never drives UI, never runs in a hook, and runs as its own CI job (`bun run test:web`).
- After a PR merges, bump the sync-engine pin in every repo that depends on it. Today: `bun.lock` in `a-better-me`, `velocipod` and `ShopALotl` (`bun update sync-engine`; their Swift packages follow `master` and their `Package.resolved` is not tracked), and `package.json`, `bun.lock` and `Package.resolved` in `procrastimate`. Commit the bump straight to that repo's `master`; open a PR there only when the merge broke the protocol, an API or a schema consumers use, or when the repo's own rules ask for one, as `procrastimate`'s do.

# Durable Object & SQLite rules

- Never add an unbounded SQLite table, log, or unindexed lookup on a hot sync or server path.
- Keep `sync.migrate()` behind `_meta['server_schema']` (one PK lookup on wake); catch only the exact missing-`_meta` error, never quota or storage errors.
- Route every Durable Object SQLite query through `meteredStorage` (`sync-engine/cloudflare`) so `durableDriver` and Drizzle share one quota meter and circuit breaker; never bypass `sync-engine/no-raw-do-sql` or `sync-engine/no-unmetered-driver` outside the composition root.
- Whenever you add or change a server SQL query, index, or migration, run `bun run db:check` and add the hot query to `scripts/db-check.ts`.

# Stack

- Runtime: Bun
- Language: TypeScript
- Linting: Oxlint
- Git Hooks: Lefthook
