import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { syncService } from '../index.js';
import { createGit } from '../lib/git.js';
import {
  applyModuleItems, classifyCordisBlock, collectModuleData, joinCordisPatch,
  reconcileModule, splitCordisPatch,
} from '../lib/modules.js';

const execFileAsync = promisify(execFile);

test('splitCordisPatch and classifyCordisBlock separate settings, models, mcp and ignore dsh-sync', () => {
  const yaml = [
    '# User overlay',
    '- insert:',
    '    - id: kamisangk-dsh-sync',
    '      name: "@kamisangk/dsh-sync"',
    '- override:',
    '    id: pi-ai',
    '    config:',
    '      providers:',
    '        deepseek: {}',
    '- insert:',
    '    - id: mem-mcp',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: memory',
    '        transport: stdio',
    '- override:',
    '    id: ui-locale',
    '    config:',
    '      language: zh',
  ].join('\n');

  const { preamble, blocks } = splitCordisPatch(yaml);
  assert.equal(preamble, '# User overlay');
  assert.equal(blocks.length, 4);
  assert.equal(classifyCordisBlock(blocks[0]), null);
  assert.equal(classifyCordisBlock(blocks[1]), 'models');
  assert.equal(classifyCordisBlock(blocks[2]), 'mcp');
  assert.equal(classifyCordisBlock(blocks[3]), 'settings');
  assert.equal(joinCordisPatch(preamble, blocks).trim(), yaml.trim());
});

test('collectModuleData and applyModuleItems round-trip settings, models, mcp and skills without clobbering siblings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-mod-'));
  const profileDir = join(root, 'profiles', 'web');
  const skillsDir = join(root, 'skills');
  await mkdir(profileDir, { recursive: true });
  await mkdir(join(skillsDir, 'my-skill'), { recursive: true });

  await writeFile(join(profileDir, 'cordis.patch.yml'), [
    '- override:',
    '    id: ui-locale',
    '    config:',
    '      language: zh',
    '- override:',
    '    id: pi-ai',
    '    config:',
    '      providers:',
    '        qcode: {}',
    '- insert:',
    '    - id: mem-mcp',
    '      name: "@deepseek-ai/dsh-mcp-client"',
    '      config:',
    '        serverName: memory',
  ].join('\n') + '\n');
  await writeFile(join(profileDir, '.mcp.json'), JSON.stringify({ mcpServers: { fs: { command: 'npx', args: ['-y', 'mcp-fs'] } } }, null, 2));
  await writeFile(join(skillsDir, 'my-skill', 'SKILL.md'), '# My Skill\nHello\n');

  const paths = { profileDir, dshHome: root, skillsDir };
  const settingsData = await collectModuleData('settings', paths);
  const modelsData = await collectModuleData('models', paths);
  const mcpData = await collectModuleData('mcp', paths);
  const skillsData = await collectModuleData('skills', paths);

  assert.deepEqual(settingsData.items.map(i => i.id), ['settings:ui-locale']);
  assert.deepEqual(modelsData.items.map(i => i.id), ['models:pi-ai']);
  assert.deepEqual(mcpData.items.map(i => i.id).sort(), ['mcp-json:fs', 'mcp:memory']);
  assert.deepEqual(skillsData.items.map(i => i.id), ['my-skill']);

  // Apply a new setting block and verify models & mcp blocks survive intact
  const outcomes = await applyModuleItems('settings', [{
    kind: 'install',
    remote: {
      id: 'settings:theme',
      label: 'theme',
      source: 'cordis.patch.yml',
      content: '- override:\n    id: theme\n    config:\n      mode: dark',
    },
  }], paths);
  assert.equal(outcomes[0].status, 'applied');
  const afterModels = await collectModuleData('models', paths);
  const afterSettings = await collectModuleData('settings', paths);
  assert.deepEqual(afterModels.items.map(i => i.id), ['models:pi-ai']);
  assert.deepEqual(afterSettings.items.map(i => i.id).sort(), ['settings:theme', 'settings:ui-locale']);

  // Apply a skill with path traversal attempt -> safely rejected
  const badSkill = await applyModuleItems('skills', [{
    kind: 'install',
    remote: { id: 'evil-skill', label: 'evil-skill', files: { '../escape.txt': 'nope' } },
  }], paths);
  assert.equal(badSkill[0].status, 'failed');

  await rm(root, { recursive: true, force: true });
});

