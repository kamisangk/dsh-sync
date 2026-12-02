import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { composeWebdavUrl, createScheduler, nextClockDelayMs, splitWebdavUrl, syncService } from '../index.js';
import { DavError } from '../lib/core.js';

async function fixture({ bundles = [], plugins = [], remote = [{name:'remote-plugin', version:'1.2.0', spec:'remote-plugin@1.2.0', enabled:false}], rowOverride = false } = {}) {
  const records = new Map();
  const profile = await mkdtemp(join(tmpdir(), 'dsh-sync-host-'));
  let historyCount = 0;
  const backups = new Map();
  let backupIndex = [];
  let backupProblem;
  const calls = [];
  const state = {bundles: bundles.map(bundle => ({...bundle})), plugins: plugins.map(plugin => ({...plugin}))};
  const manager = {
    listBundles: async () => state.bundles.map(bundle => ({...bundle})),
    listPlugins: async () => state.plugins.map(plugin => ({...plugin})),
    installBundle: async (...args) => { calls.push(['installBundle', ...args]); return {application: 'restart-required'}; },
    removeBundle: async name => {
      calls.push(['removeBundle', name]);
      state.bundles = state.bundles.filter(b => b.name !== name);
      return {application: 'applied'};
    },
    setBundleEnabled: async (name, enabled) => {
      calls.push(['setBundleEnabled', name, enabled]);
      const bundle = state.bundles.find(item => item.name === name);
      if (bundle) bundle.enabled = enabled;
      return {application: 'applied', changed: true};
    },
    setPluginEnabled: async (id, enabled) => {
      calls.push(['setPluginEnabled', id, enabled]);
      if (rowOverride && enabled) return {application: 'overridden', changed: false};
      const plugin = state.plugins.find(item => item.entryId === id);
      if (plugin) plugin.enabled = enabled;
      return {application: 'applied', changed: true};
    },
  };
  const start = () => syncService(manager, {
    readRecord: async key => structuredClone(records.get(key)),
    modifyRecord: async (key, fn) => { records.set(key, structuredClone(fn(records.get(key)))); },
  }, cfg => {
    if (!cfg.url.startsWith('https://')) throw new TypeError('WebDAV requires an HTTPS collection URL without embedded credentials, query or fragment');
    return {
      read: async () => ({entries: structuredClone(remote), historyCount}),
      update: async (transform, retention) => {
        const next = transform(structuredClone(remote));
        const previous = new Map(remote.map(entry => [entry.name, entry]));
        const added = next.filter(entry => !previous.has(entry.name)).length;
        const updated = next.filter(entry => previous.has(entry.name) && JSON.stringify(previous.get(entry.name)) !== JSON.stringify(entry)).length;
        historyCount = Math.min(retention, historyCount + Number(!!remote.length && !!(added + updated)));
        remote.splice(0, remote.length, ...next);
        return {entries: structuredClone(remote), added, updated, historyCount};
      },
      mode: async () => 'lock',
      backupRead: async () => {
        if (backupProblem) throw new DavError(backupProblem);
        return {version: 1, snapshots: structuredClone(backupIndex)};
      },
      backupWrite: async (entry, files, retention) => {
        if (backupProblem) throw new DavError(backupProblem);
        backups.set(entry.id, Object.fromEntries(Object.entries(files).map(([name, body]) => [name, Buffer.from(body)])));
        backupIndex = [structuredClone(entry), ...backupIndex.filter(item => item.id !== entry.id)].slice(0, retention);
        return {index: {version: 1, snapshots: structuredClone(backupIndex)}};
      },
      backupFetch: async id => {
        if (backupProblem) throw new DavError(backupProblem);
        const files = backups.get(id);
        if (!files) throw new DavError(`Backup ${id} is not on the remote side`);
        return {...files};
      },
      backupDelete: async ids => {
        if (backupProblem) throw new DavError(backupProblem);
        const set = new Set(ids);
        const removed = backupIndex.filter(item => set.has(item.id)).map(item => item.id);
        backupIndex = backupIndex.filter(item => !set.has(item.id));
        for (const id of removed) backups.delete(id);
        return {index: {version: 1, snapshots: structuredClone(backupIndex)}, removed};
      },
    };
  }, undefined, {profileDir: profile});
  const op = start();
  const save = (more = {}) => op({action: 'save', url: 'https://dav.example/sync/', username: 'me', password: 'test-password', retention: 10, autoApply: false, ...more});
  return {op, save, calls, state, remote, start, records, profile, backups: () => backupIndex,
    failBackups: message => { backupProblem = message; }, dropRemoteBackups: () => { backupIndex = []; backups.clear(); }};
}

