/**
 * Where a TypeScript or JavaScript source holds text rather than code (#396): comments, string literals, the text of
 * template literals (not their `${…}` expressions) and regular expression literals. The loader (`loader.ts`)
 * rewrites import specifiers and `import.meta` properties only where they are code, so the same words inside a string
 * or a comment stay as written. A `/` starts a regular expression where an operand is expected (after an operator,
 * an opening bracket, a comma or a keyword such as `return`), as JavaScript's grammar decides; JSX text is read as
 * code.
 */

/** Keywords after which a `/` starts a regular expression. */
const BEFORE_OPERAND = /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;

/** Punctuators after which a `/` starts a regular expression. */
const OPERATORS = "(,=:[!&|?{};+-*%<>~^";

/** For each offset of `source`: 1 inside a comment, a string, a template literal's text or a regular expression. */
export function literalMask(source: string): Uint8Array {
  const mask = new Uint8Array(source.length);
  const length = source.length;
  /** For each open `${`, the brace depth its `}` closes back to. */
  const templates: number[] = [];
  let depth = 0;
  /** The last code token: a punctuator, a word, or `"x"` for a literal (an operand). */
  let last = "";
  let i = 0;

  /** Marks template text from `start` (a backtick or the `}` of an expression) up to the next `${` or backtick. */
  const templateText = (start: number): number => {
    let j = start + 1;
    while (j < length) {
      const c = source[j];
      if (c === "\\") j += 2;
      else if (c === "`") {
        mask.fill(1, start, j + 1);
        last = "x";
        return j + 1;
      } else if (c === "$" && source[j + 1] === "{") {
        mask.fill(1, start, j + 2);
        templates.push(depth);
        last = "{";
        return j + 2;
      } else j++;
    }
    mask.fill(1, start, length);
    return length;
  };

  while (i < length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? length : end;
      mask.fill(1, i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? length : end + 2;
      mask.fill(1, i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      const stop = skipString(source, i, c);
      mask.fill(1, i, stop);
      i = stop;
      last = "x";
      continue;
    }
    if (c === "`") {
      i = templateText(i);
      continue;
    }
    if (c === "/" && (last === "" || OPERATORS.includes(last) || BEFORE_OPERAND.test(last))) {
      const stop = skipRegex(source, i);
      mask.fill(1, i, stop);
      i = stop;
      last = "x";
      continue;
    }
    if (/[\w$]/.test(c)) {
      let j = i + 1;
      while (j < length && /[\w$]/.test(source[j] as string)) j++;
      last = source.slice(i, j);
      i = j;
      continue;
    }
    if (c === "{") depth++;
    if (c === "}") {
      if (templates.length > 0 && templates.at(-1) === depth) {
        templates.pop();
        i = templateText(i);
        continue;
      }
      depth--;
    }
    if (!/\s/.test(c)) last = c;
    i++;
  }
  return mask;
}

/** The offset right after the string literal opening at `start` (or its line's end, when unterminated). */
function skipString(source: string, start: number, quote: string): number {
  let j = start + 1;
  while (j < source.length) {
    const c = source[j];
    if (c === "\\") j += 2;
    else if (c === quote) return j + 1;
    else if (c === "\n") return j;
    else j++;
  }
  return source.length;
}

/** The offset right after the regular expression literal opening at `start`, flags included. */
function skipRegex(source: string, start: number): number {
  let j = start + 1;
  let inClass = false;
  while (j < source.length) {
    const c = source[j];
    if (c === "\\") j += 2;
    else if (c === "\n") return j;
    else {
      j++;
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) break;
    }
  }
  while (j < source.length && /[a-z]/i.test(source[j] as string)) j++;
  return j;
}
