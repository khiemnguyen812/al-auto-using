import { describe, expect, it } from 'vitest';
import { findReferences, lostImports, suggestionPlaces, uncheckedReferences } from '../../src/references';

const keys = (text: string): string[] => findReferences(text).map((r) => r.key);

describe('findReferences', () => {
  it('finds variable and parameter types', () => {
    expect(
      keys(`    procedure Touch(var Cust: Record Customer; Symb: Enum "Barcode Symbology")
    var
        Post: Codeunit "Sales-Post";
        Card: TestPage "Customer Card";
        Provider: Interface "Barcode Font Provider";
        Cust2: Record Customer temporary;`),
    ).toEqual(['table|customer', 'enum|barcode symbology', 'codeunit|sales-post', 'page|customer card', 'interface|barcode font provider', 'table|customer']);
  });

  it('finds names around ::', () => {
    expect(
      keys(`        Id := Database::Customer;
        Page.Run(Page::"Customer Card");
        Txt := Format("Barcode Symbology"::Code39);
        Txt := Format(Enum::"Barcode Symbology"::Code39);
        foreach Ordinal in Enum::"Barcode Symbology 2D".Ordinals() do;`),
    ).toEqual(['table|customer', 'page|customer card', 'enum|barcode symbology', 'enum|barcode symbology', 'enum|barcode symbology 2d']);
  });

  it('finds the publisher of an event subscriber', () => {
    expect(keys(`    [EventSubscriber(ObjectType::Codeunit, Codeunit::"Sales-Post", OnBeforePostSalesDoc, '', false, false)]`)).toEqual([
      'enum|objecttype',
      'codeunit|sales-post',
    ]);
  });

  it('does not take the option of a field for an object', () => {
    expect(keys(`        if SalesHeader."Document Type" = SalesHeader."Document Type"::Order then`)).toEqual([]);
  });

  it('finds what an object extends and implements', () => {
    expect(keys('tableextension 50108 "Fx Cust Ext" extends Customer\n{\n}')).toEqual(['extended|customer']);
    expect(keys('codeunit 50127 "Fx" implements "Barcode Font Provider", IPrice\n{\n}')).toEqual([
      'interface|barcode font provider',
      'interface|iprice',
    ]);
  });

  it('finds names in properties', () => {
    expect(keys('    SourceTable = Customer;')).toEqual(['table|customer']);
    expect(keys('    LookupPageId = "Customer List";')).toEqual(['page|customer list']);
    expect(keys('    TableRelation = Customer."No." where(Blocked = const(" "));')).toEqual(['table|customer']);
    expect(keys('    TableRelation = if (Type = const(Item)) Item else if (Type = const(Resource)) Resource;')).toEqual([
      'table|item',
      'table|resource',
    ]);
    expect(keys('    CalcFormula = sum("Cust. Ledger Entry".Amount where("Customer No." = field("No.")));')).toEqual([
      'table|cust. ledger entry',
    ]);
    expect(keys('    TableRelation = Field."No." where(TableNo = field("Table ID"), Type = const(Code), Class = filter(Normal));')).toEqual(['table|field']);
    expect(keys('    CalcFormula = lookup(Field."Field Caption" where(TableNo = field("Table ID"), "No." = field("Field ID")));')).toEqual(['table|field']);
    expect(keys(`    Permissions = tabledata Customer = R,
                  codeunit "Sales-Post" = X;`)).toEqual(['table|customer', 'codeunit|sales-post']);
    expect(keys('    RunObject = page "Customer List";')).toEqual(['page|customer list']);
    expect(keys('    Implementation = "Price Source" = "Price Source - Customer";')).toEqual([
      'implementation|price source',
      'implementation|price source - customer',
    ]);
  });

  it('finds page parts and data items', () => {
    expect(keys('            part(Lines; "Sales Order Subform")')).toEqual(['page|sales order subform']);
    expect(keys('        dataitem(Cust; Customer)')).toEqual(['table|customer']);
  });

  it('skips comments, strings, declarations, method calls and qualified names', () => {
    expect(
      keys(`codeunit 50100 "Fx Clean"
{
    // Record Customer
    /* Record Vendor
       Record Item */
    procedure Touch()
    begin
        Message('Record Customer');
        Codeunit.Run(50100);
        Report.RunModal(1);
        Id := Database::Microsoft.Sales.Customer.Customer;
    end;

    procedure Qualified(Cust: Record Microsoft.Sales.Customer.Customer)`),
    ).toEqual([]);
  });

  it('gives the position of the word and the name, also below a block comment and with CRLF', () => {
    expect(findReferences('/* a\r\n b */ x: Record Customer;\r\n  y: Page\r\n    "Customer Card";')).toEqual([
      { key: 'table|customer', name: 'customer', code: 'AL0185', line: 1, start: 9, nameStart: 16, end: 24, suggested: 'all' },
      { key: 'page|customer card', name: 'customer card', code: 'AL0185', line: 3, start: 4, nameStart: 4, end: 19, suggested: 'all' },
    ]);
  });

  it('knows what AL reports for each form', () => {
    const codes = (text: string): string[] => findReferences(text).map((r) => r.code);
    expect(codes('C: Record Customer; I: Interface "Price Source"; SourceTable = Customer; part(Lines; "Sales Lines")')).toEqual(Array(4).fill('AL0185'));
    expect(codes('x := Database::Customer; y := "Barcode Symbology"::Code39;')).toEqual(['AL0118', 'AL0118']);
    expect(codes('tableextension 50100 "Fx" extends Customer')).toEqual(['AL0247']);
    expect(codes('enum 50100 "Fx" implements "Price Source"')).toEqual(['AL0185']);
  });

  it('skips comments, strings and directives', () => {
    expect(keys(`#region Codeunit "Sales-Post"\n#pragma warning disable AL0432 // Record Vendor\n/* Record Item */ T := 'Record Customer';\n#endregion`)).toEqual([]);
    expect(keys('#if not CLEAN25\n    A: Record Customer;\n#endif')).toEqual(['table|customer']);
  });

  it('is not confused by text that is still being typed', () => {
    expect(keys('Cust: Record')).toEqual([]);
    expect(keys('Cust: Record "Cust')).toEqual(['table|cust']);
    expect(keys('SourceTable =')).toEqual([]);
    expect(keys('x := Database::')).toEqual([]);
    expect(keys('extends')).toEqual([]);
    expect(keys('/* never closed Record Customer')).toEqual([]);
    // The `;` of the property is not there yet.
    expect(keys('SourceTable = Customer\n layout { area(content) { part(Lines; "Sales Lines") { } } }')).toEqual(['table|customer', 'page|sales lines']);
  });

  it('stays quick for a text that makes no sense', () => {
    for (const piece of ['SourceTable = ', 'TableRelation = if (', 'extends a, ', '::', 'Enum::x::', "'", '"', '/*']) {
      const startedAt = performance.now();
      findReferences(piece.repeat(50_000));
      expect(performance.now() - startedAt, piece).toBeLessThan(1_000);
    }
  });
});

