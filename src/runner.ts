import * as vscode from 'vscode';
import { isSelfDescribing, matchesCode } from './alDiagnostics';
import { applyNamespaces, type ApplyResult } from './applier';
import { settings } from './config';
import { relative, type Report } from './report';
import { UsingResolver } from './resolver';
import { projectRootFor, type ProjectRoots } from './scopes';
import { contextOf, waitForDiagnosticsSettled, type SettleOptions } from './vscodeUtil';

export type AmbiguityPolicy = 'ask' | 'skip';

export interface RunOptions {
  uris: readonly vscode.Uri[];
  ambiguity: AmbiguityPolicy;
  maxPasses: number;
  token: vscode.CancellationToken;
  onProgress?: (message: string) => void;
  /** How long to wait for the compiler between passes. */
  settle?: SettleOptions;
  /**
   * Only look at errors that name the missing object or sit next to `::`, without asking the AL server about
   * the rest. Used when saving, where asking about every undeclared variable on every save would be wasteful.
   */
  objectReferencesOnly?: boolean;
  /** Do not log errors for which the server offers no using fix. */
  quietUnresolved?: boolean;
  /** Where log lines go. Defaults to the output channel. */
  log?: (line: string) => void;
}

export interface RunResult {
  /** Diagnostics that were looked at, summed over all passes. */
  matched: number;
  filesChanged: number;
  usingsAdded: number;
  /** Names that exist in several namespaces and were not resolved. */
  ambiguous: number;
  /** Diagnostics for which the server offered no `Add 'using'` fix: errors that are not a missing using. */
  unresolved: number;
  /** Files that were edited in an open editor and are waiting for the user to save them. */
  leftUnsaved: number;
  /** Files that could not be read or written. The run continues with the other files. */
  failed: number;
  passes: number;
  cancelled: boolean;
}

interface FilePlan {
  uri: vscode.Uri;
  namespaces: string[];
}

interface RunState {
  resolver: UsingResolver;
  /** `alAutoUsing.diagnosticCodes` per project folder: each project may set its own. */
  codes: Map<string, string[]>;
  choices: Map<string, string | undefined>;
  noted: Set<string>;
  result: RunResult;
  log: (line: string) => void;
}

const DEFAULT_SETTLE: SettleOptions = { firstChangeMs: 20_000, quietMs: 2_500, hardMs: 120_000 };

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the fix on a list of files, in passes.
 *
 * Each pass first reads every diagnostic and works out the namespaces (phase A), then applies all
 * edits (phase B). Nothing is edited while it is still reading, because every edit makes the AL
 * compiler republish diagnostics. After a pass it waits for the compiler and looks again, since
 * fixing one missing using can reveal the next.
 */