test('download never publishes and switching direction invalidates plans', async () => {
  const {op, save, calls, remote, start} = await fixture({bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}]});
  await save();
  await save({autoApply: true});
  await op({action: 'direction', direction: 'download'});
  const before = structuredClone(remote);
  const result = await op({action: 'sync'});
  assert.deepEqual(remote, before);
  assert.equal(calls.length, 1);
  assert.equal(result.overview.lastAttempt.status, 'pending');
  assert.equal((await start()({action: 'status'})).direction, 'download');
  await op({action: 'direction', direction: 'upload'});
  await assert.rejects(op({action: 'apply', id: result.id, selected: ['remote-plugin']}), /expired/);
  await assert.rejects(op({action: 'sync', expectedDirection: 'download', expectedTarget: 'https://dav.example/sync/'}), /direction changed/);
  assert.deepEqual(remote, before);
  const uploaded = await op({action: 'sync'});
  assert.equal(calls.length, 1);
  assert.equal(uploaded.items.some(item => item.kind === 'install'), false);
  assert.equal(uploaded.overview.lastAttempt.status, 'success');
});

test('Git settings preserve separate WebDAV state and never expose tokens', async () => {
  const {op, save, start} = await fixture();
  await save();
  await op({action: 'direction', direction: 'upload'});
  const git = {repo: 'https://git.example/sync.git', auth: 'https', token: 'test-token-rn0'};
  const status = await op({action: 'save', transport: 'git', git, autoApply: true});
  assert.equal(status.transport, 'git');
  assert.equal(status.git.tokenSet, true);
  assert.equal(status.autoApply, false);
  assert.equal(status.direction, 'both');
  assert.ok(!JSON.stringify(status).includes(git.token));
  const restarted = start();
  const {token, ...withoutToken} = git;
  assert.equal((await restarted({action: 'save', transport: 'git', git: withoutToken, autoApply: false})).git.tokenSet, true);
  assert.equal((await save()).direction, 'upload');
});

test('credentials are not returned; preview and default sync do not install', async () => {
  const {op, save, calls} = await fixture();
  assert.equal((await op({action: 'status'})).autoApply, false);
  const saved = await save();
  assert.equal(saved.passwordSet, true);
  assert.ok(!JSON.stringify(saved).includes('test-password'));
  await op({action: 'preview'});
  const plan = await op({action: 'sync'});
  assert.deepEqual(calls, []);
  const applied = await op({action: 'apply', id: plan.id, selected: ['remote-plugin']});
  assert.deepEqual(applied.outcomes, [{name: 'remote-plugin', kind: 'install', status: 'restart-required'}]);
  assert.equal(applied.overview.lastApply.counts['restart-required'], 1);
  assert.deepEqual(calls, [['installBundle', 'remote-plugin@1.2.0', {enabled: false, saveExact: true, expected: {name: 'remote-plugin', version: '1.2.0'}}]]);
});

test('the saved connection test reports the detected write strategy', async () => {
  const {op, save} = await fixture();
  await save();
  assert.equal((await op({action: 'test'})).mode, 'lock');
  // The saved settings decide the connection; caller-supplied fields are ignored.
  assert.equal((await op({action: 'test', url: 'https://evil.example/'})).mode, 'lock');
});

test('a missing URL is reported before any network access', async () => {
  const {op} = await fixture();
  await assert.rejects(op({action: 'test'}), /Save a connection first/);
  await assert.rejects(op({action: 'save', url: 'http://dav.example/', username: '', password: '', retention: 10, autoApply: false}), /HTTPS collection URL/);
});

test('a changed remote inventory invalidates the plan before installing', async () => {
  const {op, save, calls, remote} = await fixture();
  await save();
  const plan = await op({action: 'preview'});
  remote[0].enabled = true;
  await assert.rejects(op({action: 'apply', id: plan.id, selected: ['remote-plugin']}), /changed/);
  assert.deepEqual(calls, []);
});

