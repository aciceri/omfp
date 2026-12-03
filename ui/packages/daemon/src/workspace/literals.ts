/**
 * A light lexer of TypeScript and JavaScript sources for the loader (`loader.ts`, #396). It finds where a source holds
 * text rather than code (comments, string literals, the text of template literals but not their `${…}` expressions,
 * regular expression literals), so `import.meta` is rewritten only in code, and it finds the string literals in
 * specifier position: right after `from` or `import` (`import "x"`, `import"x"`), or after the `(` of `import(` and
 * `require(`, comments and spaces between them included. A `/` starts a regular expression where an operand is
 * expected (after an operator, an opening bracket, a comma, a keyword such as `return`, or the `)` that closes the
 * condition of `if`, `while`, `for` or `with`), as JavaScript's grammar decides; a postfix `++` or `--` ends an
 * operand, so a `/` after it divides, and so does the `}` closing an object literal (a `{` where an operand is
 * expected), unlike one closing a block. JSX text is read as code.
 */

/** Keywords after which a `/` starts a regular expression. */
const BEFORE_OPERAND = /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;

/** Punctuators after which a `/` starts a regular expression. */
const OPERATORS = "(,=:[!&|?{};+-*%<>~^";

/** Keywords whose parenthesized condition is followed by a statement, not by an operator. */
const CONTROL = /^(?:if|while|for|with)$/;

/**
 * Punctuators after which a `{` opens an object literal rather than a block (`=>` and a `:` inside a block, a label or
 * a `case`, excepted).
 */
const BEFORE_OBJECT = "(,=[!&|?+-*%<>~^:";

/** Keywords after which a `{` opens an object literal. */
const BEFORE_OBJECT_WORD = /^(?:return|typeof|instanceof|in|of|new|delete|void|throw|yield|await)$/;

/** The token a `)` closing a `CONTROL` condition becomes: a statement, so a regular expression, may follow. */
const CONDITION_END = "condition)";

/** A string literal in specifier position: its offsets (quotes included) and its value. */
export interface SpecifierLiteral {
  start: number;
  end: number;
  value: string;
}

/** What `scanSource` finds. */
export interface SourceScan {
  /** For each offset: 1 inside a comment, a string, a template literal's text or a regular expression. */
  text: Uint8Array;
  /** The string literals in specifier position, in source order. */
  specifiers: SpecifierLiteral[];
}

export function scanSource(source: string): SourceScan {
  const text = new Uint8Array(source.length);
  const specifiers: SpecifierLiteral[] = [];
  const length = source.length;
  /** For each open `${`, the brace depth its `}` closes back to. */
  const templates: number[] = [];
  let depth = 0;
  /** For each open `{` (not `${`), whether it opens an object literal, an expression, rather than a block. */
  const braces: boolean[] = [];
  /** For each open `(`, whether it opens the condition of a `CONTROL` keyword. */
  const parens: boolean[] = [];
  /** The last two code tokens: a punctuator, a word, or `"x"` for a literal (an operand). */
  let last = "";
  let beforeLast = "";
  const token = (value: string) => {
    beforeLast = last;
    last = value;
  };
  /** Whether an operand is expected next: a `/` there starts a regular expression, a `++` or `--` is a prefix. */
  const operandNext = () =>
    last === "" || last === CONDITION_END || OPERATORS.includes(last) || BEFORE_OPERAND.test(last);

  /** Marks template text from `start` (a backtick or the `}` of an expression) up to the next `${` or backtick. */
  const templateText = (start: number): number => {
    let j = start + 1;
    while (j < length) {
      const c = source[j];
      if (c === "\\") j += 2;
      else if (c === "`") {
        text.fill(1, start, j + 1);
        token("x");
        return j + 1;
      } else if (c === "$" && source[j + 1] === "{") {
        text.fill(1, start, j + 2);
        templates.push(depth);
        token("{");
        return j + 2;
      } else j++;
    }
    text.fill(1, start, length);
    return length;
  };

  let i = 0;
  while (i < length) {
    const c = source[i] as string;
    const next = source[i + 1];
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", i);
      const stop = end < 0 ? length : end;
      text.fill(1, i, stop);
      i = stop;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? length : end + 2;
      text.fill(1, i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "'") {
      const stop = skipString(source, i, c);
      text.fill(1, i, stop);
      const specifierPosition =
        last === "from" || last === "import" || (last === "(" && (beforeLast === "import" || beforeLast === "require"));
      const value =
        specifierPosition && source[stop - 1] === c && stop - i >= 2 ? decode(source.slice(i, stop)) : undefined;
      if (value !== undefined) specifiers.push({ start: i, end: stop, value });
      i = stop;
      token("x");
      continue;
    }
    if (c === "`") {
      i = templateText(i);
      continue;
    }
    if ((c === "+" || c === "-") && next === c) {
      // A postfix `++` or `--` closes its operand; a prefix one is an operator before the next operand.
      token(operandNext() ? c : "x");
      i += 2;
      continue;
    }
    if (c === "/" && operandNext()) {
      const stop = skipRegex(source, i);
      text.fill(1, i, stop);
      i = stop;
      token("x");
      continue;
    }
    if (/[\w$]/.test(c)) {
      let j = i + 1;
      while (j < length && /[\w$]/.test(source[j] as string)) j++;
      token(source.slice(i, j));
      i = j;
      continue;
    }
    if (c === "(") {
      parens.push(CONTROL.test(last));
      token(c);
      i++;
      continue;
    }
    if (c === ")") {
      token(parens.pop() ? CONDITION_END : c);
      i++;
      continue;
    }
    if (c === "{") {
      depth++;
      const arrow = last === ">" && beforeLast === "=";
      const label = last === ":" && braces.at(-1) === false;
      braces.push(
        !arrow && !label && ((last.length === 1 && BEFORE_OBJECT.includes(last)) || BEFORE_OBJECT_WORD.test(last)),
      );
    }
    if (c === "}") {
      if (templates.length > 0 && templates.at(-1) === depth) {
        templates.pop();
        i = templateText(i);
        continue;
      }
      depth--;
      // An object literal ends an operand: a `/` after it divides.
      if (braces.pop() === true) {
        token("x");
        i++;
        continue;
      }
    }
    if (!/\s/.test(c)) token(c);
    i++;
  }
  return { text, specifiers };
}

/** The value of a string literal (quotes included); `undefined` when its escapes cannot be read. */
function decode(literal: string): string | undefined {
  const inner = literal.slice(1, -1);
  if (!inner.includes("\\")) return inner;
  try {
    const value: unknown = JSON.parse(literal[0] === '"' ? literal : `"${inner.replaceAll("\\'", "'")}"`);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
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
