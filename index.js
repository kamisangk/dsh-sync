import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { createDav, DavError } from './lib/core.js';
import { CATEGORY, SNAPSHOT_ID, assertCategory, assertHost, collectPluginFiles, describeSnapshot, parsePluginList, restoreItems, sanitizeHost, snapshotId, snapshotName } from './lib/backup.js';
import { MODULE_CATEGORIES, applyModuleItems, collectModuleData, parseModuleSnapshotItems, reconcileModule } from './lib/modules.js';
import { createGit, GitError } from './lib/git.js';
import { planReconciliation } from './lib/reconcile.js';
import { inventory } from './lib/planner.js';

export const inject = ['pluginManager', 'credentials', 'connection', 'webServer', 'tools'];
const KEY = 'kamisangk-dsh-sync/webdav';
const DEFAULTS = {address: '', dir: '', url: '', username: '', password: '', retention: 10, autoApply: false};
const MAX_BODY = 32 * 1024;
const PLAN_TTL = 10 * 60_000;

class RequestError extends Error {}

const GIT_KEY = 'kamisangk-dsh-sync/git';
const TARGET_KEY = 'kamisangk-dsh-sync/transport';
const AUTO_KEY = 'kamisangk-dsh-sync/automation';
const GIT_DEFAULTS = {repo: '', branch: 'main', auth: 'ssh', token: '', gitUsername: 'x-access-token', authorName: 'DSH Sync', authorEmail: 'dsh-sync@localhost', retention: 10, autoApply: false};
const AUTO_DEFAULTS = {
  autoRemove: false,
  syncMode: 'off',
  syncIntervalMinutes: 0,
  syncTime: '00:00',
  backupMode: 'off',
  backupIntervalMinutes: 0,
  backupTime: '00:00',
  backupWeekday: 0,
};
const MAX_INTERVAL_MINUTES = 10080;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const SYNC_MODES = ['off', 'interval', 'daily'];
const BACKUP_MODES = ['off', 'interval', 'daily', 'weekly'];

export function nextClockDelayMs(now, timeStr = '00:00', weekday = null) {
  const [hh, mm] = (TIME_RE.test(timeStr) ? timeStr : '00:00').split(':').map(Number);
  const target = new Date(now.getTime());
  target.setHours(hh, mm, 0, 0);
  if (weekday !== null && weekday !== undefined) {
    const diff = (weekday - target.getDay() + 7) % 7;
    target.setDate(target.getDate() + diff);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 7);
  } else if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return Math.max(1_000, target.getTime() - now.getTime());
}
const DIRECTIONS = ['both', 'upload', 'download', 'off'];

/** The address and folder fields are what the user configures; the URL is their join. */
export function splitWebdavUrl(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return {address: '', dir: ''};
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:') return {address: text, dir: ''};
    let dir = parsed.pathname;
    try { dir = decodeURIComponent(dir); } catch { /* keep the encoded path */ }
    // A root path means "no folder"; every other path is kept exactly as written, slashes included.
    return {address: parsed.origin, dir: dir === '/' ? '' : dir};
  } catch {
    return {address: text, dir: ''};
  }
}

export function composeWebdavUrl(address, dir) {
  const base = typeof address === 'string' ? address.trim().replace(/\/+$/, '') : '';
  const path = typeof dir === 'string' ? dir.trim() : '';
  if (!path) return base;
  // The folder keeps the slashes the user typed: a leading slash is the separator. A folder typed
  // without one is still relative to the address, so old records keep working.
  return path.startsWith('/') ? `${base}${path}` : `${base}/${path}`;
}

function publicSettings(settings, state, host = '') {
  const {password, git: {token, autoApply: gitAutoApply, ...git}, ...rest} = settings;
  const modules = {};
  for (const cat of MODULE_CATEGORIES) {
    const mod = state.modules?.[cat] ?? {};
    modules[cat] = {direction: mod.direction ?? 'both', overview: mod.overview ?? {}};
  }
  return {...rest, git: {...git, autoApply: gitAutoApply, tokenSet: !!token}, passwordSet: !!password,
    webdavAutoApply: rest.autoApply, autoApply: rest.transport === 'git' ? gitAutoApply : rest.autoApply,
    ...(host ? {host} : {}),
    direction: state.direction ?? 'both', overview: state.overview, modules};
}