test('reconcileModule performs 3-way union and detects divergent conflicts', () => {
  const item = (id, sha) => ({ id, label: id, sha256: sha.repeat(64) });
  const res = reconcileModule(
    [item('local-new', '1'), item('same', '2'), item('both-diff', '3'), item('local-edit', '5')],
    [item('remote-new', '9'), item('same', '2'), item('both-diff', '4'), item('local-edit', '6')],
    [item('same', '2'), item('both-diff', '0'), item('local-edit', '6')],
  );
  const byId = Object.fromEntries(res.items.map(i => [i.id, i.kind]));
  assert.deepEqual(byId, {
    'local-new': 'local-only',
    'remote-new': 'install',
    'both-diff': 'conflict',
    'local-edit': 'local-update',
  });
  assert.deepEqual(res.nextItems.map(i => i.id).sort(), ['both-diff', 'local-edit', 'local-new', 'remote-new', 'same']);
  assert.equal(res.nextItems.find(i => i.id === 'local-edit').sha256, '5'.repeat(64));
});

test('end-to-end Git multi-module sync, backup_create, backup_delete and restore for settings, models, mcp and skills', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-e2e-mod-'));
  const bare = join(root, 'remote.git');
  const profileA = join(root, 'a', 'profiles', 'web');
  const skillsA = join(root, 'a', 'skills');
  const profileB = join(root, 'b', 'profiles', 'web');
  const skillsB = join(root, 'b', 'skills');
  await mkdir(profileA, { recursive: true });
  await mkdir(join(skillsA, 'skill-alpha'), { recursive: true });
  await mkdir(profileB, { recursive: true });
  await mkdir(join(skillsB, 'skill-beta'), { recursive: true });
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);

  await writeFile(join(profileA, 'cordis.patch.yml'), '- override:\n    id: ui-locale\n    config:\n      language: zh\n');
  await writeFile(join(skillsA, 'skill-alpha', 'SKILL.md'), '# Alpha\n');
  await writeFile(join(skillsB, 'skill-beta', 'SKILL.md'), '# Beta\n');

  const makeHost = (profileDir, skillsDir) => {
    const records = new Map();
    const manager = { listBundles: async () => [], listPlugins: async () => [] };
    return syncService(
      manager,
      {
        readRecord: async k => structuredClone(records.get(k)),
        modifyRecord: async (k, fn) => { records.set(k, structuredClone(fn(records.get(k)))); },
      },
      undefined,
      () => createGit({ repo: bare, branch: 'main', auth: 'ssh', allowLocalRepo: true, authorName: 'Test', authorEmail: 'test@local' }),
      { profileDir, dshHome: join(profileDir, '../..'), skillsDir },
    );
  };

  const hostA = makeHost(profileA, skillsA);
  const hostB = makeHost(profileB, skillsB);
  const gitCfg = { action: 'save', transport: 'git', retention: 5, autoApply: true, git: { repo: 'git@github.com:org/repo.git', branch: 'main', auth: 'ssh' } };
  await hostA(gitCfg);
  await hostB(gitCfg);
  // Re-save with autoApply: true on same connection
  await hostA(gitCfg);
  await hostB(gitCfg);

  // Machine A syncs skills & settings
  const syncA1 = await hostA({ action: 'sync', category: 'skills' });
  assert.equal(syncA1.added, 1);
  assert.equal(syncA1.backup, undefined);

  const syncSettingsA = await hostA({ action: 'sync', category: 'settings' });
  assert.equal(syncSettingsA.added, 1);

  // Machine B syncs skills (two-way union!) -> B publishes skill-beta AND auto-installs skill-alpha
  const syncB = await hostB({ action: 'sync', category: 'skills' });
  assert.equal(syncB.added, 1);
  assert.equal(syncB.outcomes.length, 1);
  assert.equal(await readFile(join(skillsB, 'skill-alpha', 'SKILL.md'), 'utf8'), '# Alpha\n');

  // Machine A syncs skills again -> receives skill-beta!
  const syncA2 = await hostA({ action: 'sync', category: 'skills' });
  assert.equal(syncA2.outcomes.length, 1);
  assert.equal(await readFile(join(skillsA, 'skill-beta', 'SKILL.md'), 'utf8'), '# Beta\n');

  // Backup management on skills: create, list, restore, delete
  const created = await hostA({ action: 'backup_create', category: 'skills' });
  assert.equal(created.uploaded, true);
  const listed = await hostA({ action: 'backups', category: 'skills' });
  assert.equal(listed.items.length, 1);
  assert.ok(listed.items[0].name.startsWith('dsh-skills.'));

  const restored = await hostA({ action: 'restore', category: 'skills', id: created.id });
  assert.equal(restored.category, 'skills');
  assert.ok(restored.safety);

  const del = await hostA({ action: 'backup_delete', category: 'skills', ids: [created.id] });
  assert.deepEqual(del.removed, [created.id]);

  await rm(root, { recursive: true, force: true });
});