describe('suggestionPlaces', () => {
  const placesOf = (text: string): Record<string, string> => {
    const lines = text.split('\n');
    return Object.fromEntries([...suggestionPlaces(text)].map(([type, r]) => [type, lines[r.line]?.slice(0, r.nameStart).trim() ?? '']));
  };

  it('finds one place for each type of object, best behind the type', () => {
    expect(placesOf('SourceTable = Customer;\nId := Database::Item;\nx: Record Vendor;\ny: Record Item;\nPage.Run(Page::"Customer Card");')).toEqual({
      table: 'x: Record',
      page: 'Page.Run(Page::',
    });
    expect(placesOf('SourceTable = Customer;\nId := Database::Item;')).toEqual({ table: 'SourceTable =' });
    // Only some of the pages fit in a part.
    expect(placesOf('part(A; "Sales Lines")\npart(B; "Purchase Lines")')).toEqual({ page: 'part(A;' });
    expect(placesOf('part(A; "Sales Lines")\nPage.Run(Page::"Customer Card");')).toEqual({ page: 'Page.Run(Page::' });
  });

  it('leaves out places where AL suggests something else', () => {
    expect(placesOf('Txt := Format("Barcode Symbology"::Code39);\ntableextension 1 X extends Item')).toEqual({});
  });
});

