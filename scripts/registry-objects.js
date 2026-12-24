'use strict';

/**
 * A separate, disposable object folder for the coordination registry.
 *
 * WHY IT EXISTS. The registry is one rolling snapshot: every claim, release and presence
 * beat makes a new commit and abandons the previous one. Written into the project's own
 * object store that is thousands of dead objects a day, each flushed to the platter
 * (Git for Windows does that per object), next to a cleanup that has to walk the whole
 * project to remove them. Measured in the field: one write waited 58 seconds for the disk,
 * and two projects had collected 1.4 and 4.2 million dead files.
 *
 * Here the same objects live in `.git/gitconnector/registry-objects`. The project reads them
 * through Git's own `objects/info/alternates`, so every Git program still sees the registry
 * refs as healthy. The folder is small, never flushed, and compacted by us in one short pass.
 *
 * WHY NOT FLUSHING IS SAFE. Nothing here is the only copy of anybody's work: a power cut can
 * cost the last seconds of coordination records, which repair() detects and the next sync
 * downloads again. Project commits, branches and files are never written here.
 *
 * THE ONE TRAP. Git never writes an object it can already read, so a file whose bytes equal a
 * registry blob (shared RULES.md, for example) may exist only here. compact() therefore moves
 * everything that is not unmistakably a registry record into the project's store before it
 * may delete anything.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { runGit, runGitBuffer } = require('./util');

const FOLDER = path.join('gitconnector', 'registry-objects');
const ALTERNATE = '../gitconnector/registry-objects';
// Passed through the environment: arguments before the command name would hide it from the
// authentication guard. Every one is Git's own setting, and none weakens the project's store.
const QUIET_REFS = ['core.logallrefupdates', 'false'];
const NO_FLUSH = ['core.fsync', 'none'];
const SETTINGS = [QUIET_REFS, NO_FLUSH];

const PACK_LIMIT = 32;
const LOOSE_LIMIT = 1500;
// Another process may be between writing its objects and moving the ref to them.
const GRACE_MS = 10 * 60 * 1000;
const STALE_LOCK_MS = 30 * 60 * 1000;
const READ_BATCH_BYTES = 16 * 1024 * 1024;
// Trees this large can only be the registry's own lists of record files.
const RECORD_TREE_BYTES = 8 * 1024;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const PACK_FILE = /^pack-([a-f0-9]{40}|[a-f0-9]{64})\.(pack|idx|rev|mtimes|keep|bitmap)$/;

function settingsEnvironment(settings, base = process.env) {
  const raw = base.GIT_CONFIG_COUNT;
  const count = raw == null || raw === '' ? 0 : Number(raw);
  if (!Number.isSafeInteger(count) || count < 0) return {};
  const env = { GIT_CONFIG_COUNT: String(count + settings.length) };
  settings.forEach(([key, value], index) => {
    env['GIT_CONFIG_KEY_' + (count + index)] = key;
    env['GIT_CONFIG_VALUE_' + (count + index)] = value;
  });
  return env;
}

/** Our own settings found in an environment; anything else in it is not vouched for. */
function ownSettings(env = {}) {
  const count = Number(env.GIT_CONFIG_COUNT) || 0;
  const found = [];
  for (let i = 0; i < count && i < 64; i++) {
    const own = SETTINGS.find(([key, value]) => env['GIT_CONFIG_KEY_' + i] === key && env['GIT_CONFIG_VALUE_' + i] === value);
    if (own && !found.includes(own)) found.push(own);
  }
  return found;
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** Antivirus and indexers hold a fresh file for a moment on Windows. */
function patiently(work) {
  for (let attempt = 0; ; attempt++) {
    try { return work(); }
    catch (error) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      pause(10 * 2 ** attempt);
    }
  }
}

function objectId(algorithm, type, body) {
  return crypto.createHash(algorithm).update(`${type} ${body.length}\0`).update(body).digest('hex');
}

/** Object names in a pack index (version 2), sorted, without starting Git. */
function packedNames(file, width) {
  const raw = fs.readFileSync(file);
  if (raw.length < 8 + 1024 || raw.readUInt32BE(0) !== 0xff744f63 || raw.readUInt32BE(4) !== 2) return null;
  const total = raw.readUInt32BE(8 + 255 * 4), names = [];
  if (raw.length < 8 + 1024 + total * (width + 8) + width * 2) return null;
  for (let i = 0; i < total; i++) names.push(raw.toString('hex', 8 + 1024 + i * width, 8 + 1024 + (i + 1) * width));
  return names;
}