test('reconcileModule propagates baseline-tracked removals and flags delete-vs-edit conflicts', () => {
  const item = (id, sha) => ({ id, label: id, sha256: sha.repeat(64) });
  const res = reconcileModule(
    [item('remote-gone-same', '1'), item('remote-gone-edited', '2')],
    [item('local-gone-same', '3'), item('local-gone-edited', '4')],
    [
      item('remote-gone-same', '1'),
      item('remote-gone-edited', '0'),
      item('local-gone-same', '3'),
      item('local-gone-edited', '9'),
    ],
  );
  const byId = Object.fromEntries(res.items.map(i => [i.id, i]));
  assert.equal(byId['remote-gone-same'].kind, 'uninstall');
  assert.equal(byId['remote-gone-same'].selectable, true);
  assert.equal(byId['remote-gone-edited'].kind, 'conflict');
  assert.equal(byId['remote-gone-edited'].reason, 'remote-deleted');
  assert.equal(byId['remote-gone-edited'].remoteKind, 'uninstall');
  assert.equal(byId['local-gone-same'].kind, 'local-remove');
  assert.equal(byId['local-gone-edited'].kind, 'conflict');
  assert.equal(byId['local-gone-edited'].reason, 'local-deleted');
  assert.equal(byId['local-gone-edited'].remoteKind, 'install');
  // local-gone-same is removed from nextItems, while remote-gone-same is NOT re-added
  assert.deepEqual(res.nextItems.map(i => i.id), ['local-gone-edited']);
});

test('applyModuleItems uninstalls skills, cordis blocks, and .mcp.json servers safely', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-mod-rm-'));
  const profileDir = join(root, 'profiles', 'web');
  const skillsDir = join(root, 'skills');
  await mkdir(profileDir, { recursive: true });
  await mkdir(join(skillsDir, 'keep-skill'), { recursive: true });
  await mkdir(join(skillsDir, 'drop-skill'), { recursive: true });
  await writeFile(join(skillsDir, 'keep-skill', 'SKILL.md'), '# Keep\n');
  await writeFile(join(skillsDir, 'drop-skill', 'SKILL.md'), '# Drop\n');
  await writeFile(join(profileDir, 'cordis.patch.yml'), [
    '- override:',
    '    id: ui-locale',
    '    config:',
    '      language: zh',
    '- override:',
    '    id: pi-ai',
    '    config:',
    '      providers:',
    '        deepseek: {}',
  ].join('\n') + '\n');
  await writeFile(join(profileDir, '.mcp.json'), JSON.stringify({
    mcpServers: {
      keep: { command: 'node', args: ['keep.js'] },
      drop: { command: 'node', args: ['drop.js'] },
    },
  }, null, 2));

  const paths = { profileDir, dshHome: root, skillsDir };
  const skillRes = await applyModuleItems('skills', [{ kind: 'uninstall', local: { id: 'drop-skill', label: 'drop-skill' } }], paths);
  assert.equal(skillRes[0].status, 'applied');
  assert.deepEqual((await collectModuleData('skills', paths)).items.map(i => i.id), ['keep-skill']);

  const settingsRes = await applyModuleItems('settings', [{ kind: 'uninstall', local: { id: 'settings:ui-locale', label: 'ui-locale', source: 'cordis.patch.yml' } }], paths);
  assert.equal(settingsRes[0].status, 'applied');
  assert.deepEqual((await collectModuleData('settings', paths)).items.map(i => i.id), []);
  assert.deepEqual((await collectModuleData('models', paths)).items.map(i => i.id), ['models:pi-ai']);

  const mcpRes = await applyModuleItems('mcp', [{ kind: 'uninstall', local: { id: 'mcp-json:drop', label: 'drop', source: '.mcp.json', serverName: 'drop' } }], paths);
  assert.equal(mcpRes[0].status, 'applied');
  assert.deepEqual((await collectModuleData('mcp', paths)).items.map(i => i.id), ['mcp-json:keep']);

  await rm(root, { recursive: true, force: true });
});

