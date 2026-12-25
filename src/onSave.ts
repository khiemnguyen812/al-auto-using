import * as vscode from 'vscode';
import { isSelfDescribing, matchesCode, mentions, normalizeCode } from './alDiagnostics';
import { applyNamespaces } from './applier';
import { settings } from './config';
import { findReferences, lostImports, suggestionPlaces, typeOf, uncheckedReferences, type Reference } from './references';
import { relative, type Report } from './report';
import { askServer, askServerForMany, warmUpServer } from './resolver';
import type { Runner } from './runner';
import { nameKey, parseHeader, planInsertions } from './usings';
import { contextOf, delay, looksLikeMissingUsing } from './vscodeUtil';

/**
 * How long a save may wait for the AL server. VS Code itself stops waiting for a listener after 1500 ms. Less does not get the
 * file saved any sooner, because the server can only format it when it is done with our question.
 */
const HOLD_SAVE_MS = 1_000;
/** AL reports one second after the last edit (measured with AL 18.1). A report that comes sooner is about older text. */
const REPORT_DELAY_MS = 900;
/** A pause in typing of this length is the moment to ask about new names, so the answers are there on Ctrl+S. */
const TYPING_PAUSE_MS = 300;
/** How long to listen after a save for errors that AL has not reported yet. */
const LATE_REPORT_MS = 6_000;
/** After an automatic save: how long the user must not type before usings are added. */
const AUTO_SAVE_PAUSE_MS = 1_500;
/** A fix is looked up again after this time, because a change in another file can make a name ambiguous. */
const ANSWER_LIFETIME_MS = 60_000;
/** The most questions in advance. A project without symbols has hundreds of errors and not one fix. */
const MAX_IN_ADVANCE = 25;
/** After this time a question counts as lost, for example because the server was restarted. */
const ANSWER_TIMEOUT_MS = 20_000;
/** At how many places in the file we ask about the same name. A name that is fine takes a millisecond for each. */
const MAX_PLACES = 5;
/** The server needs about this long to list all objects of a type, see `askForList`. */
const LIST_MS = 200;
/** After this time without an edit, a save that waited for us and was not done counts as dropped. */
const DROPPED_SAVE_MS = 1_000;
/** How often we repeat a save that was dropped. */
const MAX_SAVE_RETRIES = 3;
/** How often we ask again after a save because something changed while we were asking. */
const MAX_ROUNDS = 3;
/** How often we try `warmUpServer` again in one session. */
const MAX_WARM_UP_RETRIES = 10;

/** A name that may need a using. */
interface Question {
  /** Its key in `errors` and `newNames`. */
  readonly key: string;
  /** What AL reports, and the code at that range. Not set for a name that AL has not reported on yet. */
  error?: { message: string; range: vscode.Range; source: string };
  /**
   * Where to ask, the best place first. The server has no fix for a name in inactive code (`#if`), or where a variable has the
   * name of the object. Then the next place counts.
   */
  places: vscode.Range[];
  /** True when the server suggests the object where it stands, among all others of its type. */
  suggested?: boolean;
  /** All lines that have the name in them. */
  code: string;
  /** Not set when the server has to be asked (again). */
  asked?: Asked;
}

/** One time that we asked the AL server about a name. */
interface Asked {
  at: number;
  /** The lines that had the name in them at that time. */
  code: string;
  /** False while the question waits for its turn. */
  sent: boolean;
  /** Settles when the answer is in `namespaces`. Never rejects. */
  answer: Promise<void>;
  /** One namespace is a fix. Several mean that the name is ambiguous, none that it is not a missing using. */
  namespaces?: string[];
}

/** A save that is going on, or that has just been done. */
interface Saving {
  startedAt: number;
  /** True when VS Code saves the file by itself, because of `files.autoSave`. */
  automatic: boolean;
  /** True when the user was still typing when the file was saved. */
  typedOn: boolean;
  /** The usings that were handed to VS Code as part of the save. */
  offered: string[];
}

