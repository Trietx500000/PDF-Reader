import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = process.cwd();
const checksOnly = process.argv.includes('--checks-only');

export interface WorkflowLintIssue {
  file: string;
  job?: string;
  message: string;
}

/**
 * Lightweight, zero-dependency static validator for `.github/workflows/*.yml`.
 * Catches real CI/release failure modes locally before pushing:
 *  - Unbalanced `${{ ... }}` expressions
 *  - Invalid `needs:` references (typo or missing job)
 *  - `gh` CLI invoked in a job without `actions/checkout`, `GH_REPO`, or `-R`/`--repo`
 *  - `gh release` / `tauri-action` without `contents: write` permission or token env
 */
export function lintWorkflowContent(file: string, content: string): WorkflowLintIssue[] {
  const issues: WorkflowLintIssue[] = [];
  const lines = content.split(/\r?\n/);

  // 1. Check balanced `${{` / `}}` expressions per line
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const opens = (line.match(/\$\{\{/g) ?? []).length;
    const closes = (line.match(/\}\}/g) ?? []).length;
    if (opens > closes) {
      issues.push({ file, message: `Line ${i + 1}: unclosed \${{ expression` });
    }
  }

  // 2. Parse top-level permissions and jobs map
  let hasTopLevelContentsWrite = /permissions:\s*\r?\n(?:\s+#.*\r?\n)*\s+contents:\s*write/.test(
    content
  );
  if (/permissions:\s*write-all/.test(content)) {
    hasTopLevelContentsWrite = true;
  }

  const jobsStart = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsStart === -1) {
    issues.push({ file, message: 'Missing top-level `jobs:` section' });
    return issues;
  }

  interface ParsedJob {
    name: string;
    body: string;
    needs: string[];
  }

  const jobs: ParsedJob[] = [];
  let currentJob: { name: string; lines: string[] } | null = null;

  for (let i = jobsStart + 1; i < lines.length; i++) {
    const line = lines[i];
    // Next top-level YAML key ends `jobs:`
    if (/^[A-Za-z0-9_-]+:/.test(line)) {
      break;
    }
    const jobHeader = line.match(/^  ([A-Za-z0-9_-]+):\s*$/);
    if (jobHeader) {
      if (currentJob) {
        jobs.push({
          name: currentJob.name,
          body: currentJob.lines.join('\n'),
          needs: [],
        });
      }
      currentJob = { name: jobHeader[1], lines: [] };
      continue;
    }
    if (currentJob) {
      currentJob.lines.push(line);
    }
  }
  if (currentJob) {
    jobs.push({
      name: currentJob.name,
      body: currentJob.lines.join('\n'),
      needs: [],
    });
  }

  if (jobs.length === 0) {
    issues.push({ file, message: '`jobs:` section defines no jobs' });
    return issues;
  }

  const jobNames = new Set(jobs.map((j) => j.name));

  for (const job of jobs) {
    // Parse `needs:` (single string, inline array `[a, b]`, or multi-line `- a`)
    const needsInline = job.body.match(/^    needs:\s*\[([^\]]+)\]/m);
    const needsSingle = job.body.match(/^    needs:\s*([A-Za-z0-9_-]+)\s*$/m);
    if (needsInline) {
      job.needs = needsInline[1]
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    } else if (needsSingle) {
      job.needs = [needsSingle[1]];
    } else {
      const needsBlock = job.body.match(/^    needs:\s*\n((?:      -\s*[A-Za-z0-9_-]+\s*\n?)+)/m);
      if (needsBlock) {
        job.needs = Array.from(needsBlock[1].matchAll(/-\s*([A-Za-z0-9_-]+)/g)).map((m) => m[1]);
      }
    }

    for (const dep of job.needs) {
      if (!jobNames.has(dep)) {
        issues.push({
          file,
          job: job.name,
          message: `Job "${job.name}" references unknown needs target "${dep}"`,
        });
      }
      if (dep === job.name) {
        issues.push({
          file,
          job: job.name,
          message: `Job "${job.name}" cannot depend on itself in needs`,
        });
      }
    }

    // Check `gh` CLI usage inside this job
    const ghLines = job.body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => !l.startsWith('#') && /(?:^|\s|&&|\|\||;|\()gh\s+[a-z]/.test(l));

    if (ghLines.length > 0) {
      const hasCheckout = /uses:\s*actions\/checkout@/.test(job.body);
      const hasGhRepoEnv = /\bGH_REPO:\s*\S+/.test(job.body);
      const allExplicitRepo = ghLines.every((l) => /\s(?:-R|--repo)(?:\s|=)\S+/.test(l));
      if (!hasCheckout && !hasGhRepoEnv && !allExplicitRepo) {
        issues.push({
          file,
          job: job.name,
          message: `Job "${job.name}" invokes \`gh\` without actions/checkout, GH_REPO env, or -R/--repo on every command`,
        });
      }
    }

    // Check release writes have `contents: write` + token
    const writesRelease =
      /\bgh\s+release\s+(?:create|edit|upload|delete)\b/.test(job.body) ||
      /uses:\s*tauri-apps\/tauri-action@/.test(job.body);
    if (writesRelease) {
      const hasJobContentsWrite = /permissions:\s*\r?\n(?:\s+#.*\r?\n)*\s+contents:\s*write/.test(
        job.body
      );
      if (!hasTopLevelContentsWrite && !hasJobContentsWrite) {
        issues.push({
          file,
          job: job.name,
          message: `Job "${job.name}" modifies GitHub Releases without \`permissions: contents: write\``,
        });
      }
      const hasToken = /\b(?:GH_TOKEN|GITHUB_TOKEN):\s*\S+/.test(job.body);
      if (!hasToken) {
        issues.push({
          file,
          job: job.name,
          message: `Job "${job.name}" modifies GitHub Releases without GH_TOKEN or GITHUB_TOKEN in env`,
        });
      }
    }
  }

  return issues;
}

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

  const semverParts = String(pkg.version)
    .split('.')
    .map((n: string) => Number(n));
  if (semverParts.length !== 3 || semverParts.some((n: number) => !Number.isInteger(n) || n < 0)) {
    fail(`Invalid semver "${pkg.version}" in package.json`);
  }
  const expectedVersionCode =
    semverParts[0] * 1_000_000 + semverParts[1] * 1_000 + semverParts[2];
  const actualVersionCode = tauriConf?.bundle?.android?.versionCode;
  if (actualVersionCode !== expectedVersionCode) {
    fail(
      `Android versionCode mismatch in src-tauri/tauri.conf.json: expected ${expectedVersionCode} for v${pkg.version}, got ${actualVersionCode}`
    );
  }

  const fastlaneDir = path.join(ROOT, 'fastlane', 'metadata', 'android', 'en-US');
  const changelogFile = path.join(fastlaneDir, 'changelogs', `${expectedVersionCode}.txt`);
  if (!fs.existsSync(changelogFile)) {
    fail(
      `Missing Fastlane changelog for versionCode ${expectedVersionCode}: fastlane/metadata/android/en-US/changelogs/${expectedVersionCode}.txt`
    );
  }
  const changelogBytes = fs.readFileSync(changelogFile).byteLength;
  if (changelogBytes === 0 || changelogBytes > 500) {
    fail(
      `Fastlane changelog ${expectedVersionCode}.txt must be 1..500 UTF-8 bytes (got ${changelogBytes})`
    );
  }

  console.log(
    `[verify:ci]    All manifests aligned at v${pkg.version} (Android versionCode ${expectedVersionCode})`
  );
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