test('auto-apply runs only on sync and only for missing bundles', async () => {
  const {op, save, calls} = await fixture();
  await save();
  await save({autoApply: true});
  await op({action: 'preview'});
  assert.equal(calls.length, 0);
  const synced = await op({action: 'sync'});
  assert.equal(calls.length, 1);
  assert.deepEqual(synced.outcomes, [{name: 'remote-plugin', kind: 'install', status: 'restart-required'}]);
  const next = await save({url: 'https://dav.example/other/', password: undefined, autoApply: true});
  assert.equal(next.autoApply, false);
  assert.equal(next.passwordSet, false);
});

test('enabling a bundle also clears the row-level disable that outranks it', async () => {
  const {op, save, calls, state, remote} = await fixture({
    bundles: [{name: 'toggle-target', version: '1.0.0', source: 'toggle-target@^1.0.0', enabled: false, update: 'registry',
      rows: [{rowId: 'toggle-row', moduleName: 'toggle-target', entryId: 'include:toggle-row'}]}],
    plugins: [{entryId: 'include:toggle-row', moduleName: 'toggle-target', enabled: false}],
    remote: [{name: 'toggle-target', version: '1.0.0', spec: 'toggle-target@1.0.0', enabled: true}],
  });
  await save();
  remote[0].enabled = false;
  await op({action: 'preview'});
  remote[0].enabled = true;
  const plan = await op({action: 'preview'});
  const enable = plan.items.find(item => item.kind === 'enable');
  const outcome = await op({action: 'apply', id: plan.id, selected: [enable.id]});
  assert.deepEqual(outcome.outcomes, [{name: 'toggle-target', kind: 'enable', status: 'applied'}]);
  assert.deepEqual(calls, [['setBundleEnabled', 'toggle-target', true], ['setPluginEnabled', 'include:toggle-row', true]]);
  assert.equal(state.plugins[0].enabled, true);
});

test('a row pinned by a higher layer is reported without keeping the bundle selection', async () => {
  const {op, save, calls, state, remote} = await fixture({
    rowOverride: true,
    bundles: [{name: 'pinned-target', version: '1.0.0', source: 'pinned-target@^1.0.0', enabled: false, update: 'registry',
      rows: [{rowId: 'pinned-row', moduleName: 'pinned-target', entryId: 'include:pinned-row'}]}],
    plugins: [{entryId: 'include:pinned-row', moduleName: 'pinned-target', enabled: false}],
    remote: [{name: 'pinned-target', version: '1.0.0', spec: 'pinned-target@1.0.0', enabled: true}],
  });
  await save();
  remote[0].enabled = false;
  await op({action: 'preview'});
  remote[0].enabled = true;
  const plan = await op({action: 'preview'});
  const enable = plan.items.find(item => item.kind === 'enable');
  const outcome = await op({action: 'apply', id: plan.id, selected: [enable.id]});
  assert.deepEqual(outcome.outcomes, [{name: 'pinned-target', kind: 'enable', status: 'overridden'}]);
  assert.deepEqual(calls, [
    ['setBundleEnabled', 'pinned-target', true],
    ['setPluginEnabled', 'include:pinned-row', true],
    ['setPluginEnabled', 'include:pinned-row', false],
    ['setBundleEnabled', 'pinned-target', false],
  ]);
  assert.equal(state.bundles[0].enabled, false, 'the selection we added is undone');
});

test('a remembered baseline survives service restart and separates publish from conflict', async () => {
  const {op, save, state, remote, start} = await fixture({
    bundles: [{name: 'alpha', version: '1.0.0', source: 'alpha@1.0.0', enabled: true, update: 'registry'}],
    remote: [{name: 'alpha', version: '1.0.0', spec: 'alpha@1.0.0', enabled: true}],
  });
  await save();
  await op({action: 'preview'});
  const restarted = start();
  state.bundles[0].version = '2.0.0';
  assert.equal((await restarted({action: 'preview'})).items[0].kind, 'local-update');
  const published = await restarted({action: 'sync'});
  assert.equal(published.updated, 1);
  assert.equal(published.historyCount, 1);
  assert.equal(published.overview.lastSync.updated, 1);
  assert.equal(remote[0].version, '2.0.0');
  state.bundles[0].version = '4.0.0';
  remote[0] = {...remote[0], version: '3.0.0', spec: 'alpha@3.0.0'};
  const {id, items, overview} = await restarted({action: 'sync'});
  assert.equal(overview.conflictCount, 1);
  assert.equal(items[0].baseline.version, '2.0.0');
  assert.equal(remote[0].version, '3.0.0');
  remote[0] = {...remote[0], enabled: false};
  await assert.rejects(restarted({action: 'resolve', id, name: 'alpha', choice: 'local'}), /changed/);
  const refreshed = await restarted({action: 'preview'});
  const resolved = await restarted({action: 'resolve', id: refreshed.id, name: 'alpha', choice: 'local'});
  assert.equal(resolved.updated, 1);
  assert.equal(resolved.overview.conflictCount, 0);
  assert.equal(remote[0].version, '4.0.0');
});

