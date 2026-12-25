#!/usr/bin/env bun
import {
  QUOTA_SIGNATURE_HEADER,
  QUOTA_TRIP_PATH,
  signQuotaWebhook,
  utcDay,
} from "../packages/cloudflare/src/quota.ts";

type ProjectSpec = {
  project: string;
  repoDir: string;
  origin: string;
  healthPath?: string;
  /** Its own `quota.limits`, when its Worker sets any: a trip sent at the defaults would close it early. */
  budgets?: Partial<typeof BUDGETS>;
};

const BUDGETS = {
  rows_read: 250_000,
  rows_written: 20_000,
  requests: 20_000,
  duration: 2_500, // GB-s
};

const PROJECTS: readonly ProjectSpec[] = [
  {
    project: "procrastimate",
    repoDir: "/Users/stefan/code/procrastimate",
    origin: "https://procrastimate.stf.lol",
    healthPath: "/internal/health",
  },
  {
    project: "a-better-me",
    repoDir: "/Users/stefan/code/a-better-me",
    origin: "https://a-better-me.stf.lol",
    budgets: { rows_read: 2_500_000, rows_written: 200_000 },
  },
  {
    project: "velocipod",
    repoDir: "/Users/stefan/code/velocipod",
    origin: "https://velocipod.stf.lol",
  },
  {
    project: "shopalotl",
    repoDir: "/Users/stefan/code/ShopALotl",
    origin: "https://shopalotl.stf.lol",
  },
];

type BudgetDimension = keyof typeof BUDGETS;
const ENFORCED_DIMENSIONS: readonly BudgetDimension[] = ["rows_read", "rows_written", "requests"];
const OVERDUE_DELIVERY_MS = 5 * 60_000;

function usage(): never {
  console.log(`Usage: bun scripts/quota-monitor.ts [options]

Monitors Cloudflare Workers Free-tier Durable Object SQLite usage across all four
sync-engine apps (and any other DO namespaces on the account), trips /internal/quota-trip
on enforced current-day breaches, fires signed T3 Code review webhooks, and checks
ProcrastiMate's /internal/health delivery alarm status.

Options:
  --dry-run                Report metrics and planned actions without tripping or posting webhooks
  --since-day YYYY-MM-DD   Ignore quota breaches for UTC days strictly before this date
  --json                   Print machine-readable JSON summary
  --help                   Show this help`);
  process.exit(0);
}

type CliOptions = {
  dryRun: boolean;
  sinceDay: string | null;
  json: boolean;
};

function parseArgs(argv: readonly string[]): CliOptions {
  let dryRun = false;
  let sinceDay: string | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") usage();
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") json = true;
    else if (arg === "--since-day") {
      const value = argv[++i];
      if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        console.error("--since-day requires YYYY-MM-DD");
        process.exit(2);
      }
      sinceDay = value;
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(2);
    }
  }
  return { dryRun, sinceDay, json };
}

function readEnvValues(repoDir: string): Record<string, string> {
  const proc = Bun.spawnSync(["env-manager", "values", "--env", "prod"], {
    cwd: repoDir,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `env-manager values --env prod failed in ${repoDir}: ${proc.stderr.toString().trim()}`,
    );
  }
  return JSON.parse(proc.stdout.toString()) as Record<string, string>;
}

type NamespaceInfo = { id: string; script: string; class: string; use_sqlite?: boolean };

async function listNamespaces(accountId: string, token: string): Promise<NamespaceInfo[]> {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/durable_objects/namespaces`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    throw new Error(`Cloudflare namespaces API failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { success: boolean; result: NamespaceInfo[]; errors?: unknown[] };
  if (!body.success) throw new Error(`Cloudflare namespaces error: ${JSON.stringify(body.errors)}`);
  return body.result;
}

type DayUsage = {
  rowsRead: number;
  rowsWritten: number;
  requests: number;
  errors: number;
  durationGbS: number;
};

const emptyUsage = (): DayUsage => ({
  rowsRead: 0,
  rowsWritten: 0,
  requests: 0,
  errors: 0,
  durationGbS: 0,
});

