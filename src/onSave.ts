import * as vscode from 'vscode';
import { isSelfDescribing, normalizeCode } from './alDiagnostics';
import { applyNamespaces } from './applier';
import { settings } from './config';
import { findReferences, losesImport, uncheckedReferences } from './references';
import { relative, type Report } from './report';
import { askServer, preloadNames } from './resolver';
import type { Runner } from './runner';
import { nameKey, parseHeader, planInsertions } from './usings';
import { contextOf, delay, looksLikeMissingUsing } from './vscodeUtil';

/** How long a save may wait for the AL server. VS Code itself stops waiting for a listener after 1500 ms. */
const HOLD_SAVE_MS = 700;
/** AL reports one second after the last edit (measured with AL 18.1). A report that comes sooner is about older text. */
const REPORT_DELAY_MS = 900;
/** A pause in typing of this length is the moment to ask about new names, so the answers are there on Ctrl+S. */
const TYPING_PAUSE_MS = 300;
/** How long to listen after a save for errors that AL has not reported yet. */
const LATE_REPORT_MS = 6_000;
/** A fix is looked up again after this time, because a change in another file can make a name ambiguous. */
const ANSWER_LIFETIME_MS = 60_000;
/** The most questions at the same time, so that the server has time left for completion and hover. */
const MAX_PARALLEL = 5;
/** The most questions in advance. A project without symbols has hundreds of errors and not one fix. */
const MAX_IN_ADVANCE = 25;
/** After this time a question counts as lost, for example because the server was restarted. */
const ANSWER_TIMEOUT_MS = 20_000;

/** A name that may need a using, and what the AL server offers for it. */
interface Question {
  /** The error message. Not set for a name that AL has not reported on yet. */
  message?: string;
  /** False for an error in a place that `findReferences` does not know. We can only find it where it was. */
  named: boolean;
  range: vscode.Range;
  /** The code at the range. */
  source: string;
  askedAt: number;
  /** Settles when the answer is in `namespaces`. Never rejects. Not set when the server has to be asked (again). */
  answer?: Promise<void>;
  /** One namespace is a fix. Several mean that the name is ambiguous, none that it is not a missing using. */
  namespaces?: string[];
}

interface FileState {
  readonly doc: vscode.TextDocument;
  /** The text after the last save, when every name had its answer. For a file that was just opened: what it had then. */
  checkedText: string;
  /** The text for which we last looked up the names. */
  lastText: string;
  /** What AL reports for the file and can be a missing using, one question per object: see the keys of `findReferences`. */
  errors: Map<string, Question>;
  /** The names that are new since `checkedText`, with the same keys. AL may not have seen them yet. */
  newNames: Map<string, Question>;
  editedAt: number;
  /** Runs out when the user stops typing for a moment. */
  pause?: ReturnType<typeof setTimeout>;
  reportedAt: number;
  /** The usings that were handed to VS Code as part of the save that is going on. */
  offered: string[];
  /** True while we edit the file ourselves. */
  editing: boolean;
  /** Ends the work that is left from the previous save. */
  cycle?: vscode.CancellationTokenSource;
}

type Log = (mark: '+' | '?' | '!', text: string) => void;

/**
 * Adds the missing usings when an AL file is saved (`alAutoUsing.addOnSave`).
 *
 * It does not wait for AL to report an error. AL reports a second after the last key press, and a save does not make it
 * report anything new. But it answers a question about the text as it is now in a fraction of that time. So we ask about the
 * names that were typed since the last report too, and we ask early: when a report comes in and when the user stops typing
 * for a moment. Most answers are there before the user presses Ctrl+S.
 *
 * The usings become part of that same save. What is not known in time is added right after it, followed by a second save.
 */
export class UsingsOnSave implements vscode.Disposable {
  private readonly files = new Map<string, FileState>();
  /** Files we are saving ourselves. That save must not start another round. */
  private readonly ownSaves = new Set<string>();
  private readonly reports = new vscode.EventEmitter<FileState>();
  /** Each lane asks one question at a time. */
  private readonly lanes = Array.from({ length: MAX_PARALLEL }, () => Promise.resolve());
  private nextLane = 0;
  /** The projects for which `preloadNames` was called, so that the first save is not slower than the others. */
  private readonly preloaded = new Set<string>();
  private readonly disposables: vscode.Disposable[];