/** The last bytes of a pack and of its index are the checksum of everything before them. */
function checksumHolds(file, algorithm, width) {
  const raw = fs.readFileSync(file);
  if (raw.length <= width) return false;
  return crypto.createHash(algorithm).update(raw.subarray(0, raw.length - width)).digest()
    .equals(raw.subarray(raw.length - width));
}

/**
 * Trees for a flat list of files, as Git itself would write them.
 * entries: Map<path, {mode, sha}>. Returns the root id and, by id, each tree's bytes and rows.
 */
function buildTrees(entries, algorithm) {
  const root = new Map();
  for (const [name, entry] of entries) {
    const parts = name.split('/');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      let next = node.get(part);
      if (!next) node.set(part, next = new Map());
      if (!(next instanceof Map)) throw new Error('GitStore: a registry path is both a file and a folder');
      node = next;
    }
    const leaf = parts[parts.length - 1];
    if (node.has(leaf)) throw new Error('GitStore: a registry path is both a file and a folder');
    node.set(leaf, entry);
  }
  const trees = new Map();
  const store = node => {
    const rows = [...node].map(([name, value]) => value instanceof Map
      ? { key: name + '/', name, mode: '040000', sha: store(value) }
      : { key: name, name, mode: String(value.mode || '100644'), sha: value.sha });
    // Git orders a folder as if its name ended with a slash.
    rows.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const body = Buffer.concat(rows.flatMap(row => [Buffer.from(`${row.mode.replace(/^0+/, '')} ${row.name}\0`), Buffer.from(row.sha, 'hex')]));
    const id = objectId(algorithm, 'tree', body);
    trees.set(id, { body, rows });
    return id;
  };
  return { root: store(root), trees };
}

function parseTree(body, width) {
  const rows = [];
  let at = 0;
  while (at < body.length) {
    const space = body.indexOf(0x20, at), end = body.indexOf(0, space);
    if (space < 0 || end < 0 || end + 1 + width > body.length) return null;
    rows.push({ mode: body.toString('latin1', at, space).padStart(6, '0'), name: body.toString('utf8', space + 1, end),
      sha: body.toString('hex', end + 1, end + 1 + width) });
    at = end + 1 + width;
  }
  return rows;
}

/** Contents that nothing but this registry produces. Anything doubtful is not a record. */
function isRecord(type, body, width) {
  if (type === 'commit') return /^(?:tree|parent)[^\n]*\n(?:[^\n]+\n)*author claude-connector <connector@claude\.invalid> /.test(body.toString('utf8'));
  if (type === 'tree') {
    // Record files are named by hash. Shared rules and settings are not: a project may hold
    // the very same small folder, so a list of only those is never called a record.
    const rows = parseTree(body, width) || [];
    const own = rows.filter(row => /^(?:(?:[ow]-)?[a-f0-9]{40}(?:\.json)?|locks|delivery|presence|queue|index|locks\.tsv)$/.test(row.name));
    return own.length > 0 && rows.every(row => own.includes(row) || row.name === 'rules' || row.name === 'settings');
  }
  if (type !== 'blob') return false;
  const text = body.toString('utf8');
  if (text.startsWith('# Active file claims, mirrored from the JSON records')) return true;
  try {
    const value = JSON.parse(text);
    return !!value && typeof value.owner === 'string' && typeof (value.updatedAt || value.at) === 'string';
  } catch { return false; }
}

class RegistryObjects {
  constructor(folder, main, separate) {
    this.folder = folder;
    this.main = main;
    /** False when the project's own store has to be used (unusual or read-only layouts). */
    this.separate = separate;
  }

  /** Environment for a Git command that downloads registry objects and nothing else. */
  environment() {
    if (!this.separate) return settingsEnvironment([QUIET_REFS]);
    const forGit = folder => folder.split(path.sep).join('/');
    return { GIT_OBJECT_DIRECTORY: forGit(this.folder), GIT_ALTERNATE_OBJECT_DIRECTORIES: forGit(this.main), ...settingsEnvironment(SETTINGS) };
  }

  _file(id) { return path.join(this.folder, id.slice(0, 2), id.slice(2)); }