describe('lostImports', () => {
  const file = (namespace: string, ...usings: string[]): string =>
    `namespace ${namespace};\n\n${usings.map((u) => `using ${u};\n`).join('')}\ncodeunit 50100 "Fx"\n{\n}\n`;

  it('names the usings that are gone', () => {
    expect(lostImports(file('Fx', 'A.B', 'C.D', 'E.F'), file('Fx', 'C.D'))).toEqual(['a.b', 'e.f']);
    expect(lostImports(file('Fx', 'A.B'), file('Fx', 'A.B', 'C.D'))).toEqual([]);
    expect(lostImports(file('Fx', 'A.B', '"My Co".D'), file('Fx', '"my co".d', 'a.b'))).toEqual([]);
  });

  it('names the namespace that the file was in', () => {
    expect(lostImports(file('Fx.Sales', 'A.B'), file('Fx.Purchase', 'A.B'))).toEqual(['fx.sales']);
    // Its objects are still there when a using brings them back.
    expect(lostImports(file('Fx.Sales'), file('Fx.Purchase', 'Fx.Sales'))).toEqual([]);
  });
});

describe('uncheckedReferences', () => {
  const file = (usings: string[], ...body: string[]): string =>
    `namespace Fx;\n\n${usings.map((u) => `using ${u};\n`).join('')}\ncodeunit 50100 "Fx"\n{\n${body.join('\n')}\n}\n`;
  const fresh = (before: string, now: string, open: string[] = []): string[] => [...uncheckedReferences(before, now, new Set(open)).keys()];
  const places = (before: string, now: string, key: string, open: string[] = []): number[] | undefined =>
    uncheckedReferences(before, now, new Set(open)).get(key)?.map((r) => r.line);

  const customer = 'procedure A(C: Record Customer)';
  const vendor = 'procedure B(V: Record Vendor)';

  it('is empty when no line with an object name was changed', () => {
    const before = file(['A.B'], customer, vendor);
    expect(fresh(before, before)).toEqual([]);
    expect(fresh(before, file(['A.B'], '// one line more', customer, vendor))).toEqual([]);
    expect(fresh(before, file(['A.B'], vendor, customer))).toEqual([]);
    expect(fresh(before, file(['A.B'], customer))).toEqual([]);
  });

  it('lists the names in a line that was typed or changed', () => {
    const before = file([], customer);
    expect(fresh(before, file([], customer, vendor))).toEqual(['table|vendor']);
    expect(fresh(before, file([], 'procedure A(C: Record Customer; I: Record "Item"; W: Record item)'))).toEqual(['table|customer', 'table|item']);
  });

  it('lists every place where a new name stands', () => {
    const before = file([]);
    expect(places(before, file([], customer, vendor, customer), 'table|customer')).toEqual([5, 7]);
  });

  it('knows where a name was typed that the file already had, for example in inactive code', () => {
    const inactive = ['#if OLD', 'procedure Old(C: Record Customer)', '#endif'];
    expect(places(file([], ...inactive), file([], ...inactive, customer), 'table|customer')).toEqual([8]);
  });

  it('lists a name AL complained about everywhere it stands now, and not when it is gone', () => {
    const before = file([], customer, vendor);
    const moved = file([], '// one line more', vendor, customer, 'if Database::Customer = 18 then;');
    expect(places(before, moved, 'table|customer', ['table|customer'])).toEqual([7, 8]);
    expect(fresh(before, file([], '// Record Customer', vendor), ['table|customer'])).toEqual([]);
  });

  it('lists every name when a using was removed or replaced', () => {
    expect(fresh(file(['A.B', 'A.C'], customer, vendor), file(['A.B'], customer, vendor))).toEqual(['table|customer', 'table|vendor']);
    expect(fresh(file(['A.B'], customer, vendor), file(['A.D'], customer, vendor))).toEqual(['table|customer', 'table|vendor']);
  });

  it('lists every name when the namespace of the file changed', () => {
    const before = file([], customer);
    expect(fresh(before, before.replace('namespace Fx;', 'namespace Fy;'))).toEqual(['table|customer']);
  });

  it('does not ask again because a using was added, moved or requoted', () => {
    expect(fresh(file(['A.B'], customer), file(['A.C', 'a."B"'], customer))).toEqual([]);
  });

  it('does not mind another kind of line break', () => {
    const before = file([], customer);
    expect(fresh(before, before.replace(/\n/g, '\r\n'))).toEqual([]);
  });
});
