/**
 * bundle は 1.1.2 で停止した。理由を言って非 0 で終わり、何も集めず何も書かないこと
 *
 * 部品（src/bundle/）の試験は残す。戻す時の土台になる
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ROOT } from './helpers.js';

test('bundle: どの引数でも、理由を出して非 0 で終わり、ファイルを書かない', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agent-doctor-bundle-withdrawn-'));
  try {
    const home = join(root, 'home');
    await mkdir(join(home, '.claude'), { recursive: true });
    for (const args of [[], ['--out', join(root, 'b.json')], ['--out', join(root, 'b.json'), '--probe', '--redact', 'standard']]) {
      const r = spawnSync(process.execPath, [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(ROOT, 'src', 'cli.ts'), 'bundle', ...args, '--home', home, '--project'], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120_000,
      });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, /withdrawn.*cannot be said with confidence.*safely anonymized/);
      assert.deepEqual(await readdir(root), ['home']);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('自己検査: 別 project の名前が残った文字列に気づき、無関係な同じ語では叫ばない', async () => {
  const { otherProjectNeedles, scanForLeaks } = await import('../src/bundle/redact.js');
  const extra = otherProjectNeedles('/Users/mtanaka', ['/Users/mtanaka/clients/web', '/srv/data/northwind'], ['-Users-mtanaka-clients-web']);
  const leaks = (v: string) => scanForLeaks({ v }, { home: '/Users/mtanaka', extra }).length;
  for (const v of ['$HOME/clients/web', '$HOME/.claude/projects/-Users-<user>-clients-web/a.jsonl', '/srv/data/northwind/x']) assert.ok(leaks(v) > 0, v);
  for (const v of ['$HOME/.claude/rules/web/react.md', 'the web/ directory']) assert.equal(leaks(v), 0, v);
});
