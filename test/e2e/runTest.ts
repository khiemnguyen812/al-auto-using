/**
 * End-to-end launcher. Runs in plain node and starts a separate VS Code instance that has:
 *  - this extension (as the development extension),
 *  - the real AL Language extension, copied from your installed extensions,
 *  - a throw-away user profile, so your own VS Code settings and windows are untouched.
 *
 * Needs AL symbol packages: set AL_SYMBOLS_PATH to a folder with the Microsoft_*.app files.
 * Optional overrides: VSCODE_EXECUTABLE, AL_EXTENSIONS_DIR, DOTNET_PATH.
 */
import { runTests } from '@vscode/test-electron';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = path.resolve(__dirname, '..', '..');
const tmp = path.join(root, '.e2e-tmp');

function newest(parent: string, prefix: string): string | undefined {
  if (!fs.existsSync(parent)) return undefined;
  const names = fs
    .readdirSync(parent)
    .filter((n) => n.startsWith(prefix))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const last = names[names.length - 1];
  return last ? path.join(parent, last) : undefined;
}

function copyOnce(source: string, destinationParent: string): void {
  const destination = path.join(destinationParent, path.basename(source));
  if (!fs.existsSync(destination)) fs.cpSync(source, destination, { recursive: true });
}

async function main(): Promise<void> {
  const symbols = process.env.AL_SYMBOLS_PATH;
  if (!symbols || !fs.existsSync(symbols)) {
    console.log('SKIPPED: set AL_SYMBOLS_PATH to a folder with the AL symbol packages (Microsoft_*.app) to run the e2e tests.');
    return;
  }

  const installed = process.env.AL_EXTENSIONS_DIR ?? path.join(os.homedir(), '.vscode', 'extensions');
  const alExtension = newest(installed, 'ms-dynamics-smb.al-');
  const dotnetExtension = newest(installed, 'ms-dotnettools.vscode-dotnet-runtime-');
  if (!alExtension || !dotnetExtension) {
    throw new Error(`Could not find the AL Language and .NET Runtime extensions in ${installed}`);
  }

  const dotnet = process.env.DOTNET_PATH ?? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'dotnet', 'dotnet.exe');
  const defaultCode = path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Microsoft VS Code', 'Code.exe');
  const vscodeExecutablePath = process.env.VSCODE_EXECUTABLE ?? (fs.existsSync(defaultCode) ? defaultCode : undefined);

  // Isolated extensions folder and user profile (kept between runs, they are slow to build).
  const extensionsDir = path.join(tmp, 'extensions');
  const userDataDir = path.join(tmp, 'user-data');
  fs.mkdirSync(extensionsDir, { recursive: true });
  copyOnce(alExtension, extensionsDir);
  copyOnce(dotnetExtension, extensionsDir);
  fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, 'User', 'settings.json'),
    JSON.stringify(
      {
        'dotnetAcquisitionExtension.existingDotnetPath': [{ extensionId: 'ms-dynamics-smb.al', path: dotnet }],
        'telemetry.telemetryLevel': 'off',
        'update.mode': 'none',
        'extensions.autoUpdate': false,
        'extensions.autoCheckUpdates': false,
        'workbench.startupEditor': 'none',
        'security.workspace.trust.enabled': false,
        'window.restoreWindows': 'none',
        'files.autoSave': 'off',
      },
      null,
      2,
    ),
  );

  // A fresh copy of the fixture project for every run, because the tests edit it.
  const workDir = path.join(tmp, 'work');
  fs.rmSync(workDir, { recursive: true, force: true });
  fs.cpSync(path.join(root, 'test', 'e2e', 'fixture'), workDir, { recursive: true });
  fs.mkdirSync(path.join(workDir, '.vscode'), { recursive: true });
  fs.writeFileSync(
    path.join(workDir, '.vscode', 'settings.json'),
    JSON.stringify({ 'al.packageCachePath': [symbols.replace(/\\/g, '/')], 'al.enableCodeAnalysis': false }, null, 2),
  );
  // This file gets a UTF-8 BOM, like the files the AL tools write. The tests check it survives.
  const withBom = path.join(workDir, 'src', 'Codeunits', 'Closed.codeunit.al');
  fs.writeFileSync(withBom, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(withBom)]));

  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'suite', 'index.js'),
    launchArgs: [workDir, `--user-data-dir=${userDataDir}`, `--extensions-dir=${extensionsDir}`],
    extensionTestsEnv: { E2E_WORKSPACE: workDir, E2E_OUT_DIR: tmp, E2E_GREP: process.env.E2E_GREP ?? '' },
  });
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