test('disabling drops the bundle layer and reports the change', async () => {
  const {op, save, calls, remote} = await fixture({
    bundles: [{name: 'toggle-target', version: '1.0.0', source: 'toggle-target@^1.0.0', enabled: true, update: 'registry',
      rows: [{rowId: 'toggle-row', moduleName: 'toggle-target', entryId: 'include:toggle-row'}]}],
    plugins: [{entryId: 'include:toggle-row', moduleName: 'toggle-target', enabled: true}],
    remote: [{name: 'toggle-target', version: '1.0.0', spec: 'toggle-target@1.0.0', enabled: false}],
  });
  await save();
  remote[0].enabled = true;
  await op({action: 'preview'});
  remote[0].enabled = false;
  const plan = await op({action: 'preview'});
  const disable = plan.items.find(item => item.kind === 'disable');
  assert.ok(disable, 'a disable item exists');
  const outcome = await op({action: 'apply', id: plan.id, selected: [disable.id]});
  assert.deepEqual(outcome.outcomes, [{name: 'toggle-target', kind: 'disable', status: 'applied'}]);
  assert.deepEqual(calls, [['setBundleEnabled', 'toggle-target', false]]);
});

test('the URL split and join cover the shapes a user types', () => {
  assert.deepEqual(splitWebdavUrl('https://dav.example/a/b/'), {address: 'https://dav.example', dir: '/a/b/'});
  assert.deepEqual(splitWebdavUrl('https://dav.example'), {address: 'https://dav.example', dir: ''});
  assert.deepEqual(splitWebdavUrl('https://dav.example/'), {address: 'https://dav.example', dir: ''});
  assert.deepEqual(splitWebdavUrl('https://dav.example/my%20folder/%E5%AD%98/'),
    {address: 'https://dav.example', dir: '/my folder/存/'});
  assert.deepEqual(splitWebdavUrl(''), {address: '', dir: ''});
  assert.equal(composeWebdavUrl('https://dav.example/dav/', '/team/sync/'), 'https://dav.example/dav/team/sync/');
  assert.equal(composeWebdavUrl('https://dav.example/dav', '/team/sync'), 'https://dav.example/dav/team/sync');
  assert.equal(composeWebdavUrl('https://dav.example/dav', 'team/sync'), 'https://dav.example/dav/team/sync',
    'a folder typed without a leading slash is still relative to the address');
  assert.equal(composeWebdavUrl('https://dav.example', ''), 'https://dav.example');
});

test('WebDAV saves the address and folder as separate fields', async () => {
  const {op, save, records} = await fixture();
  const saved = await save({url: undefined, address: 'https://dav.example/dav/', dir: '/team/sync/'});
  assert.equal(saved.address, 'https://dav.example/dav');
  assert.equal(saved.dir, '/team/sync/', 'the folder keeps the slashes the user typed');
  assert.equal(saved.url, 'https://dav.example/dav/team/sync/');
  assert.equal(records.get('kamisangk-dsh-sync/webdav').payload.address, 'https://dav.example/dav');
  assert.equal(records.get('kamisangk-dsh-sync/webdav').payload.dir, '/team/sync/');
  await op({action: 'direction', direction: 'upload'});
  const next = await save({url: undefined, address: 'https://dav.example/dav', dir: '/team/sync/', password: 'test-password-2'});
  assert.equal(next.dir, '/team/sync/');
  assert.equal(next.url, 'https://dav.example/dav/team/sync/');
  assert.equal(next.direction, 'upload', 'the same address and folder keep the saved state');
  // A folder typed without the leading slash composes the same collection and keeps the same state.
  const relative = await save({url: undefined, address: 'https://dav.example/dav', dir: 'team/sync'});
  assert.equal(relative.dir, 'team/sync', 'the stored folder stays exactly as typed');
  assert.equal(relative.url, 'https://dav.example/dav/team/sync');
  assert.equal(relative.direction, 'upload', 'the folder spelling does not reset the target state');
});