test('config modules auto-overwrite on single-side edits, propagate removals with autoRemove, and flag offline dual edits as conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-e2e-ow-'));
  const bare = join(root, 'remote.git');
  const profileA = join(root, 'a', 'profiles', 'web');
  const skillsA = join(root, 'a', 'skills');
  const profileB = join(root, 'b', 'profiles', 'web');
  const skillsB = join(root, 'b', 'skills');
  await mkdir(profileA, { recursive: true });
  await mkdir(join(skillsA, 'skill-one'), { recursive: true });
  await mkdir(profileB, { recursive: true });
  await mkdir(skillsB, { recursive: true });
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);

  const modelV1 = '- override:\n    id: pi-ai\n    config:\n      defaultModel: deepseek-v1\n';
  const modelV2 = '- override:\n    id: pi-ai\n    config:\n      defaultModel: deepseek-v2\n';
  const modelV3A = '- override:\n    id: pi-ai\n    config:\n      defaultModel: deepseek-a\n';
  const modelV3B = '- override:\n    id: pi-ai\n    config:\n      defaultModel: deepseek-b\n';
  await writeFile(join(profileA, 'cordis.patch.yml'), modelV1);
  await writeFile(join(skillsA, 'skill-one', 'SKILL.md'), '# One\n');

  const makeHost = (profileDir, skillsDir) => {
    const records = new Map();
    const manager = { listBundles: async () => [], listPlugins: async () => [] };
    return syncService(
      manager,
      {
        readRecord: async k => structuredClone(records.get(k)),
        modifyRecord: async (k, fn) => { records.set(k, structuredClone(fn(records.get(k)))); },
      },
      undefined,
      () => createGit({ repo: bare, branch: 'main', auth: 'ssh', allowLocalRepo: true, authorName: 'Test', authorEmail: 'test@local' }),
      { profileDir, dshHome: join(profileDir, '../..'), skillsDir },
    );
  };

  const hostA = makeHost(profileA, skillsA);
  const hostB = makeHost(profileB, skillsB);
  const gitCfg = { action: 'save', transport: 'git', retention: 5, autoApply: false, git: { repo: 'git@github.com:org/repo.git', branch: 'main', auth: 'ssh' } };
  await hostA(gitCfg);
  await hostB(gitCfg);

  // Initial sync: A pushes models & skills; B pulls them automatically even with plugin autoApply=false
  await hostA({ action: 'sync', category: 'models' });
  await hostA({ action: 'sync', category: 'skills' });
  const bInitModels = await hostB({ action: 'sync', category: 'models' });
  assert.equal(bInitModels.outcomes.length, 1);
  assert.equal(bInitModels.overview.lastAttempt.status, 'success');
  assert.match(await readFile(join(profileB, 'cordis.patch.yml'), 'utf8'), /deepseek-v1/);
  const bInitSkills = await hostB({ action: 'sync', category: 'skills' });
  assert.equal(bInitSkills.outcomes.length, 1);
  assert.equal(await readFile(join(skillsB, 'skill-one', 'SKILL.md'), 'utf8'), '# One\n');

  // Single-side edit on A -> overwrites remote -> B syncs and auto-overwrites local!
  await writeFile(join(profileA, 'cordis.patch.yml'), modelV2);
  const aUpd = await hostA({ action: 'sync', category: 'models' });
  assert.equal(aUpd.updated, 1);
  const bUpd = await hostB({ action: 'sync', category: 'models' });
  assert.equal(bUpd.outcomes.length, 1);
  assert.equal(bUpd.items.length, 0);
  assert.equal(bUpd.overview.lastAttempt.status, 'success');
  assert.match(await readFile(join(profileB, 'cordis.patch.yml'), 'utf8'), /deepseek-v2/);

  // Baseline-tracked skill deletion on A -> removed from remote -> B respects autoRemove
  await rm(join(skillsA, 'skill-one'), { recursive: true, force: true });
  const aDel = await hostA({ action: 'sync', category: 'skills' });
  assert.equal(aDel.removed, 1);
  const bDelOff = await hostB({ action: 'sync', category: 'skills' });
  assert.equal(bDelOff.outcomes.length, 0);
  assert.equal(bDelOff.items.some(i => i.kind === 'uninstall'), true);
  await hostB({ action: 'automation', autoRemove: true });
  const bDelOn = await hostB({ action: 'sync', category: 'skills' });
  assert.equal(bDelOn.outcomes.length, 1);
  assert.equal(bDelOn.outcomes[0].kind, 'uninstall');
  assert.deepEqual((await collectModuleData('skills', { profileDir: profileB, dshHome: join(profileB, '../..'), skillsDir: skillsB })).items, []);

  // Offline dual edit -> conflict -> resolve remote
  await writeFile(join(profileA, 'cordis.patch.yml'), modelV3A);
  await writeFile(join(profileB, 'cordis.patch.yml'), modelV3B);
  await hostA({ action: 'sync', category: 'models' });
  const bConflict = await hostB({ action: 'sync', category: 'models' });
  assert.equal(bConflict.items.length, 1);
  assert.equal(bConflict.items[0].kind, 'conflict');
  assert.equal(bConflict.items[0].reason, 'divergent');
  const resolved = await hostB({ action: 'resolve', category: 'models', id: bConflict.id, name: bConflict.items[0].id, choice: 'remote' });
  assert.equal(resolved.items.length, 0);
  assert.match(await readFile(join(profileB, 'cordis.patch.yml'), 'utf8'), /deepseek-a/);

  await rm(root, { recursive: true, force: true });
});

