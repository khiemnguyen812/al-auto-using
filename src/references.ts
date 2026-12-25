/**
 * Finds the names of other objects in the text of an AL file: `Record Customer`, `Codeunit::"Sales-Post"`,
 * `extends "Customer Card"`. Used on save, to ask the AL server about names it has not reported on yet.
 *
 * This is a quick scan, not a parser, and it does not have to be right. A form it does not know is found a little
 * later, when AL reports the error. A name it finds by mistake costs one question, and the server knows better.
 *
 * No `vscode` import, so all of it is unit tested.
 */
import { nameKey, parseHeader } from './usings';

export interface Reference {
  /** Type and name of the object, for example `table|customer`. The same key needs the same using. */
  key: string;
  line: number;
  start: number;
  end: number;
}

/** The type of object that a word announces. The keys only have to tell apart what can have the same name. */
function typeByWord(types: Record<string, string>): Map<string, string> {
  return new Map(Object.entries(types).flatMap(([type, words]) => words.split(' ').map((word): [string, string] => [word, type])));
}

/** `Record Customer`, `tabledata Customer`, `Page "Customer List"`: the name follows the word. */
const TYPE_WORDS = typeByWord({
  table: 'record table tabledata',
  page: 'page testpage requestpage',
  report: 'report testrequestpage',
  codeunit: 'codeunit',
  query: 'query',
  xmlport: 'xmlport',
  enum: 'enum',
  interface: 'interface',
  controladdin: 'controladdin',
  permissionset: 'permissionset',
});
/** `Database::Customer`, `Codeunit::"Sales-Post"`: the name follows the `::`. */
const SCOPE_WORDS = new Map([...TYPE_WORDS, ['database', 'table']]);
/** `extends Customer`, `implements "Price Source", "Price Handler"`. */
const LIST_WORDS = typeByWord({ extended: 'extends', interface: 'implements', page: 'customizes' });
/** `part(Lines; "Sales Order Subform")`: the name is the second argument. */
const PART_WORDS = typeByWord({ page: 'part', table: 'dataitem tableelement', controladdin: 'usercontrol' });
/** `SourceTable = Customer;` */
const NAME_PROPERTIES = typeByWord({
  table: 'sourcetable tablerelation tableno calcformula',
  page: 'lookuppageid drilldownpageid cardpageid rolecenter',
  permissionset: 'includedpermissionsets excludedpermissionsets',
  implementation: 'implementation defaultimplementation unknownvalueimplementation',
  pagecustomization: 'customizations',
});
/** `Enum::Color.Ordinals()`: here the name in front of the dot is not a namespace. */
const ENUM_METHODS = new Set(['frominteger', 'names', 'ordinals']);
/** Words inside the value of a property that are not names. */
const VALUE_WORDS = new Set('if else where const field filter sum lookup count exist average min max true false'.split(' '));

type Kind = 'word' | 'quoted' | 'other';

interface Token {
  kind: Kind;
  /** Lower case for a word. */
  text: string;
  line: number;
  start: number;
  end: number;
}

// Comments, string literals, quoted names, words, `::`, and any other single character.
const TOKEN_RE = /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^'\r\n]|'')*'?|"(?:[^"\r\n]|"")*"?|[\p{L}\p{N}_]+|::|\r\n|\n|\r|[^\s]/gu;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let line = 0;
  let lineStart = 0;
  for (const match of text.matchAll(TOKEN_RE)) {
    const raw = match[0];
    const at = match.index;
    if (raw === '\n' || raw === '\r\n' || raw === '\r') {
      line++;
      lineStart = at + raw.length;
    } else if (raw.startsWith('/*')) {
      for (const lineBreak of raw.matchAll(/\r\n|\n|\r/g)) {
        line++;
        lineStart = at + lineBreak.index + lineBreak[0].length;
      }
    } else if (!raw.startsWith('//')) {
      const kind: Kind = raw.startsWith('"') ? 'quoted' : /^[\p{L}_]/u.test(raw) ? 'word' : 'other';
      const start = at - lineStart;
      tokens.push({ kind, text: kind === 'word' ? raw.toLowerCase() : raw, line, start, end: start + raw.length });
    }
  }
  return tokens;
}