function checkWorkflows(): void {
  console.log('[verify:ci] -> GitHub Actions workflow static lint');
  const wfDir = path.join(ROOT, '.github', 'workflows');
  if (!fs.existsSync(wfDir)) return;
  const files = fs
    .readdirSync(wfDir)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .sort();

  const allIssues: WorkflowLintIssue[] = [];
  for (const file of files) {
    const content = fs.readFileSync(path.join(wfDir, file), 'utf8');
    allIssues.push(...lintWorkflowContent(`.github/workflows/${file}`, content));
  }

  if (allIssues.length > 0) {
    const details = allIssues
      .map((i) => `  - ${i.file}${i.job ? ` (${i.job})` : ''}: ${i.message}`)
      .join('\n');
    fail(`Workflow lint found ${allIssues.length} issue(s):\n${details}`);
  }
  console.log(`[verify:ci]    Verified ${files.length} workflow file(s)`);
}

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

if (import.meta.main) {
  checkVersionSync();
  checkTauriPlatformResources();
  checkWorkflows();

  if (checksOnly) {
    console.log('\n[verify:ci] Static checks passed.');
    process.exit(0);
  }

  const bunCmd = process.execPath;
  runStep('Path portability audit', bunCmd, ['run', 'audit:paths']);
  runStep('Frontend unit tests (randomized pass 1)', bunCmd, ['test', '--randomize']);
  runStep('Frontend unit tests (randomized pass 2)', bunCmd, ['test', '--randomize']);
  runStep('TypeScript check & Vite build', bunCmd, ['run', 'build']);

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
}
