/**
 * `alAutoUsing.addOnSave` with the real AL language server. Every test sets its own starting text, so they do not depend
 * on each other. The times are from Ctrl+S to a saved file that has the usings.
 */
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { findReferences, typeOf, type Reference } from '../../../src/references';
import { askServer, askServerForMany } from '../../../src/resolver';
import { nameKey } from '../../../src/usings';
import { problems, sleep, uriOf, waitFor } from './helpers';

const FILE = uriOf('src/Codeunits/Clean.codeunit.al');
/** The promise in the README: the using is there within a second. */
const LIMIT_MS = 1_000;

const CUSTOMER = 'Microsoft.Sales.Customer';
const TEXT = 'System.Text';

function codeunit(parameters: string, usings: string[] = [], body = ''): string {
  const imports = usings.length > 0 ? `${usings.map((u) => `using ${u};\n`).join('')}\n` : '';
  return `namespace Fixture.Codeunits;\n\n${imports}codeunit 50106 "Fx Clean"\n{\n    procedure Touch(${parameters})\n    begin\n${body}    end;\n}\n`;
}

/** A codeunit with several members. */
function unit(usings: string[], ...members: string[]): string {
  const imports = usings.length > 0 ? `${usings.map((u) => `using ${u};\n`).join('')}\n` : '';
  return `namespace Fixture.Codeunits;\n\n${imports}codeunit 50106 "Fx Clean"\n{\n${members.join('\n')}}\n`;
}

function procedure(name: string, { parameters = '', variables = '', body = '' }): string {
  return `    procedure ${name}(${parameters})\n${variables && `    var\n        ${variables}\n`}    begin\n${body && `        ${body}\n`}    end;\n`;
}

const missingCount = (): number => ['AL0185', 'AL0118', 'AL0247'].reduce((sum, code) => sum + problems(FILE, code).length, 0);
const onDisk = (): string => fs.readFileSync(FILE.fsPath, 'utf8');

function set(section: string, name: string, value: unknown): Thenable<void> {
  return vscode.workspace.getConfiguration(section).update(name, value, vscode.ConfigurationTarget.Workspace);
}

const setAddOnSave = (on: boolean): Thenable<void> => set('alAutoUsing', 'addOnSave', on);

/** An editor setting for AL files only. The AL extension brings some of its own, such as `formatOnSave`. */
function setForAl(name: string, value: unknown): Thenable<void> {
  return vscode.workspace.getConfiguration('editor', { languageId: 'al' }).update(name, value, vscode.ConfigurationTarget.Workspace, true);
}

async function type(doc: vscode.TextDocument, text: string): Promise<void> {
  const editor = await vscode.window.showTextDocument(doc);
  await editor.edit((edit) => edit.replace(new vscode.Range(0, 0, doc.lineCount, 0), text));
}

/** Saves the text without help from the extension and gives AL the time to look at it. */
async function startWith(text: string): Promise<vscode.TextDocument> {
  await setAddOnSave(false);
  const doc = await vscode.workspace.openTextDocument(FILE);
  await type(doc, text);
  await doc.save();
  await sleep(2_500);
  await setAddOnSave(true);
  return doc;
}

/** The error is on screen, and it takes a person a moment to press Ctrl+S after that. */
async function waitForError(): Promise<void> {
  await waitFor('AL to report the error', () => missingCount() > 0, 60_000, 20);
  await sleep(700);
}

interface Saved {
  /** From Ctrl+S until the file was saved with all the usings. */
  elapsed: number;
  /** How often the file was saved, and when it was saved first. */
  saves: number;
  firstSave: number;
}

async function pressCtrlS(doc: vscode.TextDocument, usings: string[], watchMs = 2_000): Promise<Saved> {
  const complete = (): boolean => usings.every((u) => doc.getText().includes(`using ${u};\n`));
  const started = Date.now();
  const saves: number[] = [];
  let elapsed: number | undefined;
  const listener = vscode.workspace.onDidSaveTextDocument((saved) => {
    if (saved !== doc) return;
    saves.push(Date.now() - started);
    if (complete()) elapsed ??= Date.now() - started;
  });
  try {
    await vscode.commands.executeCommand('workbench.action.files.save');
    const done = await waitFor(`${usings.join(', ')} to be added and saved`, () => elapsed, 20_000, 10);
    await sleep(watchMs); // long enough to notice one more save
    return { elapsed: done, saves: saves.length, firstSave: saves[0] as number };
  } finally {
    listener.dispose();
  }
}

