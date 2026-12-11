import type { SqlDriver, Values } from "./types.ts";

export const rowKey = (table: string, id: string) => `${table}\u0000${id}`;

/**
 * An upsert, never INSERT OR REPLACE: that is a delete plus an insert and cascades through foreign keys. A row whose
 * values already match is not rewritten, so the update hook and table observers stay quiet; returns whether it wrote.
 * With `source`, the table's source column, a stored row of another source is left alone: an id belongs to the source
 * that first brought it.
 */
export function upsert(
  driver: SqlDriver,
  table: string,
  id: string,
  values: Values,
  source?: string,
): boolean {
  const names = Object.keys(values);
  const excluded = names.map((n) => `excluded.${n}`);
  const same = source ? ` AND ${table}.${source} IS excluded.${source}` : "";
  const update = names.length
    ? `DO UPDATE SET ${names.map((n, i) => `${n} = ${excluded[i]}`).join(", ")} WHERE (${names.join(", ")}) IS NOT (${excluded.join(", ")})${same}`
    : "DO NOTHING";
  return (
    driver.exec(
      `INSERT INTO ${table} (id${names.map((n) => `, ${n}`).join("")}) VALUES (?${", ?".repeat(names.length)}) ON CONFLICT (id) ${update} RETURNING 1`,
      [id, ...names.map((n) => values[n]!)],
    ).length > 0
  );
}

/**
 * Sets the given columns of a row that exists, and writes nothing when they already hold these values. Answers
 * whether it wrote, which is false too when there is no such row. With `source`, refuses to modify a row whose source
 * column holds another source.
 */
export function update(
  driver: SqlDriver,
  table: string,
  id: string,
  values: Values,
  source?: { column: string; value: string },
): boolean {
  const names = Object.keys(values);
  if (!names.length) return false;
  const params = names.map((n) => values[n]!);
  const owned = source ? ` AND ${source.column} = ?` : "";
  return (
    driver.exec(
      `UPDATE ${table} SET ${names.map((n) => `${n} = ?`).join(", ")} WHERE id = ?${owned} AND (${names.join(", ")}) IS NOT (${names.map(() => "?").join(", ")}) RETURNING 1`,
      [...params, id, ...(source ? [source.value] : []), ...params],
    ).length > 0
  );
}
