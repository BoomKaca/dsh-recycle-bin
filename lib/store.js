/**
 * Durable local storage for recycle-bin run state, entry metadata and
 * conversation snapshots.
 *
 * Layout under `root`: `state.json` for logs/tasks/captures and
 * `entries/<id>/meta.json` + `entries/<id>/snapshot.json` for each entry.
 * Inputs are paths and plain JSON values; outputs are parsed JSON values and
 * backup paths. The module touches only the local filesystem under `root`;
 * it performs no network or DSH host access, and the host passes the
 * profile-scoped directory in.
 *
 * Invariants: entry ids must match ENTRY_ID (36 characters of hex/hyphen)
 * before being joined into a path, so an id from disk or IPC cannot escape
 * `entries/`; writes use a same-directory temp file, fsync, and rename;
 * unreadable files are renamed aside by `quarantine` and never deleted;
 * `init` falls back to a fresh version-1 state instead of blocking startup.
 *
 * Compatibility: data is plain JSON with `version: 1`. Writes rely on Node's
 * fsync/rename semantics on the local filesystem; directory metadata is not
 * fsynced and multi-file operations are not transactional.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

// Entry ids double as directory names under entries/. Accept only the
// 36-character UUID shape (hex + hyphen) so an id from disk or IPC can never
// traverse into another path.
const ENTRY_ID = /^[0-9a-f-]{36}$/i

// JSON round-trip deep copy for values handed to callers.
function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

// Missing files yield `fallback`; corrupt JSON is thrown as a SyntaxError so
// callers can decide whether to quarantine the file.
async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

// Atomic persistence: write a unique sibling temp file (same directory, so
// rename stays on one volume), fsync its contents, then rename over the
// target so readers see either the old or the new JSON, never a partial
// write. The file is created 0600 on POSIX; Windows ignores the mode bits.
// A failed write can leave a `.tmp` file behind, but it is never read as data.
// Directory metadata is not fsynced, so this is not a power-loss guarantee.
async function writeJsonAtomic(file, value) {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  const handle = await open(temp, 'w', 0o600)
  try {
    await handle.writeFile(JSON.stringify(value, null, 2), 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await rename(temp, file)
}

// Reject arrays and null when normalizing persisted JSON shapes.
function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Durable, self-describing storage. Every trash entry lives in its own directory
 * and is readable even if a host process stopped between persistence steps.
 *
 * The in-memory `state` is shared with the owning service: `getState()` returns
 * the live object and callers persist mutations with `saveState()`. Entry
 * files are read fresh per call, `readMeta()` returns a cloned value, and
 * `recoveredFiles` records files quarantined during this instance's lifetime.
 */
export class TrashStore {
  /**
   * @param {string} root Profile-scoped data directory that will contain `state.json` and `entries/`.
   */
  constructor(root) {
    this.root = root
    this.entriesDir = path.join(root, 'entries')
    this.stateFile = path.join(root, 'state.json')
    this.state = { version: 1, logs: [], tasks: [], captures: {} }
    this.recoveredFiles = []
  }

  /**
   * Create the data directories, load `state.json`, and quarantine a corrupt
   * or non-object state file so startup can continue with a fresh version-1
   * state. Missing or malformed sections are normalized in memory; filesystem
   * errors other than a missing or corrupt state file propagate.
   *
   * @returns {Promise<void>}
   * @throws {Error} For filesystem failures such as permission errors.
   */
  async init() {
    // 0700 keeps the per-profile store private to the current OS user on
    // POSIX; Windows does not enforce these mode bits.
    await mkdir(this.entriesDir, { recursive: true, mode: 0o700 })
    let loaded
    try {
      loaded = await readJson(this.stateFile, undefined)
    } catch (error) {
      // Only a JSON syntax error means corruption; other I/O errors must
      // surface rather than silently replacing run state.
      if (!(error instanceof SyntaxError)) throw error
      await this.quarantine(this.stateFile)
      loaded = undefined
    }
    // Valid JSON that is not a plain object (null, array, primitive) is also
    // unusable; keep it aside the same way.
    if (loaded !== undefined && !plainObject(loaded)) {
      await this.quarantine(this.stateFile)
      loaded = undefined
    }
    if (loaded !== undefined) {
      // Normalize each optional section defensively so one malformed section
      // does not discard the others; the state is held as version 1.
      this.state = {
        version: 1,
        logs: Array.isArray(loaded.logs) ? loaded.logs : [],
        tasks: Array.isArray(loaded.tasks) ? loaded.tasks : [],
        captures: plainObject(loaded.captures) ? loaded.captures : {},
      }
    } else {
      await this.saveState()
    }
  }