async function queryDayUsage(
  accountId: string,
  token: string,
  day: string,
  nsToScript: ReadonlyMap<string, string>,
): Promise<Map<string, DayUsage>> {
  const query = `query($accountTag: string!, $date: Date!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        periodic: durableObjectsPeriodicGroups(limit: 200, filter: { date: $date }) {
          dimensions { namespaceId }
          sum { rowsRead rowsWritten duration }
        }
        invocations: durableObjectsInvocationsAdaptiveGroups(limit: 200, filter: { date: $date }) {
          dimensions { namespaceId scriptName }
          sum { requests errors }
        }
      }
    }
  }`;
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { accountTag: accountId, date: day } }),
  });
  if (!res.ok) {
    throw new Error(`Cloudflare GraphQL failed (${day}): ${res.status} ${await res.text()}`);
  }
  const json = (await res.json()) as {
    data?: {
      viewer?: {
        accounts?: Array<{
          periodic: Array<{
            dimensions: { namespaceId: string };
            sum: { rowsRead: number; rowsWritten: number; duration: number };
          }>;
          invocations: Array<{
            dimensions: { namespaceId: string; scriptName: string };
            sum: { requests: number; errors: number };
          }>;
        }>;
      };
    };
    errors?: unknown[];
  };
  if (json.errors?.length) {
    throw new Error(`Cloudflare GraphQL errors (${day}): ${JSON.stringify(json.errors)}`);
  }
  const account = json.data?.viewer?.accounts?.[0];
  const byScript = new Map<string, DayUsage>();
  const touch = (script: string) => {
    let entry = byScript.get(script);
    if (!entry) {
      entry = emptyUsage();
      byScript.set(script, entry);
    }
    return entry;
  };
  for (const row of account?.periodic ?? []) {
    const script = nsToScript.get(row.dimensions.namespaceId) ?? `unknown:${row.dimensions.namespaceId}`;
    const entry = touch(script);
    entry.rowsRead += row.sum.rowsRead ?? 0;
    entry.rowsWritten += row.sum.rowsWritten ?? 0;
    entry.durationGbS += row.sum.duration ?? 0;
  }
  for (const row of account?.invocations ?? []) {
    const script =
      row.dimensions.scriptName ||
      nsToScript.get(row.dimensions.namespaceId) ||
      `unknown:${row.dimensions.namespaceId}`;
    const entry = touch(script);
    entry.requests += row.sum.requests ?? 0;
    entry.errors += row.sum.errors ?? 0;
  }
  return byScript;
}

type Breach = { dimension: BudgetDimension; observed: number; limit: number };

function findBreaches(usage: DayUsage, own: ProjectSpec["budgets"] = {}): Breach[] {
  const budgets = { ...BUDGETS, ...own };
  const observed: Record<BudgetDimension, number> = {
    rows_read: usage.rowsRead,
    rows_written: usage.rowsWritten,
    requests: usage.requests,
    duration: usage.durationGbS,
  };
  return (Object.keys(BUDGETS) as BudgetDimension[])
    .filter((dimension) => observed[dimension] >= budgets[dimension])
    .map((dimension) => ({
      dimension,
      observed: dimension === "duration" ? Number(observed[dimension].toFixed(2)) : observed[dimension],
      limit: budgets[dimension],
    }));
}

