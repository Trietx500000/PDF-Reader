import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const checksOnly = process.argv.includes('--checks-only');

function fail(msg: string): never {
  console.error(`\n[verify:ci] FAILED: ${msg}`);
  process.exit(1);
}

function runStep(label: string, cmd: string, args: string[], cwd = ROOT): void {
  console.log(`\n[verify:ci] -> ${label}`);
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: false });
  if (res.error) {
    fail(`${label}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    fail(`${label} exited with code ${res.status}`);
  }
}

function checkVersionSync(): void {
  console.log('[verify:ci] -> Version sync check');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const tauriConf = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8')
  );
  const cargoToml = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
  const cargoLock = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.lock'), 'utf8');

  const tomlMatch = cargoToml.match(/^version\s*=\s*"([^"]+)"/m);
  const lockMatch = cargoLock.match(/name = "folio"\r?\nversion = "([^"]+)"/);

  const versions: Record<string, string | undefined> = {
    'package.json': pkg.version,
    'src-tauri/tauri.conf.json': tauriConf.version,
    'src-tauri/Cargo.toml': tomlMatch?.[1],
    'src-tauri/Cargo.lock': lockMatch?.[1],
  };

  const unique = new Set(Object.values(versions));
  if (unique.size !== 1 || !pkg.version) {
    fail(`Version mismatch detected: ${JSON.stringify(versions, null, 2)}`);
  }
  console.log(`[verify:ci]    All manifests aligned at v${pkg.version}`);
}

function checkTauriPlatformResources(): void {
  console.log('[verify:ci] -> Tauri platform resource & .gitignore check');
  const srcTauriDir = path.join(ROOT, 'src-tauri');
  const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  const confFiles = fs
    .readdirSync(srcTauriDir)
    .filter((name) => /^tauri\.[^.]+\.conf\.json$/.test(name));

  for (const file of confFiles) {
    const conf = JSON.parse(fs.readFileSync(path.join(srcTauriDir, file), 'utf8'));
    const resources: string[] = Array.isArray(conf?.bundle?.resources)
      ? conf.bundle.resources
      : [];
    for (const rel of resources) {
      const ext = path.extname(rel);
      const exactEntry = `src-tauri/${rel}`;
      const globEntry = ext ? `src-tauri/${path.posix.dirname(rel)}/*${ext}` : '';
      if (!gitignore.includes(exactEntry) && (!globEntry || !gitignore.includes(globEntry))) {
        fail(
          `Resource "${rel}" in src-tauri/${file} is not ignored in .gitignore (expected "${exactEntry}" or "${globEntry}")`
        );
      }
    }
  }
  console.log(`[verify:ci]    Verified ${confFiles.length} platform config(s)`);
}

checkVersionSync();
checkTauriPlatformResources();

if (checksOnly) {
  console.log('\n[verify:ci] Static checks passed.');
  process.exit(0);
}

const bunCmd = process.execPath;
runStep('Path portability audit', bunCmd, ['run', 'audit:paths']);
runStep('Frontend unit tests (randomized pass 1)', bunCmd, ['test', '--randomize']);
runStep('Frontend unit tests (randomized pass 2)', bunCmd, ['test', '--randomize']);
runStep('TypeScript check & Vite build', bunCmd, ['run', 'build']);

function findWindowsVcvars(): string | null {
  if (process.platform !== 'win32' || process.env.VCINSTALLDIR) return null;
  const pf86 = process.env['ProgramFiles(x86)'];
  if (!pf86) return null;
  const vswhere = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) return null;
  const probe = spawnSync(
    vswhere,
    [
      '-latest',
      '-prerelease',
      '-products',
      '*',
      '-requires',
      'Microsoft.VisualStudio.Component.VC.Tools.x86.x64',
      '-property',
      'installationPath',
    ],
    { encoding: 'utf8', shell: false }
  );
  const installDir = (probe.stdout || '').trim().split(/\r?\n/)[0]?.trim();
  if (!installDir) return null;
  const vcvars = path.join(installDir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  return fs.existsSync(vcvars) ? vcvars : null;
}

const cargoProbe = spawnSync('cargo', ['--version'], { stdio: 'ignore' });
if (cargoProbe.status === 0) {
  const vcvars = findWindowsVcvars();
  if (vcvars) {
    console.log('\n[verify:ci] -> Cargo check (lib + tests, default via MSVC env)');
    const res = spawnSync(
      `call "${vcvars}" >nul && cargo check --manifest-path src-tauri/Cargo.toml --tests`,
      { cwd: ROOT, stdio: 'inherit', shell: true }
    );
    if (res.error) fail(`Cargo check: ${res.error.message}`);
    if (res.status !== 0) fail(`Cargo check exited with code ${res.status}`);
  } else {
    runStep('Cargo check (lib + tests, default)', 'cargo', [
      'check',
      '--manifest-path',
      'src-tauri/Cargo.toml',
      '--tests',
    ]);
  }
} else {
  console.warn('[verify:ci] cargo not found on PATH; skipping Rust check.');
}

console.log('\n[verify:ci] All pre-push checks passed.');