test('a legacy single-URL record keeps its state key after the split', async () => {
  const {op, records, save} = await fixture();
  records.set('kamisangk-dsh-sync/webdav', {kind: 'grant', payload: {
    url: 'https://dav.example/sync/', username: 'me', password: 'test-password', retention: 10, autoApply: false,
  }});
  const status = await op({action: 'status'});
  assert.equal(status.address, 'https://dav.example');
  assert.equal(status.dir, '/sync/');
  assert.equal(status.url, 'https://dav.example/sync/');
  await op({action: 'direction', direction: 'download'});
  const saved = await save({password: undefined});
  assert.equal(saved.url, 'https://dav.example/sync/', 'the stored URL string is preserved');
  assert.equal(saved.direction, 'download', 'the state record still maps to this target');
});

test('state keyed on the URL text with a trailing slash is still found and migrated', async () => {
  const {op, records, save} = await fixture();
  const profile = process.env.DSH_PROFILE_DIR ?? process.env.DSH_PROFILE ?? '';
  const keyOf = url => 'kamisangk-dsh-sync/state-' + createHash('sha256')
    .update(JSON.stringify([profile, url, 'me'])).digest('hex');
  records.set(keyOf('https://dav.example/sync/'),
    {kind: 'grant', payload: {version: 1, direction: 'download', baseline: [], overview: {}}});
  const status = await save();
  assert.equal(status.direction, 'download', 'the old key is read when the normalized key is absent');
  assert.equal(records.has(keyOf('https://dav.example/sync')), false);
  await op({action: 'direction', direction: 'upload'});
  assert.equal(records.get(keyOf('https://dav.example/sync')).payload.direction, 'upload',
    'the next write lands on the normalized key');
});

test('sync and backup are independent: sync publishes without creating backups and is unaffected by backup errors', async () => {
  const {op, save, profile, backups, remote, failBackups} = await fixture({bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}], remote: []});
  await save();
  failBackups('WebDAV MKCOL failed (HTTP 507)');
  const synced = await op({action: 'sync'});
  await assert.rejects(readdir(join(profile, '.dsh-sync', 'backups')), /ENOENT/, 'no local backup folder is created');
  assert.equal(backups().length, 0, 'sync does not create remote backups');
  assert.equal(synced.backup, undefined);
  assert.deepEqual(remote.map(entry => entry.name), ['local-plugin'], 'the manifest is published even when backup storage fails');
});

test('download direction never writes remote or local backups', async () => {
  const {op, save, profile, backups} = await fixture();
  await save();
  await op({action: 'direction', direction: 'download'});
  const synced = await op({action: 'sync'});
  await assert.rejects(readdir(join(profile, '.dsh-sync', 'backups')), /ENOENT/);
  assert.equal(backups().length, 0, 'a download-only target never writes backups');
  assert.equal(synced.backup, undefined);
});

test('retention zero disables backups completely', async () => {
  const {op, save, profile, backups} = await fixture({bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}]});
  await save({retention: 0});
  await op({action: 'sync'});
  await assert.rejects(readdir(join(profile, '.dsh-sync', 'backups')), /ENOENT/);
  assert.equal(backups().length, 0);
  await assert.rejects(op({action: 'backup_create', category: 'plugins'}), /retention is 0/);
});

test('backups lists remote snapshots and reports remote errors cleanly', async () => {
  const {op, save, failBackups} = await fixture({bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}]});
  await save();
  await op({action: 'backup_create', category: 'plugins'});
  const listed = await op({action: 'backups'});
  assert.equal(listed.snapshots.length, 1);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].location, 'remote');
  assert.equal(listed.retention, 10);
  assert.equal(listed.error, undefined);
  failBackups('WebDAV backup GET failed (HTTP 503)');
  const offline = await op({action: 'backups'});
  assert.equal(offline.snapshots.length, 0);
  assert.equal(offline.items.length, 0);
  assert.equal(offline.error, 'WebDAV backup GET failed (HTTP 503)');
});

