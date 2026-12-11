import { describe, expect, it } from "vitest";

declare global {
  interface ImportMeta {
    /** Vite's, which the test runner builds with. */
    glob(pattern: string, options: { query: string; import: string; eager: true }): Record<string, unknown>;
  }
}

/**
 * Every row a circle owns names its circle when it is made (phase 9). There is
 * no insert default to fall back on, and a null `circle_id` reads as the first
 * circle's, so an insert that forgot would put a second circle's game in the
 * first one's channels without failing. This reads every insert of those
 * tables in `src/` and asks that it says `circleId`.
 */
const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

const OWNED = ["campaigns", "games", "gameDays", "datePolls"];
const INSERT = new RegExp(`\\.insert\\(\\s*schema\\.(${OWNED.join("|")})\\s*\\)`, "g");
/** A raw insert's table and its column list, up to `VALUES` or `SELECT`. */
const RAW_INSERT = /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+`?(campaigns|games|game_days|date_polls)`?\s*\(([\s\S]*?)\b(?:VALUES|SELECT)\b/gi;

/** The text of the `.values(...)` call after an insert, brackets balanced. */
function valuesAfter(source: string, from: number): string {
  const start = source.indexOf(".values(", from);
  if (start < 0) return "";
  let depth = 0;
  for (let i = start + ".values".length; i < source.length; i++) {
    const ch = source[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  return source.slice(start);
}

/** The text with every `...(...)` spread cut out: a circle named only under a condition is not named. */
function withoutSpreads(values: string): string {
  let out = values;
  for (let at = out.indexOf("...("); at >= 0; at = out.indexOf("...(")) {
    let depth = 0;
    let end = out.length;
    for (let i = at + 3; i < out.length; i++) {
      if (out[i] === "(") depth++;
      else if (out[i] === ")" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    out = out.slice(0, at) + out.slice(end);
  }
  return out;
}

describe("inserts of circle-owned rows", () => {
  const found = Object.entries(sources).flatMap(([path, source]) =>
    [...source.matchAll(INSERT)].map((m) => ({ path, table: m[1], values: valuesAfter(source, m.index ?? 0) })),
  );

  it("finds the inserts it is guarding", () => {
    expect(found.length).toBeGreaterThanOrEqual(5);
  });

  it("names a circle in every one", () => {
    const missing = found
      .filter((f) => !/\bcircleId\b/.test(withoutSpreads(f.values)))
      .map((f) => `${f.path} (${f.table})`);
    expect(missing).toEqual([]);
  });

  it("names a circle in every raw SQL insert", () => {
    const raw = Object.entries(sources).flatMap(([path, source]) =>
      [...source.matchAll(RAW_INSERT)].map((m) => ({ path, table: m[1], columns: m[2] ?? "" })),
    );
    expect(raw.length).toBeGreaterThanOrEqual(1);
    const missing = raw.filter((r) => !/\bcircle_id\b/.test(r.columns)).map((r) => `${r.path} (${r.table})`);
    expect(missing).toEqual([]);
  });
});
