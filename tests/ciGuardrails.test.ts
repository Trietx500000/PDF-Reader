import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import { lintWorkflowContent } from '../scripts/verify-ci';

describe('CI & Release workflow static guardrails', () => {
  it('flags gh commands run without checkout, GH_REPO, or -R/--repo', () => {
    const bad = `
name: Broken Release
on:
  push:
    tags: ['v*']
permissions:
  contents: write
jobs:
  publish:
    runs-on: ubuntu-22.04
    steps:
      - name: Publish
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: gh release edit "v1.0.0" --draft=false
`;
    const issues = lintWorkflowContent('broken.yml', bad);
    expect(issues.some((i) => i.message.includes('without actions/checkout'))).toBe(true);
  });

  it('accepts gh commands when GH_REPO or -R is explicitly provided', () => {
    const goodWithEnv = `
name: Good Release
on:
  push:
    tags: ['v*']
permissions:
  contents: write
jobs:
  publish:
    runs-on: ubuntu-22.04
    steps:
      - name: Publish
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          GH_REPO: \${{ github.repository }}
        run: gh release edit "v1.0.0" --draft=false
`;
    expect(lintWorkflowContent('good.yml', goodWithEnv)).toEqual([]);
  });

  it('flags invalid needs targets and missing release permissions or tokens', () => {
    const bad = `
name: Broken Deps
on:
  push:
jobs:
  publish:
    needs: nonexistent_job
    runs-on: ubuntu-22.04
    steps:
      - run: gh release edit "v1.0.0" -R owner/repo --draft=false
`;
    const issues = lintWorkflowContent('bad-deps.yml', bad);
    expect(issues.some((i) => i.message.includes('unknown needs target'))).toBe(true);
    expect(issues.some((i) => i.message.includes('contents: write'))).toBe(true);
    expect(issues.some((i) => i.message.includes('GH_TOKEN or GITHUB_TOKEN'))).toBe(true);
  });

  it('passes cleanly on every real workflow in .github/workflows/', () => {
    const wfDir = path.join(process.cwd(), '.github', 'workflows');
    const files = fs.readdirSync(wfDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const content = fs.readFileSync(path.join(wfDir, file), 'utf8');
      expect(lintWorkflowContent(`.github/workflows/${file}`, content)).toEqual([]);
    }
  });
});