test('applyModuleItems prunes stale skill files on upgrade so sha256 converges cleanly', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-skill-prune-'));
  const profileDir = join(root, 'profiles', 'web');
  const skillsDir = join(root, 'skills');
  await mkdir(join(skillsDir, 'demo-skill', 'scripts'), { recursive: true });
  await writeFile(join(skillsDir, 'demo-skill', 'SKILL.md'), '# Old\n');
  await writeFile(join(skillsDir, 'demo-skill', 'scripts', 'obsolete.py'), 'print(1)\n');
  await writeFile(join(skillsDir, 'demo-skill', '.keep'), 'hidden\n');

  const paths = { profileDir, dshHome: root, skillsDir };
  const targetFiles = { 'SKILL.md': '# New\n' };
  const outcomes = await applyModuleItems('skills', [{
    kind: 'upgrade',
    remote: { id: 'demo-skill', label: 'demo-skill', source: 'skills-dir', files: targetFiles },
  }], paths);
  assert.equal(outcomes[0].status, 'applied');
  const collected = await collectModuleData('skills', paths);
  assert.equal(collected.items.length, 1);
  assert.deepEqual(Object.keys(collected.items[0].files), ['SKILL.md']);
  assert.equal(collected.items[0].files['SKILL.md'], '# New\n');
  assert.equal(await readFile(join(skillsDir, 'demo-skill', '.keep'), 'utf8'), 'hidden\n');

  await rm(root, { recursive: true, force: true });
});

test('multi-module preview plans do not overwrite each other and resolve validates freshness', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-multi-plan-'));
  const bare = join(root, 'remote.git');
  const profileDir = join(root, 'profiles', 'web');
  const skillsDir = join(root, 'skills');
  await mkdir(profileDir, { recursive: true });
  await mkdir(skillsDir, { recursive: true });
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);

  await writeFile(join(profileDir, 'cordis.patch.yml'), [
    '- override:',
    '    id: ui-locale',
    '    config:',
    '      language: zh',
    '- override:',
    '    id: pi-ai',
    '    config:',
    '      defaultModel: local-m',
  ].join('\n') + '\n');

  const git = createGit({ repo: bare, branch: 'main', auth: 'ssh', allowLocalRepo: true, authorName: 'Test', authorEmail: 'test@local' });
  const remoteSettings = '- override:\n    id: ui-locale\n    config:\n      language: en';
  const remoteModels = '- override:\n    id: pi-ai\n    config:\n      defaultModel: remote-m';
  const sha = s => createHash('sha256').update(s, 'utf8').digest('hex');
  await git.updateModule('settings', () => [{
    id: 'settings:ui-locale', label: 'ui-locale', source: 'cordis.patch.yml',
    content: remoteSettings, sha256: sha(remoteSettings),
  }]);
  await git.updateModule('models', () => [{
    id: 'models:pi-ai', label: 'pi-ai', source: 'cordis.patch.yml',
    content: remoteModels, sha256: sha(remoteModels),
  }]);

  const records = new Map();
  const host = syncService(
    { listBundles: async () => [], listPlugins: async () => [] },
    {
      readRecord: async k => structuredClone(records.get(k)),
      modifyRecord: async (k, fn) => { records.set(k, structuredClone(fn(records.get(k)))); },
    },
    undefined,
    () => git,
    { profileDir, dshHome: root, skillsDir },
  );
  await host({ action: 'save', transport: 'git', retention: 5, autoApply: false, git: { repo: 'git@github.com:org/repo.git', branch: 'main', auth: 'ssh' } });

  const pSettings = await host({ action: 'preview', category: 'settings' });
  const pModels = await host({ action: 'preview', category: 'models' });
  assert.equal(pSettings.items[0].kind, 'conflict');
  assert.equal(pModels.items[0].kind, 'conflict');

  const resolvedSettings = await host({ action: 'resolve', category: 'settings', id: pSettings.id, name: 'settings:ui-locale', choice: 'remote' });
  assert.equal(resolvedSettings.items.length, 0);
  assert.match(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), /language: en/);

  await writeFile(join(profileDir, 'cordis.patch.yml'), [
    '- override:',
    '    id: ui-locale',
    '    config:',
    '      language: en',
    '- override:',
    '    id: pi-ai',
    '    config:',
    '      defaultModel: drifted-m',
  ].join('\n') + '\n');
  await assert.rejects(
    () => host({ action: 'resolve', category: 'models', id: pModels.id, name: 'models:pi-ai', choice: 'remote' }),
    /Preview again/,
  );

  await rm(root, { recursive: true, force: true });
});