test('restore reinstalls the recorded plugins, enables rows and never uninstalls', async () => {
  const {op, save, state, calls, backups} = await fixture({bundles: [
    {name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true},
  ]});
  await save();
  await op({action: 'backup_create', category: 'plugins'});
  const id = backups()[0].id;
  // Drift after the snapshot: the plugin was disabled and another one appeared.
  state.bundles.find(bundle => bundle.name === 'local-plugin').enabled = false;
  state.bundles.push({name: 'extra-plugin', version: '1.0.0', spec: 'extra-plugin@1.0.0', source: 'extra-plugin@1.0.0', enabled: true});
  const restored = await op({action: 'restore', id});
  assert.deepEqual(restored.outcomes, [{name: 'local-plugin', kind: 'enable', status: 'applied'}]);
  assert.deepEqual(restored.extra, ['extra-plugin']);
  assert.ok(calls.some(call => call[0] === 'setBundleEnabled' && call[1] === 'local-plugin' && call[2] === true));
  assert.notEqual(restored.safety, id, 'the pre-restore state got its own snapshot');
  assert.deepEqual(Object.keys(restored.overview.lastRestore), ['at', 'id']);
});

test('restore reports an error when the remote backup is gone', async () => {
  const {op, save, backups, dropRemoteBackups} = await fixture({bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}]});
  await save();
  await op({action: 'backup_create', category: 'plugins'});
  const id = backups()[0].id;
  dropRemoteBackups();
  await assert.rejects(op({action: 'restore', id}), /not on the remote side/);
});

test('restore rejects an unknown or malformed backup id', async () => {
  const {op, save} = await fixture();
  await save();
  await assert.rejects(op({action: 'restore', id: '../etc'}), /Invalid backup id/);
  await assert.rejects(op({action: 'restore', id: '20260101-000000'}), /not on the remote side/);
});

test('unchanged sync leaves backups untouched', async () => {
  const {op, save, backups} = await fixture({
    bundles: [{name: 'same-plugin', version: '1.0.0', spec: 'same-plugin@1.0.0', source: 'same-plugin@1.0.0', enabled: true}],
    remote: [{name: 'same-plugin', version: '1.0.0', spec: 'same-plugin@1.0.0', enabled: true}],
  });
  await save();
  const synced = await op({action: 'sync'});
  assert.equal(backups().length, 0, 'sync does not touch backups');
  assert.equal(synced.backup, undefined);
});

test('backup_create and backup_delete manage remote and local snapshots with size metadata', async () => {
  const {op, save, backups} = await fixture({bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}]});
  await save();
  const created1 = await op({action: 'backup_create', category: 'plugins'});
  const created2 = await op({action: 'backup_create', category: 'plugins'});
  assert.equal(created1.uploaded, true);
  assert.equal(backups().length, 2);
  const listed = await op({action: 'backups', category: 'plugins'});
  assert.equal(listed.items.length, 2);
  assert.ok(listed.items[0].name.startsWith('dsh-plugins.'));
  assert.ok(listed.items[0].totalBytes > 0);
  const deleted = await op({action: 'backup_delete', category: 'plugins', ids: [created1.id, created2.id]});
  assert.equal(deleted.removed.length, 2);
  assert.equal(deleted.items.length, 0);
});

test('automation toggles syncEnabled and backupEnabled and enforces them', async () => {
  const {op, save, backups, remote} = await fixture({
    bundles: [{name: 'local-plugin', version: '1.0.0', spec: 'local-plugin@1.0.0', source: 'local-plugin@1.0.0', enabled: true}],
    remote: [],
  });
  await save({retention: 5});

  // Disable sync -> sync is rejected
  const offSync = await op({action: 'automation', syncEnabled: false});
  assert.equal(offSync.automation.syncEnabled, false);
  assert.equal(offSync.automation.backupEnabled, true);
  await assert.rejects(op({action: 'sync'}), /Sync is currently disabled/);

  // Re-enable sync, disable backup -> sync publishes without creating remote backups, and backup_create is rejected
  const offBackup = await op({action: 'automation', syncEnabled: true, backupEnabled: false, syncIntervalMinutes: 30, backupIntervalMinutes: 60});
  assert.equal(offBackup.automation.syncEnabled, true);
  assert.equal(offBackup.automation.backupEnabled, false);
  assert.equal(offBackup.automation.syncIntervalMinutes, 30);
  assert.equal(offBackup.automation.backupIntervalMinutes, 60);
  await op({action: 'sync'});
  assert.deepEqual(remote.map(e => e.name), ['local-plugin']);
  assert.equal(backups().length, 0, 'no remote backup uploaded while backupEnabled is false');
  await assert.rejects(op({action: 'backup_create', category: 'plugins'}), /Backups are currently disabled/);

  // Re-enable backup -> backup_create succeeds
  await op({action: 'automation', backupEnabled: true});
  const created = await op({action: 'backup_create', category: 'plugins'});
  assert.equal(created.uploaded, true);
  assert.equal(backups().length, 1);
});

