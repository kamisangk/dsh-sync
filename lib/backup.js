import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Everything a plugin backup consists of. Paths are relative to one snapshot folder. */
export const PLUGIN_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'plugins.json'];
export const CATEGORY_FILES = {
  plugins: PLUGIN_FILES,
  settings: ['cordis.patch.yml', 'settings.json'],
  models: ['cordis.patch.yml', 'models.json'],
  mcp: ['cordis.patch.yml', '.mcp.json', 'mcp.json'],
  skills: ['skills.json'],
};
export function allowedFiles(category = CATEGORY) {
  return CATEGORY_FILES[assertCategory(category)];
}
/** Where snapshots live inside the same collection that holds the manifest. */
export const BACKUP_ROOT = 'backup';
export const CATEGORY = 'plugins';
export const CATEGORIES = ['plugins', 'settings', 'models', 'skills', 'mcp'];
export const INDEX_PATH = `${BACKUP_ROOT}/${CATEGORY}/index.json`;
export const HOSTS_PATH = `${BACKUP_ROOT}/hosts.json`;
export const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SNAPSHOT_ID = /^\d{8}-\d{6}$/;
export const MAX_FILE_BYTES = 4 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
export const MAX_INDEX_BYTES = 1024 * 1024;

const pad = value => String(value).padStart(2, '0');

export function assertCategory(category = CATEGORY) {
  if (typeof category !== 'string' || !CATEGORIES.includes(category)) {
    throw new TypeError(`Invalid backup category: ${String(category)}`);
  }
  return category;
}

export function sanitizeHost(name) {
  const raw = String(name ?? '').trim();
  const cleaned = raw
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  if (!cleaned || CATEGORIES.includes(cleaned) || cleaned === 'hosts.json') return 'default-host';
  return cleaned;
}

export function assertHost(host) {
  if (host === undefined || host === null || host === '') return '';
  if (typeof host !== 'string' || !HOST_ID.test(host) || CATEGORIES.includes(host) || host === 'hosts.json') {
    throw new TypeError(`Invalid backup host: ${String(host)}`);
  }
  return host;
}

export function snapshotPrefix(category = CATEGORY, host = '') {
  const cat = assertCategory(category);
  const h = assertHost(host);
  return h ? `${BACKUP_ROOT}/${h}/${cat}/` : `${BACKUP_ROOT}/${cat}/`;
}

export function indexPath(category = CATEGORY, host = '') {
  return `${snapshotPrefix(category, host)}index.json`;
}

export function parseHosts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1 || !Array.isArray(value.hosts)) {
    return null;
  }
  const seen = new Set();
  const hosts = [];
  for (const raw of value.hosts) {
    if (typeof raw !== 'string') continue;
    try {
      const h = assertHost(raw);
      if (h && !seen.has(h)) { seen.add(h); hosts.push(h); }
    } catch { /* ignore invalid host entries */ }
  }
  hosts.sort();
  return hosts;
}

export function encodeHosts(hosts) {
  const clean = [...new Set((hosts ?? []).map(h => assertHost(h)).filter(Boolean))].sort();
  return `${JSON.stringify({ version: 1, hosts: clean }, null, 2)}\n`;
}

export function snapshotName(category, id) {
  const cat = assertCategory(category);
  if (!SNAPSHOT_ID.test(String(id))) throw new TypeError('Invalid snapshot id');
  return `dsh-${cat}.${id}`;
}

