import { describe, expect, it } from 'vitest';
import {
  isSelfDescribing,
  matchesCode,
  mentions,
  namespaceFromActionTitle,
  normalizeCode,
  referenceContext,
  unique,
} from '../../src/alDiagnostics';

describe('isSelfDescribing', () => {
  it('is true for the codes whose message names the object type and the object', () => {
    expect(isSelfDescribing('AL0185')).toBe(true);
    expect(isSelfDescribing({ value: 'al0247', target: '' })).toBe(true);
  });

  it('is false for AL0118 and anything unknown', () => {
    expect(isSelfDescribing('AL0118')).toBe(false);
    expect(isSelfDescribing(undefined)).toBe(false);
  });
});

describe('referenceContext', () => {
  it('reads the object type keyword in front of the name', () => {
    expect(referenceContext('        Id := Database::', ';')).toBe('database::');
    expect(referenceContext('        Codeunit.Run(Codeunit::', ');')).toBe('codeunit::');
    expect(referenceContext('    [EventSubscriber(ObjectType::Codeunit, Codeunit::', ', OnBefore, ...')).toBe('codeunit::');
    expect(referenceContext('        Txt := Format(Enum :: ', '::Code39);')).toBe('enum::');
  });

  it('recognises a bare enum reference by the :: after the name', () => {
    expect(referenceContext('        Txt := Format(', '::Code39);')).toBe('::');
    expect(referenceContext('        Symb := ', ' :: Code39;')).toBe('::');
  });

  it('is empty for a variable, which is not an object reference', () => {
    expect(referenceContext('        ', '.FindFirst();')).toBe('');
    expect(referenceContext('        Message(', '.Name);')).toBe('');
    expect(referenceContext('', '')).toBe('');
  });
});

describe('mentions', () => {
  it('finds the name with and without its quotes', () => {
    expect(mentions("Table 'Sales Header' is missing", '"Sales Header"')).toBe(true);
    expect(mentions("Table 'Customer' is missing", 'customer')).toBe(true);
    expect(mentions("The name '\"Sales-Post\"' does not exist in the current context.", '"Sales-Post"')).toBe(true);
    expect(mentions("The target Table 'Customer' for the extension object is not found", 'Customer')).toBe(true);
    expect(mentions("Table 'G/L Entry (Old)' is missing", '"G/L Entry (Old)"')).toBe(true);
    expect(mentions('Die Tabelle „No. Series“ fehlt', '"No. Series"')).toBe(true);
  });

  it('is false for a part of a word, and for nothing', () => {
    expect(mentions("Table 'Sales Header' is missing", 'Head')).toBe(false);
    expect(mentions("Table 'Customer' is missing", 'l')).toBe(false);
    expect(mentions("Table 'Customers' is missing", 'Customer')).toBe(false);
    expect(mentions("Table 'NoxSeries' is missing", '"No. Series"')).toBe(false);
    expect(mentions("Table 'Customer' is missing", '')).toBe(false);
  });
});

describe('normalizeCode', () => {
  it('accepts strings, numbers and { value, target }', () => {
    expect(normalizeCode('AL0185')).toBe('AL0185');
    expect(normalizeCode(185)).toBe('185');
    expect(normalizeCode({ value: 'AL0185', target: 'https://example.com' })).toBe('AL0185');
    expect(normalizeCode({ value: 118, target: {} })).toBe('118');
  });

  it('returns undefined for anything else', () => {
    expect(normalizeCode(undefined)).toBeUndefined();
    expect(normalizeCode(null)).toBeUndefined();
    expect(normalizeCode({})).toBeUndefined();
  });
});

describe('matchesCode', () => {
  it('compares case-insensitively against the configured list', () => {
    expect(matchesCode('al0185', ['AL0185'])).toBe(true);
    expect(matchesCode({ value: 'AL0118', target: '' }, ['AL0185', 'AL0118'])).toBe(true);
    expect(matchesCode('AL0001', ['AL0185'])).toBe(false);
    expect(matchesCode(undefined, ['AL0185'])).toBe(false);
  });
});

describe('namespaceFromActionTitle', () => {
  it("reads the server's Add 'using' title", () => {
    expect(namespaceFromActionTitle("Add 'using System.Text;'")).toBe('System.Text');
    expect(namespaceFromActionTitle('Add using System.Text;')).toBe('System.Text');
    expect(namespaceFromActionTitle(`Add 'using "My Co".Sales;'`)).toBe('"My Co".Sales');
  });

  it('ignores every other quick fix', () => {
    expect(namespaceFromActionTitle(`Fully qualify as 'System.Text."Barcode Symbology 2D"'`)).toBeUndefined();
    expect(namespaceFromActionTitle('Add all missing using statements in this file')).toBeUndefined();
    expect(namespaceFromActionTitle('Add all missing usings in this file')).toBeUndefined();
    expect(namespaceFromActionTitle('Sort using statements in this document')).toBeUndefined();
  });
});

describe('unique', () => {
  it('keeps the first occurrence and the order', () => {
    expect(unique(['b', 'a', 'b', 'c', 'a'])).toEqual(['b', 'a', 'c']);
  });
});