  constructor(
    private readonly runner: Runner,
    private readonly report: Report,
  ) {
    this.disposables = [
      this.reports,
      vscode.workspace.onDidOpenTextDocument((doc) => void this.stateOf(doc)),
      vscode.workspace.onDidCloseTextDocument((doc) => this.forget(doc)),
      vscode.workspace.onDidChangeTextDocument((e) => this.onEdit(e)),
      vscode.languages.onDidChangeDiagnostics((e) => this.onReport(e.uris)),
      vscode.window.onDidChangeActiveTextEditor((editor) => editor && this.onActivate(editor.document)),
      vscode.workspace.onWillSaveTextDocument((e) => this.onWillSave(e)),
      vscode.workspace.onDidSaveTextDocument((doc) => void this.onDidSave(doc)),
    ];
    vscode.workspace.textDocuments.forEach((doc) => this.stateOf(doc));
    if (vscode.window.activeTextEditor) this.onActivate(vscode.window.activeTextEditor.document);
  }

  dispose(): void {
    for (const { doc } of [...this.files.values()]) this.forget(doc);
    this.disposables.forEach((d) => d.dispose());
  }

  /** What we know about a file. Undefined when we do not look at it on save. */
  private stateOf(doc: vscode.TextDocument): FileState | undefined {
    if (doc.languageId !== 'al' || doc.uri.scheme !== 'file' || doc.isClosed || !settings.addOnSave(doc.uri)) return undefined;
    const key = doc.uri.toString();
    let state = this.files.get(key);
    if (state?.doc !== doc) {
      if (state) this.forget(state.doc);
      state = {
        doc,
        checkedText: doc.getText(),
        lastText: doc.getText(),
        errors: new Map(),
        newNames: new Map(),
        editedAt: 0,
        reportedAt: -Infinity,
        offered: [],
        editing: false,
      };
      this.files.set(key, state);
      this.readErrors(state);
    }
    return state;
  }

  private forget(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    const state = this.files.get(key);
    if (state?.doc !== doc) return;
    clearTimeout(state.pause);
    state.cycle?.cancel();
    this.files.delete(key);
  }

  private onEdit(e: vscode.TextDocumentChangeEvent): void {
    const state = this.files.get(e.document.uri.toString());
    if (!state || e.contentChanges.length === 0) return;
    state.editedAt = Date.now();
    clearTimeout(state.pause);
    state.pause = setTimeout(() => this.askInAdvance(state), TYPING_PAUSE_MS);
  }

  private onReport(uris: readonly vscode.Uri[]): void {
    for (const uri of uris) {
      const state = this.files.get(uri.toString());
      if (!state) continue;
      state.reportedAt = Date.now();
      this.readErrors(state);
      this.askInAdvance(state);
      this.reports.fire(state);
    }
  }