export function syncService(manager, credentials, connect = createDav, connectGit = createGit, paths = {}, hooks = {}) {
  const plans = new Map();
  let busy = false;
  const findPlanCategory = id => {
    if (!id) return undefined;
    for (const [cat, entry] of plans.entries()) {
      if (entry?.id === id) return cat;
    }
    return undefined;
  };
  // Tests hand over an isolated profile directory; the Host always leaves `paths` empty.
  const profileDir = () => paths.profileDir ?? process.env.DSH_PROFILE_DIR ?? process.env.DSH_PROFILE ?? process.cwd();
  const localHost = sanitizeHost(paths.host ?? hostname());
  const local = async () => inventory(await manager.listBundles(), await manager.listPlugins());
  const modulePaths = () => ({profileDir: profileDir(), dshHome: paths.dshHome, skillsDir: paths.skillsDir});
  const issuedIds = new Set();
  const nextSnapshotId = (avoidId = '') => {
    const base = Date.now();
    let stamp = 0;
    let id = snapshotId(new Date(base));
    while (id === avoidId || issuedIds.has(id)) {
      stamp += 1;
      id = snapshotId(new Date(base + stamp * 1_000));
    }
    issuedIds.add(id);
    if (issuedIds.size > 128) issuedIds.clear();
    return id;
  };
  const buildSnapshot = async (entries, category = CATEGORY, avoidId = '') => {
    const cat = assertCategory(category);
    const files = await collectPluginFiles(profileDir(), entries);
    const id = nextSnapshotId(avoidId);
    return {id, files, entry: describeSnapshot(id, files, new Date().toISOString(), cat)};
  };
  const buildModuleSnapshot = async (category, preCollected, avoidId = '') => {
    const cat = assertCategory(category);
    const data = preCollected ?? await collectModuleData(cat, modulePaths());
    const id = nextSnapshotId(avoidId);
    return {data, id, files: data.files, entry: describeSnapshot(id, data.files, new Date().toISOString(), cat)};
  };
  const normalizeAutomation = raw => {
    const syncIntervalMinutes = Number.isInteger(raw?.syncIntervalMinutes) && raw.syncIntervalMinutes >= 0 && raw.syncIntervalMinutes <= MAX_INTERVAL_MINUTES ? raw.syncIntervalMinutes : 0;
    const backupIntervalMinutes = Number.isInteger(raw?.backupIntervalMinutes) && raw.backupIntervalMinutes >= 0 && raw.backupIntervalMinutes <= MAX_INTERVAL_MINUTES ? raw.backupIntervalMinutes : 0;
    const syncMode = SYNC_MODES.includes(raw?.syncMode) ? raw.syncMode : (syncIntervalMinutes > 0 ? 'interval' : 'off');
    const backupMode = BACKUP_MODES.includes(raw?.backupMode) ? raw.backupMode : (backupIntervalMinutes > 0 ? 'interval' : 'off');
    return {
      autoRemove: raw?.autoRemove === true,
      syncMode,
      syncIntervalMinutes,
      syncTime: typeof raw?.syncTime === 'string' && TIME_RE.test(raw.syncTime) ? raw.syncTime : '00:00',
      backupMode,
      backupIntervalMinutes,
      backupTime: typeof raw?.backupTime === 'string' && TIME_RE.test(raw.backupTime) ? raw.backupTime : '00:00',
      backupWeekday: Number.isInteger(raw?.backupWeekday) && raw.backupWeekday >= 0 && raw.backupWeekday <= 6 ? raw.backupWeekday : 0,
    };
  };
  const readSettings = async () => {
    const [webdav, git, target, auto] = await Promise.all([KEY, GIT_KEY, TARGET_KEY, AUTO_KEY].map(key => credentials.readRecord(key)));
    const saved = webdav?.payload ?? {};
    const gitSaved = git?.payload ?? {};
    const transport = target?.payload?.transport === 'git' ? 'git' : 'webdav';
    const parts = splitWebdavUrl(saved.url);
    const address = typeof saved.address === 'string' ? saved.address : parts.address;
    const dir = typeof saved.dir === 'string' ? saved.dir : parts.dir;
    // The stored URL is what names this target's state; only records without one are recomposed.
    const url = typeof saved.url === 'string' && saved.url ? saved.url : composeWebdavUrl(address, dir);
    const webdavRetention = Number.isInteger(saved.retention) ? saved.retention : DEFAULTS.retention;
    const gitRetention = Number.isInteger(gitSaved.retention) ? gitSaved.retention : webdavRetention;
    return {
      ...DEFAULTS, ...saved, address, dir, url,
      retention: transport === 'git' ? gitRetention : webdavRetention,
      git: {...GIT_DEFAULTS, ...gitSaved, retention: gitRetention},
      automation: normalizeAutomation(auto?.payload),
      transport,
    };
  };
  const stateKeyFor = (settings, url) => 'kamisangk-dsh-sync/state-' + createHash('sha256')
    .update(JSON.stringify([process.env.DSH_PROFILE_DIR ?? process.env.DSH_PROFILE ?? '', ...(
      settings.transport === 'git' ? ['git', settings.git.repo, settings.git.branch] : [url, settings.username])])).digest('hex');
  // A folder ending in a slash names the same collection, so the key ignores trailing slashes.
  const stateKey = settings => stateKeyFor(settings, String(settings.url ?? '').replace(/\/+$/, ''));
  // Records written before that normalization were keyed on the URL's exact text, trailing slash included.
  const legacyStateKey = settings => stateKeyFor(settings, settings.url);
  const readState = async settings => {
    const keys = [stateKey(settings)];
    const legacy = legacyStateKey(settings);
    if (legacy !== keys[0]) keys.push(legacy);
    for (const key of keys) {
      const value = (await credentials.readRecord(key))?.payload;
      if (value?.version === 1) return value;
    }
    return {version: 1, baseline: [], overview: {}};
  };
  const reconcile = (here, entries, state) => {
    return planReconciliation(here, entries, state.baseline);
  };
  const snapshot = (here, there, mode, summary, previous = {}) => ({
    ...previous, ...(mode ? {mode} : {}), checkedAt: new Date().toISOString(),
    localCount: here.entries.length, remoteCount: there.entries.length,
    historyCount: there.historyCount, conflictCount: summary.items.filter(i => i.kind === 'conflict').length,
  });
  const applicationSummary = outcomes => {
    const counts = {};
    for (const {status} of outcomes) counts[status] = (counts[status] ?? 0) + 1;
    return {at: new Date().toISOString(), counts};
  };

  async function setEnabled(name, on) {
    const bundleOf = async () => (await manager.listBundles()).find(bundle => bundle.name === name);
    const before = await bundleOf();
    if (!before) throw new RequestError(`Plugin ${name} is no longer installed.`);
    const wasSelected = before.enabled === true;
    let status = {application: 'applied', changed: false};
    if (before.enabled !== on) {
      const change = await manager.setBundleEnabled(name, on);
      if (change.application === 'failed' || change.application === 'cancelled') return change;
      status = change;
    }
    if (!on) return status;
    // A row-level `disabled` override (user patch or a higher layer such as an agent preset) outranks bundle selection.
    const rows = (await bundleOf())?.rows ?? [];
    let overridden;
    const toggled = [];
    for (const row of rows) {
      if (row.entryId === undefined) continue;
      const live = (await manager.listPlugins()).find(plugin => plugin.entryId === row.entryId);
      if (!live || live.enabled) continue;
      const change = await manager.setPluginEnabled(row.entryId, true);
      if (change.application === 'failed' || change.application === 'cancelled') return change;
      toggled.push(row.entryId);
      if (change.application === 'overridden') overridden = change;
      status = change;
    }
    if (overridden && !wasSelected) {
      // Put the user's own overrides back exactly as they were, then drop the selection we added.
      for (const entryId of toggled) await manager.setPluginEnabled(entryId, false).catch(() => {});
      await manager.setBundleEnabled(name, false).catch(() => {});
    }
    return overridden ?? status;
  }

  async function applyItems(items) {
    const outcomes = [];
    for (const item of items) {
      let change;
      try {
        const entry = item.remote;
        if (item.kind === 'install') {
          change = await manager.installBundle(entry.spec, {enabled: entry.enabled, saveExact: true, expected: {name: entry.name, version: entry.version}});
        } else if (item.kind === 'upgrade') {
          const result = await manager.updateBundle(entry.name, entry.version, entry.spec.startsWith('github:') ? {spec: entry.spec} : undefined);
          change = result.result;
          if (result.restore) {
            outcomes.push({name: item.name, kind: item.kind, status: change.application, detail: `Restore: ${result.restore.application}`});
            continue;
          }
        } else if (item.kind === 'enable' || item.kind === 'disable') {
          change = await setEnabled(entry.name, item.kind === 'enable');
        } else if (item.kind === 'uninstall') {
          if (typeof manager.removeBundle !== 'function') {
            outcomes.push({name: item.name, kind: item.kind, status: 'failed', detail: 'uninstall-unsupported'});
            continue;
          }
          change = await manager.removeBundle(item.name);
        }
        outcomes.push({name: item.name, kind: item.kind, status: change?.pendingBuilds?.length ? 'approval-required' : change?.application ?? 'failed',
          ...(change?.error?.code ? {detail: change.error.code} : {})});
      } catch {
        outcomes.push({name: item.name, kind: item.kind, status: 'failed'});
      }
    }
    return outcomes;
  }

  function remember(items, extra) {
    // Detach the plan from live manager/remote objects so a later change cannot rewrite the plan it is compared against.
    const snapshot = structuredClone(items);
    const entry = {id: randomUUID(), at: Date.now(), category: CATEGORY, items: snapshot};
    plans.set(CATEGORY, entry);
    return {id: entry.id, items: structuredClone(snapshot), ...extra};
  }

  return async function operation(input) {
    if (busy) throw new RequestError('Another sync operation is running.');
    busy = true;
    let reportFailure;
    try {
      const settings = await readSettings();
      const resolveCategory = value => {
        try { return assertCategory(value ?? CATEGORY); }
        catch { throw new RequestError('Invalid backup category.'); }
      };
      const key = stateKey(settings);
      const state = await readState(settings);
      const direction = state.direction ?? 'both';
      const mayUpload = direction !== 'download';
      const mayDownload = direction !== 'upload';
      const saveState = async (baseline, overview, nextDirection = direction, nextModules = state.modules ?? {}) => {
        await credentials.modifyRecord(key, () => ({kind: 'grant', payload: {version: 1, direction: nextDirection, baseline, overview, modules: nextModules}}));
      };
      const saveModuleState = async (cat, patch) => {
        const currentModules = structuredClone(state.modules ?? {});
        const prev = currentModules[cat] ?? {direction: 'both', baseline: [], overview: {}};
        currentModules[cat] = {...prev, ...patch};
        state.modules = currentModules;
        await saveState(state.baseline, state.overview, direction, currentModules);
        return currentModules[cat];
      };
      const attempt = (outcomes, items) => ({at: new Date().toISOString(), direction,
        status: outcomes.some(item => !['applied', 'restart-required'].includes(item.status)) ? 'failed'
          : items.some(item => item.selectable || item.kind === 'conflict' || (mayUpload && ['local-only', 'local-update'].includes(item.kind))) || outcomes.some(item => item.status === 'restart-required') ? 'pending' : 'success'});
      if (input.action === 'status') return publicSettings(settings, state, localHost);
      if (input.action === 'direction') {
        if (!DIRECTIONS.includes(input.direction)) throw new RequestError('Invalid sync direction.');
        if (!(settings.transport === 'git' ? settings.git.repo : settings.url)) throw new RequestError('Save a connection first.');
        const cat = resolveCategory(input.category);
        plans.delete(cat);
        if (cat !== CATEGORY) {
          await saveModuleState(cat, {direction: input.direction});
          return publicSettings(settings, state, localHost);
        }
        await saveState(state.baseline, state.overview, input.direction);
        return publicSettings(settings, {...state, direction: input.direction}, localHost);
      }
      if (input.action === 'automation') {
        const cur = settings.automation ?? AUTO_DEFAULTS;
        const nextAuto = {...cur};
        if (input.autoRemove !== undefined) {
          if (typeof input.autoRemove !== 'boolean') throw new RequestError('Invalid autoRemove setting.');
          nextAuto.autoRemove = input.autoRemove;
        }
        if (input.syncMode !== undefined) {
          if (!SYNC_MODES.includes(input.syncMode)) throw new RequestError('Invalid syncMode setting.');
          nextAuto.syncMode = input.syncMode;
        }
        if (input.syncIntervalMinutes !== undefined) {
          if (!Number.isInteger(input.syncIntervalMinutes) || input.syncIntervalMinutes < 0 || input.syncIntervalMinutes > MAX_INTERVAL_MINUTES) {
            throw new RequestError('Invalid sync interval.');
          }
          nextAuto.syncIntervalMinutes = input.syncIntervalMinutes;
          if (input.syncMode === undefined) nextAuto.syncMode = input.syncIntervalMinutes > 0 ? 'interval' : 'off';
        }
        if (input.syncTime !== undefined) {
          if (typeof input.syncTime !== 'string' || !TIME_RE.test(input.syncTime)) throw new RequestError('Invalid syncTime setting.');
          nextAuto.syncTime = input.syncTime;
        }
        if (input.backupMode !== undefined) {
          if (!BACKUP_MODES.includes(input.backupMode)) throw new RequestError('Invalid backupMode setting.');
          nextAuto.backupMode = input.backupMode;
        }
        if (input.backupIntervalMinutes !== undefined) {
          if (!Number.isInteger(input.backupIntervalMinutes) || input.backupIntervalMinutes < 0 || input.backupIntervalMinutes > MAX_INTERVAL_MINUTES) {
            throw new RequestError('Invalid backup interval.');
          }
          nextAuto.backupIntervalMinutes = input.backupIntervalMinutes;
          if (input.backupMode === undefined) nextAuto.backupMode = input.backupIntervalMinutes > 0 ? 'interval' : 'off';
        }
        if (input.backupTime !== undefined) {
          if (typeof input.backupTime !== 'string' || !TIME_RE.test(input.backupTime)) throw new RequestError('Invalid backupTime setting.');
          nextAuto.backupTime = input.backupTime;
        }
        if (input.backupWeekday !== undefined) {
          if (!Number.isInteger(input.backupWeekday) || input.backupWeekday < 0 || input.backupWeekday > 6) throw new RequestError('Invalid backupWeekday setting.');
          nextAuto.backupWeekday = input.backupWeekday;
        }
        let nextRetention = settings.retention;
        let nextAutoApply = settings.autoApply;
        let nextGit = settings.git;
        if (input.retention !== undefined) {
          if (!Number.isInteger(input.retention) || input.retention < 0 || input.retention > 50) throw new RequestError('Invalid retention setting.');
          nextRetention = input.retention;
        }
        if (input.autoApply !== undefined) {
          if (typeof input.autoApply !== 'boolean') throw new RequestError('Invalid autoApply setting.');
          nextAutoApply = input.autoApply;
        }
        if (input.retention !== undefined || input.autoApply !== undefined) {
          if (settings.transport === 'git') {
            nextGit = {
              ...settings.git,
              ...(input.retention !== undefined ? {retention: nextRetention} : {}),
              ...(input.autoApply !== undefined ? {autoApply: nextAutoApply} : {}),
            };
            await credentials.modifyRecord(GIT_KEY, () => ({kind: 'grant', payload: nextGit}));
          } else {
            const updatedDav = {
              url: settings.url, address: settings.address, dir: settings.dir,
              username: settings.username, password: settings.password,
              retention: nextRetention, autoApply: nextAutoApply,
            };
            await credentials.modifyRecord(KEY, () => ({kind: 'grant', payload: updatedDav}));
          }
        }
        await credentials.modifyRecord(AUTO_KEY, () => ({kind: 'grant', payload: nextAuto}));
        const next = {...settings, retention: nextRetention, autoApply: settings.transport === 'webdav' ? nextAutoApply : settings.autoApply, git: nextGit, automation: nextAuto};
        hooks.onSettingsChange?.();
        return publicSettings(next, state, localHost);
      }
      if (input.action === 'save') {
        if (input.transport !== undefined && !['webdav', 'git'].includes(input.transport)) throw new RequestError('Invalid transport.');
        if (input.transport === 'git') {
          if (!input.git || typeof input.git !== 'object' || (input.autoApply !== undefined && typeof input.autoApply !== 'boolean')) throw new RequestError('Invalid Git settings.');
          const updated = {...GIT_DEFAULTS};
          for (const field of ['repo', 'branch', 'auth', 'gitUsername', 'authorName', 'authorEmail']) {
            const value = input.git[field] ?? GIT_DEFAULTS[field];
            if (typeof value !== 'string' || value.length > 2048) throw new RequestError('Invalid Git settings.');
            updated[field] = value.trim();
          }
          const same = ['repo', 'branch', 'auth', 'gitUsername'].every(field => updated[field] === settings.git[field]);
          if (input.git.token !== undefined && (typeof input.git.token !== 'string' || input.git.token.length > 2048 || /[\u0000\r\n]/.test(input.git.token))) throw new RequestError('Invalid Git token.');
          updated.token = updated.auth === 'https' ? input.git.token || (same ? settings.git.token : '') : '';
          if (input.retention !== undefined && (!Number.isInteger(input.retention) || input.retention < 0 || input.retention > 50)) {
            throw new RequestError('Invalid Git settings.');
          }
          updated.retention = input.retention !== undefined ? input.retention : settings.git.retention;
          const nextGitAutoApply = input.autoApply !== undefined ? input.autoApply : settings.git.autoApply;
          updated.autoApply = nextGitAutoApply && same && settings.transport === 'git';
          try { connectGit(updated); } catch (error) { throw new RequestError(error.message); }
          await credentials.modifyRecord(GIT_KEY, () => ({kind: 'grant', payload: updated}));
          await credentials.modifyRecord(TARGET_KEY, () => ({kind: 'grant', payload: {transport: 'git'}}));
          plans.clear();
          const next = {...settings, retention: updated.retention, git: updated, transport: 'git'};
          hooks.onSettingsChange?.();
          return publicSettings(next, await readState(next), localHost);
        }
        const {url, address, dir, username, password, retention, autoApply} = input;
        const suppliedUrl = typeof url === 'string' ? url.trim() : '';
        const fromParts = typeof address === 'string' || typeof dir === 'string';
        if (!fromParts && typeof url !== 'string') throw new RequestError('Invalid WebDAV settings.');
        const parts = fromParts
          ? {address: typeof address === 'string' ? address : '', dir: typeof dir === 'string' ? dir : ''}
          : splitWebdavUrl(suppliedUrl);
        const resolvedRetention = retention !== undefined ? retention : settings.retention;
        const resolvedAutoApply = autoApply !== undefined ? autoApply : settings.autoApply;
        if (parts.address.length > 2048 || parts.dir.length > 2048 ||
            typeof username !== 'string' || username.length > 256 ||
            (password !== undefined && (typeof password !== 'string' || password.length > 2048)) ||
            !Number.isInteger(resolvedRetention) || resolvedRetention < 0 || resolvedRetention > 50 || typeof resolvedAutoApply !== 'boolean') {
          throw new RequestError('Invalid WebDAV settings.');
        }
        const cleanAddress = parts.address.trim().replace(/\/+$/, '');
        const cleanDir = parts.dir.trim();
        // A dot segment would silently resolve somewhere else once the URL is parsed.
        if (cleanDir.split('/').some(segment => segment === '.' || segment === '..')) throw new RequestError('Invalid WebDAV folder path.');
        const cleanUrl = composeWebdavUrl(cleanAddress, cleanDir);
        if (!cleanUrl) throw new RequestError('Save a server address first.');
        const cleanUsername = username.trim();
        // A record written before the split keeps its exact URL, so re-saving the same address and
        // folder under a new password does not move the state key (direction, baseline, overview).
        const sameAddress = cleanUrl === composeWebdavUrl(settings.address, settings.dir);
        const sameConnection = sameAddress && cleanUsername === settings.username;
        const suppliedParts = suppliedUrl ? splitWebdavUrl(suppliedUrl) : {address: '', dir: ''};
        const nextUrl = sameAddress ? settings.url
          : suppliedUrl && composeWebdavUrl(suppliedParts.address, suppliedParts.dir) === cleanUrl ? suppliedUrl : cleanUrl;
        const updated = {url: nextUrl, address: cleanAddress, dir: cleanDir, username: cleanUsername,
          password: password || (sameConnection ? settings.password : ''), retention: resolvedRetention,
          autoApply: resolvedAutoApply && sameConnection && settings.transport === 'webdav'};
        try { connect(updated) } catch (error) { throw new RequestError(error instanceof Error ? error.message : 'Invalid WebDAV settings.') }
        await credentials.modifyRecord(KEY, () => ({kind: 'grant', payload: updated}));
        await credentials.modifyRecord(TARGET_KEY, () => ({kind: 'grant', payload: {transport: 'webdav'}}));
        plans.clear();
        const next = {...settings, ...updated, transport: 'webdav'};
        hooks.onSettingsChange?.();
        return publicSettings(next, await readState(next), localHost);
      }
      const isGit = settings.transport === 'git';
      const autoApply = isGit ? settings.git.autoApply : settings.autoApply;
      const autoCfg = settings.automation ?? AUTO_DEFAULTS;
      if (input.action === 'sync' || input.action === 'apply' || input.action === 'resolve') {
        const failCategory = resolveCategory(input.category ?? (['apply', 'resolve'].includes(input.action) ? findPlanCategory(input.id) : undefined));
        reportFailure = error => {
          const message = error instanceof RequestError || error instanceof DavError || error instanceof GitError ? error.message : 'Plugin sync failed.';
          if (failCategory !== CATEGORY) {
            const modPrev = state.modules?.[failCategory] ?? {direction: 'both', baseline: [], overview: {}};
            return saveModuleState(failCategory, {
              overview: {
                ...(modPrev.overview ?? {}),
                lastAttempt: {at: new Date().toISOString(), direction: modPrev.direction ?? 'both', status: 'failed', error: message},
              },
            });
          }
          return saveState(state.baseline, {...state.overview, lastAttempt: {
            at: new Date().toISOString(), direction, status: 'failed', error: message,
          }});
        };
      }
      if (!(isGit ? settings.git.repo : settings.url)) throw new RequestError('Save a connection first.');
      let dav;
      try { dav = isGit ? connectGit(settings.git) : connect(settings); }
      catch (error) { throw new RequestError(error.message); }
      const resolveHost = value => {
        if (value === undefined || value === null) return localHost;
        if (value === '') return '';
        try { return assertHost(value); }
        catch { throw new RequestError('Invalid backup host.'); }
      };
      const buildBackupListing = async (category, requestedHost) => {
        const host = resolveHost(requestedHost);
        const snapshots = [];
        let problem;
        try { snapshots.push(...(await dav.backupRead(category, host)).snapshots); } catch (error) {
          if (!(error instanceof DavError || error instanceof GitError)) throw error;
          problem = error.message;
        }
        let remoteHosts = [];
        if (typeof dav.backupHosts === 'function') {
          try { remoteHosts = await dav.backupHosts(); } catch { remoteHosts = []; }
        }
        const hosts = [localHost, ...remoteHosts.filter(h => h && h !== localHost).sort()];
        let hasLegacy = host === '' ? snapshots.length > 0 : false;
        if (!hasLegacy && host !== '' && typeof dav.backupHosts === 'function') {
          try { hasLegacy = (await dav.backupRead(category, '')).snapshots.length > 0; } catch { hasLegacy = false; }
        }
        const items = snapshots.map(remoteItem => ({
          id: remoteItem.id,
          name: remoteItem.name ?? snapshotName(category, remoteItem.id),
          createdAt: remoteItem.createdAt,
          totalBytes: Number.isSafeInteger(remoteItem.totalBytes)
            ? remoteItem.totalBytes
            : remoteItem.files.reduce((sum, f) => sum + f.bytes, 0),
          fileCount: remoteItem.files.length,
          location: 'remote',
          files: remoteItem.files,
        }));
        return {category, host, localHost, hosts, hasLegacy, items, snapshots, retention: settings.retention, ...(problem ? {error: problem} : {})};
      };
      if (input.action === 'backups') {
        const category = resolveCategory(input.category);
        return await buildBackupListing(category, input.host);
      }
      if (input.action === 'backup_create') {
        const category = resolveCategory(input.category);
        if (settings.retention <= 0) {
          throw new RequestError('Remote backup retention is 0. Increase retention in Connection settings first.');
        }
        let backup;
        try {
          if (category === CATEGORY) {
            const here = await local();
            backup = await buildSnapshot(here.entries, category);
          } else {
            backup = await buildModuleSnapshot(category);
          }
        } catch (error) {
          throw new RequestError(error instanceof Error ? error.message : 'Could not collect configuration for backup.');
        }
        try {
          await dav.backupWrite(backup.entry, backup.files, settings.retention, category, localHost);
        } catch (error) {
          throw new RequestError(error instanceof Error ? error.message : 'Could not upload the remote backup.');
        }
        return {
          category, host: localHost, id: backup.id, name: backup.entry.name,
          totalBytes: backup.entry.totalBytes, uploaded: true,
          listing: await buildBackupListing(category, localHost),
        };
      }
      if (input.action === 'backup_delete') {
        const category = resolveCategory(input.category);
        const host = resolveHost(input.host);
        if (!Array.isArray(input.ids) || input.ids.length === 0 || input.ids.some(id => typeof id !== 'string' || !SNAPSHOT_ID.test(id))) {
          throw new RequestError('Select at least one valid backup id to delete.');
        }
        const ids = [...new Set(input.ids)];
        let removed = [];
        if (typeof dav.backupDelete === 'function') {
          try {
            const outcome = await dav.backupDelete(ids, category, host);
            removed = outcome.removed ?? [];
          } catch (error) {
            if (!(error instanceof DavError || error instanceof GitError)) throw error;
            throw new RequestError(error.message);
          }
        }
        const listing = await buildBackupListing(category, host);
        return {category, host, removed, ...listing};
      }
      if (input.action === 'restore') {
        const category = resolveCategory(input.category);
        const host = resolveHost(input.host);
        const id = typeof input.id === 'string' ? input.id : '';
        if (!SNAPSHOT_ID.test(id)) throw new RequestError('Invalid backup id.');
        let files;
        try { files = await dav.backupFetch(id, category, host); } catch (error) {
          if (!(error instanceof DavError || error instanceof GitError)) throw error;
          throw new RequestError(error.message);
        }
        if (category !== CATEGORY) {
          let desired;
          try { desired = parseModuleSnapshotItems(category, files); }
          catch { throw new RequestError(`This backup has no usable ${category} data.`); }
          let safetyId = null;
          if (settings.retention > 0) {
            try {
              const safety = await buildModuleSnapshot(category, undefined, id);
              await dav.backupWrite(safety.entry, safety.files, settings.retention, category, localHost);
              safetyId = safety.id;
            } catch (error) {
              throw new RequestError(error instanceof Error ? error.message : 'Could not upload pre-restore backup.');
            }
          }
          const outcomes = await applyModuleItems(category, desired.map(remoteItem => ({kind: 'install', remote: remoteItem})), modulePaths());
          const afterLocal = await collectModuleData(category, modulePaths());
          const there = await dav.readModule(category);
          const modPrev = state.modules?.[category] ?? {direction: 'both', baseline: [], overview: {}};
          const summary = reconcileModule(afterLocal.items, there.items, modPrev.baseline ?? []);
          const nextOverview = {
            ...(modPrev.overview ?? {}),
            checkedAt: new Date().toISOString(),
            localCount: afterLocal.items.length,
            remoteCount: there.items.length,
            conflictCount: summary.items.filter(i => i.kind === 'conflict').length,
            lastApply: applicationSummary(outcomes),
            lastRestore: {at: new Date().toISOString(), id, ...(host !== localHost ? {host} : {})},
          };
          await saveModuleState(category, {baseline: summary.baseline, overview: nextOverview});
          return {id, category, host, outcomes, extra: [], overview: nextOverview, ...(safetyId ? {safety: safetyId} : {})};
        }
        let desired;
        try { desired = parsePluginList(files['plugins.json'] ?? Buffer.alloc(0)); } catch {
          throw new RequestError('This backup has no usable plugin list.');
        }
        const here = await local();
        let safetyId = null;
        if (settings.retention > 0) {
          try {
            const safety = await buildSnapshot(here.entries, category, id);
            await dav.backupWrite(safety.entry, safety.files, settings.retention, category, localHost);
            safetyId = safety.id;
          } catch (error) {
            throw new RequestError(error instanceof Error ? error.message : 'Could not upload pre-restore backup.');
          }
        }
        const {items, extra} = restoreItems(here.entries, desired);
        const outcomes = await applyItems(items);
        const there = await dav.read();
        const {overview} = await record(await local(), there, {
          ...state.overview, outcomes, lastApply: applicationSummary(outcomes),
          lastRestore: {at: new Date().toISOString(), id, ...(host !== localHost ? {host} : {})},
        });
        return {id, category, host, outcomes, extra, overview, ...(safetyId ? {safety: safetyId} : {})};
      }
      function directional(items) {
        return items.filter(item => item.kind === 'conflict' || item.kind === 'manual' ||
          (['local-only', 'local-update', 'local-remove'].includes(item.kind) ? mayUpload : mayDownload)).map(item => item.kind === 'conflict'
          ? {...item, canPublishLocal: mayUpload && item.canPublishLocal, canApplyRemote: mayDownload && item.canApplyRemote}
          : item);
      }
      const isMassWipe = (localCount, remoteCount, pendingItems) =>
        remoteCount === 0 && localCount >= 2 && pendingItems.filter(i => i.kind === 'uninstall').length >= localCount;
      async function record(here, there, previous = state.overview, mode, effectiveState = state) {
        const effState = there.exists === false ? {...effectiveState, baseline: {}} : effectiveState;
        const summary = reconcile(here, there.entries, effState);
        const overview = snapshot(here, there, mode, summary, previous);
        if (previous.outcomes) {
          overview.lastAttempt = attempt(previous.outcomes, directional(summary.items));
          if (overview.lastAttempt.status === 'failed') overview.lastAttempt.error = 'One or more plugin changes failed. Review the operation results.';
          delete overview.outcomes;
        }
        await saveState(summary.baseline, overview);
        return {items: directional(summary.items), overview, historyCount: there.historyCount};
      }
      const freshAgainst = (item, here, entries) => {
        const fresh = directional(reconcile(here, entries, state).items).find(candidate => candidate.id === item.id);
        if (JSON.stringify(fresh) !== JSON.stringify(item)) throw new RequestError('The plugin inventory changed. Preview again.');
        return fresh;
      };
      if (input.action === 'test') {
        const mode = await dav.mode();
        const overview = {...state.overview, mode};
        await saveState(state.baseline, overview);
        return {mode, overview};
      }
      const activeCategory = resolveCategory(input.category ?? (['apply', 'resolve'].includes(input.action) ? findPlanCategory(input.id) : undefined));
      if (activeCategory !== CATEGORY && ['preview', 'sync', 'apply', 'resolve'].includes(input.action)) {
        const modState = state.modules?.[activeCategory] ?? {direction: 'both', baseline: [], overview: {}};
        const modDir = modState.direction ?? 'both';
        const modMayUpload = modDir !== 'download';
        const modMayDownload = modDir !== 'upload';
        const modDirectional = items => items.filter(item => item.kind === 'conflict' ||
          (['local-only', 'local-update', 'local-remove'].includes(item.kind) ? modMayUpload : modMayDownload)).map(item => item.kind === 'conflict'
          ? {...item, canPublishLocal: modMayUpload && item.canPublishLocal !== false, canApplyRemote: modMayDownload && item.canApplyRemote !== false}
          : item);
        const modRecord = async (hereItems, thereItems, extraOverview = {}, effectiveBaseline = modState.baseline ?? []) => {
          const summary = reconcileModule(hereItems, thereItems, effectiveBaseline);
          const visible = modDirectional(summary.items);
          const nextOverview = {
            ...(modState.overview ?? {}),
            ...extraOverview,
            checkedAt: new Date().toISOString(),
            localCount: hereItems.length,
            remoteCount: thereItems.length,
            conflictCount: visible.filter(i => i.kind === 'conflict').length,
          };
          if (extraOverview.outcomes) {
            nextOverview.lastAttempt = {
              at: new Date().toISOString(),
              direction: modDir,
              status: extraOverview.outcomes.some(o => o.status !== 'applied') ? 'failed'
                : visible.some(i => i.selectable || i.kind === 'conflict' || (modMayUpload && ['local-only', 'local-update', 'local-remove'].includes(i.kind))) ? 'pending' : 'success',
            };
            delete nextOverview.outcomes;
          }
          await saveModuleState(activeCategory, {baseline: summary.baseline, overview: nextOverview});
          return {items: visible, overview: nextOverview};
        };
        const modRemember = (items, extra) => {
          const snap = structuredClone(items);
          const entry = {id: randomUUID(), at: Date.now(), category: activeCategory, items: snap};
          plans.set(activeCategory, entry);
          return {id: entry.id, category: activeCategory, items: structuredClone(snap), ...extra};
        };
        const modFreshAgainst = (item, hereItems, thereItems) => {
          const fresh = modDirectional(reconcileModule(hereItems, thereItems, modState.baseline ?? []).items).find(c => c.id === item.id);
          if (JSON.stringify(fresh) !== JSON.stringify(item)) throw new RequestError('The configuration changed. Preview again.');
          return fresh;
        };

        if (input.action === 'preview') {
          const [here, there] = await Promise.all([collectModuleData(activeCategory, modulePaths()), dav.readModule(activeCategory)]);
          const effBase = there.exists === false ? [] : (modState.baseline ?? []);
          const {items, overview} = await modRecord(here.items, there.items, {}, effBase);
          return modRemember(items, {overview});
        }
        if (input.action === 'sync') {
          if (modDir === 'off') throw new RequestError('This module is disabled. Choose a sync direction first.');
          plans.delete(activeCategory);
          const here = await collectModuleData(activeCategory, modulePaths());
          const modAutoRemove = autoCfg.autoRemove === true;
          let remoteExisted = true;
          let published;
          if (modMayUpload) {
            published = await dav.updateModule(activeCategory, (remoteItems, meta) => {
              remoteExisted = meta?.exists !== false;
              const effBase = remoteExisted ? (modState.baseline ?? []) : [];
              return reconcileModule(here.items, remoteItems, effBase).nextItems;
            });
          } else {
            const there = await dav.readModule(activeCategory);
            remoteExisted = there.exists !== false;
            published = {items: there.items, added: 0, updated: 0, removed: 0, exists: there.exists};
          }
          const effBase = remoteExisted ? (modState.baseline ?? []) : [];
          const pending = modDirectional(reconcileModule(here.items, published.items, effBase).items);
          const allowAutoRemove = modAutoRemove && remoteExisted && !isMassWipe(here.items.length, published.items.length, pending);
          const shouldAutoApplyMod = item => item.kind === 'install' || item.kind === 'upgrade' || (allowAutoRemove && item.kind === 'uninstall');
          const toAutoApply = modMayDownload ? pending.filter(shouldAutoApplyMod) : [];
          const outcomes = toAutoApply.length ? await applyModuleItems(activeCategory, toAutoApply, modulePaths()) : [];
          const afterLocal = outcomes.length ? await collectModuleData(activeCategory, modulePaths()) : here;
          const {items, overview} = await modRecord(afterLocal.items, published.items, {
            outcomes,
            lastSync: {at: new Date().toISOString(), added: published.added ?? 0, updated: published.updated ?? 0, ...(published.removed ? {removed: published.removed} : {})},
            ...(outcomes.length ? {lastApply: applicationSummary(outcomes)} : {}),
          }, effBase);
          return modRemember(items, {overview, added: published.added ?? 0, updated: published.updated ?? 0, ...(published.removed ? {removed: published.removed} : {}), outcomes});
        }
        if (input.action === 'apply' || input.action === 'resolve') {
          const activePlan = plans.get(activeCategory);
          if (!activePlan || activePlan.id !== input.id || Date.now() - activePlan.at > PLAN_TTL) {
            throw new RequestError('This plan expired. Preview again.');
          }
          if (input.action === 'resolve') {
            const item = activePlan.items.find(c => (c.id === input.name || c.name === input.name) && c.kind === 'conflict');
            if (!item || !((input.choice === 'local' && item.canPublishLocal) || (input.choice === 'remote' && item.canApplyRemote))) {
              throw new RequestError('This conflict choice is not available.');
            }
            plans.delete(activeCategory);
            const hereNow = await collectModuleData(activeCategory, modulePaths());
            if (input.choice === 'local') {
              const there = await dav.updateModule(activeCategory, remoteItems => {
                modFreshAgainst(item, hereNow.items, remoteItems);
                if (item.local === null) return remoteItems.filter(r => r.id !== item.id);
                const exists = remoteItems.some(r => r.id === item.id);
                return exists ? remoteItems.map(r => r.id === item.id ? item.local : r) : [...remoteItems, item.local];
              });
              const afterLocal = await collectModuleData(activeCategory, modulePaths());
              const {items, overview} = await modRecord(afterLocal.items, there.items, {
                outcomes: [],
                lastSync: {at: new Date().toISOString(), added: there.added ?? 0, updated: there.updated ?? 0, ...(there.removed ? {removed: there.removed} : {})},
              });
              return modRemember(items, {overview, added: there.added ?? 0, updated: there.updated ?? 0, ...(there.removed ? {removed: there.removed} : {}), outcomes: []});
            }
            const currentRemote = await dav.readModule(activeCategory);
            modFreshAgainst(item, hereNow.items, currentRemote.items);
            const outcomes = await applyModuleItems(activeCategory, [{...item, kind: item.remoteKind ?? 'upgrade'}], modulePaths());
            const afterLocal = await collectModuleData(activeCategory, modulePaths());
            const {items, overview} = await modRecord(afterLocal.items, currentRemote.items, {outcomes, lastApply: applicationSummary(outcomes)});
            return modRemember(items, {overview, outcomes});
          }
          if (!Array.isArray(input.selected) || !input.selected.length || input.selected.some(id => typeof id !== 'string')) {
            throw new RequestError('Select at least one change.');
          }
          const sel = new Set(input.selected);
          const chosen = activePlan.items.filter(item => sel.has(item.id) && item.selectable);
          if (chosen.length !== sel.size) throw new RequestError('This plan does not contain all the selected changes.');
          plans.delete(activeCategory);
          const [hereNow, currentRemote] = await Promise.all([collectModuleData(activeCategory, modulePaths()), dav.readModule(activeCategory)]);
          for (const item of chosen) modFreshAgainst(item, hereNow.items, currentRemote.items);
          const outcomes = await applyModuleItems(activeCategory, chosen, modulePaths());
          const afterLocal = await collectModuleData(activeCategory, modulePaths());
          const {overview} = await modRecord(afterLocal.items, currentRemote.items, {outcomes, lastApply: applicationSummary(outcomes)});
          return {category: activeCategory, outcomes, overview};
        }
      }

      if (input.action === 'preview') {
        const [here, there] = await Promise.all([local(), dav.read()]);
        const {items, ...extra} = await record(here, there);
        return remember(items, extra);
      }
      if (input.action === 'sync') {
        if (direction === 'off') throw new RequestError('This module is disabled. Choose a sync direction first.');
        const target = isGit ? `${settings.git.repo} @ ${settings.git.branch}` : settings.url;
        if ((input.expectedDirection !== undefined && input.expectedDirection !== direction) ||
            (input.expectedTarget !== undefined && input.expectedTarget !== target)) {
          reportFailure = undefined;
          throw new RequestError('The sync target or direction changed. Reload settings and try again.');
        }
        plans.delete(CATEGORY);
        const here = await local();
        const mode = mayUpload ? await dav.mode() : undefined;
        let remoteExisted = true;
        const published = mayUpload
          ? await dav.update((entries, meta) => {
              remoteExisted = meta?.exists !== false;
              const effState = remoteExisted ? state : {...state, baseline: {}};
              return reconcile(here, entries, effState).nextEntries;
            }, settings.retention, {allowRemovals: true})
          : await dav.read();
        if (!mayUpload) remoteExisted = published.exists !== false;
        const effState = remoteExisted ? state : {...state, baseline: {}};
        const pending = directional(reconcile(here, published.entries, effState).items);
        const autoRemove = autoCfg.autoRemove === true;
        const allowAutoRemove = autoRemove && remoteExisted && !isMassWipe(here.entries.length, published.entries.length, pending);
        const toAutoApply = mayDownload ? pending.filter(item =>
          (autoApply && item.kind === 'install') || (allowAutoRemove && item.kind === 'uninstall')) : [];
        const outcomes = toAutoApply.length ? await applyItems(toAutoApply) : [];
        const {added = 0, updated = 0} = published;
        const {items, ...extra} = await record(await local(), published, {
          ...state.overview, outcomes, lastSync: {at: new Date().toISOString(), added, updated},
          ...(outcomes.length ? {lastApply: applicationSummary(outcomes)} : {}),
        }, mode, effState);
        return remember(items, {...extra, added, updated, outcomes});
      }
      if (input.action === 'apply' || input.action === 'resolve') {
        const activePlan = plans.get(CATEGORY);
        if (!activePlan || activePlan.id !== input.id || Date.now() - activePlan.at > PLAN_TTL) throw new RequestError('This plan expired. Preview again.');
        if (input.action === 'resolve') {
          const item = activePlan.items.find(candidate => candidate.name === input.name && candidate.kind === 'conflict');
          if (!item || !((input.choice === 'local' && item.canPublishLocal) || (input.choice === 'remote' && item.canApplyRemote))) throw new RequestError('This conflict choice is not available.');
          plans.delete(CATEGORY);
          const here = await local();
          if (input.choice === 'local') {
            const mode = await dav.mode();
            const there = await dav.update(entries => {
              freshAgainst(item, here, entries);
              if (item.local === null) return entries.filter(entry => entry.name !== item.name);
              const exists = entries.some(entry => entry.name === item.name);
              return exists ? entries.map(entry => entry.name === item.name ? item.local : entry) : [...entries, item.local];
            }, settings.retention, {allowRemovals: item.local === null});
            const {items, ...extra} = await record(await local(), there, {
              ...state.overview, outcomes: [], lastSync: {at: new Date().toISOString(), added: there.added, updated: there.updated},
            }, mode);
            return remember(items, {...extra, added: there.added, updated: there.updated, outcomes: []});
          }
          const there = await dav.read();
          freshAgainst(item, here, there.entries);
          const outcomes = await applyItems([{...item, kind: item.remoteKind}]);
          const {items, ...extra} = await record(await local(), there, {
            ...state.overview, outcomes, lastApply: applicationSummary(outcomes),
          });
          return remember(items, {...extra, outcomes});
        }
        if (!Array.isArray(input.selected) || !input.selected.length || input.selected.some(id => typeof id !== 'string')) throw new RequestError('Select at least one change.');
        const selected = new Set(input.selected);
        const chosen = activePlan.items.filter(item => selected.has(item.id) && item.selectable);
        if (chosen.length !== selected.size) throw new RequestError('This plan does not contain all the selected changes.');
        plans.delete(CATEGORY);
        const [here, there] = await Promise.all([local(), dav.read()]);
        for (const item of chosen) freshAgainst(item, here, there.entries);
        const outcomes = await applyItems(chosen);
        const {overview} = await record(await local(), there, {...state.overview, outcomes, lastApply: applicationSummary(outcomes)});
        return {outcomes, overview};
      }
      throw new RequestError('Unknown sync action.');
    } catch (error) {
      if (reportFailure) await reportFailure(error).catch(() => {});
      throw error;
    } finally { busy = false; }
  };
}

