/**
 * 診断した project とは別の project の名前と、セッションだけが持つスキル名が、--probe つきの bundle に残らないこと
 *
 * CLI を子プロセスで丸ごと動かす。別 project のセッション記録（claude-code / codex）と、
 * それに結びつくプロセス（`ps` の代役）を合成の home に置く。実物の環境は読まない。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { ROOT } from './helpers.js';

const skip = process.platform === 'win32' ? '`ps` の代役に shell script を使う' : false;

for (const [label, args] of [
  ['--all-projects', ['--all-projects']],
  ['--probe だけ（codex の記録は project で絞られない）', []],
] as Array<[string, string[]]>) {
  for (const level of ['strict', 'standard']) {
    test(`bundle --probe: 別 project の名前を残さない — ${label} / ${level}`, { skip }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'agent-doctor-other-project-'));
      try {
        const home = join(root, 'mtanaka');
        const project = join(home, 'work', 'alpha');
        const put = async (p: string, text: string) => {
          await mkdir(dirname(p), { recursive: true });
          await writeFile(p, text);
        };
        const slug = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
        const started = [600, 300, 200].map((s) => new Date(Math.floor(Date.now() / 1000 - s) * 1000));
        const claude = (cwd: string, id: string, at: Date) =>
          put(
            join(home, '.claude', 'projects', slug(cwd), `${id}.jsonl`),
            JSON.stringify({ type: 'attachment', sessionId: id, timestamp: at.toISOString(), version: '2.1.300', cwd, entrypoint: 'cli', isSidechain: false, attachment: { type: 'skill_listing', isInitial: true, names: ['acmecorp-deploy', 'zenith-billing'], content: '' } }) +
              '\n' +
              // 同じ文を 3 回入れた hook。名前に MCP の server 名と道具名を含む
              (JSON.stringify({ type: 'attachment', sessionId: id, timestamp: at.toISOString(), attachment: { type: 'hook_additional_context', hookName: 'PostToolUse:mcp__acmecrm__find_invoice', hookEvent: 'PostToolUse', content: 'same text' } }) + '\n').repeat(3),
          );
        await claude(join(home, 'clients', 'northwind'), 'aaaa1111-0000-4000-8000-000000000001', started[0]!);
        await claude(project, 'bbbb2222-0000-4000-8000-000000000002', started[2]!);
        const id = 'cccc3333-0000-4000-8000-000000000003';
        await put(
          join(home, '.codex', 'sessions', '2026', '01', '01', `rollout-${id}.jsonl`),
          JSON.stringify({ type: 'session_meta', payload: { session_id: id, timestamp: started[1]!.toISOString(), cwd: join(home, 'clients', 'southridge'), cli_version: '0.153.4', originator: 'codex-tui' } }) + '\n',
        );
        await put(join(home, '.codex', 'config.toml'), '');
        // セッションより新しい rule。記録のパスを根拠に持つ Finding が出る
        await put(join(home, '.claude', 'rules', 'late.md'), '# late\n');
        await put(join(project, 'CLAUDE.md'), '# alpha\n');

        const bin = join(root, 'bin');
        const row = (pid: number, at: Date, exe: string) => `${pid} 1 0.0 1000 ${at.toString().slice(0, 10)} ${at.toTimeString().slice(0, 8)} ${at.getFullYear()} /usr/local/bin/${exe} `;
        await put(join(bin, 'ps'), `#!/bin/sh\necho '${row(101, started[0]!, 'claude')}'\necho '${row(102, started[1]!, 'codex')}'\n`);
        await chmod(join(bin, 'ps'), 0o755);

        const out = join(root, 'bundle.json');
        const r = spawnSync(
          process.execPath,
          [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), join(ROOT, 'src', 'cli.ts'), 'bundle', '--probe', ...args, '--redact', level, '--home', home, '--project', project, '--out', out],
          { cwd: root, env: { PATH: bin, HOME: root, TMPDIR: tmpdir() }, encoding: 'utf8', timeout: 120_000 },
        );
        assert.equal(r.status, 0, r.stdout + r.stderr);
        const text = await readFile(out, 'utf8');
        const bundle = JSON.parse(text) as { host_signals: { process_session_map: { entries: Array<{ status: string; cwd: string | null }> } } };

        // 漏れうる場所が実際に埋まっていること（空ならこの試験は何も守らない）
        const mapped = bundle.host_signals.process_session_map.entries.filter((e) => e.status === 'mapped');
        assert.equal(mapped.length, args.length ? 2 : 1);
        for (const m of mapped) assert.match(m.cwd ?? '', /^<project-\d+>$/);
        if (args.length) assert.equal(new Set(mapped.map((m) => m.cwd)).size, 2, '別の project は別の id');
        // セッションだけが持つスキル名と、hook の名前の中の MCP の名前。strict は置き換え、standard は名前を残す決まり（＝説明文に実際に出ている）
        for (const name of ['acmecorp-deploy', 'zenith-billing', 'acmecrm', 'find_invoice']) assert.equal(text.includes(name), level === 'standard', name);
        for (const name of ['northwind', 'southridge']) assert.ok(!text.includes(name), name);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test('自己検査: 別 project の名前が残った文字列に気づき、無関係な同じ語では叫ばない', async () => {
  const { otherProjectNeedles, scanForLeaks } = await import('../src/bundle/redact.js');
  const extra = otherProjectNeedles('/Users/mtanaka', ['/Users/mtanaka/clients/web', '/srv/data/northwind'], ['-Users-mtanaka-clients-web']);
  const leaks = (v: string) => scanForLeaks({ v }, { home: '/Users/mtanaka', extra }).length;
  for (const v of ['$HOME/clients/web', '$HOME/.claude/projects/-Users-<user>-clients-web/a.jsonl', '/srv/data/northwind/x']) assert.ok(leaks(v) > 0, v);
  for (const v of ['$HOME/.claude/rules/web/react.md', 'the web/ directory']) assert.equal(leaks(v), 0, v);
});