/** Sortable id in the machine's local time: 20261127-203512. */
export function snapshotId(date = new Date()) {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) throw new TypeError('snapshotId() needs a valid Date');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export function digest(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function totalBytes(files) {
  let total = 0;
  for (const value of Object.values(files)) total += value.length;
  return total;
}

/** Builds the index entry for a freshly collected snapshot. */
export function describeSnapshot(id, files, createdAt = new Date().toISOString(), category = CATEGORY) {
  const cat = assertCategory(category);
  if (!SNAPSHOT_ID.test(id)) throw new TypeError('Invalid snapshot id');
  if (!files || typeof files !== 'object') throw new TypeError('A snapshot needs its files');
  const bytes = totalBytes(files);
  if (bytes > MAX_TOTAL_BYTES) throw new TypeError('Snapshot exceeds its total size limit');
  return {
    id,
    name: snapshotName(cat, id),
    createdAt,
    totalBytes: bytes,
    files: allowedFiles(cat).filter(name => files[name] !== undefined).map(name => ({
      path: name, bytes: files[name].length, sha256: digest(files[name]),
    })),
  };
}

/** Strictly validates what arrived from the remote side before anything is used. */
export function parseIndex(value, category = CATEGORY) {
  const cat = assertCategory(category);
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) return null;
  if (!Array.isArray(value.snapshots)) return null;
  const seen = new Set();
  const snapshots = [];
  for (const raw of value.snapshots) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const { id, name, createdAt, totalBytes: declaredBytes, files } = raw;
    if (typeof id !== 'string' || !SNAPSHOT_ID.test(id) || seen.has(id)) return null;
    if (name !== undefined && (typeof name !== 'string' || name === '' || name.length > 128)) return null;
    if (typeof createdAt !== 'string' || createdAt === '' || createdAt.length > 64) return null;
    const allowed = allowedFiles(cat);
    if (!Array.isArray(files) || files.length === 0 || files.length > allowed.length) return null;
    const paths = new Set();
    let bytes = 0;
    for (const file of files) {
      if (!file || typeof file !== 'object') return null;
      const { path, bytes: size, sha256 } = file;
      if (typeof path !== 'string' || !allowed.includes(path) || paths.has(path)) return null;
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES) return null;
      if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
      paths.add(path);
      bytes += size;
    }
    if (bytes > MAX_TOTAL_BYTES) return null;
    if (declaredBytes !== undefined && (!Number.isSafeInteger(declaredBytes) || declaredBytes !== bytes)) return null;
    seen.add(id);
    snapshots.push({
      id,
      name: name ?? snapshotName(cat, id),
      createdAt,
      totalBytes: bytes,
      files,
    });
  }
  return {version: 1, snapshots};
}

export function encodeIndex(index) {
  return Buffer.from(`${JSON.stringify(index, null, 2)}\n`);
}

/**
 * Puts `snapshot` in front of the existing list, caps it at `retention` and reports the ids that
 * fell out. Snapshot ids are second-resolution, so a repeated id replaces the older entry instead
 * of duplicating it.
 */
export function mergeIndex(index, snapshot, retention) {
  const kept = index.snapshots.filter(entry => entry.id !== snapshot.id);
  const snapshots = [snapshot, ...kept].slice(0, retention);
  const keptIds = new Set(snapshots.map(entry => entry.id));
  const dropped = index.snapshots.filter(entry => !keptIds.has(entry.id)).map(entry => entry.id);
  return {index: {version: 1, snapshots}, dropped};
}

/** Removes specific snapshot ids from an index and reports which ones actually existed. */
export function removeFromIndex(index, ids) {
  if (!Array.isArray(ids)) throw new TypeError('ids must be an array');
  const targets = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !SNAPSHOT_ID.test(id)) throw new TypeError('Invalid snapshot id');
    targets.add(id);
  }
  const snapshots = [];
  const removed = [];
  for (const entry of index.snapshots) {
    if (targets.has(entry.id)) removed.push(entry.id);
    else snapshots.push(entry);
  }
  return {index: {version: 1, snapshots}, removed};
}

/** Reads the profile files a plugin backup consists of; `plugins.json` is the portable list. */
export async function collectPluginFiles(profileDir, entries) {
  const files = {};
  for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) {
    let buffer;
    try { buffer = await readFile(join(profileDir, name)) } catch { continue }
    if (buffer.length > MAX_FILE_BYTES) throw new Error(`${name} is too large to back up`);
    files[name] = buffer;
  }
  files['plugins.json'] = Buffer.from(`${JSON.stringify({version: 1, entries}, null, 2)}\n`);
  if (totalBytes(files) > MAX_TOTAL_BYTES) throw new Error('Plugin configuration is too large to back up');
  return files;
}

/** Local staging copy, kept so a restore still works when the remote copy is gone. */
export async function writeLocal(root, id, files, category = CATEGORY) {
  if (!SNAPSHOT_ID.test(id)) throw new TypeError('Invalid snapshot id');
  const dir = join(root, id);
  await mkdir(dir, {recursive: true});
  for (const name of allowedFiles(category)) {
    if (files[name] === undefined) continue;
    await writeFile(join(dir, name), files[name]);
  }
  return dir;
}