test('emptied/reset remote repo re-uploads local configs instead of wiping local data when autoRemove is enabled', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-reset-remote-'));
  const bare = join(root, 'remote.git');
  const profileDir = join(root, 'profiles', 'web');
  const skillsDir = join(root, 'skills');
  await mkdir(profileDir, { recursive: true });
  await mkdir(join(skillsDir, 'keep-me'), { recursive: true });
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);

  await writeFile(join(profileDir, 'cordis.patch.yml'), '- override:\n    id: pi-ai\n    config:\n      defaultModel: deepseek-v3\n');
  await writeFile(join(skillsDir, 'keep-me', 'SKILL.md'), '# Important Skill\n');

  const records = new Map();
  const host = syncService(
    { listBundles: async () => [], listPlugins: async () => [] },
    {
      readRecord: async k => structuredClone(records.get(k)),
      modifyRecord: async (k, fn) => { records.set(k, structuredClone(fn(records.get(k)))); },
    },
    undefined,
    () => createGit({ repo: bare, branch: 'main', auth: 'ssh', allowLocalRepo: true, authorName: 'Test', authorEmail: 'test@local' }),
    { profileDir, dshHome: root, skillsDir },
  );
  await host({ action: 'save', transport: 'git', retention: 5, autoApply: true, git: { repo: 'git@github.com:org/repo.git', branch: 'main', auth: 'ssh' } });
  await host({ action: 'automation', autoRemove: true });

  // Initial sync establishes baseline on local machine
  await host({ action: 'sync', category: 'models' });
  await host({ action: 'sync', category: 'skills' });

  // User empties/resets the remote repository completely!
  await rm(bare, { recursive: true, force: true });
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);

  // Sync again with autoRemove=true: MUST re-upload local data, NEVER delete local files!
  const resModels = await host({ action: 'sync', category: 'models' });
  const resSkills = await host({ action: 'sync', category: 'skills' });
  assert.equal(resModels.added, 1);
  assert.equal(resModels.outcomes.length, 0);
  assert.equal(resSkills.added, 1);
  assert.equal(resSkills.outcomes.length, 0);
  assert.match(await readFile(join(profileDir, 'cordis.patch.yml'), 'utf8'), /deepseek-v3/);
  assert.equal(await readFile(join(skillsDir, 'keep-me', 'SKILL.md'), 'utf8'), '# Important Skill\n');

  await rm(root, { recursive: true, force: true });
});

