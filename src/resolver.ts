import * as vscode from 'vscode';
import { FIX_ALL_TITLE, namespaceFromActionTitle, normalizeCode, unique } from './alDiagnostics';
import { delay } from './vscodeUtil';

/** The namespaces of the `Add 'using X;'` fixes among a list of code actions. */
function namespacesIn(actions: readonly { title: string }[]): string[] {
  const namespaces = actions.map((a) => namespaceFromActionTitle(a.title)).filter((n): n is string => !!n);
  return unique(namespaces).sort((a, b) => a.localeCompare(b));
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

/**
 * Lets the AL server load the names of all objects. It does that when it needs them for the first time, and then the first
 * question of a session takes about a second longer. A list of suggestions needs the same names, so ask for one. The
 * position has to be right before the name of an object.
 *
 * False when the server gave no names. It may still have to load the project.
 */
export async function preloadNames(uri: vscode.Uri, position: vscode.Position): Promise<boolean> {
  try {
    const params = { position: toPosition(position), context: { triggerKind: 1 } };
    const list = (await requestFromServer('textDocument/completion', uri, params)) as { items?: unknown[] } | unknown[] | null;
    return (Array.isArray(list) ? list : (list?.items ?? [])).length > 0;
  } catch {
    return false;
  }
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
