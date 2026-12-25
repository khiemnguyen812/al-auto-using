/**
 * `alAutoUsing.addOnSave` with the real AL language server. Every test sets its own starting text, so they do not depend
 * on each other. The times are from Ctrl+S to a saved file that has the usings.
 */
import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { findReferences } from '../../../src/references';
import { askServer } from '../../../src/resolver';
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

const missingCount = (): number => ['AL0185', 'AL0118', 'AL0247'].reduce((sum, code) => sum + problems(FILE, code).length, 0);
const onDisk = (): string => fs.readFileSync(FILE.fsPath, 'utf8');

function setAddOnSave(on: boolean): Thenable<void> {
  return vscode.workspace.getConfiguration('alAutoUsing').update('addOnSave', on, vscode.ConfigurationTarget.Workspace);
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
 * Runs a test with something between the extension and the AL server. The test has to use a name that no other test uses,
 * because the extension remembers answers for a minute.
 */
async function withClient(handler: (ask: () => Promise<unknown>) => Promise<unknown>, test: () => Promise<void>): Promise<void> {
  const client = alClient();
  const real = client.sendRequest.bind(client);
  let questions = 0;
  client.sendRequest = (method, ...params) => {
    if (method !== 'textDocument/codeAction') return real(method, ...params);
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

  it('a using that was deleted comes back', async function () {
    const parameters = 'var Cust: Record Customer; Symbology: Enum "Barcode Symbology"';
    const doc = await startWith(codeunit(parameters, [CUSTOMER, TEXT]));
    await type(doc, codeunit(parameters, [CUSTOMER]));
    const saved = await pressCtrlS(doc, [TEXT]);
    report('a deleted using', saved);
    assert.strictEqual(onDisk(), codeunit(parameters, [CUSTOMER, TEXT]));
    assert.ok(saved.elapsed < LIMIT_MS, `took ${saved.elapsed} ms`);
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
    };
    const wrong: string[] = [];
    for (const [text, expected] of Object.entries(forms)) {
      await type(doc, text);
      const answers = await Promise.all(
        findReferences(text).map(({ line, start, end }) => askServer(doc.uri, new vscode.Range(line, start, line, end))),
      );
      const found = [...new Set(answers.flat())].sort();
      if (found.join() !== [...expected].sort().join()) wrong.push(`found ${found.join(', ') || 'nothing'} in:\n${text}`);
    }
    assert.deepStrictEqual(wrong, []);
  });

  it('AL needs long to answer: the file is saved first and the using follows', async function () {
    const parameters = 'var Itm: Record Item';
    const doc = await startWith(codeunit(''));
    await withClient(
      (ask) => sleep(2_500).then(ask),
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
      (ask) => sleep(2_500).then(ask),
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
