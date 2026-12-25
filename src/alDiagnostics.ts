/**
 * Pure helpers for reading what the AL language server tells us.
 * No `vscode` import, so they can be unit tested.
 */

import { nameKey } from './usings';

/**
 * Compiler errors for which the AL server can offer `Add 'using X;'` (measured with AL 18.1, see docs/blog-notes.md):
 * - AL0185 `Table 'Customer' is missing`: variable types, SourceTable, TableRelation, permissions, implements ...
 * - AL0118 `The name 'Customer' does not exist in the current context`: `Database::Customer`,
 *   `Codeunit::"Sales-Post"` (also inside `[EventSubscriber(...)]`), `"Barcode Symbology"::Code39` ...
 * - AL0247 `The target Table 'Customer' for the extension object is not found`: `extends Customer`.
 */
export const DEFAULT_DIAGNOSTIC_CODES: readonly string[] = ['AL0185', 'AL0118', 'AL0247'];

/** Title of the quick fix this extension adds itself. The resolver must ignore it. */
export const FIX_ALL_TITLE = 'Add all missing usings in this file';

/** A diagnostic code is a string, a number, or `{ value, target }`. Returns it as a string. */
export function normalizeCode(code: unknown): string | undefined {
  if (typeof code === 'string') return code;
  if (typeof code === 'number') return String(code);
  if (code !== null && typeof code === 'object' && 'value' in code) {
    return normalizeCode((code as { value: unknown }).value);
  }
  return undefined;
}

export function matchesCode(code: unknown, wanted: readonly string[]): boolean {
  const normalized = normalizeCode(code)?.toUpperCase();
  if (!normalized) return false;
  return wanted.some((w) => w.toUpperCase() === normalized);
}

const SELF_DESCRIBING_CODES: ReadonlySet<string> = new Set(['AL0185', 'AL0247']);

/**
 * True when the message itself says what is missing (object type and name), so the same message means the
 * same thing in every file of a project. AL0118 is not like that: `The name 'Customer' does not exist` is
 * reported for `Database::Customer` (a missing using) and for a variable nobody declared (not a missing using).
 */
export function isSelfDescribing(code: unknown): boolean {
  return SELF_DESCRIBING_CODES.has(normalizeCode(code)?.toUpperCase() ?? '');
}

/**
 * What surrounds a name in the source. Used to tell object references from everything else when the message
 * does not say what is missing.
 *
 *   `Id := Database::` + Customer                 -> `database::`
 *   `Codeunit.Run(Codeunit::` + "Sales-Post"      -> `codeunit::`
 *   "Barcode Symbology" + `::Code39`              -> `::`
 *   Customer + `.FindFirst();`                    -> `` (not an object reference)
 *
 * @param before the text of the line up to the name
 * @param after the text of the line after the name
 */
export function referenceContext(before: string, after: string): string {
  const qualifier = /([A-Za-z]+)\s*::\s*$/.exec(before)?.[1];
  if (qualifier) return `${qualifier.toLowerCase()}::`;
  return /^\s*::/.test(after) ? '::' : '';
}

/**
 * True when the message is about this name: `Table 'Sales Header' is missing` mentions `"Sales Header"`, but not `Head`.
 * The words around the name depend on the language of VS Code.
 */
export function mentions(message: string, name: string): boolean {
  const escaped = nameKey(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return escaped !== '' && new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'u').test(nameKey(message));
}

const USING_TITLE_RE = /^\s*Add\s+'?using\s+(.+?)\s*;\s*'?\s*$/i;

/** `Add 'using System.Text;'` -> `System.Text`. Anything else (fully qualify, fix all ...) -> undefined. */
export function namespaceFromActionTitle(title: string): string | undefined {
  return USING_TITLE_RE.exec(title)?.[1];
}

export function unique<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}
