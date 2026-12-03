/**
 * Line-based edits of a TOML document that keep everything they do not touch: comments, other keys, their order and
 * layout (what the Rust daemon's `toml_edit` write-back keeps). It sets `key = value` in a table: the key's line is
 * replaced (keeping its indentation and trailing comment) when the table has it, else added after the table's last
 * key; a table written inline (`fonts = { … }`) or with dotted keys (`fonts.prose = …`) is edited where it is, and a
 * table defined nowhere is appended as `[table]`. Keys are bare or quoted.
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

/**
 * `text` with `key = value` (`value` as TOML text) in table `table` (`ui`, `ui.fonts`, `keymap.threads`, …). The table
 * may be a `[table]` header, an inline table (`fonts = { … }`) or dotted keys (`fonts.prose = …`) of a parent table or
 * of the root; it is appended as a `[table]` header only when it is defined nowhere.
 */
export function setKey(text: string, table: string, key: string, value: string): string {
  const lines = text === "" ? [] : text.split("\n");
  const segments = table.split(".");
  const header = lines.findIndex((line) => tableName(line) === table);
  if (header >= 0) {
    setInBody(lines, header + 1, bodyEnd(lines, header), [key], value);
    return lines.join("\n");
  }
  // Defined inside a parent table (or the root) as an inline table or with dotted keys.
  for (let split = segments.length - 1; split >= 0; split--) {
    const parent = segments.slice(0, split).join(".");
    const parentHeader = split === 0 ? -1 : lines.findIndex((line) => tableName(line) === parent);
    if (split > 0 && parentHeader < 0) continue;
    const begin = parentHeader + 1;
    const end = split === 0 ? firstHeader(lines) : bodyEnd(lines, parentHeader);
    const rest = segments.slice(split);
    if (definesIn(lines, begin, end, rest)) {
      setInBody(lines, begin, end, [...rest, key], value);
      return lines.join("\n");
    }
  }
  while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();
  if (lines.length > 0) lines.push("");
  lines.push(`[${table}]`, `${tomlKey(key)} = ${value}`, "");
  return lines.join("\n");
}

/** The end of the body of the table whose header is line `header`: the next header, or the end. */
function bodyEnd(lines: readonly string[], header: number): number {
  const end = lines.findIndex((line, index) => index > header && isHeader(line));
  return end < 0 ? lines.length : end;
}

function firstHeader(lines: readonly string[]): number {
  const first = lines.findIndex(isHeader);
  return first < 0 ? lines.length : first;
}

/** Whether lines `begin..end` define the key path `path`: an inline table of it, or dotted keys under it. */
function definesIn(lines: readonly string[], begin: number, end: number, path: readonly string[]): boolean {
  for (let index = begin; index < end; index++) {
    const found = keyOf(lines[index] ?? "");
    if (found !== undefined && startsWith(found.path, path)) return true;
  }
  return false;
}

/**
 * Sets the key path `path` to `value` in lines `begin..end` (a table's body): its own line, else the inline table
 * holding it, else a new line after the body's last key (dotted, `a.b = …`, when the path is longer than one key).
 */
function setInBody(lines: string[], begin: number, end: number, path: readonly string[], value: string): void {
  let last = begin - 1;
  for (let index = begin; index < end; index++) {
    const line = lines[index] ?? "";
    const found = keyOf(line);
    if (found === undefined) continue;
    last = index;
    const valueText = line.slice(found.valueStart);
    const comment = trailingComment(valueText);
    if (same(found.path, path)) {
      lines[index] = `${found.indent}${line.slice(found.indent.length, found.valueStart).trimEnd()} ${value}${comment}`;
      return;
    }
    // An inline table holding the path: rewritten with the new value, its other keys kept in order.
    const inner = path.slice(found.path.length);
    if (inner.length > 0 && startsWith(path, found.path) && valueText.trimStart().startsWith("{")) {
      const table = parseValue(valueText.slice(0, valueText.length - comment.length));
      if (typeof table === "object" && table !== null && !Array.isArray(table)) {
        setPath(table as Record<string, unknown>, inner, parseValue(value));
        const keyText = line.slice(found.indent.length, found.valueStart).trimEnd();
        lines[index] = `${found.indent}${keyText} ${inlineValue(table)}${comment}`;
        return;
      }
    }
  }
  lines.splice(last + 1, 0, `${path.map(tomlKey).join(".")} = ${value}`);
}

function setPath(table: Record<string, unknown>, path: readonly string[], value: unknown): void {
  const [head, ...rest] = path;
  if (head === undefined) return;
  if (rest.length === 0) {
    table[head] = value;
    return;
  }
  const next = table[head];
  const child = typeof next === "object" && next !== null && !Array.isArray(next) ? next : {};
  table[head] = child;
  setPath(child as Record<string, unknown>, rest, value);
}

/** A TOML value's text as data. */
function parseValue(text: string): unknown {
  return (Bun.TOML.parse(`v = ${text.trim()}`) as { v: unknown }).v;
}

/** A value as inline TOML: strings, numbers, booleans, arrays and inline tables. */
function inlineValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inlineValue).join(", ")}]`;
  if (typeof value === "object" && value !== null) {
    const fields = Object.entries(value).map(([name, field]) => `${tomlKey(name)} = ${inlineValue(field)}`);
    return fields.length === 0 ? "{}" : `{ ${fields.join(", ")} }`;
  }
  return tomlValue(value as string | number | boolean);
}

function same(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((part, index) => part === b[index]);
}

function startsWith(path: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => part === path[index]);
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

/** The key path of a `key = value` line (`a`, `a.b`, `"a b".c`), its indentation and where its value starts. */
function keyOf(line: string): { path: string[]; indent: string; valueStart: number } | undefined {
  const part = `(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*'|[A-Za-z0-9_-]+)`;
  const match = new RegExp(`^(\\s*)(${part}(?:\\s*\\.\\s*${part})*)\\s*=`).exec(line);
  if (match === null) return undefined;
  const path = (match[2] ?? "").match(new RegExp(part, "g")) ?? [];
  return { path: path.map(unquote), indent: match[1] ?? "", valueStart: match[0].length };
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