test('createScheduler executes periodic sync and backup ticks and stops cleanly', async () => {
  const calls = [];
  const fakeOp = async req => {
    calls.push(req);
    if (req.action === 'status') {
      return {
        transport: 'webdav',
        url: 'https://dav.example/sync',
        retention: 5,
        automation: {syncEnabled: true, backupEnabled: true, syncIntervalMinutes: 1, backupIntervalMinutes: 1},
      };
    }
    return {ok: true};
  };
  const scheduler = createScheduler(fakeOp, {unitMs: 30});
  await scheduler.refresh();
  await new Promise(r => setTimeout(r, 85));
  scheduler.stop();
  const countAtStop = calls.length;
  await new Promise(r => setTimeout(r, 60));
  assert.equal(calls.length, countAtStop, 'no more ticks after stop()');
  assert.ok(calls.some(c => c.action === 'sync'), 'scheduled sync fired');
  assert.ok(calls.some(c => c.action === 'backup_create' && c.category === 'plugins'), 'scheduled backup fired');
});

test('nextClockDelayMs anchors daily and weekly schedules to local clock times', () => {
  // 2026-11-29 is a Sunday (day 0)
  const morning = new Date(2026, 10, 29, 2, 0, 0, 0);
  assert.equal(nextClockDelayMs(morning, '03:00'), 60 * 60_000, 'daily 03:00 from 02:00 is 1h away');
  const after = new Date(2026, 10, 29, 4, 0, 0, 0);
  assert.equal(nextClockDelayMs(after, '03:00'), 23 * 60 * 60_000, 'daily 03:00 from 04:00 rolls to tomorrow');
  // Weekly Monday (1) at 03:00 from Sunday 02:00 -> 25h away
  assert.equal(nextClockDelayMs(morning, '03:00', 1), 25 * 60 * 60_000);
  // Weekly Sunday (0) at 03:00 from Sunday 04:00 -> 7d - 1h away
  assert.equal(nextClockDelayMs(after, '03:00', 0), (7 * 24 - 1) * 60 * 60_000);
});

test('automation updates retention, autoApply, and clock schedule fields directly', async () => {
  const {op, save} = await fixture();
  await save({retention: 0, autoApply: false});
  const res = await op({
    action: 'automation',
    syncEnabled: true,
    autoApply: true,
    syncMode: 'daily',
    syncTime: '03:30',
    backupEnabled: true,
    retention: 12,
    backupMode: 'weekly',
    backupWeekday: 0,
    backupTime: '04:00',
  });
  assert.equal(res.autoApply, true);
  assert.equal(res.retention, 12);
  assert.equal(res.automation.syncMode, 'daily');
  assert.equal(res.automation.syncTime, '03:30');
  assert.equal(res.automation.backupMode, 'weekly');
  assert.equal(res.automation.backupWeekday, 0);
  assert.equal(res.automation.backupTime, '04:00');
});

test('baseline-tracked uninstall removes from remote and autoRemove uninstalls on other devices', async () => {
  const pkg = {name: 'removable-plugin', version: '1.0.0', spec: 'removable-plugin@1.0.0', source: 'removable-plugin@1.0.0', enabled: true};
  const {op, save, state, calls, remote} = await fixture({bundles: [pkg], remote: []});
  await save({autoApply: true});

  // 1. Initial sync publishes pkg and establishes baseline
  await op({action: 'sync'});
  assert.deepEqual(remote.map(e => e.name), ['removable-plugin']);

  // 2. Local uninstall -> next sync removes pkg from remote instead of reinstalling it
  state.bundles = [];
  calls.length = 0;
  await op({action: 'sync'});
  assert.deepEqual(remote, [], 'remote entry removed after local uninstall');
  assert.equal(calls.some(c => c[0] === 'installBundle'), false, 'uninstalled plugin is not reinstalled');

  // 3. Simulate another device that still has pkg in local & baseline, while remote is empty
  state.bundles = [pkg];
  await save({autoApply: true});
  await op({action: 'sync'});
  remote.length = 0;

  // With autoRemove=false (default): does NOT auto-uninstall, does NOT re-upload to remote
  calls.length = 0;
  const planOff = await op({action: 'sync'});
  assert.deepEqual(remote, [], 'device B does not resurrect deleted plugin on remote');
  assert.equal(calls.some(c => c[0] === 'removeBundle'), false, 'autoRemove off does not uninstall');
  assert.equal(planOff.items.some(i => i.name === 'removable-plugin' && i.kind === 'uninstall'), true);

  // With autoRemove=true: sync automatically uninstalls via manager.removeBundle
  await op({action: 'automation', autoRemove: true});
  calls.length = 0;
  const planOn = await op({action: 'sync'});
  assert.deepEqual(calls, [['removeBundle', 'removable-plugin']]);
  assert.equal(state.bundles.length, 0);
  assert.equal(planOn.outcomes[0].kind, 'uninstall');
  assert.equal(planOn.outcomes[0].status, 'applied');
});