interface AlClient {
  sendRequest: (method: string, ...params: unknown[]) => Promise<unknown>;
}

function alClient(): AlClient {
  const al = vscode.extensions.getExtension<{ getLanguageClient(): AlClient }>('ms-dynamics-smb.al');
  assert.ok(al, 'the AL extension is not installed');
  return al.exports.getLanguageClient();
}

/**
 * The answer comes later. The question itself has to go out at once: the server never answers one about a place that is gone from
 * the text by then.
 */
const slowAnswers = (ms: number) => async (ask: () => Promise<unknown>): Promise<unknown> => {
  const answer = await ask();
  await sleep(ms);
  return answer;
};

/** Runs a test with something between the extension and the AL server. */
async function withClient(handler: (ask: () => Promise<unknown>) => Promise<unknown>, test: () => Promise<void>): Promise<void> {
  const client = alClient();
  const real = client.sendRequest.bind(client);
  let questions = 0;
  client.sendRequest = (method, ...params) => {
    if (method !== 'textDocument/codeAction' && method !== 'textDocument/completion') return real(method, ...params);
    questions++;
    return handler(() => real(method, ...params));
  };
  try {
    await test();
    assert.ok(questions > 0, 'the extension did not ask the AL server');
  } finally {
    // Uncovers the method of the class again.
    delete (client as Partial<AlClient>).sendRequest;
  }
}

function report(what: string, { elapsed, saves }: Saved): void {
  console.log(`      ${what}: ${elapsed} ms, ${saves} save(s)`);
}