async function readInput(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({destroyOnReturn: false})) {
    size += chunk.length;
    if (size > MAX_BODY) { req.resume(); throw new RequestError('Request too large.'); }
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new RequestError('Invalid JSON request.'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new RequestError('Invalid sync request.');
  return parsed;
}

export function createScheduler(operation, {unitMs = 60_000, now = () => new Date(), onError} = {}) {
  let syncTimer = null;
  let syncIsTimeout = false;
  let backupTimer = null;
  let backupIsTimeout = false;
  let stopped = false;
  let runningSync = false;
  let runningBackup = false;

  const clear = () => {
    if (syncTimer) { (syncIsTimeout ? clearTimeout : clearInterval)(syncTimer); syncTimer = null; syncIsTimeout = false; }
    if (backupTimer) { (backupIsTimeout ? clearTimeout : clearInterval)(backupTimer); backupTimer = null; backupIsTimeout = false; }
  };

  const runScheduledSync = async () => {
    if (stopped || runningSync) return;
    runningSync = true;
    try {
      const current = await operation({action: 'status'});
      const configured = current.transport === 'git' ? !!current.git?.repo : !!current.url;
      if (!configured) return;
      for (const cat of [CATEGORY, ...MODULE_CATEGORIES]) {
        if (stopped) break;
        const catDir = cat === CATEGORY ? current.direction : current.modules?.[cat]?.direction;
        if (catDir === 'off') continue;
        try { await operation(cat === CATEGORY ? {action: 'sync'} : {action: 'sync', category: cat}); }
        catch (err) { onError?.('sync', cat, err); }
      }
    } catch (err) {
      onError?.('sync', 'status', err);
    } finally {
      runningSync = false;
    }
  };

  const runScheduledBackup = async () => {
    if (stopped || runningBackup) return;
    runningBackup = true;
    try {
      const current = await operation({action: 'status'});
      const configured = current.transport === 'git' ? !!current.git?.repo : !!current.url;
      if (!configured || current.retention <= 0) return;
      for (const cat of [CATEGORY, ...MODULE_CATEGORIES]) {
        if (stopped) break;
        try { await operation({action: 'backup_create', category: cat}); }
        catch (err) { onError?.('backup', cat, err); }
      }
    } catch (err) {
      onError?.('backup', 'status', err);
    } finally {
      runningBackup = false;
    }
  };

  const refresh = async () => {
    if (stopped) return;
    clear();
    let current;
    try { current = await operation({action: 'status'}); } catch { return; }
    if (stopped || !current) return;
    const configured = current.transport === 'git' ? !!current.git?.repo : !!current.url;
    if (!configured) return;
    const auto = current.automation ?? AUTO_DEFAULTS;
    const armClockSync = () => {
      if (stopped) return;
      const delay = nextClockDelayMs(now(), auto.syncTime, null);
      syncIsTimeout = true;
      syncTimer = setTimeout(() => {
        void runScheduledSync().finally(() => { if (!stopped) armClockSync(); });
      }, delay);
      syncTimer.unref?.();
    };
    const armClockBackup = () => {
      if (stopped) return;
      const weekday = auto.backupMode === 'weekly' ? auto.backupWeekday : null;
      const delay = nextClockDelayMs(now(), auto.backupTime, weekday);
      backupIsTimeout = true;
      backupTimer = setTimeout(() => {
        void runScheduledBackup().finally(() => { if (!stopped) armClockBackup(); });
      }, delay);
      backupTimer.unref?.();
    };
    const syncMode = auto.syncMode ?? (auto.syncIntervalMinutes > 0 ? 'interval' : 'off');
    const backupMode = auto.backupMode ?? (auto.backupIntervalMinutes > 0 ? 'interval' : 'off');
    if (syncMode === 'interval' && auto.syncIntervalMinutes > 0) {
      syncIsTimeout = false;
      syncTimer = setInterval(() => { void runScheduledSync(); }, auto.syncIntervalMinutes * unitMs);
      syncTimer.unref?.();
    } else if (syncMode === 'daily') {
      armClockSync();
    }
    if (current.retention > 0) {
      if (backupMode === 'interval' && auto.backupIntervalMinutes > 0) {
        backupIsTimeout = false;
        backupTimer = setInterval(() => { void runScheduledBackup(); }, auto.backupIntervalMinutes * unitMs);
        backupTimer.unref?.();
      } else if (backupMode === 'daily' || backupMode === 'weekly') {
        armClockBackup();
      }
    }
  };

  const stop = () => {
    stopped = true;
    clear();
  };

  return {refresh, stop, runScheduledSync, runScheduledBackup};
}

export function apply(ctx) {
  const profile = ctx.get?.('profileContext') ?? ctx.profileContext;
  const paths = profile ? {profileDir: profile.dir, dshHome: profile.home} : {};
  let scheduler;
  const operation = syncService(ctx.pluginManager, ctx.credentials, createDav, createGit, paths, {
    onSettingsChange: () => { void scheduler?.refresh(); },
  });
  scheduler = createScheduler(operation);
  ctx.effect(() => {
    void scheduler.refresh();
    return () => scheduler.stop();
  });
  ctx.effect(() => ctx.tools.register({
    name: 'dsh_plugin_sync',
    description: 'Synchronize and back up this machine\'s DeepSeek Harness plugins, settings, models, MCP servers, and skills over WebDAV or Git. ' +
      'Actions: status, configure, automation, direction, test, preview, sync, apply, resolve, backups, backup_create, backup_delete, restore. ' +
      'Sync and remote backups are independent: backup_create creates per-host snapshots under backup/<host>/<category>/. ' +
      'sync respects each module\'s saved direction; local removals are only applied on sync when autoRemove is enabled. ' +
      'apply uses selected plan items. resolve uses the side the user explicitly chose for a named conflict.',
    parameters: {
      type: 'object',
      properties: {
        action: {type: 'string', enum: ['status', 'configure', 'automation', 'direction', 'test', 'preview', 'sync', 'apply', 'resolve', 'backups', 'backup_create', 'backup_delete', 'restore'], description: 'Operation to run.'},
        autoRemove: {type: 'boolean', description: 'automation: remove local items deleted on remote during sync.'},
        syncMode: {type: 'string', enum: ['off', 'interval', 'daily'], description: 'automation: sync schedule mode.'},
        syncIntervalMinutes: {type: 'integer', minimum: 0, maximum: 10080, description: 'automation: periodic sync interval in minutes (0 = manual only).'},
        syncTime: {type: 'string', description: 'automation: daily sync clock time (HH:MM).'},
        backupMode: {type: 'string', enum: ['off', 'interval', 'daily', 'weekly'], description: 'automation: remote backup schedule mode.'},
        backupIntervalMinutes: {type: 'integer', minimum: 0, maximum: 10080, description: 'automation: periodic remote backup interval in minutes (0 = manual only).'},
        backupTime: {type: 'string', description: 'automation: daily/weekly backup clock time (HH:MM).'},
        backupWeekday: {type: 'integer', minimum: 0, maximum: 6, description: 'automation: weekly backup day of week (0 = Sunday .. 6 = Saturday).'},
        direction: {type: 'string', enum: ['upload', 'download', 'both', 'off'], description: 'direction: sync rule for the current target.'},
        transport: {type: 'string', enum: ['webdav', 'git'], description: 'configure: transport to activate.'},
        git: {type: 'object', required: ['repo'], additionalProperties: false, properties: {
          repo: {type: 'string'}, branch: {type: 'string'}, auth: {type: 'string', enum: ['ssh', 'https']},
          gitUsername: {type: 'string'}, token: {type: 'string'}, authorName: {type: 'string'}, authorEmail: {type: 'string'},
        }},
        address: {type: 'string', description: 'configure: WebDAV server address, for example https://host/dav. The folder is appended to it.'},
        dir: {type: 'string', description: 'configure: WebDAV folder path under that address, for example dsh-sync. May be empty for the address itself.'},
        url: {type: 'string', description: 'configure: complete WebDAV collection URL, for example https://host/dav/root/dir/; equivalent to address + dir.'},
        username: {type: 'string', description: 'configure: WebDAV user name.'},
        password: {type: 'string', description: 'configure: WebDAV password. It is stored in the DSH credential store, never in the remote list; omit it to keep the saved one.'},
        retention: {type: 'integer', minimum: 0, maximum: 50, description: 'configure / automation: remote backups to keep, 0-50; the current list is not counted.'},
        autoApply: {type: 'boolean', description: 'configure / automation: install missing bundles during sync. Defaults to false.'},
        name: {type: 'string', description: 'resolve: name or id of the conflicting item.'},
        choice: {type: 'string', enum: ['local', 'remote'], description: 'resolve: the side explicitly selected by the user.'},
        selected: {type: 'array', items: {type: 'string'}, description: 'apply: item ids from that plan.'},
        id: {type: 'string', description: 'restore: snapshot id reported by backups; apply or resolve: plan id.'},
        category: {type: 'string', enum: ['plugins', 'settings', 'models', 'skills', 'mcp'], description: 'Module category. Defaults to plugins.'},
        host: {type: 'string', description: 'backups / backup_delete / restore: target backup host name (defaults to this machine; pass empty string "" for legacy un-scoped backups).'},
        ids: {type: 'array', items: {type: 'string'}, description: 'backup_delete: snapshot ids to remove.'},
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: {type: 'object'},
      render: (_args, value) => [{type: 'text', text: JSON.stringify(value, null, 2)}],
    },
    async execute(args) {
      if (args.action === 'configure') {
        return operation({action: 'save', transport: args.transport, git: args.git, address: args.address, dir: args.dir,
          url: args.url ?? '', username: args.username ?? '', password: args.password,
          retention: args.retention ?? 10, autoApply: args.autoApply ?? false});
      }
      if (args.action === 'apply') return operation({action: 'apply', category: args.category, id: args.id, selected: args.selected});
      if (args.action === 'resolve') return operation({action: 'resolve', category: args.category, id: args.id, name: args.name, choice: args.choice});
      if (args.action === 'backups') return operation({action: 'backups', category: args.category, host: args.host});
      if (args.action === 'backup_create') return operation({action: 'backup_create', category: args.category});
      if (args.action === 'backup_delete') return operation({action: 'backup_delete', category: args.category, host: args.host, ids: args.ids});
      if (args.action === 'automation') return operation({
        action: 'automation', autoRemove: args.autoRemove,
        syncMode: args.syncMode, syncIntervalMinutes: args.syncIntervalMinutes, syncTime: args.syncTime,
        backupMode: args.backupMode, backupIntervalMinutes: args.backupIntervalMinutes, backupTime: args.backupTime,
        backupWeekday: args.backupWeekday, retention: args.retention, autoApply: args.autoApply,
      });
      if (args.action === 'restore') return operation({action: 'restore', category: args.category, host: args.host, id: args.id});
      return operation({action: args.action, category: args.category, direction: args.direction});
    },
  }));
  ctx.effect(() => ctx.webServer.register({kind: 'exact', path: '/kamisangk-dsh-sync/api', async handler(req, res) {
    const answer = (status, payload) => {
      res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store'});
      res.end(JSON.stringify(payload));
    };
    const admission = ctx.connection.admit(req);
    if (!('peer' in admission)) return answer(admission.rejection, {ok: false, error: 'Request not authorized.'});
    if (admission.peer !== ctx.connection.browserPeer || req.headers['x-dsh-sync'] !== '1') return answer(403, {ok: false, error: 'An authenticated DSH browser is required.'});
    if (req.method !== 'POST') return answer(405, {ok: false, error: 'POST required.'});
    if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return answer(415, {ok: false, error: 'JSON required.'});
    try { return answer(200, {ok: true, value: await operation(await readInput(req))}); }
    catch (error) {
      const safe = error instanceof RequestError || error instanceof DavError || error instanceof GitError;
      return answer(safe ? 400 : 500, {ok: false, error: safe ? error.message : 'Plugin sync failed.'});
    }
  }}));
}
