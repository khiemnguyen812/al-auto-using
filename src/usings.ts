/**
 * Pure helpers that work on the text of an AL file.
 * Nothing in here imports `vscode`, so all of it is unit tested with plain vitest.
 */

/** Insert `text` at a 0-based line/character position. Positions refer to the ORIGINAL text. */
export interface Insertion {
  line: number;
  character: number;
  text: string;
}

export interface UsingPlan {
  /** Namespaces that will be inserted, sorted. */
  added: string[];
  /** Requested namespaces that the file already imports. */
  alreadyPresent: string[];
  insertions: Insertion[];
}

export interface HeaderUsing {
  line: number;
  name: string;
  /** False when the using sits inside an `#if` block. Those are never used as anchors. */
  topLevel: boolean;
}

export interface Header {
  eol: string;
  lines: string[];
  /** The namespace of the file, or an empty string. */
  namespace: string;
  /** 0-based line of `namespace X;`, or -1. */
  namespaceLine: number;
  usings: HeaderUsing[];
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_]\w*)`;
const NAME = `${IDENT}(?:\\.${IDENT})*`;
const USING_RE = new RegExp(`^\\s*using\\s+(${NAME})\\s*;`);
const NAMESPACE_RE = new RegExp(`^\\s*namespace\\s+(${NAME})\\s*;`);
const LINE_BREAK = /\r\n|\n|\r/;

/** Name used for comparing and de-duplicating namespaces: no quotes, case-insensitive. */
export function nameKey(name: string): string {
  return name.replace(/"/g, '').toLowerCase();
}

export function compareNames(a: string, b: string): number {
  const x = nameKey(a);
  const y = nameKey(b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Reads the file header: everything above the object declaration. */
export function parseHeader(text: string): Header {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(LINE_BREAK);
  const usings: HeaderUsing[] = [];
  let namespace = '';
  let namespaceLine = -1;
  let ifDepth = 0;
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const line = raw.trim();

    if (inBlockComment) {
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    if (line === '' || line.startsWith('//')) continue;
    if (line.startsWith('/*')) {
      if (!line.includes('*/')) inBlockComment = true;
      continue;
    }
    if (/^#if\b/i.test(line)) {
      ifDepth++;
      continue;
    }
    if (/^#endif\b/i.test(line)) {
      ifDepth = Math.max(0, ifDepth - 1);
      continue;
    }
    if (line.startsWith('#')) continue; // #region, #endregion, #else, #pragma ...

    const declared = NAMESPACE_RE.exec(raw);
    if (declared?.[1]) {
      if (namespaceLine === -1) [namespace, namespaceLine] = [declared[1], i];
      continue;
    }
    const using = USING_RE.exec(raw);
    if (using?.[1]) {
      usings.push({ line: i, name: using[1], topLevel: ifDepth === 0 });
      continue;
    }
    break; // first line of the object (or its doc comment): the header is over
  }
  return { eol, lines, namespace, namespaceLine, usings };
}

/**
 * Works out where to put the missing usings. Existing usings are never moved.
 * - If the existing list is sorted, each new using goes to its sorted place.
 * - Otherwise they are appended after the last using.
 * - With no usings at all they go below `namespace X;` (or to the top of the file).
 */
export function planInsertions(text: string, namespaces: readonly string[]): UsingPlan {
  const header = parseHeader(text);
  const existing = new Set([header.namespace, ...header.usings.map((u) => u.name)].map(nameKey));

  const wanted: string[] = [];
  const alreadyPresent: string[] = [];
  const seen = new Set<string>();
  for (const ns of namespaces) {
    const key = nameKey(ns);
    if (seen.has(key)) continue;
    seen.add(key);
    (existing.has(key) ? alreadyPresent : wanted).push(ns);
  }
  if (wanted.length === 0) return { added: [], alreadyPresent, insertions: [] };
  wanted.sort(compareNames);

  const anchors = header.usings.filter((u) => u.topLevel);
  const insertions = anchors.length > 0 ? nextToAnchors(header, anchors, wanted) : atTop(header, wanted);
  return { added: wanted, alreadyPresent, insertions };
}

function nextToAnchors(header: Header, anchors: HeaderUsing[], wanted: string[]): Insertion[] {
  const { eol, lines } = header;
  const sorted = anchors.every((u, i) => i === 0 || compareNames((anchors[i - 1] as HeaderUsing).name, u.name) <= 0);
  const last = anchors[anchors.length - 1] as HeaderUsing;

  const before = new Map<number, string[]>();
  const after: string[] = [];
  for (const ns of wanted) {
    const target = sorted ? anchors.find((u) => compareNames(u.name, ns) > 0) : undefined;
    if (target) {
      const list = before.get(target.line) ?? [];
      list.push(ns);
      before.set(target.line, list);
    } else {
      after.push(ns);
    }
  }

  const out: Insertion[] = [];
  for (const [line, list] of before) {
    out.push({ line, character: 0, text: list.map((n) => `using ${n};${eol}`).join('') });
  }
  if (after.length > 0) {
    out.push({
      line: last.line,
      character: (lines[last.line] ?? '').length,
      text: after.map((n) => `${eol}using ${n};`).join(''),
    });
  }
  return out.sort((a, b) => a.line - b.line || a.character - b.character);
}

function atTop(header: Header, wanted: string[]): Insertion[] {
  const { eol, lines, namespaceLine } = header;
  const block = wanted.map((n) => `using ${n};`).join(eol);

  if (namespaceLine >= 0) {
    const k = namespaceLine + 1;
    if (k >= lines.length) {
      // `namespace X;` is the last line and has no line break after it
      return [{ line: namespaceLine, character: (lines[namespaceLine] ?? '').length, text: eol + eol + block + eol }];
    }
    if ((lines[k] ?? '').trim() === '') {
      if (k + 1 >= lines.length) return [{ line: k, character: 0, text: eol + block + eol }];
      const next = lines[k + 1] ?? '';
      return [{ line: k + 1, character: 0, text: block + eol + (next.trim() === '' ? '' : eol) }];
    }
    return [{ line: k, character: 0, text: eol + block + eol + eol }];
  }

  const first = firstContentLine(lines);
  if (first >= lines.length) {
    const lastIndex = lines.length - 1;
    const lastLine = lines[lastIndex] ?? '';
    return [{ line: lastIndex, character: lastLine.length, text: (lastLine === '' ? '' : eol) + block + eol }];
  }
  return [{ line: first, character: 0, text: block + eol + eol }];
}

/** First line that is not blank and not a plain `//` or block comment. A `///` doc comment counts as content. */
function firstContentLine(lines: string[]): number {
  let inBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const t = (lines[i] ?? '').trim();
    if (inBlock) {
      if (t.includes('*/')) inBlock = false;
      continue;
    }
    if (t === '') continue;
    if (t.startsWith('///')) return i;
    if (t.startsWith('//')) continue;
    if (t.startsWith('/*')) {
      if (!t.includes('*/')) inBlock = true;
      continue;
    }
    return i;
  }
  return lines.length;
}

function lineStarts(text: string): number[] {
  const starts = [0];
  const re = /\r\n|\n|\r/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) starts.push(m.index + m[0].length);
  return starts;
}

/** Applies insertions to a string. Used when the file is not open in an editor. */
export function applyInsertions(text: string, insertions: readonly Insertion[]): string {
  if (insertions.length === 0) return text;
  const starts = lineStarts(text);
  const items = insertions.map((ins, order) => ({
    offset: (starts[ins.line] ?? text.length) + ins.character,
    text: ins.text,
    order,
  }));
  items.sort((a, b) => b.offset - a.offset || b.order - a.order);
  let result = text;
  for (const item of items) result = result.slice(0, item.offset) + item.text + result.slice(item.offset);
  return result;
}