describe('adding usings on save with the real AL language server', function () {
  this.timeout(3 * 60_000);

  before(async function () {
    this.timeout(10 * 60_000);
    // AL has loaded the project when it reports an error that needs the symbols.
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit('var Cust: Record Customer'));
    await waitFor('the first AL error', () => missingCount() > 0, 6 * 60_000);
    // The first answer of a session takes AL a second longer than the ones after it.
    await askServer(FILE, (problems(FILE, 'AL0185')[0] as vscode.Diagnostic).range);
  });

  after(async function () {
    await setAddOnSave(false);
  });

  it('the error is on screen: the using is part of the save', async function () {
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit('var Cust: Record Customer'));
    await waitForError();
    const saved = await pressCtrlS(doc, [CUSTOMER]);
    report('the error was on screen', saved);
    assert.strictEqual(onDisk(), codeunit('var Cust: Record Customer', [CUSTOMER]));
    assert.strictEqual(saved.saves, 1, 'one save is enough');
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('Ctrl+S right after typing, before AL has reported anything', async function () {
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit('Symbology: Enum "Barcode Symbology"'));
    assert.strictEqual(missingCount(), 0, 'AL should not have reported the error yet');
    const saved = await pressCtrlS(doc, [TEXT]);
    report('saved right after typing', saved);
    assert.strictEqual(onDisk(), codeunit('Symbology: Enum "Barcode Symbology"', [TEXT]));
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('several missing usings in one save', async function () {
    const parameters = 'var Cust: Record Customer; var Vend: Record Vendor; Symbology: Enum "Barcode Symbology"; var Post: Codeunit "Sales-Post"';
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit(parameters));
    const usings = ['Microsoft.Purchases.Vendor', CUSTOMER, 'Microsoft.Sales.Posting', TEXT];
    const saved = await pressCtrlS(doc, usings);
    report('4 usings, saved right after typing', saved);
    assert.strictEqual(onDisk(), codeunit(parameters, usings));
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('many missing usings: AL is asked once for all tables, not table by table', async function () {
    const tables = ['Customer', 'Vendor', 'Item', '"Sales Header"', '"Purchase Header"', '"G/L Entry"', 'Resource', 'Contact'];
    const parameters = tables.map((name, i) => `var R${i}: Record ${name}`).join('; ');
    const usings = [
      'Microsoft.CRM.Contact',
      'Microsoft.Finance.GeneralLedger.Ledger',
      'Microsoft.Inventory.Item',
      'Microsoft.Projects.Resources.Resource',
      'Microsoft.Purchases.Document',
      'Microsoft.Purchases.Vendor',
      CUSTOMER,
      'Microsoft.Sales.Document',
    ];
    const doc = await startWith(codeunit(''));
    // One by one this takes at least 8 times 200 ms.
    await withClient(
      slowAnswers(200),
      async () => {
        await type(doc, codeunit(parameters));
        const saved = await pressCtrlS(doc, usings);
        report('8 usings, saved right after a paste', saved);
        assert.strictEqual(onDisk(), codeunit(parameters, usings));
        assert.strictEqual(saved.saves, 1);
        assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
      },
    );
  });

  it('a using that was deleted comes back', async function () {
    const parameters = 'var Cust: Record Customer; Symbology: Enum "Barcode Symbology"';
    const doc = await startWith(codeunit(parameters, [CUSTOMER, TEXT]));
    await type(doc, codeunit(parameters, [CUSTOMER]));
    const saved = await pressCtrlS(doc, [TEXT]);
    report('a deleted using', saved);
    assert.strictEqual(onDisk(), codeunit(parameters, [CUSTOMER, TEXT]));
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('all usings that were deleted come back in one save', async function () {
    const parameters = 'var Cust: Record Customer; var Vend: Record Vendor; var Line: Record "Sales Line"; Symbology: Enum "Barcode Symbology"; var Card: Page "Customer Card"';
    const usings = ['Microsoft.Purchases.Vendor', CUSTOMER, 'Microsoft.Sales.Document', TEXT];
    const doc = await startWith(codeunit(parameters, usings));
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((edit) => edit.delete(new vscode.Range(2, 0, 3 + usings.length, 0)));
    assert.strictEqual(doc.getText(), codeunit(parameters));
    const saved = await pressCtrlS(doc, usings);
    report('all usings deleted', saved);
    assert.strictEqual(onDisk(), codeunit(parameters, usings));
    assert.strictEqual(saved.saves, 1);
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('a missing using that AL only sees when another one has been added', async function () {
    // AL looks at the table after `else` when it knows the one before it. The line break is how AL formats it.
    const relation = `TableRelation = if ("No." = const('')) Vendor else\n            Customer;`;
    const table = `table 50106 "Fx Clean"\n{\n    fields\n    {\n        field(1; "No."; Code[20])\n        {\n            ${relation}\n        }\n    }\n}\n`;
    const text = (usings: string[]): string => codeunit('', usings).replace(/codeunit [\s\S]*/, table);
    const usings = ['Microsoft.Purchases.Vendor', CUSTOMER];
    const doc = await startWith(codeunit(''));
    await type(doc, text([]));
    const saved = await pressCtrlS(doc, usings);
    report('two usings, the second one follows the first', saved);
    assert.strictEqual(onDisk(), text(usings));
  });

  it('Ctrl+S on a file without unsaved changes', async function () {
    const doc = await startWith(codeunit('var Cust: Record Customer'));
    assert.ok(!doc.isDirty);
    const saved = await pressCtrlS(doc, [CUSTOMER]);
    report('no unsaved changes', saved);
    assert.strictEqual(onDisk(), codeunit('var Cust: Record Customer', [CUSTOMER]));
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('nothing is missing: the save is not held up and not repeated', async function () {
    const doc = await startWith(codeunit('var Cust: Record Customer', [CUSTOMER]));
    const text = codeunit('var Cust: Record Customer', [CUSTOMER], '        // nothing new here\n');
    await type(doc, text);
    const saved = await pressCtrlS(doc, [CUSTOMER], 3_000);
    report('nothing missing', saved);
    assert.strictEqual(onDisk(), text);
    assert.strictEqual(saved.saves, 1);
    assert.ok(saved.elapsed < LIMIT_MS / 2, `took ${saved.elapsed} ms`);
  });

  it('a name in several namespaces is left alone, the others get their using', async function () {
    const parameters = 'var Amount: Record "Customer Amount"; Symbology: Enum "Barcode Symbology"';
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit(parameters));
    await waitForError();
    await pressCtrlS(doc, [TEXT], 3_000);
    assert.strictEqual(onDisk(), codeunit(parameters, [TEXT]));
  });

  it('an object reference reported as AL0118 gets its using, an undeclared variable is left alone', async function () {
    const body = '        Codeunit.Run(Codeunit::"Sales-Post");\n        Vendor.FindFirst();\n';
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit('', [], body));
    await waitForError();
    const saved = await pressCtrlS(doc, ['Microsoft.Sales.Posting'], 8_000);
    report('Codeunit::"Sales-Post"', saved);
    assert.strictEqual(onDisk(), codeunit('', ['Microsoft.Sales.Posting'], body));
    assert.deepStrictEqual(
      problems(FILE, 'AL0118').map((d) => d.message),
      ["The name 'Vendor' does not exist in the current context."],
    );
  });

  it('a name that is gone again does not get a using', async function () {
    const doc = await startWith(codeunit(''));
    await type(doc, codeunit('var Cust: Record Customer'));
    await waitForError();
    // The word itself is still there.
    const text = codeunit('CustomerNo: Code[20]', [], '        // no Record Customer here\n');
    await type(doc, text);
    await pressCtrlS(doc, [], 3_000);
    assert.strictEqual(onDisk(), text);
  });

  it('a pause before the closing quote of a name', async function () {
    // The extension asks in the pause, and AL has no fix for a name without its closing quote.
    const text = (usings: string[], quote: string): string => unit(usings, procedure('Touch', { body: `if 36 = Database::"Sales Header${quote}\n        then;` }));
    const doc = await startWith(codeunit(''));
    await type(doc, text([], ''));
    await sleep(700);
    await type(doc, text([], '"'));
    const saved = await pressCtrlS(doc, ['Microsoft.Sales.Document']);
    report('the closing quote came last', saved);
    assert.strictEqual(onDisk(), text(['Microsoft.Sales.Document'], '"'));
    assert.strictEqual(saved.saves, 1);
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
  });

  it('a name that also stands where AL has no fix for it', async function () {
    const inactive = `#if NEVER_DEFINED\n${procedure('Old', { parameters: 'var Hdr: Record "Sales Header"' })}#endif\n`;
    const hidden = procedure('Hidden', { variables: '"Barcode Symbology": Option A,B;', body: 'if "Barcode Symbology" = "Barcode Symbology"::A then;' });
    const parameters = 'var Hdr: Record "Sales Header"';
    const missing = [procedure('One', { parameters }), procedure('Two', { body: 'Message(Format("Barcode Symbology"::Code39));' })];
    const usings = ['Microsoft.Sales.Document', TEXT];
    const doc = await startWith(unit([], inactive, hidden));
    await type(doc, unit([], inactive, hidden, ...missing));
    const saved = await pressCtrlS(doc, usings);
    report('inactive code and a variable above', saved);
    assert.strictEqual(onDisk(), unit(usings, inactive, hidden, ...missing));
    assert.strictEqual(saved.saves, 1);
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);

    // The same when AL has reported the errors, and they are not where the names stand first.
    await type(doc, unit([], inactive, hidden, ...missing));
    await waitForError();
    await pressCtrlS(doc, usings);
    assert.strictEqual(onDisk(), unit(usings, inactive, hidden, ...missing));
  });

  it('a variable that is declared after it was used does not get a using', async function () {
    const body = 'if "Barcode Symbology" = "Barcode Symbology"::A then;';
    const doc = await startWith(codeunit(''));
    await type(doc, unit([], procedure('Touch', { body })));
    await sleep(700); // By now the extension knows that there is a using for this name.
    const text = unit([], procedure('Touch', { variables: '"Barcode Symbology": Option A,B;', body }));
    await type(doc, text);
    await pressCtrlS(doc, [], 3_000);
    assert.strictEqual(onDisk(), text);
  });

  it('leaves alone what the setting diagnosticCodes leaves out', async function () {
    const text = (usings: string[]): string => unit(usings, procedure('Touch', { parameters: 'Symbology: Enum "Barcode Symbology"', body: 'if 18 = Database::Customer then;' }));
    const doc = await startWith(codeunit(''));
    await set('alAutoUsing', 'diagnosticCodes', ['AL0185']);
    try {
      await type(doc, text([]));
      await pressCtrlS(doc, [TEXT], 3_000);
      assert.strictEqual(onDisk(), text([TEXT]));
    } finally {
      await set('alAutoUsing', 'diagnosticCodes', undefined);
    }
  });

  it('files.autoSave: a pause in the middle of a name does not add a using for half the name', async function () {
    const doc = await startWith(codeunit(''));
    await set('files', 'autoSave', 'afterDelay');
    try {
      await type(doc, codeunit('var Line: Record Item'));
      await waitFor('the automatic save', () => !doc.isDirty, 5_000, 10);
      await sleep(500);
      const parameters = 'var Line: Record "Item Journal Line"';
      await type(doc, codeunit(parameters));
      const usings = ['Microsoft.Inventory.Journal'];
      await waitFor('the using to be saved', () => onDisk() !== codeunit('var Line: Record Item') && onDisk().includes('using '), 10_000, 50);
      await sleep(2_000);
      assert.strictEqual(onDisk(), codeunit(parameters, usings));
    } finally {
      await set('files', 'autoSave', undefined);
    }
  });

  it('finds every form of reference before AL reports it', async function () {
    const doc = await startWith(codeunit(''));
    const forms: Record<string, string[]> = {
      [codeunit('var Cust: Record Customer; var Card: Page "Customer Card"; var Post: Codeunit "Sales-Post"')]: [CUSTOMER, 'Microsoft.Sales.Posting'],
      [codeunit('Provider: Interface "Barcode Font Provider"')]: [TEXT],
      [codeunit('', [], '        Page.Run(Page::"Customer Card");\n        Codeunit.Run(Codeunit::"Sales-Post");\n')]: [CUSTOMER, 'Microsoft.Sales.Posting'],
      [codeunit('', [], '        if Database::Customer = 18 then\n            exit;\n')]: [CUSTOMER],
      [codeunit('', [], '        Message(Format("Barcode Symbology"::Code39));\n')]: [TEXT],
      [codeunit('', [], '        Message(Format(Enum::"Barcode Symbology"::Code39));\n')]: [TEXT],
      [codeunit('', [], '        Message(Format(Enum::"Barcode Symbology".Names()));\n')]: [TEXT],
      [`namespace Fixture.Codeunits;\n\ncodeunit 50106 "Fx Clean" implements "Barcode Font Provider"\n{\n}\n`]: [TEXT],
      // The name of an enum, but here it is a variable.
      ['namespace Fixture.Codeunits;\n\ncodeunit 50106 "Fx Clean"\n{\n    procedure Touch()\n    var\n        "Barcode Symbology": Option A,B;\n    begin\n        if "Barcode Symbology" = "Barcode Symbology"::A then\n            exit;\n    end;\n}\n']: [],
      ['namespace Fixture.Codeunits;\n\ntableextension 50106 "Fx Clean" extends Customer\n{\n}\n']: [CUSTOMER],
      ['namespace Fixture.Codeunits;\n\npageextension 50106 "Fx Clean" extends "Customer Card"\n{\n}\n']: [CUSTOMER],
      ['namespace Fixture.Codeunits;\n\npage 50106 "Fx Clean"\n{\n    SourceTable = Customer;\n}\n']: [CUSTOMER],
      ['namespace Fixture.Codeunits;\n\npermissionset 50106 "Fx Clean"\n{\n    Permissions = tabledata Customer = R,\n                  codeunit "Sales-Post" = X;\n}\n']: [CUSTOMER, 'Microsoft.Sales.Posting'],
      ['namespace Fixture.Codeunits;\n\npage 50106 "Fx Clean"\n{\n    CardPageId = "Customer Card";\n\n    layout\n    {\n        area(Content)\n        {\n            part(Lines; "Sales Order Subform") { }\n        }\n    }\n}\n']: [CUSTOMER, 'Microsoft.Sales.Document'],
      ['namespace Fixture.Codeunits;\n\nreport 50106 "Fx Clean"\n{\n    dataset\n    {\n        dataitem(Cust; Customer) { }\n    }\n}\n']: [CUSTOMER],
      ['namespace Fixture.Codeunits;\n\ntable 50106 "Fx Clean"\n{\n    fields\n    {\n        field(1; "No."; Code[20]) { TableRelation = Customer where("No." = field("No.")); }\n        field(2; Lines; Integer) { FieldClass = FlowField; CalcFormula = count("Sales Line"); }\n    }\n}\n']: [CUSTOMER, 'Microsoft.Sales.Document'],
    };
    const wrong: string[] = [];
    for (const [text, expected] of Object.entries(forms)) {
      await type(doc, text);
      const answers = await Promise.all(
        findReferences(text).map(async (reference) => {
          const { line, start, nameStart, end, name, suggested } = reference;
          const answer = await askServer(doc.uri, new vscode.Range(line, start, line, end));
          if (suggested) {
            // The list of all objects has to say the same.
            const key = nameKey(name);
            const listed = (await askServerForMany(doc.uri, new vscode.Position(line, nameStart), typeOf(reference), new Set([key]))).get(key);
            if (listed?.join() !== answer.join()) wrong.push(`${name}: ${answer.join(', ')}, but the list has ${listed?.join(', ')} in:\n${text}`);
          }
          return answer;
        }),
      );
      const found = [...new Set(answers.flat())].sort();
      if (found.join() !== [...expected].sort().join()) wrong.push(`found ${found.join(', ') || 'nothing'} in:\n${text}`);
    }
    assert.deepStrictEqual(wrong, []);
  });

  it('canary: the list of all objects knows what is ambiguous and what needs no using', async function () {
    const text = codeunit('var Amount: Record "Customer Amount"; var Itm: Record Item', ['Microsoft.Inventory.Item']);
    const doc = await startWith(codeunit(''));
    await type(doc, text);
    const [{ line, nameStart }] = findReferences(text) as [Reference];
    const names = new Set(['customer amount', 'customer', 'item', 'fx case', 'no such table']);
    const found = await askServerForMany(doc.uri, new vscode.Position(line, nameStart), 'table', names);
    assert.strictEqual(found.get('customer amount')?.length, 2);
    assert.deepStrictEqual(found.get('customer'), [CUSTOMER]);
    assert.deepStrictEqual(found.get('item'), []);
    assert.deepStrictEqual(found.get('fx case'), ['Fixture.Tables']);
    assert.ok(!found.has('no such table'));
  });

  it('canary: an answer is about the text as it was when we asked', async function () {
    const text = codeunit('var Cust: Record Customer');
    const doc = await startWith(text);
    const [{ line, start, end }] = findReferences(text) as [Reference];
    const answer = askServer(doc.uri, new vscode.Range(line, start, line, end));
    await type(doc, codeunit(''));
    assert.deepStrictEqual(await answer, [CUSTOMER]);
  });

  it('AL needs long to answer: the file is saved first and the using follows', async function () {
    const parameters = 'var Itm: Record Item';
    const doc = await startWith(codeunit(''));
    await withClient(
      slowAnswers(2_500),
      async () => {
        await type(doc, codeunit(parameters));
        const saved = await pressCtrlS(doc, ['Microsoft.Inventory.Item']);
        report('slow server', saved);
        assert.strictEqual(onDisk(), codeunit(parameters, ['Microsoft.Inventory.Item']));
        assert.strictEqual(saved.saves, 2);
        assert.ok(saved.firstSave < 1_500, `the first save took ${saved.firstSave} ms`);
      },
    );
  });

  it('AL needs long to answer: what the user types meanwhile is kept, and not saved for them', async function () {
    const text = codeunit('var Bank: Record "Bank Account"');
    const doc = await startWith(codeunit(''));
    await withClient(
      slowAnswers(2_500),
      async () => {
        await type(doc, text);
        await vscode.commands.executeCommand('workbench.action.files.save');
        const editor = vscode.window.activeTextEditor as vscode.TextEditor;
        await editor.edit((edit) => edit.insert(new vscode.Position(doc.lineCount, 0), '// still typing\n'));
        await waitFor('the using to be added', () => doc.getText().includes('using Microsoft.Bank.BankAccount;'), 20_000, 10);
        await sleep(1_000);
        assert.strictEqual(doc.getText(), `${codeunit('var Bank: Record "Bank Account"', ['Microsoft.Bank.BankAccount'])}// still typing\n`);
        assert.ok(doc.isDirty, 'the new text must not be saved');
        assert.strictEqual(onDisk(), text);
      },
    );
    await vscode.commands.executeCommand('workbench.action.files.revert');
  });

  it('typing on right after Ctrl+S: the using is added, and the new text is not saved', async function () {
    const parameters = 'var Res: Record Resource';
    const doc = await startWith(codeunit(''));
    // With this on, VS Code may drop the save: see the test after the next one.
    await setForAl('formatOnSave', false);
    let saves = 0;
    const listener = vscode.workspace.onDidSaveTextDocument((saved) => saved === doc && saves++);
    try {
      await withClient(
        slowAnswers(400),
        async () => {
          await type(doc, codeunit(parameters));
          const save = vscode.commands.executeCommand('workbench.action.files.save');
          await sleep(150); // The save is waiting for the answer now.
          const editor = vscode.window.activeTextEditor as vscode.TextEditor;
          for (const letter of '// typing on') {
            await editor.edit((edit) => edit.insert(doc.lineAt(doc.lineCount - 1).range.end, letter), { undoStopBefore: false, undoStopAfter: false });
            await sleep(80);
          }
          await save;
          await waitFor('the using to be added', () => doc.getText().includes('using Microsoft.Projects.Resources.Resource;'), 20_000, 10);
          await sleep(1_500);
          assert.strictEqual(doc.getText(), `${codeunit(parameters, ['Microsoft.Projects.Resources.Resource'])}// typing on`);
          assert.strictEqual(saves, 1, 'only the user saved the file');
          assert.ok(doc.isDirty, 'the new text must not be saved');
        },
      );
    } finally {
      listener.dispose();
      await setForAl('formatOnSave', undefined);
      await vscode.commands.executeCommand('workbench.action.files.revert');
    }
  });

  it('one more edit right after Ctrl+S: the using and the edit are both saved', async function () {
    const parameters = 'var Contact: Record Contact';
    const doc = await startWith(codeunit(''));
    await withClient(
      slowAnswers(400),
      async () => {
        await type(doc, codeunit(parameters));
        const save = vscode.commands.executeCommand('workbench.action.files.save');
        await sleep(150); // The save is waiting for the answer now.
        const editor = vscode.window.activeTextEditor as vscode.TextEditor;
        await editor.edit((edit) => edit.insert(doc.lineAt(doc.lineCount - 1).range.end, '// one more'));
        await save;
        const text = `${codeunit(parameters, ['Microsoft.CRM.Contact'])}// one more`;
        await waitFor('the using and the edit to be saved', () => onDisk() === text && !doc.isDirty, 5_000, 10);
      },
    );
  });

  it('VS Code drops the save because of a key press while it formats the file: the save is done again', async function () {
    const parameters = 'var Curr: Record Currency';
    const doc = await startWith(codeunit(''));
    let formatting = false;
    let saves = 0;
    // Gives up when the text changes, like the formatter of the AL extension, but takes longer.
    const formatter = vscode.languages.registerDocumentFormattingEditProvider('al', {
      async provideDocumentFormattingEdits(_doc, _options, token) {
        formatting = true;
        await sleep(400);
        if (token.isCancellationRequested) throw new vscode.CancellationError();
        return [];
      },
    });
    const listener = vscode.workspace.onDidSaveTextDocument((saved) => saved === doc && saves++);
    await setForAl('defaultFormatter', 'khiemnguyen812.al-add-usings');
    try {
      await type(doc, codeunit(parameters));
      const save = vscode.commands.executeCommand('workbench.action.files.save');
      await waitFor('VS Code to format the file', () => formatting, 5_000, 5);
      const editor = vscode.window.activeTextEditor as vscode.TextEditor;
      await editor.edit((edit) => edit.insert(doc.lineAt(doc.lineCount - 1).range.end, '// one more'));
      await save;
      await sleep(200);
      assert.strictEqual(saves, 0, 'VS Code no longer drops a save like this, so there is nothing left to test here');
      const text = `${codeunit(parameters, ['Microsoft.Finance.Currency'])}// one more`;
      await waitFor('the file to be saved after all', () => onDisk() === text && !doc.isDirty, 5_000, 10);
      await sleep(1_500);
      assert.strictEqual(saves, 1);
    } finally {
      formatter.dispose();
      listener.dispose();
      await setForAl('defaultFormatter', undefined);
    }
  });

  it('without direct access to the AL server the questions go through VS Code', async function () {
    const parameters = 'var Account: Record "G/L Account"';
    const doc = await startWith(codeunit(''));
    await withClient(
      () => Promise.reject(new Error('not available')),
      async () => {
        await type(doc, codeunit(parameters));
        const saved = await pressCtrlS(doc, ['Microsoft.Finance.GeneralLedger.Account']);
        report('through VS Code', saved);
        assert.strictEqual(onDisk(), codeunit(parameters, ['Microsoft.Finance.GeneralLedger.Account']));
      },
    );
  });

  it('canary: the AL extension still lets us talk to its server', function () {
    assert.strictEqual(typeof alClient().sendRequest, 'function');
  });
});
