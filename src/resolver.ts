import * as vscode from 'vscode';
import { FIX_ALL_TITLE, namespaceFromActionTitle, normalizeCode, unique } from './alDiagnostics';
import { nameKey, parseHeader } from './usings';
import { delay } from './vscodeUtil';

const sorted = (namespaces: readonly string[]): string[] => unique(namespaces).sort((a, b) => a.localeCompare(b));

/** The namespaces of the `Add 'using X;'` fixes among a list of code actions. */
function namespacesIn(actions: readonly { title: string }[]): string[] {
  return sorted(actions.map((a) => namespaceFromActionTitle(a.title)).filter((n): n is string => !!n));
}

/** Asks VS Code for the using fixes at this place. Undefined when no extension offered anything at all. */
async function askVsCode(uri: vscode.Uri, range: vscode.Range): Promise<string[] | undefined> {
  const actions =
    (await vscode.commands.executeCommand<(vscode.Command | vscode.CodeAction)[] | undefined>(
      'vscode.executeCodeActionProvider',
      uri,
      range,
      vscode.CodeActionKind.QuickFix.value,
    )) ?? [];
  const others = actions.filter((a) => a.title !== FIX_ALL_TITLE);
  return others.length > 0 ? namespacesIn(others) : undefined;
}

/** The part of what the AL extension hands to other extensions that we use. It is not documented, so it may be gone one day. */
interface AlExtensionApi {
  getLanguageClient(): { sendRequest(method: string, params: unknown): Promise<unknown> };
}

/** Sends a request about a file to the AL server. Rejects when the server is not running or does not take it from us. */
async function requestFromServer(method: string, uri: vscode.Uri, params: object): Promise<unknown> {
  const al = vscode.extensions.getExtension<AlExtensionApi>('ms-dynamics-smb.al');
  if (!al) throw new Error('The AL extension is not installed.');
  return al.exports.getLanguageClient().sendRequest(method, { textDocument: { uri: uri.toString() }, ...params });
}

const toPosition = ({ line, character }: vscode.Position): object => ({ line, character });

/** The part of a suggestion for the code at the cursor that we use. */
interface Suggestion {
  label: string | { label: string };
  detail?: string;
  additionalTextEdits?: { newText: string }[];
}

async function suggestionsAt(uri: vscode.Uri, position: vscode.Position): Promise<Suggestion[]> {
  const params = { position: toPosition(position), context: { triggerKind: 1 } };
  const list = (await requestFromServer('textDocument/completion', uri, params)) as { items?: Suggestion[] } | Suggestion[] | null;
  return Array.isArray(list) ? list : (list?.items ?? []);
}

/**
 * Takes some of the delay out of the first save of a session. The AL server loads the names of all objects when it needs them
 * for the first time, which takes about a second. A list of suggestions needs the same names, so ask for one. The position has
 * to be right before the name of an object. The first formatting is slow too, so ask for that and throw the result away.
 *
 * False when the server gave no names. It may still have to load the project.
 */
export async function warmUpServer(uri: vscode.Uri, position: vscode.Position): Promise<boolean> {
  try {
    if ((await suggestionsAt(uri, position)).length === 0) return false;
  } catch {
    return false;
  }
  await requestFromServer('textDocument/formatting', uri, { options: { tabSize: 4, insertSpaces: true } }).catch(() => undefined);
  return true;
}

/**
 * Asks the AL server which namespaces have the object at this place. It answers for the text as it is now, also when it has
 * not reported the error yet.
 *
 * VS Code would give the same answer, but only after every extension has looked for quick fixes. Next to a few other popular
 * AL extensions that took 2 to 3 seconds for 7 names, where the AL server itself needs 0.3 seconds. So VS Code is the
 * second choice, for when the AL extension does not let us talk to its server.
 */
export async function askServer(uri: vscode.Uri, range: vscode.Range): Promise<string[]> {
  try {
    const actions = await requestFromServer('textDocument/codeAction', uri, {
      range: { start: toPosition(range.start), end: toPosition(range.end) },
      context: { diagnostics: [], only: [vscode.CodeActionKind.QuickFix.value] },
    });
    return namespacesIn((actions ?? []) as { title: string }[]);
  } catch {
    return (await askVsCode(uri, range)) ?? [];
  }
}

/**
 * Asks the AL server about many objects of the same type at once, by `nameKey`. After a word such as `Record` it suggests every
 * table with the using that the file needs for it. For 2000 tables that takes it 0.2 to 0.3 seconds, as long as two or three
 * questions with `askServer`, and the answers are the same.
 *
 * The position has to be right before the name of an object. A name that is not in the result was not suggested.
 */
export async function askServerForMany(
  uri: vscode.Uri,
  position: vscode.Position,
  type: string,
  names: ReadonlySet<string>,
): Promise<Map<string, string[]>> {
  const found = new Map<string, string[]>();
  const unclear = new Set<string>();
  for (const { label, detail, additionalTextEdits: edits = [] } of await suggestionsAt(uri, position)) {
    const name = typeof label === 'string' ? label : label.label;
    const key = nameKey(name);
    if (!names.has(key)) continue;
    const usings = edits.flatMap(({ newText }) => parseHeader(newText).usings.map((u) => u.name));
    // The details say `Table Customer`. Anything else is not the object we look for, or not only that.
    if (detail?.toLowerCase() !== `${type} ${name}`.toLowerCase() || usings.length !== edits.length) unclear.add(key);
    // Without a using the file has the object already.
    const others = found.get(key) ?? usings;
    found.set(key, usings.length > 0 && others.length > 0 ? sorted([...others, ...usings]) : []);
  }
  for (const key of unclear) found.delete(key);
  return found;
}

const ATTEMPTS = 4;
const RETRY_DELAY_MS = 500;

/**
 * Asks the AL language server which namespaces could fix a diagnostic.
 *
 * It reads the titles of the server's own `Add 'using X;'` quick fixes, so the answer always agrees with the
 * compiler. When a name exists in two apps the server lists one quick fix per namespace, so more than one
 * candidate means the name is ambiguous.
 *
 * Answers are cached for one run. The caller passes a scope (project, plus the source context for messages
 * that do not say what is missing), so a project-wide run asks the server once per missing object, not once
 * per file.
 */
export class UsingResolver {
  private readonly cache = new Map<string, string[]>();

  async candidates(uri: vscode.Uri, diagnostic: vscode.Diagnostic, scope: string): Promise<string[]> {
    const key = `${scope}|${normalizeCode(diagnostic.code) ?? ''}|${diagnostic.message}`;
    const cached = this.cache.get(key);
    if (cached) return cached;

    // The code action command only works for a document that has a model. No editor tab is needed.
    await vscode.workspace.openTextDocument(uri);
    const candidates = await this.fromServer(uri, diagnostic);
    this.cache.set(key, candidates);
    return candidates;
  }

  private async fromServer(uri: vscode.Uri, diagnostic: vscode.Diagnostic): Promise<string[]> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      // An empty list is an answer too: some provider did answer, there is just no using fix for this message.
      const namespaces = await askVsCode(uri, diagnostic.range);
      if (namespaces) return namespaces;
      // Nothing came back at all: the server may not have seen the document yet.
      await delay(RETRY_DELAY_MS);
    }
    return [];
  }
}