  /** Store one object and return its id. Nothing refers to it until a ref is moved. */
  write(algorithm, type, content) {
    const body = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const id = objectId(algorithm, type, body), file = this._file(id);
    try {
      if (fs.statSync(file).size > 0) {
        // Kept alive exactly as Git does it: compact() never deletes a file touched since.
        const now = new Date(); fs.utimesSync(file, now, now);
        return id;
      }
    } catch { /* absent, or gone in between: write it */ }
    const folder = path.dirname(file), temporary = path.join(folder, 'tmp_obj_' + crypto.randomUUID().replace(/-/g, ''));
    const data = zlib.deflateSync(Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]), { level: 1 });
    let handle;
    try { handle = fs.openSync(temporary, 'wx'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(folder, { recursive: true });
      handle = fs.openSync(temporary, 'wx');
    }
    try {
      try {
        fs.writeSync(handle, data);
        if (!this.separate) fs.fsyncSync(handle);
      } finally { fs.closeSync(handle); }
      patiently(() => fs.renameSync(temporary, file));
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch { /* already renamed or gone */ }
      if (this.read(algorithm, id)) return id;       // another writer stored the same bytes
      throw error;
    }
    return id;
  }

  /** {type, body} of a loose object whose bytes match its name, or null: then Git answers. */
  read(algorithm, id) {
    if (!OID.test(id || '')) return null;
    try {
      const raw = zlib.inflateSync(fs.readFileSync(this._file(id)), { maxOutputLength: 64 * 1024 * 1024 });
      if (crypto.createHash(algorithm).update(raw).digest('hex') !== id) return null;
      const end = raw.indexOf(0), header = /^(blob|tree|commit|tag) (\d+)$/.exec(raw.toString('latin1', 0, end));
      if (!header || Number(header[2]) !== raw.length - end - 1) return null;
      return { type: header[1], body: raw.subarray(end + 1) };
    } catch { return null; }
  }

  /** Every file of this folder: loose objects by id, packs by name with their parts. */
  _inventory() {
    const loose = new Map(), packs = new Map();
    for (const fan of fs.readdirSync(this.folder)) {
      if (!/^[a-f0-9]{2}$/.test(fan)) continue;
      for (const rest of fs.readdirSync(path.join(this.folder, fan))) {
        if (OID.test(fan + rest)) loose.set(fan + rest, path.join(fan, rest));
      }
    }
    for (const name of fs.readdirSync(path.join(this.folder, 'pack'))) {
      const match = PACK_FILE.exec(name);
      if (!match) continue;
      if (!packs.has(match[1])) packs.set(match[1], new Map());
      packs.get(match[1]).set(match[2], path.join('pack', name));
    }
    return { loose, packs };
  }

  /** Cheap size check: a few of the 256 evenly filled folders stand for all of them. */
  crowded() {
    if (!this.separate) return false;
    try {
      if (fs.readdirSync(path.join(this.folder, 'pack')).filter(name => name.endsWith('.pack')).length >= PACK_LIMIT) return true;
      let sample = 0;
      const folders = ['0', '3', '6', '9', 'c', 'f'].flatMap(high => ['1', '7', 'd'].map(low => high + low));
      for (const fan of folders) {
        try { sample += fs.readdirSync(path.join(this.folder, fan)).length; } catch { /* no object has that prefix */ }
      }
      return sample * 256 / folders.length >= LOOSE_LIMIT;
    } catch { return false; }
  }

  _state() {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(this.folder, 'info', 'compacted.json'), 'utf8'));
      if (Number.isFinite(state.at) && Array.isArray(state.replaced)) return state;
    } catch { /* never compacted, or an unreadable note: nothing may be deleted by it */ }
    return { at: 0, replaced: [] };
  }

  /**
   * Fold the folder into one pack of what the registry refs still need.
   *
   * Replaced files are only listed by this pass; the NEXT one, at least GRACE_MS later,
   * deletes those that nobody touched in between, after packing the refs again. So a reader
   * or writer that is already running never loses an object under its hands.
   * Returns null when nothing was due.
   */
  compact(root, { algorithm = 'sha1', branch = 'claude-connector', force = false, now = Date.now(), graceMs = GRACE_MS } = {}) {
    if (!this.separate || (!force && !this.crowded())) return null;
    const previous = this._state();
    if (previous.at && now >= previous.at && now - previous.at < graceMs) return null;
    const lock = path.join(this.folder, 'info', 'compact.lock');
    try { fs.closeSync(fs.openSync(lock, 'wx')); }
    catch {
      // Left by a killed pass. Removing it here and starting next time keeps two passes apart.
      try { if (now - fs.statSync(lock).mtimeMs > STALE_LOCK_MS) fs.unlinkSync(lock); } catch { /* gone */ }
      return null;
    }
    try { return this._compact(root, branch, previous, now); }
    catch (error) {
      // One unreadable leftover of a crash must not stop every later pass as well.
      this.repair(algorithm);
      throw error;
    } finally { try { fs.unlinkSync(lock); } catch { /* reported by the next pass */ } }
  }

  _compact(root, branch, previous, now) {
    const env = this.environment();
    const git = (args, input) => {
      const result = runGit(args, { cwd: root, env, input, timeoutMs: 120000 });
      if (!result.ok) throw new Error('Registry compaction: ' + args[0] + ' failed');
      return result.stdout;
    };
    const before = this._inventory();
    const refs = git(['for-each-ref', '--format=%(objectname) %(refname)']).split('\n').filter(Boolean).map(line => {
      const space = line.indexOf(' '); return { id: line.slice(0, space), name: line.slice(space + 1) };
    });
    const width = (refs[0]?.id.length || 40) / 2;
    const present = new Set(before.loose.keys());
    for (const parts of before.packs.values()) {
      const names = parts.has('idx') && packedNames(path.join(this.folder, parts.get('idx')), width);
      if (!names) return null;                     // still being written, or damaged: repair() decides
      for (const name of names) present.add(name);
    }
    // Whatever points into this folder stays, including a branch or a checkout somebody made
    // from the registry by hand.
    const heads = git(['worktree', 'list', '--porcelain']).split('\n').flatMap(line => /^HEAD ([a-f0-9]+)$/.exec(line)?.[1] || []);
    const tips = [...new Set([
      ...refs.filter(ref => ref.name.startsWith('refs/claude-connector/') || ref.name.endsWith('/' + branch) || present.has(ref.id)).map(ref => ref.id),
      ...heads.filter(id => present.has(id)),
    ])].filter(id => OID.test(id));
    if (!tips.length) return null;
    const pack = git(['pack-objects', '--quiet', '--revs', '--threads=1', path.join(this.folder, 'pack', 'pack')], tips.join('\n') + '\n').trim();
    const kept = OID.test(pack) && packedNames(path.join(this.folder, 'pack', `pack-${pack}.idx`), width);
    if (!kept) throw new Error('Registry compaction: the new pack could not be read');
    for (const id of kept) present.delete(id);
    const moved = this._rescue(root, env, [...present]);

    let removed = 0;
    for (const item of previous.replaced) {
      if (!item || typeof item.file !== 'string' || !/^(?:[a-f0-9]{2}|pack)[\\/][A-Za-z0-9.-]+$/.test(item.file) || item.file.includes(pack)) continue;
      const file = path.join(this.folder, item.file);
      try {
        if (fs.statSync(file).mtimeMs !== item.mtimeMs) continue;   // used again since then
        fs.unlinkSync(file); removed++;
      } catch { /* open in another process, or gone: the next pass looks again */ }
    }
    const replaced = [];
    // An index goes first: a pack without one is simply invisible to Git.
    const files = [...before.packs].filter(([id]) => id !== pack)
      .flatMap(([, parts]) => ['idx', 'rev', 'mtimes', 'bitmap', 'keep', 'pack'].flatMap(kind => parts.get(kind) || []));
    for (const file of [...files, ...before.loose.values()]) {
      try { replaced.push({ file: file.split(path.sep).join('/'), mtimeMs: fs.statSync(path.join(this.folder, file)).mtimeMs }); } catch { /* deleted above */ }
    }
    const note = path.join(this.folder, 'info', 'compacted.json');
    fs.writeFileSync(note + '.tmp', JSON.stringify({ at: now, replaced }));
    patiently(() => fs.renameSync(note + '.tmp', note));
    return { kept: kept.length, replaced: replaced.length, removed, moved };
  }

  /** Copy everything that is not plainly a registry record into the project's own store. */
  _rescue(root, env, ids) {
    if (!ids.length) return 0;
    const sizes = runGit(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { cwd: root, env,
      input: ids.join('\n') + '\n', timeoutMs: 120000, maxBuffer: 32 * 1024 * 1024 });
    if (!sizes.ok) throw new Error('Registry compaction: replaced objects could not be listed');
    const foreign = [];
    let batch = [], bytes = 0;
    const inspect = () => {
      if (!batch.length) return;
      const result = runGitBuffer(['cat-file', '--batch'], { cwd: root, env, input: batch.map(row => row.id).join('\n') + '\n', timeoutMs: 120000 });
      if (!result.ok) throw new Error('Registry compaction: replaced objects could not be read');
      let at = 0;
      for (const row of batch) {
        const start = result.stdout.indexOf(0x0a, at) + 1;
        if (!start || result.stdout.toString('latin1', at, start - 1) !== `${row.id} ${row.type} ${row.size}`) throw new Error('Registry compaction: unexpected object answer');
        if (!isRecord(row.type, result.stdout.subarray(start, start + row.size), row.id.length / 2)) foreign.push(row.id);
        at = start + row.size + 1;
      }
      batch = []; bytes = 0;
    };
    for (const line of sizes.stdout.split('\n')) {
      const match = /^([a-f0-9]+) (blob|tree|commit|tag) (\d+)$/.exec(line);
      if (!match) continue;                          // already unreadable: nothing left to save
      const row = { id: match[1], type: match[2], size: Number(match[3]) };
      if (row.type === 'tree' && row.size > RECORD_TREE_BYTES) continue;
      if (row.size > READ_BATCH_BYTES) { foreign.push(row.id); continue; }
      if (bytes + row.size > READ_BATCH_BYTES) inspect();
      batch.push(row); bytes += row.size + 128;
    }
    inspect();
    if (!foreign.length) return 0;
    // Read from here, written there: this copy is project data, so Git flushes it as usual.
    const { GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES } = env;
    const saved = runGit(['pack-objects', '--quiet', path.join(this.main, 'pack', 'pack')], { cwd: root,
      env: { GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES }, input: foreign.join('\n') + '\n', timeoutMs: 120000 });
    if (!saved.ok || !OID.test(saved.stdout.trim())) throw new Error('Registry compaction: shared objects could not be moved');
    return foreign.length;
  }

  /**
   * After a crash: set aside every file whose bytes do not match its own checksum.
   * Nothing is deleted, and healthy objects stay where they are.
   */
  repair(algorithm) {
    if (!this.separate) return 0;
    const width = algorithm === 'sha256' ? 32 : 20;
    const damaged = [];
    let inventory;
    try { inventory = this._inventory(); } catch { return 0; }
    for (const [id, file] of inventory.loose) if (!this.read(algorithm, id)) damaged.push(file);
    for (const parts of inventory.packs.values()) {
      let sound = false;
      try {
        sound = ['pack', 'idx'].every(kind => parts.has(kind) && checksumHolds(path.join(this.folder, parts.get(kind)), algorithm, width));
      } catch { /* unreadable counts as damaged */ }
      if (!sound) damaged.push(...['idx', 'rev', 'mtimes', 'bitmap', 'keep', 'pack'].flatMap(kind => parts.get(kind) || []));
    }
    const aside = path.join(path.dirname(this.folder), 'damaged-objects', new Date().toISOString().replace(/[:.]/g, '-'));
    let moved = 0;
    for (const file of damaged) {
      try {
        const target = path.join(aside, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        patiently(() => fs.renameSync(path.join(this.folder, file), target));
        moved++;
      } catch { /* in use: the next attempt sees it again */ }
    }
    return moved;
  }
}

