import { describe, expect, test } from "bun:test";
import { seriesOf, seriesText } from "./src/index.ts";
import { withSeries } from "./src/series.ts";

const tuples = (count: number, at: (n: number) => number[]) =>
  JSON.stringify(Array.from({ length: count }, (_, n) => at(n)));

describe("series", () => {
  test("a long array of number tuples is each position's first number and then every difference", () => {
    const text = tuples(40, (n) => [1_765_200_000 + n * 120, 60 + (n % 2)]);
    expect(seriesOf(text)).toEqual({
      s: [
        [1_765_200_000, ...Array.from({ length: 39 }, () => 120)],
        [60, ...Array.from({ length: 39 }, (_, n) => (n % 2 ? -1 : 1))],
      ],
    });
  });

  test("decimals are scaled to integers, by the most places their position holds", () => {
    const text = tuples(40, (n) => [n, n / 4]);
    const series = seriesOf(text)!;
    expect(series.e).toEqual([0, 2]);
    expect(series.s[1]!.slice(0, 3)).toEqual([0, 25, 25]);
  });

  test("a series reads back as the very text it was made from, also after it went over the wire", () => {
    const texts = [
      tuples(40, (n) => [1_765_200_000 + n * 120, 60 + (n % 7)]),
      tuples(60, (n) => [1_765_200_000_000 + n * 1000, n / 4, -n / 8]),
      tuples(80, (n) => [n % 3 ? -n : n]),
      tuples(50, (n) => [n, 0, n % 2 ? 0.5 : 12, (9999 - n * 100) / 100]),
      tuples(40, (n) => [900_000_000_000_000 - n, -0.001 * (n % 5)]),
    ];
    for (const text of texts) {
      const series = seriesOf(text);
      expect(series).not.toBeNull();
      expect(seriesText(JSON.parse(JSON.stringify(series)))).toBe(text);
    }
  });

  test("text that is not number tuples, or that JSON.stringify would have written another way, stays text", () => {
    const long = tuples(60, (n) => [n, n]);
    const kept = [
      tuples(10, (n) => [n, n]),
      JSON.stringify(JSON.parse(long), null, 1),
      long.replace("[5,5]", "[5,5.50]"),
      long.replace("[5,5]", "[5,1e3]"),
      long.replace("[5,5]", "[5,-0]"),
      long.replace("[5,5]", "[05,5]"),
      long.replace("[5,5]", "[5]"),
      long.replace("[5,5]", "[5,5,5]"),
      long.replace("[5,5]", "[5,null]"),
      long.replace("[5,5]", '[5,"5"]'),
      long.replace("[5,5]", "[5,[5]]"),
      long.replace("[5,5]", "[5,1234567890123456]"),
      long.replace("[5,5]", "[]"),
      long.slice(0, -1),
      `${long} `,
      JSON.stringify(Array.from({ length: 200 }, (_, n) => n)),
      JSON.stringify(Array.from({ length: 60 }, (_, n) => ({ at: n }))),
      "a".repeat(400),
    ];
    for (const text of kept) expect(seriesOf(text)).toBeNull();
  });

  test("the series another client reads the same way: scaled differences back to the server's text", () => {
    expect(seriesText({ s: [[1765200000, 120, 120], [6000, 25, -650], [-5, 5, 1]], e: [0, 2, 1] })).toBe(
      "[[1765200000,60,-0.5],[1765200120,60.25,0],[1765200240,53.75,0.1]]",
    );
  });

  test("past the budget of text read for series, the rest of a response goes out as text", () => {
    const text = tuples(100, (n) => [n, n]);
    const rows = ["a", "b", "c"].map((id) => ({ table: "t", id, deleted: 0 as const, values: { beats: text } }));
    const sent = withSeries(rows, text.length * 2);
    expect(sent.map((row) => typeof row.values.beats)).toEqual(["object", "object", "string"]);
    expect(sent[2]).toBe(rows[2]!);
  });

  test("a series no server made is refused, not read as some text", () => {
    expect(() => seriesText({ s: [] })).toThrow();
    expect(() => seriesText({ s: [[1, 2], [1]] })).toThrow();
    expect(() => seriesText({ s: [[0.5]] })).toThrow();
    expect(() => seriesText({ s: "[[1]]" } as never)).toThrow();
  });
});
