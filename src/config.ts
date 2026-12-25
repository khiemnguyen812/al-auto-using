import * as vscode from 'vscode';
import { DEFAULT_DIAGNOSTIC_CODES } from './alDiagnostics';

const SECTION = 'alAutoUsing';

/**
 * The settings are resource scoped, so in a multi-root workspace each AL project folder can have its own
 * values in its `.vscode/settings.json`. Pass the file or folder the value is needed for.
 */
function read<T>(name: string, scope: vscode.Uri | undefined): T | undefined {
  return vscode.workspace.getConfiguration(SECTION, scope ?? null).get<T>(name);
}

function stringList(value: unknown, fallback: readonly string[]): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.trim() !== '') : [...fallback];
}

export const settings = {
  addOnSave: (scope?: vscode.Uri): boolean => read<unknown>('addOnSave', scope) === true,

  diagnosticCodes: (scope?: vscode.Uri): string[] => stringList(read<unknown>('diagnosticCodes', scope), DEFAULT_DIAGNOSTIC_CODES),

  ambiguousInBatch: (scope?: vscode.Uri): 'skip' | 'ask' => (read<unknown>('ambiguousInBatch', scope) === 'ask' ? 'ask' : 'skip'),

  maxPasses: (scope?: vscode.Uri): number => {
    const value = Number(read<unknown>('maxPasses', scope));
    return Number.isInteger(value) ? Math.min(10, Math.max(1, value)) : 3;
  },

  exclude: (scope?: vscode.Uri): string[] => stringList(read<unknown>('exclude', scope), []),
};
