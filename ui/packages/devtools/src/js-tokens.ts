/**
 * A small JavaScript/TypeScript tokenizer for the dev tools: it tells comments, string and template literals, regular
 * expressions, numbers, names and punctuators apart, which is what `spec-trace` (citations count only in comments,
 * never inside string literals) and `mutate` (operators to mutate) need. It is no parser: `/` starts a regular
 * expression after an operator or a keyword, and a quoted string ends at its line's end, so an apostrophe in JSX text
 * spoils at most the rest of its line.
 */

export type TokenKind = "comment" | "string" | "template" | "regex" | "number" | "name" | "punct";

export interface Token {
  kind: TokenKind;
  /** Offsets in the source: `source.slice(start, end)` is the token. */
  start: number;
  end: number;
}

/** Punctuators, longest first so the first match is the longest. */
const PUNCTUATORS = [
  ">>>=",
  "...",
  "===",
  "!==",
  "**=",
  "<<=",
  ">>=",
  ">>>",
  "&&=",
  "||=",
  "??=",
  "=>",
  "==",
  "!=",
  "<=",
  ">=",
  "&&",
  "||",
  "??",
  "?.",
  "++",
  "--",
  "+=",
  "-=",
  "*=",
  "/=",
  "%=",
  "&=",
  "|=",
  "^=",
  "**",
  "<<",
  ">>",
];

/** Keywords after which `/` starts a regular expression. */
const BEFORE_REGEX: Record<string, true> = {
  return: true,
  typeof: true,
  instanceof: true,
  in: true,
  of: true,
  new: true,
  delete: true,
  void: true,
  throw: true,
  case: true,
  do: true,
  else: true,
  yield: true,
  await: true,
};

const NAME = /[\p{ID_Start}$_#][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER = /(?:0[xXbBoO][\da-fA-F_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?)n?/y;

/** The tokens of `source`, whitespace left out. */
export function tokenize(source: string, jsx = false): Token[] {
  const tokens: Token[] = [];
  /** Brace depth inside each open `${` of a template literal, innermost last. */
  const templates: number[] = [];
  let index = 0;
  const push = (kind: TokenKind, end: number) => {
    tokens.push({ kind, start: index, end });
    index = end;
  };
  /** Scans a template literal's text from `from` (after "`" or "}"): to its end or to the next `${`. */
  const templateText = (from: number) => {
    let at = from;
    while (at < source.length) {
      const c = source[at];
      if (c === "\\") at += 2;
      else if (c === "`") return push("template", at + 1);
      else if (c === "$" && source[at + 1] === "{") {
        templates.push(0);
        return push("template", at + 2);
      } else at++;
    }
    push("template", source.length);
  };
  while (index < source.length) {
    const c = source[index] ?? "";
    const next = source[index + 1];
    if (/\s/.test(c)) {
      index++;
      continue;
    }
    if (c === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      push("comment", end === -1 ? source.length : end);
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      push("comment", end === -1 ? source.length : end + 2);
      continue;
    }
    if (c === '"' || c === "'") {
      let at = index + 1;
      while (at < source.length && source[at] !== c && source[at] !== "\n") at += source[at] === "\\" ? 2 : 1;
      push("string", Math.min(source[at] === c ? at + 1 : at, source.length));
      continue;
    }
    if (c === "`") {
      templateText(index + 1);
      continue;
    }
    if (c === "}" && templates.length > 0 && templates.at(-1) === 0) {
      templates.pop();
      templateText(index + 1);
      continue;
    }
    if (
      c === "/" &&
      !(jsx && source[index - 1] === "<" && (next === ">" || /^[\w$]$/.test(next ?? ""))) &&
      regexAllowed(
        source,
        tokens.findLast((token) => token.kind !== "comment"),
      )
    ) {
      let at = index + 1;
      let inClass = false;
      while (at < source.length && source[at] !== "\n") {
        const r = source[at];
        if (r === "\\") at++;
        else if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) break;
        at++;
      }
      NAME.lastIndex = at + 1;
      push("regex", NAME.exec(source)?.index === at + 1 ? NAME.lastIndex : at + 1);
      continue;
    }
    NUMBER.lastIndex = index;
    if (/[\d.]/.test(c) && NUMBER.exec(source) !== null && NUMBER.lastIndex > index && c + next !== "..") {
      push("number", NUMBER.lastIndex);
      continue;
    }
    NAME.lastIndex = index;
    if (NAME.exec(source) !== null) {
      push("name", NAME.lastIndex);
      continue;
    }
    if (templates.length > 0) {
      const depth = templates.length - 1;
      if (c === "{") templates[depth] = (templates[depth] ?? 0) + 1;
      else if (c === "}") templates[depth] = (templates[depth] ?? 1) - 1;
    }
    const punctuator = PUNCTUATORS.find((candidate) => source.startsWith(candidate, index)) ?? c;
    push("punct", index + punctuator.length);
  }
  return tokens;
}

/** Whether a `/` after `previous` starts a regular expression rather than a division. */
function regexAllowed(source: string, previous: Token | undefined): boolean {
  if (previous === undefined) return true;
  const text = source.slice(previous.start, previous.end);
  if (previous.kind === "name") return BEFORE_REGEX[text] === true;
  if (previous.kind === "punct") return text !== ")" && text !== "]" && text !== "}";
  return false;
}

/** 1-based line of each offset, by the starts of the lines of `source`. */
export function lineOf(source: string): (offset: number) => number {
  const starts = [0];
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) starts.push(at + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((starts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
}
