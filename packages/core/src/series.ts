import type { PatchedRow, PulledRow, Value } from "./types.ts";

/**
 * A long text value that is a JSON array of number tuples, such as a day of `[second, heart rate]` samples, as a
 * revision 2 reader is sent it: one array per tuple position holding its first number and then each difference from
 * the one before. `e` is how many decimal places each position was scaled by, left out when none was. Samples at a
 * steady interval become one number repeated, which compression on the wire all but removes, and the text comes back
 * character for character.
 */
export type Series = { s: number[][]; e?: number[] };
export type WireValue = Value | Series;

export const SERIES_MIN_CHARS = 256;
/**
 * The most text one response or socket message is read for series. Reading costs the server about 3 ms of CPU a
 * megabyte, and a page of a snapshot is bounded in rows, not bytes, so past this the rest goes out as text.
 */
export const SERIES_BUDGET_CHARS = 8_000_000;
/** Half the safe integer range, so the difference of two values is exact. */
const LIMIT = 2 ** 52;
const MAX_DIGITS = 15;
const MAX_ARITY = 8;

const [OPEN, CLOSE, COMMA, MINUS, DOT, ZERO, NINE] = [91, 93, 44, 45, 46, 48, 57];

/**
 * Reads `text` as tuples of numbers written the one way `JSON.stringify` writes them: no space, no exponent, no
 * needless zero. Text written any other way answers null and is sent as it is, so what `seriesText` gives back is
 * always the text that came in.
 */
export function seriesOf(text: string): Series | null {
  const end = text.length - 1;
  if (
    text.length < SERIES_MIN_CHARS ||
    text.charCodeAt(0) !== OPEN ||
    text.charCodeAt(1) !== OPEN ||
    text.charCodeAt(end) !== CLOSE
  ) {
    return null;
  }
  const mantissas: number[][] = [];
  const places: number[][] = [];
  const scales: number[] = [];
  let arity = 0;
  let i = 1;
  for (let tuple = 0; ; tuple++) {
    if (text.charCodeAt(i++) !== OPEN) return null;
    let column = 0;
    for (; ; column++) {
      const negative = text.charCodeAt(i) === MINUS;
      if (negative) i++;
      const start = i;
      let mantissa = 0;
      let code = text.charCodeAt(i);
      while (code >= ZERO && code <= NINE) {
        mantissa = mantissa * 10 + (code - ZERO);
        code = text.charCodeAt(++i);
      }
      const whole = i - start;
      if (whole === 0 || (whole > 1 && text.charCodeAt(start) === ZERO)) return null;
      let decimals = 0;
      if (code === DOT) {
        const from = ++i;
        code = text.charCodeAt(i);
        while (code >= ZERO && code <= NINE) {
          mantissa = mantissa * 10 + (code - ZERO);
          code = text.charCodeAt(++i);
        }
        decimals = i - from;
        if (decimals === 0 || text.charCodeAt(i - 1) === ZERO) return null;
      }
      if (whole + decimals > MAX_DIGITS || (negative && mantissa === 0)) return null;
      if (tuple === 0) {
        if (column === MAX_ARITY) return null;
        mantissas.push([]);
        places.push([]);
        scales.push(0);
      } else if (column >= arity) {
        return null;
      }
      mantissas[column]!.push(negative ? -mantissa : mantissa);
      places[column]!.push(decimals);
      if (decimals > scales[column]!) scales[column] = decimals;
      i++;
      if (code === CLOSE) break;
      if (code !== COMMA) return null;
    }
    if (tuple === 0) arity = column + 1;
    else if (column + 1 !== arity) return null;
    const code = text.charCodeAt(i);
    if (code === CLOSE && i === end) break;
    if (code !== COMMA) return null;
    i++;
  }
  const columns: number[][] = [];
  for (let c = 0; c < arity; c++) {
    const scale = scales[c]!;
    const out: number[] = [];
    let last = 0;
    for (let n = 0; n < mantissas[c]!.length; n++) {
      const value = mantissas[c]![n]! * 10 ** (scale - places[c]![n]!);
      if (Math.abs(value) > LIMIT) return null;
      out.push(value - last);
      last = value;
    }
    columns.push(out);
  }
  return scales.some((scale) => scale > 0) ? { s: columns, e: scales } : { s: columns };
}

const decimal = (scaled: number, scale: number): string => {
  if (!scale) return String(scaled);
  const digits = String(Math.abs(scaled)).padStart(scale + 1, "0");
  const fraction = digits.slice(-scale).replace(/0+$/, "");
  return `${scaled < 0 ? "-" : ""}${digits.slice(0, -scale)}${fraction ? `.${fraction}` : ""}`;
};

/** The text `seriesOf` read. A series no `seriesOf` could have made is a broken response, and throws. */
export function seriesText({ s, e }: Series): string {
  const count = Array.isArray(s) && Array.isArray(s[0]) ? s[0].length : 0;
  if (!count || s.some((column) => !Array.isArray(column) || column.length !== count)) {
    throw new TypeError("a series without columns of one length");
  }
  const totals = s.map(() => 0);
  let text = "[";
  for (let n = 0; n < count; n++) {
    text += n ? ",[" : "[";
    for (let c = 0; c < s.length; c++) {
      const total = (totals[c]! += s[c]![n]!);
      if (!Number.isSafeInteger(total)) throw new TypeError("a series of something other than integers");
      text += (c ? "," : "") + decimal(total, e?.[c] ?? 0);
    }
    text += "]";
  }
  return `${text}]`;
}

export const fromWire = (value: WireValue): Value =>
  value !== null && typeof value === "object" ? seriesText(value) : value;

type Valued = PulledRow | PatchedRow;

function swapped<T extends Valued>(row: T, swap: (value: WireValue) => WireValue): T {
  if (!("values" in row) || !row.values) return row;
  const before: Record<string, WireValue> = row.values;
  let values: Record<string, WireValue> | null = null;
  for (const name in before) {
    const after = swap(before[name]!);
    if (after !== before[name]) (values ??= { ...before })[name] = after;
  }
  return values ? ({ ...row, values } as T) : row;
}

/** Rows as a revision 2 reader is sent them. A row that holds no series is the row itself. */
export function withSeries<T extends Valued>(rows: readonly T[], budget = SERIES_BUDGET_CHARS): T[] {
  let left = budget;
  const within = (value: WireValue): WireValue => {
    if (typeof value !== "string" || value.length < SERIES_MIN_CHARS || value.length > left) return value;
    if (value.charCodeAt(0) !== OPEN || value.charCodeAt(1) !== OPEN) return value;
    left -= value.length;
    return seriesOf(value) ?? value;
  };
  return rows.map((row) => swapped(row, within));
}

/** Rows as the store holds them, whichever way they were sent. */
export const withoutSeries = <T extends Valued>(rows: readonly T[]): T[] =>
  rows.map((row) => swapped(row, fromWire));
