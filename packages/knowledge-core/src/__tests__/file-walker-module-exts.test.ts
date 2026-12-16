import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isSourceFile, langFromExt } from '../file-walker.js';
import { chunkRepo } from '../chunker.js';

// .mjs/.cjs/.mts/.cts used to be invisible to search_semantic and search_exact (a change to a .mjs file never showed up).
describe('ES/CommonJS module file types are indexed like .js/.ts', () => {
  it('isSourceFile and langFromExt', () => {
    for (const f of ['a.mjs', 'a.cjs', 'a.mts', 'a.cts']) assert.equal(isSourceFile(f), true, f);
    assert.equal(langFromExt('.mjs'), 'javascript');
    assert.equal(langFromExt('.cjs'), 'javascript');
    assert.equal(langFromExt('.mts'), 'typescript');
    assert.equal(langFromExt('.cts'), 'typescript');
  });
  it('a .mjs and a .mts file are chunked with their functions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kc-modext-'));
    try {
      writeFileSync(join(dir, 'copy-assets.mjs'), 'export function copyAssets(src, dst) {\n  return [src, dst];\n}\n');
      writeFileSync(join(dir, 'util.mts'), 'export function sumAll(xs: number[]): number {\n  return xs.reduce((a, b) => a + b, 0);\n}\n');
      const res = await chunkRepo(dir, 'repo', 'p', { maxTokens: 1000 });
      const chunks = (res as unknown as { chunks: Array<{ filePath: string; content: string }> }).chunks;
      for (const [file, name] of [['copy-assets.mjs', 'copyAssets'], ['util.mts', 'sumAll']] as const) {
        const mine = chunks.filter((c) => c.filePath.endsWith(file));
        assert.ok(mine.length > 0, `${file} produced chunks`);
        assert.ok(mine.some((c) => c.content.includes(name)), `${file} chunk holds ${name}`);
      }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
