/**
 * 読み先の回帰 — 実在する物を「無い」と言わない
 *
 * 一時ディレクトリに最小の home / project / 組織設定を組み立て、公式の docs にある場所が
 * 収集され、読まれない物が「読まれる」と出ないことを確かめる。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { claudeCodeAdapter } from '../src/adapters/claude-code/index.js';
import { managedConfigDir } from '../src/adapters/claude-code/rules.js';
import { codexAdapter } from '../src/adapters/codex/index.js';
import { buildBundle, scanForResourceBodyLeaks } from '../src/bundle/index.js';
import { runFindings } from '../src/findings/index.js';
import { buildLlmReport } from '../src/llm-report.js';
import { collect } from '../src/snapshot.js';
import type { Snapshot } from '../src/ir/types.js';

const roots: string[] = [];
after(async () => {
  for (const r of roots) await rm(r, { recursive: true, force: true });
});

const readText = (p: string) => readFile(p, 'utf8').catch(() => null);

/** files のキーは root からの相対パス。home / project / managed の 3 つに分けて置く */
async function make(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'agent-doctor-locations-'));
  roots.push(root);
  for (const [p, text] of Object.entries({ 'home/.claude/settings.json': '{}', 'project/.keep': '', ...files })) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return root;
}

async function scan(root: string, project = join(root, 'project')): Promise<Snapshot> {
  const saved = process.env['PATH'];
  process.env['PATH'] = dirname(process.execPath); // 実物の claude を呼ばない
  try {
    return (await collect([claudeCodeAdapter, codexAdapter], { home: join(root, 'home'), project, managedDir: join(root, 'managed') })).snapshot;
  } finally {
    if (saved !== undefined) process.env['PATH'] = saved;
  }
}

const bindingOf = (s: Snapshot, path: string) => s.bindings.find((b) => b.runtime === 'claude-code' && b.resource_path === path);

