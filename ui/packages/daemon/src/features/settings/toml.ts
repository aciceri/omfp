/**
 * Line-based edits of a TOML document that keep everything they do not touch: comments, other keys, their order and
 * layout (what the Rust daemon's `toml_edit` write-back keeps). It sets `key = value` in a `[table]`: the key's line is
 * replaced (keeping its indentation and trailing comment) when the table has it, else added after the table's last
 * key, and a missing table is appended. Only standard tables (`[a.b]`) are edited; keys are bare or quoted.
 */

/** A TOML value as text: a string, a number or a boolean. */
export function tomlValue(value: string | number | boolean): string {
  // A JSON string is a TOML basic string: the same escapes, `"` delimiters.
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** A key as TOML writes it: bare when it may be, else quoted. */
export function tomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key);
}

/** `text` with `key = value` (`value` as TOML text) in table `table` (`ui`, `ui.fonts`, `keymap.threads`, …). */
export function setKey(text: string, table: string, key: string, value: string): string {
  const lines = text === "" ? [] : text.split("\n");
  const header = lines.findIndex((line) => tableName(line) === table);
  const entry = `${tomlKey(key)} = ${value}`;
  if (header < 0) {
    while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
    if (lines.length > 0) lines.push("");
    lines.push(`[${table}]`, entry, "");
    return lines.join("\n");
  }
  let end = lines.findIndex((line, index) => index > header && isHeader(line));
  if (end < 0) end = lines.length;
  let last = header;
  for (let index = header + 1; index < end; index++) {
    const line = lines[index] ?? "";
    const found = keyOf(line);
    if (found === undefined) continue;
    last = index;
    if (found.key !== key) continue;
    const comment = trailingComment(line.slice(found.valueStart));
    lines[index] = `${found.indent}${entry}${comment}`;
    return lines.join("\n");
  }
  lines.splice(last + 1, 0, entry);
  return lines.join("\n");
}

function isHeader(line: string): boolean {
  return /^\s*\[/.test(line);
}

/** The name of a standard table header line (`[a . "b c"]` → `a.b c`), `undefined` for any other line. */
function tableName(line: string): string | undefined {
  const match = /^\s*\[([^[\]]+)\]\s*(#.*)?$/.exec(line);
  if (match === null) return undefined;
  return (match[1] ?? "")
    .split(".")
    .map((part) => unquote(part.trim()))
    .join(".");
}

/** The key of a `key = value` line, its indentation and where its value starts. */
function keyOf(line: string): { key: string; indent: string; valueStart: number } | undefined {
  const match = /^(\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*=/.exec(line);
  if (match === null) return undefined;
  return { key: unquote(match[2] ?? ""), indent: match[1] ?? "", valueStart: match[0].length };
}

function unquote(key: string): string {
  if (key.startsWith('"')) return JSON.parse(key) as string;
  if (key.startsWith("'")) return key.slice(1, -1);
  return key;
}

/** The `# …` comment after a value with the blanks before it, `""` when there is none: a `#` outside its strings. */
function trailingComment(value: string): string {
  let quote: string | undefined;
  for (let index = 0; index < value.length; index++) {
    const char = value[index];
    if (quote === undefined) {
      if (char === "#") {
        let start = index;
        while (start > 0 && /\s/.test(value[start - 1] ?? "")) start--;
        return value.slice(start).trimEnd();
      }
      if (char === '"' || char === "'") quote = char;
    } else if (char === "\\" && quote === '"') {
      index++;
    } else if (char === quote) {
      quote = undefined;
    }
  }
  return "";
}