/** Every reference to another object, in the order of the text. The same key can occur more than once. */
export function findReferences(text: string): Reference[] {
  const tokens = tokenize(text);
  const found: Reference[] = [];
  const at = (index: number): string | undefined => tokens[index]?.text;
  const isName = (index: number): boolean => {
    const kind = tokens[index]?.kind;
    return kind === 'word' || kind === 'quoted';
  };
  /** Adds the name at `index`. The range starts at `from` when that word is on the same line. */
  const add = (type: string, index: number, from = index): void => {
    const name = tokens[index] as Token;
    const first = tokens[from] as Token;
    found.push({ key: `${type}|${nameKey(name.text)}`, line: name.line, start: first.line === name.line ? first.start : name.start, end: name.end });
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as Token;
    if (token.kind === 'other') continue;
    const word = token.kind === 'word' ? token.text : '';

    if (at(i + 1) === '::') {
      // `Rec.Status::Open` is a field and `X::Codeunit::Y` was handled at `X`.
      if (at(i - 1) === '.' || at(i - 1) === '::') continue;
      const type = SCOPE_WORDS.get(word);
      if (!type) add('enum', i);
      else if (isName(i + 2) && (at(i + 3) !== '.' || ENUM_METHODS.has(at(i + 4) ?? ''))) add(type, i + 2);
    } else if (TYPE_WORDS.has(word) && isName(i + 1)) {
      // `Record Microsoft.Sales.Customer.Customer` names the namespace itself.
      if (at(i - 1) !== '.' && at(i - 1) !== '::' && at(i + 2) !== '.') add(TYPE_WORDS.get(word) as string, i + 1, i);
    } else if (LIST_WORDS.has(word) && isName(i + 1)) {
      for (let n = i + 1; isName(n); n += 2) {
        add(LIST_WORDS.get(word) as string, n);
        if (at(n + 1) !== ',') break;
      }
    } else if (PART_WORDS.has(word) && at(i + 1) === '(' && at(i + 3) === ';' && isName(i + 4)) {
      add(PART_WORDS.get(word) as string, i + 4);
    } else if (NAME_PROPERTIES.has(word) && at(i + 1) === '=') {
      let depth = 0;
      for (let n = i + 2; n < tokens.length && at(n) !== ';'; n++) {
        const before = at(n - 1);
        if (at(n) === '(') depth++;
        else if (at(n) === ')') depth--;
        // The name stands first, after a comma, after `else` or `if (...)`, or first in `sum(...)`, never in a condition.
        const opens = depth === 0 ? before === '=' || before === ',' || before === 'else' || before === ')' : depth === 1 && before === '(' && word === 'calcformula';
        if (opens && isName(n) && !VALUE_WORDS.has(at(n) as string)) add(NAME_PROPERTIES.get(word) as string, n);
      }
    }
  }
  return found;
}

/**
 * True when the namespace of the file was changed or a using was taken away. Then any name in the file can be missing, also
 * one that was fine before.
 */
export function losesImport(before: string, now: string): boolean {
  const importsOf = (text: string): string[] => {
    const { lines, namespaceLine, usings } = parseHeader(text);
    return [lines[namespaceLine]?.trim() ?? '', ...usings.map((u) => nameKey(u.name))];
  };
  const imports = new Set(importsOf(now));
  return importsOf(before).some((name) => !imports.has(name));
}

/** The names in `now` that may need a using, one per key. `before` has been checked, and the names in `open` were not fine. */
export function uncheckedReferences(before: string, now: string, open: { has(key: string): boolean }): Reference[] {
  const checked = losesImport(before, now) ? [] : findReferences(before).map((r) => r.key);
  const done = new Set(checked.filter((key) => !open.has(key)));
  const unchecked: Reference[] = [];
  for (const reference of findReferences(now)) {
    if (done.has(reference.key)) continue;
    done.add(reference.key);
    unchecked.push(reference);
  }
  return unchecked;
}
