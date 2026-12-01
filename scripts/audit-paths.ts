import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const IGNORE_DIRS = new Set(['node_modules', 'dist', 'target', '.git', '.vite', 'WixTools', 'gen']);
const SELF_FILE = path.normalize(path.join(ROOT, 'scripts', 'audit-paths.ts'));

const FORBIDDEN_PATTERNS: { name: string; regex: RegExp }[] = [
  { name: 'Windows C: drive path', regex: /\b[A-Za-z]:\\[^\s"'`]+/g },
  { name: 'Windows C:/ path', regex: /\b[A-Za-z]:\/[^\s"'`]+/g },
  { name: 'macOS /Users/ path', regex: /\/Users\/[^\s"'`]+/g },
  { name: 'Linux /home/ path', regex: /\/home\/[^\s"'`]+/g },
  { name: 'AppData path', regex: /AppData/g },
  { name: 'file:/// URI', regex: /file:\/\/\//g },
];

const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.json',
  '.rs',
  '.toml',
  '.css',
  '.html',
  '.md',
  '.yml',
  '.yaml',
]);

function walk(dir: string, out: string[]) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, out);
    } else if (
      TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase()) &&
      path.normalize(full) !== SELF_FILE
    ) {
      out.push(full);
    }
  }
}

const files: string[] = [];
walk(ROOT, files);

let violations = 0;
for (const file of files) {
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const pat of FORBIDDEN_PATTERNS) {
      pat.regex.lastIndex = 0;
      const m = pat.regex.exec(line);
      if (m) {
        const rel = path.relative(ROOT, file);
        console.error(`[AUDIT FAIL] ${rel}:${idx + 1} (${pat.name}): ${m[0]}`);
        violations++;
      }
    }
  });
}

if (violations > 0) {
  console.error(`\nFound ${violations} hardcoded path violation(s).`);
  process.exit(1);
}

console.log(`Path portability audit passed across ${files.length} files (0 leaks).`);