interface FileState {
  readonly doc: vscode.TextDocument;
  /** The text after the last save, when every name had its answer. For a file that was just opened: what it had then. */
  checkedText: string;
  /** True when a using was taken away since then. It can be back already, but the names have to be checked again. */
  recheck: boolean;
  /** The usings of `checkedText` that the file does not have any more, and the names that were fine with them. */
  lost?: { usings: string[]; names: Set<string> };
  /** The text for which we last looked up the names, and what we found. */
  lastText: string;
  questions: Question[];
  /** What AL reports for the file and can be a missing using, one question per object: see the keys of `findReferences`. */
  errors: Map<string, Question>;
  /** The names that are new since `checkedText`, with the same keys. AL may not have seen them yet. */
  newNames: Map<string, Question>;
  editedAt: number;
  /** Runs out when the user stops typing for a moment. */
  pause?: ReturnType<typeof setTimeout>;
  reportedAt: number;
  saving: Saving;
  /** Called at the next edit. */
  onNextEdit?: () => void;
  /** Runs out when a save that waited for us is not done, see `expectSave`. */
  saveCheck?: ReturnType<typeof setTimeout>;
  /** How often we repeated a save since the last one that was done. */
  saveRetries: number;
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
  /**
   * Ends with the last question. We ask one at a time: the server does not answer them any faster together, and like this it
   * can do something else in between, such as completion.
   */
  private queue: Promise<void> = Promise.resolve();
  /** When the server last told us about a using, and how long that took. The first ones of a session take 0.3 to 1 second. */
  private lastFound = { at: 0, ms: Infinity };
  /** The projects for which `warmUpServer` was called. */
  private readonly warmedUp = new Set<string>();
  private warmUpRetries = 0;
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
        recheck: false,
        lastText: doc.getText(),
        questions: [],
        errors: new Map(),
        newNames: new Map(),
        editedAt: 0,
        reportedAt: -Infinity,
        saving: newSaving(),
        saveRetries: 0,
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
    clearTimeout(state.saveCheck);
    state.cycle?.cancel();
    this.files.delete(key);
  }

  private onEdit(e: vscode.TextDocumentChangeEvent): void {
    const state = this.files.get(e.document.uri.toString());
    if (!state || e.contentChanges.length === 0) return;
    state.editedAt = Date.now();
    state.onNextEdit?.();
    if (state.saveCheck) this.expectSave(state);
    clearTimeout(state.pause);
    // After typing or a paste more edits follow, also because VS Code formats the text. When lines were deleted, that was it.
    const isDeletion = e.contentChanges.every(({ range, text }) => text === '' && !range.isSingleLine);
    state.pause = setTimeout(() => this.askInAdvance(state), isDeletion ? 0 : TYPING_PAUSE_MS);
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
    void this.warmUp();
  }

  /** Another file may have changed since this one was last on screen, so earlier answers no longer count. */
  private onActivate(doc: vscode.TextDocument): void {
    const state = this.stateOf(doc);
    if (!state) return;
    forgetAnswers(state);
    this.askInAdvance(state);
    void this.warmUp();
  }

  /**
   * Keeps the first save from being slower than the others. A server that is still loading the project may answer right away
   * that it has no names, so we try again when it starts to report.
   */
  private async warmUp(): Promise<void> {
    const doc = vscode.window.activeTextEditor?.document;
    if (!doc || !this.stateOf(doc)) return;
    const project = vscode.workspace.getWorkspaceFolder(doc.uri)?.uri.toString() ?? '';
    const [place] = this.warmedUp.has(project) ? [] : [...suggestionPlaces(doc.getText()).values()].sort(byType);
    if (!place) return;
    this.warmedUp.add(project);
    if (await warmUpServer(doc.uri, new vscode.Position(place.line, place.nameStart))) return;
    if (this.warmUpRetries++ < MAX_WARM_UP_RETRIES) this.warmedUp.delete(project);
  }

  /** Reads what AL reports for the file now. A name we have asked about before keeps its answer. */
  private readErrors(state: FileState): void {
    const { doc } = state;
    const codes = settings.diagnosticCodes(doc.uri);
    const diagnostics = vscode.languages.getDiagnostics(doc.uri).filter((d) => looksLikeMissingUsing(doc, d, codes));
    const references = diagnostics.length > 0 ? findReferences(doc.getText()) : [];
    const errors = new Map<string, Question>();
    let outdated = false;
    for (const { code, message, range } of diagnostics) {
      const { start, end } = range;
      const name = references.find((r) => r.line === start.line && r.start <= end.character && r.end >= start.character && mentions(message, r.name));
      // The message names what stands at the end of the range. When it does not, the text was edited while AL worked on the report.
      const [last = ''] = /(?:"[^"]+"|[\p{L}\p{N}_]+)$/u.exec(doc.getText(range)) ?? [];
      if (!name && !mentions(message, last)) {
        outdated = true;
        continue;
      }
      // Without a name: the same message means the same thing in the whole file, except for AL0118, where the code around it counts.
      const key = name?.key ?? `${normalizeCode(code)}|${isSelfDescribing(code) ? '' : contextOf(doc, range)}|${message}`;
      if (errors.has(key)) continue;
      let question = state.errors.get(key);
      if (!question) {
        question = state.newNames.get(key) ?? newQuestion(key);
        // The server had nothing for a new name, but it is an error after all: ask again.
        if (question.asked?.namespaces?.length === 0) question.asked = undefined;
      }
      question.error = { message, range, source: doc.getText(range) };
      errors.set(key, question);
    }
    if (outdated) {
      // Another report follows. Until then we keep what we know.
      state.reportedAt = -Infinity;
      errors.forEach((question, key) => state.errors.set(key, question));
      return;
    }
    state.errors = errors;
    // AL does not complain about a name that needs a using, and the file does not have that using. So something was changed, or
    // AL has not seen the name yet: ask again.
    const missing = new Set(planInsertions(doc.getText(), [...state.newNames.values()].flatMap(({ asked }) => asked?.namespaces ?? [])).added);
    for (const [key, question] of state.newNames) {
      if (!errors.has(key) && question.asked?.namespaces?.some((namespace) => missing.has(namespace))) question.asked = undefined;
    }
  }

  private askInAdvance(state: FileState): void {
    // A save is on its way. The server has to format the file for it, and answers our question first.
    if (state.saveCheck) return;
    if (!vscode.window.visibleTextEditors.some((editor) => editor.document === state.doc)) return;
    if (!settings.addOnSave(state.doc.uri)) return;
    const open = this.questionsFor(state).filter((question) => !isUpToDate(question));
    void this.ask(state, open.slice(0, MAX_IN_ADVANCE));
  }

  /** Returns when all answers are there. Only asks the server what it has not been asked yet. */
  private async ask(state: FileState, questions: readonly Question[]): Promise<void> {
    for (const question of questions) {
      if (!isUpToDate(question)) this.send(state, question);
    }
    await Promise.all(questions.map(({ asked }) => asked?.answer));
  }

  private send(state: FileState, question: Question): void {
    const { doc } = state;
    const places = question.places.map((range) => ({ range, source: doc.getText(range) }));
    const answer = this.queue.then(async () => {
      // Nobody waits for it any more, or `askForList` had the answer.
      const isDone = (): boolean => question.asked !== asked || asked.namespaces !== undefined;
      if (isDone()) return;
      if (!isFineAgain(state, question)) {
        // It was sent before when `askForList` had no answer for it.
        if (!asked.sent) await this.askForList(state, question, asked);
        if (isDone()) return;
        asked.sent = true;
        const start = Date.now();
        asked.namespaces = await lookUp(doc, places);
        if (asked.namespaces?.length) this.lastFound = { at: Date.now(), ms: Date.now() - start };
      }
      if (!asked.namespaces && question.asked === asked) question.asked = undefined;
    });
    const asked: Asked = { at: Date.now(), code: question.code, sent: false, answer };
    this.queue = answer;
    question.asked = asked;
  }

  /**
   * A name that is fine takes the server a millisecond, but one that is missing takes 0.1 seconds, and up to a second when the
   * server has just started. So when many are missing, for example because usings were deleted, get the list of all objects of
   * the type once. That answers all questions about this type that still wait for their turn.
   */
  private async askForList(state: FileState, question: Question, { at }: Asked): Promise<void> {
    const { doc, lastText, questions } = state;
    const type = typeOf(question);
    const waiting = questions.flatMap(({ key, suggested, asked }) =>
      suggested && asked && !asked.sent && typeOf({ key }) === type ? [{ name: key.slice(type.length + 1), asked }] : [],
    );
    // Usings that were deleted are often not needed any more, and then every name is fine. So first find one that is missing.
    // A server that is slow needs as long for that as for the list.
    const areMissing = this.lastFound.at > at;
    const lost = stillLost(state).length;
    // With one using left to find, only one of the questions takes long.
    const isMany = areMissing && waiting.length > 1 && lost !== 1;
    const isSlow = this.lastFound.ms > LIST_MS && lost > 0 && (areMissing || questions.every(({ asked }) => !asked?.namespaces));
    if (!question.suggested || !(isMany || isSlow)) return;
    // The list does not know whether a name stands in inactive code (`#if`). The server says so when we ask about its place.
    const place = doc.getText() !== lastText || /^\s*#if\b/im.test(lastText) ? undefined : suggestionPlaces(lastText).get(type);
    if (!place) return;
    for (const { asked } of waiting) asked.sent = true;
    const names = new Set(waiting.map(({ name }) => name));
    const start = Date.now();
    const answers = askServerForMany(doc.uri, new vscode.Position(place.line, place.nameStart), type, names).catch(() => undefined);
    const found = await Promise.race([answers, delay(ANSWER_TIMEOUT_MS)]);
    for (const { name, asked } of waiting) asked.namespaces = found?.get(name);
    const hasUsing = waiting.some(({ asked }) => asked.namespaces?.length);
    this.lastFound = { at: hasUsing ? Date.now() : this.lastFound.at, ms: Date.now() - start };
  }

  /** Everything in the file that may need a using. Most of it usually has an answer already. */
  private questionsFor(state: FileState): Question[] {
    const { doc, checkedText, errors, newNames } = state;
    const text = doc.getText();
    if (lostImports(state.lastText, text).length > 0) {
      // Now any name in the file can be missing, also one that was fine before.
      forgetAnswers(state);
      state.recheck = true;
    }
    state.lastText = text;
    const usings = lostImports(checkedText, text);
    state.lost = usings.length > 0 ? { usings, names: new Set(findReferences(checkedText).map(({ key }) => key)) } : undefined;

    const questions: Question[] = (state.questions = []);
    // Not the usings: the answer for `Customer` stays the same when `using Microsoft.Sales.Customer;` is added.
    const lines = text.toLowerCase().split('\n').filter((line) => !/^\s*(?:using|namespace)\s/.test(line));
    const add = (question: Question, name: string, places: vscode.Range[]): void => {
      questions.push(Object.assign(question, { places, code: lines.filter((line) => line.includes(name)).join('\n') }));
    };

    // The errors are about the text before the last edits, so look where the names are now. They can also be gone.
    const names = uncheckedReferences(state.recheck ? '' : checkedText, text, errors);
    const codes = settings.diagnosticCodes(doc.uri);
    for (const [key, references] of names) {
      if (!errors.has(key) && !references.some(({ code }) => matchesCode(code, codes))) continue;
      const question = errors.get(key) ?? newNames.get(key) ?? newQuestion(key);
      if (!errors.has(key)) newNames.set(key, question);
      const reported = question.error?.range.start.line;
      if (reported !== undefined) references.sort((a, b) => Math.abs(a.line - reported) - Math.abs(b.line - reported));
      const places = references.slice(0, MAX_PLACES).map(({ line, start, end }) => new vscode.Range(line, start, line, end));
      question.suggested = references.some(({ suggested }) => suggested !== undefined);
      add(question, (references[0] as Reference).name, places);
    }
    // An error in a place that `findReferences` does not know. We can only find it where it was.
    for (const [key, question] of errors) {
      const { error } = question;
      if (error && !names.has(key) && doc.getText(error.range) === error.source) add(question, error.source.toLowerCase(), [error.range]);
    }
    return questions.sort(byType);
  }

  private onWillSave(event: vscode.TextDocumentWillSaveEvent): void {
    const state = this.stateOf(event.document);
    if (!state || this.ownSaves.has(event.document.uri.toString())) return;
    state.cycle?.cancel();
    stopSaveCheck(state);
    state.saving = newSaving(event.reason === vscode.TextDocumentSaveReason.AfterDelay);
    // Usings are being added to the file at this very moment. What is still missing then is added after the save.
    if (state.saving.automatic || state.editing || this.runner.busy) return;
    const questions = this.questionsFor(state);
    if (questions.length > 0) event.waitUntil(this.editsFor(state, questions).finally(() => this.expectSave(state)));
  }

  /**
   * VS Code formats the file as part of a save (the AL extension turns that on), and a key press during that makes it drop the
   * whole save without a message. Nobody types that fast after Ctrl+S, unless the save had to wait for us. So when it is
   * dropped, save again once the user stops typing.
   */
  private expectSave(state: FileState): void {
    const { doc } = state;
    clearTimeout(state.saveCheck);
    state.saveCheck = setTimeout(() => {
      state.saveCheck = undefined;
      if (!doc.isDirty || doc.isClosed) return;
      // Without an edit there is another reason, such as a file that is read-only. VS Code has told the user about that.
      if (state.editedAt < state.saving.startedAt || state.saveRetries >= MAX_SAVE_RETRIES) return;
      state.saveRetries++;
      // VS Code ignores this one when it is still working on the first one. So keep checking.
      this.expectSave(state);
      doc.save().then(undefined, () => undefined);
    }, DROPPED_SAVE_MS);
  }

  private async editsFor(state: FileState, questions: readonly Question[]): Promise<vscode.TextEdit[]> {
    const { doc, saving } = state;
    const { version } = doc;
    const nextEdit = (): Promise<void> => new Promise((resolve) => (state.onNextEdit = resolve));
    await Promise.race([this.ask(state, questions), nextEdit(), delay(HOLD_SAVE_MS)]);
    if (doc.version !== version) {
      // The user types on, so VS Code would ignore our edits. Next it formats the file, and a key press during that makes it drop
      // the save, see `expectSave`. So give the server nothing else to do, and let the formatting start right after a key press.
      for (const question of questions) {
        if (!question.asked?.sent) question.asked = undefined;
      }
      const typed = doc.version;
      await Promise.race([this.queue.then(nextEdit), delay(TYPING_PAUSE_MS)]);
      saving.typedOn = doc.version !== typed;
      return [];
    }

    const plan = planInsertions(doc.getText(), certainNamespaces(questions));
    saving.offered = plan.added;
    return plan.insertions.map(({ line, character, text }) => vscode.TextEdit.insert(new vscode.Position(line, character), text));
  }

  private async onDidSave(doc: vscode.TextDocument): Promise<void> {
    if (this.ownSaves.delete(doc.uri.toString())) return;
    const state = this.stateOf(doc);
    if (!state) return;
    stopSaveCheck(state);
    state.saveRetries = 0;
    state.cycle?.cancel();
    const cycle = new vscode.CancellationTokenSource();
    state.cycle = cycle;
    const log = this.logFor(doc);
    const { saving } = state;
    state.saving = newSaving();
    try {
      // An automatic save can come in the middle of a name: `Record Item` on the way to `Record "Item Journal Line"`.
      if (saving.automatic && !(await isLeftAlone(doc, cycle.token))) return;
      await this.finishSave(state, saving, cycle.token, log);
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
  private async finishSave(state: FileState, saving: Saving, token: vscode.CancellationToken, log: Log): Promise<void> {
    const { doc } = state;
    const noted = new Set<string>();
    const done = new Set<string>();
    const announce = (added: readonly string[]): void => {
      added.forEach((n) => done.add(nameKey(n)));
      log('+', added.map((n) => `using ${n};`).join(' '));
      vscode.window.setStatusBarMessage(`AL Auto Using: added ${done.size} using(s) to ${vscode.workspace.asRelativePath(doc.uri)}`, 5_000);
    };

    const imported = new Set(parseHeader(doc.getText()).usings.map((u) => nameKey(u.name)));
    const inSave = saving.offered.filter((n) => imported.has(nameKey(n)));
    if (inSave.length > 0) announce(inSave);
    let fixed = inSave.length > 0;

    // AL had no fix for these errors. Ask once more: the object may have been added in another file since.
    const justNow = Date.now() - 1_000;
    for (const question of state.errors.values()) {
      if (question.asked?.namespaces?.length === 0 && question.asked.at < justNow) question.asked = undefined;
    }

    const passes = settings.maxPasses(doc.uri);
    for (let pass = 1; pass <= passes; ) {
      let questions = this.questionsFor(state);
      for (let round = 1; round <= MAX_ROUNDS && !questions.every(isAnswered); round++) {
        await this.ask(state, questions);
        // Meanwhile the text can have changed, and AL can have reported more.
        questions = this.questionsFor(state);
      }
      if (token.isCancellationRequested || doc.isClosed) return;

      for (const { error, asked } of questions) {
        const namespaces = asked?.namespaces ?? [];
        if (!error || namespaces.length < 2 || noted.has(error.message)) continue;
        noted.add(error.message);
        log('?', `"${error.message}" exists in several namespaces: ${namespaces.join(', ')}`);
      }
      // A using that is gone again was taken out by the user, for example with undo. Do not fight over it.
      const missing = planInsertions(doc.getText(), certainNamespaces(questions)).added.filter((n) => !done.has(nameKey(n)));
      if (missing.length > 0) {
        const added = await this.addAndSave(state, saving, missing, token);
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
    state.recheck = false;
    state.newNames.clear();
  }

  /** Adds usings to a file that has just been saved, and saves it again. */
  private addAndSave(state: FileState, saving: Saving, namespaces: readonly string[], token: vscode.CancellationToken): Promise<string[]> {
    const { doc } = state;
    return this.runner.exclusive(async () => {
      if (token.isCancellationRequested || doc.isClosed) return [];
      // Text that the user typed after Ctrl+S is not ours to save. After an automatic save the next one is automatic too.
      const saveAgain = !doc.isDirty && !saving.typedOn && !saving.automatic;
      state.editing = true;
      try {
        let result = await applyNamespaces(doc.uri, namespaces);
        // VS Code rejects an edit when the user presses a key at the same moment.
        for (let retry = 1; result.error && retry <= 3; retry++) result = await applyNamespaces(doc.uri, namespaces);
        if (result.error) throw new Error(result.error);
        if (saveAgain && doc.isDirty) await this.saveQuietly(doc);
        return result.added;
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

function newSaving(automatic = false): Saving {
  return { startedAt: Date.now(), automatic, typedOn: false, offered: [] };
}

function stopSaveCheck(state: FileState): void {
  clearTimeout(state.saveCheck);
  state.saveCheck = undefined;
}

function newQuestion(key: string): Question {
  return { key, places: [], code: '' };
}

/**
 * Tables first and pages last. A table and its pages often need the same using, and the server is a lot faster with the tables.
 * So when usings were taken away, we may not have to ask about the pages at all.
 */
function byType(a: { key: string }, b: { key: string }): number {
  const rank = (type: string): number => (type === 'table' ? 0 : type === 'page' ? 2 : 1);
  return rank(typeOf(a)) - rank(typeOf(b));
}

function forgetAnswers({ errors, newNames }: FileState): void {
  for (const question of [...errors.values(), ...newNames.values()]) question.asked = undefined;
}

/**
 * What the server offers at the first place where it has something to offer. Undefined when it did not answer, or when the code
 * was moved before we could ask. The question has to be asked again. An edit while the server is busy does no harm: the answer
 * is about the text as it was when we asked.
 */
async function lookUp(doc: vscode.TextDocument, places: readonly { range: vscode.Range; source: string }[]): Promise<string[] | undefined> {
  try {
    for (const { range, source } of places) {
      if (doc.getText(range) !== source) return undefined;
      const namespaces = await Promise.race([askServer(doc.uri, range), delay(ANSWER_TIMEOUT_MS)]);
      if (!namespaces) return undefined;
      if (namespaces.length > 0) return namespaces;
    }
    return [];
  } catch {
    return undefined;
  }
}

/** False when the file is edited or saved within `AUTO_SAVE_PAUSE_MS`. */
async function isLeftAlone(doc: vscode.TextDocument, token: vscode.CancellationToken): Promise<boolean> {
  const { version } = doc;
  await delay(AUTO_SAVE_PAUSE_MS);
  return doc.version === version && !token.isCancellationRequested;
}

/** True when the last report is about the text as it is now. Otherwise AL still has to look at the last edits. */
function isReportCurrent(state: FileState): boolean {
  return state.reportedAt - state.editedAt >= REPORT_DELAY_MS;
}

/**
 * True when the answer is known or on its way. It stays valid while the lines that have the name in them are the same. The
 * answer for a name changes when its closing quote is typed, or when a variable gets the same name, and both change such a line.
 */
function isUpToDate({ asked, code }: Question): boolean {
  if (asked?.code !== code) return false;
  // Not for "no fix": a file with an error that has no fix would hold up every save. `finishSave` asks about those again.
  return !asked.namespaces?.length || Date.now() - asked.at < ANSWER_LIFETIME_MS;
}

/** The usings that were taken away and that no answer has brought back yet. */
function stillLost({ lost, questions }: FileState): string[] {
  const found = new Set(certainNamespaces(questions).map(nameKey));
  return lost?.usings.filter((using) => !found.has(using)) ?? [];
}

/** True when all usings that were taken away are about to come back. The name was fine with them, so do not wait for an answer. */
function isFineAgain(state: FileState, { key }: Question): boolean {
  return state.lost?.names.has(key) === true && stillLost(state).length === 0;
}

function isAnswered(question: Question): boolean {
  return isUpToDate(question) && question.asked?.namespaces !== undefined;
}

/** A name that exists in several namespaces is never guessed. */
function certainNamespaces(questions: readonly Question[]): string[] {
  return questions.filter(isAnswered).flatMap(({ asked }) => (asked?.namespaces?.length === 1 ? asked.namespaces : []));
}