async function postTrip(
  spec: ProjectSpec,
  tripSecret: string,
  day: string,
  breach: Breach,
): Promise<{ status: number; body: string }> {
  const res = await fetch(`${spec.origin}${QUOTA_TRIP_PATH}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${tripSecret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      day,
      dimension: breach.dimension,
      observed: breach.observed,
      limit: breach.limit,
    }),
  });
  return { status: res.status, body: await res.text() };
}

async function postReviewWebhook(
  url: string,
  secret: string,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  const body = JSON.stringify(payload);
  const signature = await signQuotaWebhook(body, secret);
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      [QUOTA_SIGNATURE_HEADER]: signature,
    },
    body,
  });
  return { status: res.status, body: await res.text() };
}

type HealthResult = {
  ok: boolean;
  status: number;
  tripped?: boolean;
  oldestDuePushAt?: number | null;
  oldestDueWebhookAt?: number | null;
  armedAlarmAt?: number | null;
  now?: number;
  overdue?: string[];
  error?: string;
};

async function checkHealth(spec: ProjectSpec, tripSecret: string): Promise<HealthResult> {
  const url = `${spec.origin}${spec.healthPath}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${tripSecret}` },
  });
  const text = await res.text();
  if (!res.ok) {
    return { ok: false, status: res.status, error: text.slice(0, 200) };
  }
  let data: {
    ok: boolean;
    tripped: boolean;
    oldestDuePushAt: number | null;
    oldestDueWebhookAt: number | null;
    armedAlarmAt: number | null;
    now: number;
  };
  try {
    data = JSON.parse(text);
  } catch {
    return { ok: false, status: res.status, error: `non-JSON response: ${text.slice(0, 120)}` };
  }
  if (typeof data.ok !== "boolean" || typeof data.tripped !== "boolean" || typeof data.now !== "number") {
    return { ok: false, status: res.status, error: `unexpected health payload: ${text.slice(0, 120)}` };
  }
  const overdue: string[] = [];
  if (!data.tripped) {
    if (data.oldestDuePushAt !== null && data.now - data.oldestDuePushAt > OVERDUE_DELIVERY_MS) {
      overdue.push(`push overdue ${Math.round((data.now - data.oldestDuePushAt) / 1000)}s`);
    }
    if (
      data.oldestDueWebhookAt !== null &&
      data.now - data.oldestDueWebhookAt > OVERDUE_DELIVERY_MS
    ) {
      overdue.push(`webhook overdue ${Math.round((data.now - data.oldestDueWebhookAt) / 1000)}s`);
    }
  }
  return { ...data, status: res.status, overdue };
}

async function main() {
  const opts = parseArgs(Bun.argv.slice(2));
  const nowMs = Date.now();
  const today = utcDay(nowMs);
  const yesterday = utcDay(nowMs - 86_400_000);

  const envByProject = new Map<string, Record<string, string>>();
  let accountId: string | undefined;
  let apiToken: string | undefined;
  for (const spec of PROJECTS) {
    const values = readEnvValues(spec.repoDir);
    envByProject.set(spec.project, values);
    accountId ??= values.CLOUDFLARE_ACCOUNT_ID;
    apiToken ??= values.CLOUDFLARE_API_TOKEN;
  }
  if (!accountId || !apiToken) {
    throw new Error("Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN in prod env-manager");
  }

  const namespaces = await listNamespaces(accountId, apiToken);
  const nsToScript = new Map(namespaces.map((ns) => [ns.id, ns.script]));
  const [todayUsage, yesterdayUsage] = await Promise.all([
    queryDayUsage(accountId, apiToken, today, nsToScript),
    queryDayUsage(accountId, apiToken, yesterday, nsToScript),
  ]);

  const actions: Array<Record<string, unknown>> = [];
  const failures: string[] = [];
  const summary: Record<string, unknown> = {
    checkedAt: new Date(nowMs).toISOString(),
    today,
    yesterday,
    dryRun: opts.dryRun,
    sinceDay: opts.sinceDay,
    projects: {} as Record<string, unknown>,
    otherScripts: {} as Record<string, unknown>,
    actions,
    failures,
  };

  const tracked = new Set(PROJECTS.map((p) => p.project));
  for (const spec of PROJECTS) {
    const env = envByProject.get(spec.project)!;
    const todayMetrics = todayUsage.get(spec.project) ?? emptyUsage();
    const yesterdayMetrics = yesterdayUsage.get(spec.project) ?? emptyUsage();
    const todayBreaches =
      !opts.sinceDay || today >= opts.sinceDay ? findBreaches(todayMetrics, spec.budgets) : [];
    const yesterdayBreaches =
      !opts.sinceDay || yesterday >= opts.sinceDay ? findBreaches(yesterdayMetrics, spec.budgets) : [];

    let health: HealthResult | undefined;
    if (spec.healthPath) {
      if (!env.QUOTA_TRIP_SECRET) {
        failures.push(`${spec.project}: missing QUOTA_TRIP_SECRET for health check`);
      } else {
        health = await checkHealth(spec, env.QUOTA_TRIP_SECRET);
        if (!health.ok) {
          failures.push(`${spec.project}: health check failed (${health.status} ${health.error ?? ""})`);
        } else if (health.overdue?.length) {
          const action = {
            kind: "health_alert",
            project: spec.project,
            day: today,
            overdue: health.overdue,
            dryRun: opts.dryRun,
          };
          if (!opts.dryRun && env.QUOTA_REVIEW_WEBHOOK_URL && env.QUOTA_REVIEW_HMAC_SECRET) {
            const res = await postReviewWebhook(
              env.QUOTA_REVIEW_WEBHOOK_URL,
              env.QUOTA_REVIEW_HMAC_SECRET,
              {
                id: `${spec.project}:delivery-overdue:${today}`,
                project: spec.project,
                day: today,
                source: "monitor",
                dimension: "delivery_overdue",
                overdue: health.overdue,
                oldestDuePushAt: health.oldestDuePushAt,
                oldestDueWebhookAt: health.oldestDueWebhookAt,
                armedAlarmAt: health.armedAlarmAt,
              },
            );
            Object.assign(action, { webhookStatus: res.status });
            if (res.status >= 400) {
              failures.push(`${spec.project}: health webhook returned ${res.status}`);
            }
          }
          actions.push(action);
        }
      }
    }

    const enforcedToday = todayBreaches.find((b) => ENFORCED_DIMENSIONS.includes(b.dimension));
    if (enforcedToday) {
      const action: Record<string, unknown> = {
        kind: "trip",
        project: spec.project,
        day: today,
        ...enforcedToday,
        dryRun: opts.dryRun,
      };
      if (!opts.dryRun) {
        if (!env.QUOTA_TRIP_SECRET) {
          failures.push(`${spec.project}: missing QUOTA_TRIP_SECRET to trip`);
        } else {
          const res = await postTrip(spec, env.QUOTA_TRIP_SECRET, today, enforcedToday);
          action.status = res.status;
          if (res.status < 200 || res.status >= 300) {
            failures.push(`${spec.project}: /internal/quota-trip answered ${res.status}: ${res.body}`);
          }
        }
      }
      actions.push(action);
    }

    for (const [day, breaches, metrics] of [
      [today, todayBreaches, todayMetrics],
      [yesterday, yesterdayBreaches, yesterdayMetrics],
    ] as const) {
      if (!breaches.length) continue;
      const primary = breaches[0]!;
      const action: Record<string, unknown> = {
        kind: "webhook",
        project: spec.project,
        day,
        breaches,
        dryRun: opts.dryRun,
      };
      if (!opts.dryRun) {
        if (!env.QUOTA_REVIEW_WEBHOOK_URL || !env.QUOTA_REVIEW_HMAC_SECRET) {
          failures.push(`${spec.project}: missing webhook URL or HMAC secret`);
        } else {
          const res = await postReviewWebhook(
            env.QUOTA_REVIEW_WEBHOOK_URL,
            env.QUOTA_REVIEW_HMAC_SECRET,
            {
              id: `${spec.project}:${day}`,
              project: spec.project,
              day,
              source: "monitor",
              dimension: primary.dimension,
              observed: primary.observed,
              limit: primary.limit,
              breaches,
              rowsRead: metrics.rowsRead,
              rowsWritten: metrics.rowsWritten,
              requests: metrics.requests,
              durationGbS: Number(metrics.durationGbS.toFixed(2)),
            },
          );
          action.status = res.status;
          if (res.status < 200 || res.status >= 300) {
            failures.push(`${spec.project}: review webhook (${day}) answered ${res.status}: ${res.body}`);
          }
        }
      }
      actions.push(action);
    }

    (summary.projects as Record<string, unknown>)[spec.project] = {
      today: todayMetrics,
      yesterday: yesterdayMetrics,
      todayBreaches,
      yesterdayBreaches,
      ...(health ? { health } : {}),
    };
  }

  for (const [script, metrics] of todayUsage) {
    if (tracked.has(script)) continue;
    const breaches = !opts.sinceDay || today >= opts.sinceDay ? findBreaches(metrics) : [];
    (summary.otherScripts as Record<string, unknown>)[script] = { today: metrics, breaches };
    if (breaches.length) {
      failures.push(`untracked script ${script} breached ${breaches.map((b) => b.dimension).join(", ")}`);
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`DO Quota Monitor (${today} UTC${opts.dryRun ? " [dry-run]" : ""})`);
    for (const spec of PROJECTS) {
      const entry = (summary.projects as Record<string, { today: DayUsage; yesterday: DayUsage; health?: HealthResult }>)[
        spec.project
      ]!;
      const t = entry.today;
      const y = entry.yesterday;
      const healthText = entry.health
        ? ` | health=${entry.health.ok ? (entry.health.overdue?.length ? `OVERDUE(${entry.health.overdue.join(",")})` : entry.health.tripped ? "tripped" : "ok") : `ERR(${entry.health.status})`}`
        : "";
      console.log(
        `  ${spec.project.padEnd(14)} today: read=${t.rowsRead} write=${t.rowsWritten} req=${t.requests} gbs=${t.durationGbS.toFixed(1)} | yday: read=${y.rowsRead} write=${y.rowsWritten} req=${y.requests}${healthText}`,
      );
    }
    if (actions.length) console.log("Actions:", JSON.stringify(actions));
    if (failures.length) console.error("Failures:", JSON.stringify(failures));
  }

  if (failures.length) process.exit(1);
}

await main();