test('concurrent Git module syncs retry rejected non-fast-forward pushes and keep both items', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-git-race-'));
  const bare = join(root, 'remote.git');
  const profileA = join(root, 'a', 'profiles', 'web');
  const skillsA = join(root, 'a', 'skills');
  const profileB = join(root, 'b', 'profiles', 'web');
  const skillsB = join(root, 'b', 'skills');
  await mkdir(profileA, { recursive: true });
  await mkdir(join(skillsA, 'race-a'), { recursive: true });
  await mkdir(profileB, { recursive: true });
  await mkdir(join(skillsB, 'race-b'), { recursive: true });
  await execFileAsync('git', ['init', '--bare', '-b', 'main', bare]);
  await writeFile(join(skillsA, 'race-a', 'SKILL.md'), '# Race A\n');
  await writeFile(join(skillsB, 'race-b', 'SKILL.md'), '# Race B\n');

  const makeHost = (profileDir, skillsDir, label) => {
    const records = new Map();
    return syncService(
      { listBundles: async () => [], listPlugins: async () => [] },
      {
        readRecord: async k => structuredClone(records.get(k)),
        modifyRecord: async (k, fn) => { records.set(k, structuredClone(fn(records.get(k)))); },
      },
      undefined,
      () => createGit({ repo: bare, branch: 'main', auth: 'ssh', allowLocalRepo: true, authorName: label, authorEmail: `${label}@local` }),
      { profileDir, dshHome: join(profileDir, '../..'), skillsDir },
    );
  };
  const hostA = makeHost(profileA, skillsA, 'A');
  const hostB = makeHost(profileB, skillsB, 'B');
  const cfg = { action: 'save', transport: 'git', retention: 5, autoApply: true, git: { repo: 'git@github.com:org/repo.git', branch: 'main', auth: 'ssh' } };
  await hostA(cfg);
  await hostB(cfg);
  // Seed initial commit so both writers race on a non-fast-forward push
  await mkdir(join(skillsA, 'seed'), { recursive: true });
  await writeFile(join(skillsA, 'seed', 'SKILL.md'), '# Seed\n');
  await hostA({ action: 'sync', category: 'skills' });
  await hostB({ action: 'sync', category: 'skills' });

  await Promise.all([
    hostA({ action: 'sync', category: 'skills' }),
    hostB({ action: 'sync', category: 'skills' }),
  ]);
  await hostA({ action: 'sync', category: 'skills' });
  await hostB({ action: 'sync', category: 'skills' });

  const aIds = (await collectModuleData('skills', { profileDir: profileA, dshHome: join(profileA, '../..'), skillsDir: skillsA })).items.map(i => i.id).sort();
  const bIds = (await collectModuleData('skills', { profileDir: profileB, dshHome: join(profileB, '../..'), skillsDir: skillsB })).items.map(i => i.id).sort();
  assert.deepEqual(aIds, ['race-a', 'race-b', 'seed']);
  assert.deepEqual(bIds, ['race-a', 'race-b', 'seed']);

  await rm(root, { recursive: true, force: true });
});