export async function readLocal(root, id, category = CATEGORY) {
  if (!SNAPSHOT_ID.test(id)) return null;
  const dir = join(root, id);
  const files = {};
  let found = false;
  for (const name of allowedFiles(category)) {
    try { files[name] = await readFile(join(dir, name)) } catch { continue }
    found = true;
  }
  return found ? files : null;
}

export async function listLocal(root) {
  let names;
  try { names = await readdir(root) } catch { return [] }
  return names.filter(name => SNAPSHOT_ID.test(name)).sort().reverse();
}

/** Drops local staging copies beyond `keep` ids; unrelated files are never touched. */
export async function pruneLocal(root, keep) {
  const keepIds = new Set(keep);
  for (const id of await listLocal(root)) {
    if (keepIds.has(id)) continue;
    await rm(join(root, id), {recursive: true, force: true}).catch(() => {});
  }
}

/** Deletes specific local snapshot folders; validates every id to prevent path traversal. */
export async function deleteLocal(root, ids) {
  if (!Array.isArray(ids)) throw new TypeError('ids must be an array');
  const unique = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !SNAPSHOT_ID.test(id)) throw new TypeError('Invalid snapshot id');
    if (!seen.has(id)) { seen.add(id); unique.push(id); }
  }
  const removed = [];
  for (const id of unique) {
    const info = await statLocal(root, id);
    if (!info) continue;
    await rm(join(root, id), {recursive: true, force: true});
    removed.push(id);
  }
  return removed;
}

/** Computes metadata (totalBytes, fileCount, createdAt) for a local snapshot folder. */
export async function localSnapshotStats(root, id, category = CATEGORY) {
  const cat = assertCategory(category);
  if (!SNAPSHOT_ID.test(id)) return null;
  const dir = join(root, id);
  const dirStat = await statLocal(root, id);
  if (!dirStat) return null;
  let bytes = 0;
  let fileCount = 0;
  let latestMs = dirStat.mtimeMs;
  for (const name of allowedFiles(cat)) {
    let info;
    try { info = await stat(join(dir, name)); } catch { continue; }
    bytes += info.size;
    fileCount += 1;
    if (info.mtimeMs > latestMs) latestMs = info.mtimeMs;
  }
  if (fileCount === 0) return null;
  return {
    id,
    name: snapshotName(cat, id),
    createdAt: new Date(latestMs).toISOString(),
    totalBytes: bytes,
    fileCount,
  };
}

/** Picks the files of one snapshot, verifying size and digest, in the format transports deliver. */
export function verifyFiles(entry, files) {
  if (!entry || !files) throw new Error('Backup files are missing');
  const out = {};
  for (const file of entry.files) {
    const buffer = files[file.path];
    if (!buffer) throw new Error(`Backup ${entry.id} is missing ${file.path}`);
    if (buffer.length !== file.bytes || digest(buffer) !== file.sha256) {
      throw new Error(`Backup ${entry.id} has a corrupt ${file.path}`);
    }
    out[file.path] = buffer;
  }
  return out;
}

export function parsePluginList(buffer) {
  let value;
  try { value = JSON.parse(buffer.toString('utf8')) } catch { throw new Error('plugins.json is not valid JSON') }
  if (!value || typeof value !== 'object' || !Array.isArray(value.entries)) throw new Error('plugins.json has no entries');
  return value.entries;
}

/**
 * Diff between the installed inventory and a snapshot. Extra installed plugins are reported
 * separately: nothing here ever uninstalls.
 */
export function restoreItems(current, desired) {
  const here = new Map(current.map(entry => [entry.name, entry]));
  const wanted = new Map(desired.map(entry => [entry.name, entry]));
  const items = [];
  for (const [name, entry] of wanted) {
    const local = here.get(name);
    if (!local) items.push({name, kind: 'install', remote: entry});
    else if (local.version !== entry.version || local.spec !== entry.spec) items.push({name, kind: 'upgrade', remote: entry, local});
    else if (local.enabled !== entry.enabled) items.push({name, kind: entry.enabled ? 'enable' : 'disable', remote: entry, local});
  }
  const extra = current.filter(entry => !wanted.has(entry.name)).map(entry => entry.name);
  return {items, extra};
}

export async function statLocal(root, id) {
  try { return await stat(join(root, id)) } catch { return null }
}