test('module sync failure is attributed to that module overview, and scheduled backup runs independently of sync direction', async () => {
  const records = new Map();
  const credentials = {
    readRecord: async k => structuredClone(records.get(k)),
    modifyRecord: async (k, fn) => { records.set(k, structuredClone(fn(records.get(k)))); },
  };
  const manager = { listBundles: async () => [], listPlugins: async () => [] };
  const fakeDav = () => ({
    mode: async () => 'etag',
    read: async () => ({ entries: [], historyCount: 0 }),
    update: async fn => ({ entries: fn([]), added: 0, updated: 0, historyCount: 0 }),
    readModule: async cat => ({ version: 1, category: cat, items: [] }),
    updateModule: async cat => {
      if (cat === 'models') throw new Error('Simulated models sync error');
      return { items: [], added: 0, updated: 0 };
    },
    backupRead: async () => ({ version: 1, snapshots: [] }),
    backupWrite: async () => ({ index: { version: 1, snapshots: [] }, dropped: [] }),
  });
  const op = syncService(manager, credentials, fakeDav);
  await op({ action: 'save', transport: 'webdav', address: 'https://dav.example/root', dir: 'dsh', username: 'u', password: 'p', retention: 5, autoApply: false });

  await assert.rejects(() => op({ action: 'sync', category: 'models' }), /Simulated models sync error/);
  const status = await op({ action: 'status' });
  assert.equal(status.overview?.lastAttempt, undefined, 'plugins overview must not record models failure');
  assert.equal(status.modules?.models?.overview?.lastAttempt?.status, 'failed');

  // Verify createScheduler.runScheduledBackup backs up all 5 modules regardless of sync direction
  const backedUp = [];
  const fakeOp = async req => {
    if (req.action === 'status') {
      return {
        transport: 'webdav', url: 'https://dav.example/root/dsh', retention: 5, direction: 'off',
        automation: { syncEnabled: false, backupEnabled: true },
        modules: { settings: { direction: 'off' }, models: { direction: 'both' }, mcp: { direction: 'off' }, skills: { direction: 'upload' } },
      };
    }
    if (req.action === 'backup_create') backedUp.push(req.category);
    return {};
  };
  const sched = createScheduler(fakeOp);
  await sched.runScheduledBackup();
  assert.deepEqual(backedUp, ['plugins', 'settings', 'models', 'mcp', 'skills']);
});

test('emptied/missing remote manifest never wipes local plugins even with autoRemove enabled, and mass-wipe is blocked', async () => {
  const {op, save, state, calls, remote} = await fixture({
    bundles: [
      {name: 'plugin-a', version: '1.0.0', spec: 'plugin-a@1.0.0', source: 'plugin-a@1.0.0', enabled: true},
      {name: 'plugin-b', version: '1.0.0', spec: 'plugin-b@1.0.0', source: 'plugin-b@1.0.0', enabled: true},
    ],
    remote: [],
  });
  await save();
  await op({action: 'automation', autoRemove: true});
  await op({action: 'sync'});
  assert.equal(remote.length, 2);

  // Case 1: Remote is wiped to an empty existing list (mass-wipe of 2+ plugins) -> autoRemove must refuse!
  remote.length = 0;
  const wiped = await op({action: 'sync'});
  assert.equal(calls.some(c => c[0] === 'removeBundle'), false, 'mass-wipe must not auto-remove all local plugins');
  assert.equal(state.bundles.length, 2);
  assert.equal(wiped.items.filter(i => i.kind === 'uninstall').length, 2);
});