  /** Another file may have changed since this one was last on screen, so earlier answers no longer count. */
  private onActivate(doc: vscode.TextDocument): void {
    const state = this.stateOf(doc);
    if (!state) return;
    for (const question of [...state.errors.values(), ...state.newNames.values()]) question.answer = undefined;
    this.askInAdvance(state);

    const project = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() ?? '';
    const [reference] = this.preloaded.has(project) ? [] : findReferences(doc.getText());
    if (!reference) return;
    this.preloaded.add(project);
    const { line, start, end } = reference;
    const name = doc.getText(new vscode.Range(line, start, line, end)).search(/"|[^\s"]+$/);
    void preloadNames(doc.uri, new vscode.Position(line, start + name));
  }

  /** Reads what AL reports for the file now. A name we have asked about before keeps its answer. */
  private readErrors(state: FileState): void {
    const { doc } = state;
    const codes = settings.diagnosticCodes(doc.uri);
    const diagnostics = vscode.languages.getDiagnostics(doc.uri).filter((d) => looksLikeMissingUsing(doc, d, codes));
    const references = diagnostics.length > 0 ? findReferences(doc.getText()) : [];
    const errors = new Map<string, Question>();
    for (const { code, message, range } of diagnostics) {
      const { start, end } = range;
      const name = references.find((r) => r.line === start.line && r.start <= end.character && r.end >= start.character);
      // Without a name: the same message means the same thing in the whole file, except for AL0118, where the code around it counts.
      const key = name?.key ?? `${normalizeCode(code)}|${isSelfDescribing(code) ? '' : contextOf(doc, range)}|${message}`;
      if (errors.has(key)) continue;
      const newName = state.newNames.get(key);
      // The server had nothing for a new name, but it is an error after all: ask again.
      if (newName?.namespaces?.length === 0) newName.answer = undefined;
      const question = state.errors.get(key) ?? newName ?? newQuestion(range);
      errors.set(key, Object.assign(question, { message, named: !!name, range, source: doc.getText(range) }));
    }
    state.errors = errors;
    // AL does not complain about a name that needed a using. It is fine by now, or AL has not seen it yet: ask again.
    for (const [key, question] of state.newNames) {
      if (question.namespaces?.length && !errors.has(key)) question.answer = undefined;
    }
  }

  private askInAdvance(state: FileState): void {
    if (!vscode.window.visibleTextEditors.some((editor) => editor.document === state.doc)) return;
    if (!settings.addOnSave(state.doc.uri)) return;
    const open = this.questionsFor(state).filter((question) => !isAsked(question));
    void this.ask(state, open.slice(0, MAX_IN_ADVANCE));
  }

  /** Returns when all answers are there. Only asks the server what it has not been asked yet. */
  private async ask({ doc }: FileState, questions: readonly Question[]): Promise<void> {
    const answers = questions.map((question) => {
      if (question.answer && isAsked(question)) return question.answer;
      const lane = this.nextLane++ % MAX_PARALLEL;
      const answer: Promise<void> = (this.lanes[lane] as Promise<void>).then(async () => {
        const { range, source } = question;
        const isInPlace = (): boolean => doc.getText(range) === source;
        const lookup = async (): Promise<string[] | void> => Promise.race([askServer(doc.uri, range), delay(ANSWER_TIMEOUT_MS)]);
        const namespaces = isInPlace() ? await lookup().catch(() => undefined) : undefined;
        if (question.answer !== answer) return;
        // If the code has moved meanwhile, the answer may be about something else. Then the question has to be asked again.
        if (namespaces && isInPlace()) question.namespaces = namespaces;
        else question.answer = undefined;
      });
      this.lanes[lane] = answer;
      Object.assign(question, { askedAt: Date.now(), answer, namespaces: undefined });
      return answer;
    });
    await Promise.all(answers);
  }

  /** Everything in the file that may need a using. Most of it usually has an answer already. */
  private questionsFor(state: FileState): Question[] {
    const { doc, checkedText, errors, newNames } = state;
    const text = doc.getText();
    if (losesImport(state.lastText, text)) {
      for (const question of [...errors.values(), ...newNames.values()]) question.answer = undefined;
    }
    state.lastText = text;

    // The errors are about the text before the last edits, so look where the names are now. They can also be gone.
    const questions = [...errors.values()].filter((q) => !q.named && doc.getText(q.range) === q.source);
    for (const { key, line, start, end } of uncheckedReferences(checkedText, text, errors)) {
      const range = new vscode.Range(line, start, line, end);
      const question = errors.get(key) ?? newNames.get(key) ?? newQuestion(range);
      questions.push(Object.assign(question, { range, source: doc.getText(range) }));
      if (!errors.has(key)) newNames.set(key, question);
    }
    return questions;
  }

  private onWillSave(event: vscode.TextDocumentWillSaveEvent): void {
    const state = this.stateOf(event.document);
    if (!state || this.ownSaves.has(event.document.uri.toString())) return;
    state.cycle?.cancel();
    state.offered = [];
    // Usings are being added to the file at this very moment. What is still missing then is added after the save.
    if (state.editing || this.runner.busy) return;
    const questions = this.questionsFor(state);
    if (questions.length > 0) event.waitUntil(this.editsFor(state, questions));
  }

  private async editsFor(state: FileState, questions: readonly Question[]): Promise<vscode.TextEdit[]> {
    await Promise.race([this.ask(state, questions), delay(HOLD_SAVE_MS)]);
    const plan = planInsertions(state.doc.getText(), certainNamespaces(questions));
    // Added to the list, not set: when Ctrl+S is pressed twice, two of these run at the same time.
    state.offered.push(...plan.added);
    return plan.insertions.map(({ line, character, text }) => vscode.TextEdit.insert(new vscode.Position(line, character), text));
  }

  private async onDidSave(doc: vscode.TextDocument): Promise<void> {
    if (this.ownSaves.delete(doc.uri.toString())) return;
    const state = this.stateOf(doc);
    if (!state) return;
    state.cycle?.cancel();
    const cycle = new vscode.CancellationTokenSource();
    state.cycle = cycle;
    const log = this.logFor(doc);
    try {
      await this.finishSave(state, cycle.token, log);
    } catch (error) {
      log('!', error instanceof Error ? error.message : String(error));
    } finally {
      if (state.cycle === cycle) state.cycle = undefined;
      cycle.dispose();
    }
  }

  /**
   * After the save: add what could not be part of it, then listen whether AL finds more. Fixing one missing using can
   * reveal the next, and a name can stand in a form that `findReferences` does not know.
   */
  private async finishSave(state: FileState, token: vscode.CancellationToken, log: Log): Promise<void> {
    const { doc } = state;
    const noted = new Set<string>();
    const done = new Set<string>();
    const announce = (added: readonly string[]): void => {
      added.forEach((n) => done.add(nameKey(n)));
      log('+', added.map((n) => `using ${n};`).join(' '));
      vscode.window.setStatusBarMessage(`AL Auto Using: added ${done.size} using(s) to ${vscode.workspace.asRelativePath(doc.uri)}`, 5_000);
    };

    const imported = new Set(parseHeader(doc.getText()).usings.map((u) => nameKey(u.name)));
    const inSave = [...new Set(state.offered)].filter((n) => imported.has(nameKey(n)));
    state.offered = [];
    if (inSave.length > 0) announce(inSave);
    let fixed = inSave.length > 0;

    // AL had no fix for these errors. Ask once more: the object may have been added in another file since.
    const justNow = Date.now() - 1_000;
    for (const question of state.errors.values()) {
      if (question.namespaces?.length === 0 && question.askedAt < justNow) question.answer = undefined;
    }

    const passes = settings.maxPasses(doc.uri);
    for (let pass = 1; pass <= passes; ) {
      let questions = this.questionsFor(state);
      await this.ask(state, questions);
      if (questions.some((question) => !question.answer)) {
        // The code moved while we were asking, for example because of the usings that went into the save.
        questions = this.questionsFor(state);
        await this.ask(state, questions);
      }
      if (token.isCancellationRequested || doc.isClosed) return;

      for (const { message, namespaces = [] } of questions) {
        if (!message || namespaces.length < 2 || noted.has(message)) continue;
        noted.add(message);
        log('?', `"${message}" exists in several namespaces: ${namespaces.join(', ')}`);
      }
      // A using that is gone again was taken out by the user, for example with undo. Do not fight over it.
      const missing = planInsertions(doc.getText(), certainNamespaces(questions)).added.filter((n) => !done.has(nameKey(n)));
      if (missing.length > 0) {
        const added = await this.addAndSave(state, missing, token);
        if (added.length > 0) announce(added);
        fixed ||= added.length > 0;
      } else if (isReportCurrent(state)) {
        break;
      }
      // Once the user goes on typing, the rest is up to the next save.
      if (doc.isDirty || !(await this.nextReport(state, token)) || doc.isDirty) break;
      if (fixed) pass++;
      fixed = false;
    }
    if (token.isCancellationRequested || doc.isDirty) return;
    // From here on AL reports it if one of these names goes missing.
    state.checkedText = doc.getText();
    state.newNames.clear();
  }

  /** Adds usings to a file that has just been saved, and saves it again. */
  private addAndSave(state: FileState, namespaces: readonly string[], token: vscode.CancellationToken): Promise<string[]> {
    const { doc } = state;
    return this.runner.exclusive(async () => {
      if (token.isCancellationRequested || doc.isClosed) return [];
      // Unsaved changes at this point are the user's own. They did not ask to save those.
      const saveAgain = !doc.isDirty;
      state.editing = true;
      try {
        const { added, error } = await applyNamespaces(doc.uri, namespaces);
        if (error) throw new Error(error);
        if (saveAgain && doc.isDirty) await this.saveQuietly(doc);
        return added;
      } finally {
        state.editing = false;
      }
    });
  }

  private async saveQuietly(doc: vscode.TextDocument): Promise<void> {
    const key = doc.uri.toString();
    this.ownSaves.add(key);
    try {
      await doc.save();
    } finally {
      this.ownSaves.delete(key);
    }
  }

  /** Waits for the next report on the file. False when none came, or when the work for this save has ended. */
  private nextReport(state: FileState, token: vscode.CancellationToken): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (arrived: boolean): void => {
        clearTimeout(timer);
        listeners.forEach((d) => d.dispose());
        resolve(arrived);
      };
      const timer = setTimeout(() => finish(false), LATE_REPORT_MS);
      const listeners = [
        this.reports.event((reported) => reported === state && finish(true)),
        token.onCancellationRequested(() => finish(false)),
      ];
    });
  }

  /** Writes to the output channel, with a heading above the first line only. A save with nothing to say stays silent. */
  private logFor(doc: vscode.TextDocument): Log {
    let announced = false;
    return (mark, text) => {
      if (!announced) this.report.begin(`on save: ${vscode.workspace.asRelativePath(doc.uri)}`);
      announced = true;
      this.report.line(`  ${mark} ${relative(doc.uri)}: ${text}`);
    };
  }
}

function newQuestion(range: vscode.Range): Question {
  return { named: true, range, source: '', askedAt: 0 };
}

/** True when the last report is about the text as it is now. Otherwise AL still has to look at the last edits. */
function isReportCurrent(state: FileState): boolean {
  return state.reportedAt - state.editedAt >= REPORT_DELAY_MS;
}

/**
 * True when the answer is known or on its way. "No fix" does not expire by itself: a file with an error that has no fix
 * would hold up every save. `finishSave` asks about those again.
 */
function isAsked({ answer, askedAt, namespaces }: Question): boolean {
  return answer !== undefined && (namespaces?.length === 0 || Date.now() - askedAt < ANSWER_LIFETIME_MS);
}

/** A name that exists in several namespaces is never guessed. */
function certainNamespaces(questions: readonly Question[]): string[] {
  return questions.flatMap(({ namespaces }) => (namespaces?.length === 1 ? namespaces : []));
}