/** Let the project read the folder, keeping every line somebody else put there. */
function connect(main) {
  const file = path.join(main, 'info', 'alternates');
  let current = '';
  try { current = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (current.split(/\r?\n/).includes(ALTERNATE)) return;
  const temporary = file + '.gitconnector-' + crypto.randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temporary, current + (current && !current.endsWith('\n') ? '\n' : '') + ALTERNATE + '\n', { flag: 'wx' });
    patiently(() => fs.renameSync(temporary, file));
  } finally { try { fs.unlinkSync(temporary); } catch { /* renamed */ } }
}

/** For readers: the folder if somebody already made it. Never creates or connects anything. */
function existing(objects) {
  if (process.env.GIT_OBJECT_DIRECTORY || process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) return null;
  const main = path.resolve(objects), folder = path.join(path.dirname(main), FOLDER);
  return fs.existsSync(path.join(folder, 'pack')) ? new RegistryObjects(folder, main, true) : null;
}

/** objects: the project's object folder exactly as Git reports it. */
function open(objects) {
  const main = path.resolve(objects), plain = () => new RegistryObjects(main, main, false);
  // Somebody else already decides where objects go, or the path cannot be passed to Git.
  if (process.env.GIT_OBJECT_DIRECTORY || process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES) return plain();
  if (path.basename(main).toLowerCase() !== 'objects' || /["\r\n]/.test(main) || main.slice(2).includes(path.delimiter)) return plain();
  const folder = path.join(path.dirname(main), FOLDER);
  try {
    if (fs.lstatSync(main).isSymbolicLink()) return plain();
    fs.mkdirSync(path.join(folder, 'pack'), { recursive: true });
    fs.mkdirSync(path.join(folder, 'info'), { recursive: true });
    connect(main);
    return new RegistryObjects(folder, main, true);
  } catch { return plain(); }
}

module.exports = { open, existing, quietEnvironment: () => settingsEnvironment([QUIET_REFS]), buildTrees, parseTree, objectId, ownSettings, RegistryObjects, GRACE_MS };