test('multi-host Git backups isolate per-host folders, support cross-host restore, and read legacy backups', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-sync-multihost-'));
  const bare = join(root, 'remote.git');
  await mkdir(bare, { recursive: true });
  await execFileAsync('git', ['init', '--bare', bare]);

  const profileA = join(root, 'cirno', 'profiles', 'default');
  const profileB = join(root, 'laptop', 'profiles', 'default');
  const skillsA = join(root, 'cirno', 'skills');
  const skillsB = join(root, 'laptop', 'skills');
  await mkdir(profileA, { recursive: true });
  await mkdir(profileB, { recursive: true });
  await mkdir(skillsA, { recursive: true });
  await mkdir(skillsB, { recursive: true });

  await writeFile(join(profileA, '.mcp.json'), JSON.stringify({
    mcpServers: { 'cirno-srv': { command: 'node', args: ['cirno.js'] } },
  }, null, 2));
  await writeFile(join(profileB, '.mcp.json'), JSON.stringify({
    mcpServers: { 'laptop-srv': { command: 'node', args: ['laptop.js'] } },
  }, null, 2));

  const memCreds = () => {
    const store = new Map();
    return {
      readRecord: async k => store.get(k) ?? null,
      modifyRecord: async (k, fn) => { const v = await fn(store.get(k) ?? null); if (v === null) store.delete(k); else store.set(k, v); return v; },
    };
  };
  const gitConnect = cfg => createGit({ ...cfg, repo: bare, allowLocalRepo: true });
  const emptyMgr = { listBundles: async () => [], listPlugins: async () => [] };
  const hostA = syncService(emptyMgr, memCreds(), undefined, gitConnect, {
    profileDir: profileA, dshHome: join(root, 'cirno'), skillsDir: skillsA, host: 'Cirno',
  });
  const hostB = syncService(emptyMgr, memCreds(), undefined, gitConnect, {
    profileDir: profileB, dshHome: join(root, 'laptop'), skillsDir: skillsB, host: 'Laptop',
  });

  const gitCfg = { repo: 'git@example.com:owner/dsh-sync-test.git', branch: 'main', auth: 'ssh', authorName: 'Tester', authorEmail: 'tester@localhost' };
  const statusA = await hostA({ action: 'save', transport: 'git', git: gitCfg, retention: 2, autoApply: false });
  const statusB = await hostB({ action: 'save', transport: 'git', git: gitCfg, retention: 2, autoApply: false });
  assert.equal(statusA.host, 'Cirno');
  assert.equal(statusB.host, 'Laptop');

  // Seed a legacy un-scoped backup directly under backup/mcp/
  const rawGit = gitConnect(gitCfg);
  const legacyDir = join(root, 'legacy-profile');
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, '.mcp.json'), JSON.stringify({ mcpServers: { 'legacy-srv': { command: 'echo', args: ['old'] } } }, null, 2));
  const legacyCollected = await collectModuleData('mcp', { profileDir: legacyDir });
  const legacyFiles = { 'mcp.json': Buffer.from(JSON.stringify({ version: 1, category: 'mcp', items: legacyCollected.items }) + '\n') };
  const { describeSnapshot } = await import('../lib/backup.js');
  await rawGit.backupWrite(describeSnapshot('20260101-000001', legacyFiles, '2026-01-01T00:00:01.000Z', 'mcp'), legacyFiles, 5, 'mcp', '');

  // Both hosts create their own per-host backups
  const createdA = await hostA({ action: 'backup_create', category: 'mcp' });
  const createdB = await hostB({ action: 'backup_create', category: 'mcp' });
  assert.equal(createdA.host, 'Cirno');
  assert.equal(createdB.host, 'Laptop');

  // Verify Git tree layout has per-host directories + hosts.json + legacy directory
  const { stdout: treeOut } = await execFileAsync('git', ['--git-dir', bare, 'ls-tree', '-r', '--name-only', 'main']);
  const treePaths = treeOut.trim().split('\n');
  assert.ok(treePaths.includes('backup/hosts.json'), 'backup/hosts.json exists');
  assert.ok(treePaths.includes('backup/Cirno/mcp/index.json'), 'Cirno backup index exists');
  assert.ok(treePaths.includes('backup/Laptop/mcp/index.json'), 'Laptop backup index exists');
  assert.ok(treePaths.includes('backup/mcp/index.json'), 'legacy backup index preserved');

  // Laptop sees itself first + Cirno + hasLegacy=true, and only Laptop's own snapshot by default
  const listB = await hostB({ action: 'backups', category: 'mcp' });
  assert.equal(listB.host, 'Laptop');
  assert.equal(listB.localHost, 'Laptop');
  assert.deepEqual(listB.hosts, ['Laptop', 'Cirno']);
  assert.equal(listB.hasLegacy, true);
  assert.deepEqual(listB.items.map(i => i.id), [createdB.id]);

  // Laptop switches host dropdown to Cirno and restores Cirno's backup onto Laptop
  const listCirnoFromB = await hostB({ action: 'backups', category: 'mcp', host: 'Cirno' });
  assert.equal(listCirnoFromB.host, 'Cirno');
  assert.deepEqual(listCirnoFromB.items.map(i => i.id), [createdA.id]);

  const restored = await hostB({ action: 'restore', category: 'mcp', host: 'Cirno', id: createdA.id });
  assert.equal(restored.host, 'Cirno');
  assert.equal(restored.overview.lastRestore.host, 'Cirno');
  assert.ok(restored.safety, 'pre-restore safety snapshot created');

  // Verify Laptop now has Cirno's MCP server, AND safety snapshot was saved to Laptop (not Cirno!)
  const laptopMcp = JSON.parse(await readFile(join(profileB, '.mcp.json'), 'utf8'));
  assert.ok(laptopMcp.mcpServers['cirno-srv'], 'Cirno MCP server restored onto Laptop');
  const afterA = await hostA({ action: 'backups', category: 'mcp' });
  const afterB = await hostB({ action: 'backups', category: 'mcp' });
  assert.equal(afterA.items.length, 1, 'Cirno backup folder untouched by Laptop restore');
  assert.equal(afterB.items.length, 2, 'Laptop backup folder received pre-restore safety snapshot');

  // Verify Laptop can also browse and restore legacy un-scoped backup (host: '')
  const listLegacy = await hostB({ action: 'backups', category: 'mcp', host: '' });
  assert.equal(listLegacy.host, '');
  assert.deepEqual(listLegacy.items.map(i => i.id), ['20260101-000001']);
  await hostB({ action: 'restore', category: 'mcp', host: '', id: '20260101-000001' });
  const laptopMcpLegacy = JSON.parse(await readFile(join(profileB, '.mcp.json'), 'utf8'));
  assert.ok(laptopMcpLegacy.mcpServers['legacy-srv'], 'legacy backup restored cleanly');

  await rm(root, { recursive: true, force: true });
});