/** `tools` という plugin を入れ、agent 定義から refs を参照する home */
function pluginFiles(refs: string[], plugin: Record<string, string>): (root: string) => Record<string, string> {
  return (root) => ({
    'home/.claude/settings.json': JSON.stringify({ enabledPlugins: { 'tools@market': true } }),
    'home/.claude/plugins/installed_plugins.json': JSON.stringify({ version: 2, plugins: { 'tools@market': [{ installPath: join(root, 'plugin') }] } }),
    'home/.claude/agents/lead.md': `---\nname: lead\n---\n\n${refs.map((r) => `- \`${r}\``).join('\n')}\n`,
    ...Object.fromEntries(Object.entries(plugin).map(([k, v]) => [`plugin/${k}`, v])),
  });
}

async function makePlugin(build: (root: string) => Record<string, string>): Promise<string> {
  const root = await make({});
  for (const [p, text] of Object.entries(build(root))) {
    await mkdir(dirname(join(root, p)), { recursive: true });
    await writeFile(join(root, p), text);
  }
  return root;
}

const missing = async (s: Snapshot) =>
  (await runFindings(s, { readText })).findings.filter((f) => f.subtype === 'missing_target').map((f) => f.detail['reference']);

test('plugin の workflows/: meta.name で解決し、無い名前だけを ERROR にする', async () => {
  const root = await makePlugin(
    pluginFiles(['tools:audit', 'tools:audit-file', 'tools:nothing'], {
      // ファイル名と meta.name が違う。中のテンプレート文字列は参照ではない
      'workflows/audit-file.js': "export const meta = {\n  name: 'audit',\n  description: 'x',\n}\nlog(`tools:not-a-reference`)\n",
    }),
  );
  assert.deepEqual((await missing(await scan(root))).sort(), ['tools:audit-file', 'tools:nothing']);
});

test('plugin の workflows/: plugin.json の workflows は既定の場所を置き換え、plugin の外は読まない', async () => {
  const wf = (n: string) => `export const meta = { name: '${n}', description: 'x' }\n`;
  const root = await makePlugin(
    pluginFiles(['tools:kept', 'tools:default', 'tools:outside'], {
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'tools', workflows: ['./custom', './../outside'] }),
      'custom/a.js': wf('kept'),
      'workflows/b.js': wf('default'),
      '../outside/c.js': wf('outside'),
    }),
  );
  assert.deepEqual((await missing(await scan(root))).sort(), ['tools:default', 'tools:outside']);
});

test('instruction: .claude/CLAUDE.md と CLAUDE.local.md を集め、サブエージェントにも効くと出す', async () => {
  const root = await make({ 'project/.claude/CLAUDE.md': '# a\n', 'project/CLAUDE.local.md': '# b\n' });
  const s = await scan(root);
  for (const p of ['.claude/CLAUDE.md', 'CLAUDE.local.md']) {
    const b = bindingOf(s, join(root, 'project', p));
    assert.equal(b?.load_mode, 'always', p);
    assert.deepEqual(b?.applies_to, ['session', 'subagent'], p);
  }
});

test('AGENTS.md: CLAUDE.md 系の有無・import・symlink・設定で、読まれるかが決まる', async () => {
  const option = (v: string) => JSON.stringify({ pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: v } } } });
  const cases: Array<[string, Record<string, string>, boolean]> = [
    ['AGENTS.md だけ', {}, true],
    ['個人の CLAUDE.md は数えない', { 'home/.claude/CLAUDE.md': '# me\n' }, true],
    ['project に CLAUDE.md', { 'project/CLAUDE.md': '# p\n' }, false],
    ['project に CLAUDE.local.md', { 'project/CLAUDE.local.md': '# p\n' }, false],
    ['上の階層に CLAUDE.md', { 'CLAUDE.md': '# parent\n' }, false],
    ['CLAUDE.md が import', { 'project/CLAUDE.md': '@AGENTS.md\n' }, true],
    ['.claude/CLAUDE.md が import', { 'project/.claude/CLAUDE.md': 'see\n@../AGENTS.md\n' }, true],
    ['両方読む設定', { 'project/CLAUDE.md': '# p\n', 'home/.claude/settings.json': option('claude-md-and-agents-md') }, true],
    ['CLAUDE.md だけの設定', { 'home/.claude/settings.json': option('claude-md') }, false],
  ];
  for (const [label, files, loaded] of cases) {
    const root = await make({ 'project/AGENTS.md': '# agents\n', ...files });
    const b = bindingOf(await scan(root), join(root, 'project', 'AGENTS.md'));
    assert.equal(b?.discovered, loaded, label);
    assert.equal(b?.load_mode, loaded ? 'always' : 'never', label);
  }
});

test('AGENTS.md: CLAUDE.md が symlink なら読まれる', { skip: process.platform === 'win32' ? 'symlink の作成に権限が要る' : false }, async () => {
  const root = await make({ 'project/AGENTS.md': '# agents\n' });
  await symlink('AGENTS.md', join(root, 'project', 'CLAUDE.md'));
  assert.equal(bindingOf(await scan(root), join(root, 'project', 'AGENTS.md'))?.discovered, true);
});

test('AGENTS.md: 直接読めない版では、読まれると言わない', async () => {
  const root = await make({ 'project/AGENTS.md': '# agents\n' });
  const ctx = { home: join(root, 'home'), project: join(root, 'project'), managedDir: join(root, 'managed') };
  const rs = await claudeCodeAdapter.collectResources(ctx);
  for (const [version, want] of [['2.1.276', false], ['2.1.277', true], ['2.2.0', true], ['3.0.0', true]] as const) {
    const bs = claudeCodeAdapter.computeBindings(rs, { runtime: 'claude-code', version, config_home: join(ctx.home, '.claude'), present: true }, ctx);
    assert.equal(bs.find((b) => b.resource_path === join(ctx.project, 'AGENTS.md'))?.discovered, want, version);
  }
});

test('rules/: 下の階層も集め、strict の bundle に階層の名前を残さない', async () => {
  const root = await make({
    'home/.claude/rules/top.md': '# top\n',
    'home/.claude/rules/secretclient/deep/api.md': '---\npaths: ["src/**"]\n---\n# api\n',
    'project/.claude/rules/web/react.md': '# react\n',
  });
  const s = await scan(root);
  const rules = s.resources.filter((r) => r.kind === 'rule').map((r) => `${r.owner}:${r.name}`).sort();
  assert.deepEqual(rules, ['project:web/react', 'user:secretclient/deep/api', 'user:top']);
  assert.equal(bindingOf(s, join(root, 'home', '.claude', 'rules', 'secretclient', 'deep', 'api.md'))?.load_mode, 'path_conditional');
  const result = await runFindings(s, { readText });
  const llm = await buildLlmReport(s, result, { readText });
  const bundle = await buildBundle({ snapshot: s, result, llm, clusters: [], history: null, level: 'strict', readText });
  assert.ok(!JSON.stringify(bundle).includes('secretclient'));
});

test('bundle: home の下の project で新しく読む場所からも、project の名前が漏れない', async () => {
  const hooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }], SubagentStop: [{ hooks: [{ type: 'command', command: 'echo done' }] }] } });
  const at = 'home/clients/acme-rocket';
  const root = await make({
    [`${at}/AGENTS.md`]: '# agents\n',
    [`${at}/CLAUDE.local.md`]: 'use `ghost:local` here\n',
    [`${at}/.claude/CLAUDE.md`]: 'use `ghost:shared` here\n',
    [`${at}/.claude/rules/web/react.md`]: '# r\nOnly when launched with --channels, use `ghost:rule`\n',
    [`${at}/.claude/settings.json`]: hooks,
  });
  const s = await scan(root, join(root, ...at.split('/')));
  const result = await runFindings(s, { readText });
  // 漏れうる文が実際に出ていること（出ていなければこの試験は何も守らない）
  assert.ok(result.findings.filter((f) => f.summary.includes('acme-rocket')).length >= 4);
  const llm = await buildLlmReport(s, result, { readText });
  for (const level of ['strict', 'standard'] as const) {
    const bundle = await buildBundle({ snapshot: s, result, llm, clusters: [], history: null, level, readText });
    assert.ok(!JSON.stringify(bundle).includes('acme-rocket'), level);
    assert.deepEqual(bundle.redaction.self_check.leaks, [], level);
  }
});

test('rules/: 空の階層・読めない階層の名前も strict の bundle に残さない', async () => {
  const root = await make({ 'home/.claude/rules/top.md': '# top\n', 'home/.claude/rules/lockedclient/x.md': '# x\n' });
  const rules = join(root, 'home', '.claude', 'rules');
  await mkdir(join(rules, 'emptyclient', 'innerclient'), { recursive: true });
  await mkdir(join(rules, '.dottedclient'));
  if (process.platform !== 'win32') await chmod(join(rules, 'lockedclient'), 0o000);
  try {
    const s = await scan(root);
    for (const n of ['emptyclient', 'innerclient', 'lockedclient', 'dottedclient']) assert.ok((s.access ?? []).some((a) => a.target.endsWith(n)), n);
    const result = await runFindings(s, { readText });
    const llm = await buildLlmReport(s, result, { readText });
    const text = JSON.stringify(await buildBundle({ snapshot: s, result, llm, clusters: [], history: null, level: 'strict', readText }));
    for (const n of ['emptyclient', 'innerclient', 'lockedclient', 'dottedclient']) assert.ok(!text.includes(n), n);
  } finally {
    await chmod(join(rules, 'lockedclient'), 0o755);
  }
});

test('rules/: project の外を指すリンクは辿らず、辿らなかったと記録する。個人の rules は辿る', { skip: process.platform === 'win32' ? 'symlink の作成に権限が要る' : false }, async () => {
  const root = await make({ 'outside/o.md': '# o\n', 'project/shared/in.md': '# in\n', 'project/.claude/rules/a.md': '# a\n', 'home/.claude/rules/b.md': '# b\n' });
  await symlink(join(root, 'outside'), join(root, 'project', '.claude', 'rules', 'ext'));
  await symlink(join(root, 'project', 'shared'), join(root, 'project', '.claude', 'rules', 'int'));
  await symlink(join(root, 'outside'), join(root, 'home', '.claude', 'rules', 'ext'));
  await symlink(join(root, 'outside', 'o.md'), join(root, 'project', '.claude', 'rules', 'file.md'));
  const s = await scan(root);
  assert.deepEqual(s.resources.filter((r) => r.kind === 'rule').map((r) => `${r.owner}:${r.name}`).sort(), ['project:a', 'project:int/in', 'user:b', 'user:ext/o']);
  for (const n of ['ext', 'file.md']) assert.equal((s.access ?? []).find((a) => a.target === join(root, 'project', '.claude', 'rules', n))?.status, 'not_applicable', n);

  // rules/ 自体が外を指す時も同じ
  const whole = await make({ 'outside/o.md': '# o\n', 'project/.claude/settings.json': '{}' });
  await symlink(join(whole, 'outside'), join(whole, 'project', '.claude', 'rules'));
  assert.ok(!(await scan(whole)).resources.some((r) => r.kind === 'rule'));
});

test('bundle: hook の先頭の代入の値と、symlink の先の名前を残さない', { skip: process.platform === 'win32' ? 'symlink の作成に権限が要る' : false }, async () => {
  const values = ['plainvalue-one', 'plain value two', 'plainvalue-three', 'plainvalue-four'];
  const commands = [`ACME_TOKEN=${values[0]} ./notify.sh`, `A=1 MY_SECRET="${values[1]}" ./notify.sh --quiet`, `(DB_PASS=${values[2]} ./notify.sh)`, `API_TOKEN=$(echo ${values[3]}) ./notify.sh`];
  const group = commands.map((command) => ({ hooks: [{ type: 'command', command }] }));
  const root = await make({
    'project/.claude/settings.local.json': JSON.stringify({ hooks: { Stop: group, SubagentStop: group } }),
    'home/clients/northwind/rules/r.md': '# r\n',
    'home/notes/southridge-plan.md': '# p\n',
    'home/.claude/rules/a.md': '# a\n',
  });
  await symlink(join(root, 'home', 'clients', 'northwind', 'rules'), join(root, 'home', '.claude', 'rules', 'linked'));
  await symlink(join(root, 'home', 'notes', 'southridge-plan.md'), join(root, 'home', '.claude', 'rules', 'plan.md'));
  // macOS の tmpdir は /private への symlink なので、home の手前に段が付く形もここで通る
  const s = await scan(root);
  assert.ok(s.resources.some((r) => r.real_path?.includes('northwind')));
  const result = await runFindings(s, { readText });
  const llm = await buildLlmReport(s, result, { readText });
  for (const level of ['strict', 'standard'] as const) {
    const bundle = await buildBundle({ snapshot: s, result, llm, clusters: [], history: null, level, readText });
    const text = JSON.stringify(bundle);
    for (const v of values) assert.ok(!text.includes(v), `${level}: ${v}`);
    assert.deepEqual(bundle.redaction.self_check.leaks, [], level);
    if (level === 'strict') for (const n of ['northwind', 'southridge']) assert.ok(!text.includes(n), n);
  }
  // 自己検査の側も、値が出ていれば独立に気づく
  assert.ok((await scanForResourceBodyLeaks(`x ${values[0]} x`, s, readText)).some((l) => l.kind === 'canary:hook_command_secret'));
});

test('rules/: 循環する symlink で止まらなくならない', { skip: process.platform === 'win32' ? 'symlink の作成に権限が要る' : false }, async () => {
  const root = await make({ 'home/.claude/rules/a.md': '# a\n' });
  await symlink('.', join(root, 'home', '.claude', 'rules', 'loop'));
  assert.equal((await scan(root)).resources.filter((r) => r.kind === 'rule').length, 1);
});

test('組織設定: OS ごとの公式の場所を読み、~/.claude の下は読まない', async () => {
  assert.equal(managedConfigDir('darwin'), '/Library/Application Support/ClaudeCode');
  assert.equal(managedConfigDir('linux'), '/etc/claude-code');
  assert.equal(managedConfigDir('win32'), 'C:\\Program Files\\ClaudeCode');
  const root = await make({
    'managed/managed-settings.json': '{}',
    'managed/managed-settings.d/10-team.json': '{ "a": 1 }',
    'managed/CLAUDE.md': '# org\n',
    'home/.claude/managed-settings.json': '{ "b": 1 }',
  });
  const s = await scan(root);
  for (const p of ['managed-settings.json', 'managed-settings.d/10-team.json', 'CLAUDE.md']) assert.ok(bindingOf(s, join(root, 'managed', p)), p);
  assert.ok(!s.resources.some((r) => r.path === join(root, 'home', '.claude', 'managed-settings.json')));
});

test('hook: project の settings.json / settings.local.json も個人設定と同じ形で展開する', async () => {
  const hooks = (command: string) => JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } });
  const root = await make({
    'home/.claude/settings.json': hooks('echo user'),
    'project/.claude/settings.json': hooks('echo project'),
    'project/.claude/settings.local.json': hooks('echo local'),
  });
  const s = await scan(root);
  const got = s.resources.filter((r) => r.kind === 'hook_script').map((r) => [r.owner, r.name, r.declared.raw?.['matcher'], r.declared.raw?.['command']]);
  assert.deepEqual(got, [
    ['user', 'PreToolUse[0][0]', 'Bash', 'echo user'],
    ['project', 'PreToolUse[0][0]', 'Bash', 'echo project'],
    ['project', 'PreToolUse[0][0]', 'Bash', 'echo local'],
  ]);
  const file = join(root, 'project', '.claude', 'settings.local.json');
  const src = bindingOf(s, `${file}#hooks.PreToolUse[0].hooks[0]`)?.source_ref;
  assert.ok(src?.type === 'resource' && src.resource_path === file);
});

test('project が home と同じでも、同じファイルを 2 回数えて止まらない', async () => {
  const root = await make({
    'home/.claude/CLAUDE.md': '# me\n',
    'home/.claude/skills/one/SKILL.md': '---\nname: one\n---\n',
    'home/.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo x' }] }] } }),
  });
  const s = await scan(root, join(root, 'home'));
  assert.equal(s.resources.filter((r) => r.kind === 'hook_script').length, 1);
  assert.equal(s.resources.find((r) => r.kind === 'instruction')?.owner, 'user');
});

test('規則の説明: サブエージェントは指示を読む / $CODEX_HOME/skills は非推奨だが読まれる', async () => {
  const sub = claudeCodeAdapter.discoveryRules(null).find((r) => r.rule_id === 'claude.subagent.instructions_loaded');
  assert.match(sub?.description ?? '', /loads every level of the CLAUDE\.md hierarchy.*Explore, Plan and web-fetch/);
  const codex = codexAdapter.discoveryRules(null).find((r) => r.rule_id === 'codex.skill.codex_home_skills');
  assert.match(codex?.description ?? '', /deprecated.*backward compatibility/);
  assert.ok(codex?.rule_source.startsWith('source:'));
});
