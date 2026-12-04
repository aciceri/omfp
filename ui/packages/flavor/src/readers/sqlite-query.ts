/**
 * The query check of the SQLite reader, shared by its worker and its tests: one SELECT, WITH or VALUES statement, or
 * a refusal naming why (the worker opens the database read-only besides).
 */

/** `sql` without its last `;` when it is one SELECT, WITH or VALUES statement; throws naming what is refused. */
export function checkQuery(sql: string): string {
  let end = sql.length;
  const statements: number[] = [];
  for (let at = 0; at < sql.length; at++) {
    const char = sql[at];
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      at = sql.indexOf(close, at + 1);
      if (at < 0) break;
    } else if (char === "-" && sql[at + 1] === "-") {
      const newline = sql.indexOf("\n", at);
      at = newline < 0 ? sql.length : newline;
    } else if (char === "/" && sql[at + 1] === "*") {
      const close = sql.indexOf("*/", at + 2);
      at = close < 0 ? sql.length : close + 1;
    } else if (char === ";") {
      statements.push(at);
    }
  }
  const last = statements.at(-1);
  if (last !== undefined) {
    const after = sql.slice(last + 1).replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, "");
    if (after.trim() === "" && statements.length === 1) end = last;
    else throw new Error("one statement at a time: this reader runs a single SELECT, WITH or VALUES query");
  }
  const query = sql.slice(0, end);
  const keyword = /^(?:\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*([A-Za-z]+)/.exec(query)?.[1]?.toUpperCase();
  if (keyword !== "SELECT" && keyword !== "WITH" && keyword !== "VALUES") {
    throw new Error(
      `no table or view ${JSON.stringify(sql)}, and as a query it is not one SELECT, WITH or VALUES: ` +
        "this reader only reads (the database is opened read-only)",
    );
  }
  return query;
}