export class Runner {
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly report: Report,
    private readonly projectRoots: ProjectRoots,
  ) {}

  /**
   * Runs are queued, never interleaved: a save that arrives while a command is working on the same file
   * waits for it, so two runs cannot plan the same using twice.
   */
  run(options: RunOptions): Promise<RunResult> {
    const next = this.tail.then(() => this.runNow(options));
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async runNow(options: RunOptions): Promise<RunResult> {
    const roots = await this.projectRoots.get();
    const state: RunState = {
      resolver: new UsingResolver(),
      codes: new Map(),
      choices: new Map(),
      noted: new Set(),
      log: options.log ?? ((line) => this.report.line(line)),
      result: {
        matched: 0,
        filesChanged: 0,
        usingsAdded: 0,
        ambiguous: 0,
        unresolved: 0,
        leftUnsaved: 0,
        failed: 0,
        passes: 0,
        cancelled: false,
      },
    };
    const { result } = state;
    const changed = new Set<string>();

    for (let pass = 1; pass <= options.maxPasses; pass++) {
      if (options.token.isCancellationRequested) break;
      result.passes = pass;

      const plans = await this.collect(pass, options, roots, state);
      if (plans.length === 0 || options.token.isCancellationRequested) break;

      const touched: vscode.Uri[] = [];
      for (const plan of plans) {
        if (options.token.isCancellationRequested) break;
        let applied: ApplyResult;
        try {
          applied = await applyNamespaces(plan.uri, plan.namespaces);
        } catch (error) {
          // A read-only or locked file must not stop the rest of the run.
          applied = { added: [], via: 'none', error: describe(error) };
        }
        if (applied.error) {
          result.failed++;
          state.log(`  ! ${relative(plan.uri)}: ${applied.error}`);
          continue;
        }
        if (applied.added.length === 0) continue;
        touched.push(plan.uri);
        changed.add(plan.uri.toString());
        result.usingsAdded += applied.added.length;
        if (applied.via === 'editor') result.leftUnsaved++;
        state.log(`  + ${relative(plan.uri)}: ${applied.added.map((n) => `using ${n};`).join(' ')}`);
      }
      if (touched.length === 0) break;

      if (pass < options.maxPasses && !options.token.isCancellationRequested) {
        options.onProgress?.('Waiting for the AL compiler...');
        await waitForDiagnosticsSettled(touched, options.settle ?? DEFAULT_SETTLE, options.token);
      }
    }

    result.cancelled = options.token.isCancellationRequested;
    result.filesChanged = changed.size;
    return result;
  }

  /** Phase A: read diagnostics and decide which namespaces each file needs. Edits nothing. */
  private async collect(
    pass: number,
    options: RunOptions,
    roots: readonly vscode.Uri[],
    state: RunState,
  ): Promise<FilePlan[]> {
    const plans: FilePlan[] = [];
    let index = 0;

    for (const uri of options.uris) {
      if (options.token.isCancellationRequested) break;
      index++;
      const all = vscode.languages.getDiagnostics(uri);
      if (all.length === 0) continue;

      const projectKey = projectRootFor(uri, roots)?.toString() ?? '';
      let codes = state.codes.get(projectKey);
      if (!codes) {
        codes = settings.diagnosticCodes(uri);
        state.codes.set(projectKey, codes);
      }
      const wanted = codes;
      const diagnostics = all.filter((d) => matchesCode(d.code, wanted));
      if (diagnostics.length === 0) continue;

      options.onProgress?.(`Pass ${pass}: ${relative(uri)} (${index}/${options.uris.length})`);
      const namespaces = new Set<string>();
      let doc: vscode.TextDocument | undefined;

      try {
        for (const diagnostic of diagnostics) {
          // The cache scope. A message that names the missing object means the same in the whole project.
          // Any other message only means the same next to the same kind of code.
          let scope = projectKey;
          if (!isSelfDescribing(diagnostic.code)) {
            doc ??= await vscode.workspace.openTextDocument(uri);
            const context = contextOf(doc, diagnostic.range);
            if (context === '' && options.objectReferencesOnly) continue;
            scope = `${projectKey}|${context}`;
          }
          state.result.matched++;

          const candidates = await state.resolver.candidates(uri, diagnostic, scope);
          if (candidates.length === 0) {
            this.note(state, 'unresolved', uri, diagnostic.message, options.quietUnresolved ? undefined : `no Add 'using' fix offered for "${diagnostic.message}"`);
          } else if (candidates.length === 1) {
            namespaces.add(candidates[0] as string);
          } else {
            const choice = await this.choose(options.ambiguity, state, scope, diagnostic.message, candidates);
            if (choice) {
              namespaces.add(choice);
            } else {
              this.note(state, 'ambiguous', uri, diagnostic.message, `"${diagnostic.message}" exists in several namespaces: ${candidates.join(', ')}`);
            }
          }
        }
      } catch (error) {
        // For example a stale diagnostic of a file that was deleted. Skip the file, keep going.
        state.result.failed++;
        state.log(`  ! ${relative(uri)}: ${describe(error)}`);
        continue;
      }
      if (namespaces.size > 0) plans.push({ uri, namespaces: [...namespaces] });
    }
    return plans;
  }

  private async choose(
    policy: AmbiguityPolicy,
    state: RunState,
    scope: string,
    message: string,
    candidates: readonly string[],
  ): Promise<string | undefined> {
    const key = `${scope}|${message}`;
    if (state.choices.has(key)) return state.choices.get(key);
    if (policy !== 'ask') return undefined;
    const picked = await vscode.window.showQuickPick([...candidates], {
      title: `${message} - found in several namespaces`,
      placeHolder: 'Pick the namespace to import (Esc skips this name)',
    });
    state.choices.set(key, picked);
    return picked;
  }

  /** Counts each skipped item once, even if later passes see it again, and logs it when there is a text. */
  private note(state: RunState, kind: 'ambiguous' | 'unresolved', uri: vscode.Uri, message: string, text: string | undefined): void {
    const key = `${kind}|${uri.toString()}|${message}`;
    if (state.noted.has(key)) return;
    state.noted.add(key);
    state.result[kind]++;
    if (text !== undefined) state.log(`  ? ${relative(uri)}: ${text}`);
  }
}