  /**
   * Rename an unreadable data file aside without deleting it.
   *
   * The unique backup name stays in the same directory, so the rename is
   * atomic on that volume and the original bytes remain available for
   * inspection. The move is recorded in `recoveredFiles`.
   *
   * @param {string} file Path of the corrupt file under this store's root.
   * @returns {Promise<string>} Path of the `.corrupt-<time>-<uuid>.json` backup.
   * @throws {Error} When the rename fails.
   */
  async quarantine(file) {
    const backup = `${file}.corrupt-${Date.now()}-${randomUUID()}.json`
    await rename(file, backup)
    this.recoveredFiles.push({ file, backup })
    return backup
  }

  /**
   * Return the live in-memory run state (not a copy). Mutations made by the
   * service must be followed by `saveState()` to persist.
   *
   * @returns {{ version: number, logs: unknown[], tasks: unknown[], captures: Record<string, unknown[]> }}
   */
  getState() {
    return this.state
  }

  /**
   * Atomically persist the in-memory run state to `state.json`.
   *
   * @returns {Promise<void>}
   * @throws {Error} When the atomic write fails.
   */
  async saveState() {
    await writeJsonAtomic(this.stateFile, this.state)
  }

  /**
   * Resolve the directory for one entry after validating its id. The regex
   * allows only hex and hyphen, so `id` cannot contain separators or `..`.
   *
   * @param {string} id Entry id.
   * @returns {string} Path under `entries/` for `id`.
   * @throws {Error} When `id` does not match ENTRY_ID.
   */
  entryDir(id) {
    if (!ENTRY_ID.test(id)) throw new Error('回收站条目编号无效。')
    return path.join(this.entriesDir, id)
  }

  /**
   * List entry directory names in `entries/`, ignoring non-directories and
   * names that do not match the entry id format. Ensures the entries
   * directory exists first.
   *
   * @returns {Promise<string[]>}
   */
  async listEntryIds() {
    await mkdir(this.entriesDir, { recursive: true, mode: 0o700 })
    return (await readdir(this.entriesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && ENTRY_ID.test(entry.name))
      .map((entry) => entry.name)
  }

  /**
   * Read one entry's metadata. Returns `undefined` when `meta.json` is
   * missing; corrupt JSON throws SyntaxError so callers can quarantine it.
   *
   * @param {string} id Entry id.
   * @returns {Promise<object | undefined>} Cloned metadata, or `undefined`.
   * @throws {Error} When the id is invalid, the file cannot be read, or its JSON is malformed.
   */
  async readMeta(id) {
    const meta = await readJson(path.join(this.entryDir(id), 'meta.json'), undefined)
    return meta === undefined ? undefined : clone(meta)
  }

  /**
   * Create the entry directory if needed and atomically write `meta.json`.
   *
   * @param {string} id Entry id.
   * @param {object} meta JSON-serializable metadata.
   * @returns {Promise<void>}
   * @throws {Error} When the id is invalid or the write fails.
   */
  async writeMeta(id, meta) {
    const dir = this.entryDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeJsonAtomic(path.join(dir, 'meta.json'), meta)
  }

  /**
   * Create the entry directory if needed and atomically write `snapshot.json`,
   * the full durable conversation copy used for restore.
   *
   * @param {string} id Entry id.
   * @param {object} snapshot JSON-serializable snapshot.
   * @returns {Promise<void>}
   * @throws {Error} When the id is invalid or the write fails.
   */
  async writeSnapshot(id, snapshot) {
    const dir = this.entryDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeJsonAtomic(path.join(dir, 'snapshot.json'), snapshot)
  }

  /**
   * Read one entry's snapshot. Returns `undefined` when missing; corrupt JSON
   * throws SyntaxError, which the service treats as an unrestorable snapshot.
   *
   * @param {string} id Entry id.
   * @returns {Promise<object | undefined>}
   * @throws {Error} When the id is invalid, the file cannot be read, or its JSON is malformed.
   */
  async readSnapshot(id) {
    return readJson(path.join(this.entryDir(id), 'snapshot.json'), undefined)
  }

  /**
   * Remove an entry's directory and everything in it. This is irreversible;
   * callers use it only after a purge or restore is finalized, or to roll back
   * a failed persistence attempt. A missing directory is ignored, and `rm`
   * retries transient failures.
   *
   * @param {string} id Entry id.
   * @returns {Promise<void>}
   * @throws {Error} When the id is invalid or removal still fails after retries.
   */
  async removeEntry(id) {
    await rm(this.entryDir(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
  }
}
