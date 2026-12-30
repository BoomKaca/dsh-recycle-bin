import { randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

const ENTRY_ID = /^[0-9a-f-]{36}$/i

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') return fallback
    throw error
  }
}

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

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Durable, self-describing storage. Every trash entry lives in its own directory
 * and is readable even if a host process stopped between persistence steps.
 */
export class TrashStore {
  constructor(root) {
    this.root = root
    this.entriesDir = path.join(root, 'entries')
    this.stateFile = path.join(root, 'state.json')
    this.state = { version: 1, logs: [], tasks: [], captures: {} }
    this.recoveredFiles = []
  }

  async init() {
    await mkdir(this.entriesDir, { recursive: true, mode: 0o700 })
    let loaded
    try {
      loaded = await readJson(this.stateFile, undefined)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      await this.quarantine(this.stateFile)
      loaded = undefined
    }
    if (loaded !== undefined && !plainObject(loaded)) {
      await this.quarantine(this.stateFile)
      loaded = undefined
    }
    if (loaded !== undefined) {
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

  /** Rename an unreadable data file aside without deleting it. */
  async quarantine(file) {
    const backup = `${file}.corrupt-${Date.now()}-${randomUUID()}.json`
    await rename(file, backup)
    this.recoveredFiles.push({ file, backup })
    return backup
  }

  getState() {
    return this.state
  }

  async saveState() {
    await writeJsonAtomic(this.stateFile, this.state)
  }

  entryDir(id) {
    if (!ENTRY_ID.test(id)) throw new Error('回收站条目编号无效。')
    return path.join(this.entriesDir, id)
  }

  async listEntryIds() {
    await mkdir(this.entriesDir, { recursive: true, mode: 0o700 })
    return (await readdir(this.entriesDir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && ENTRY_ID.test(entry.name))
      .map((entry) => entry.name)
  }

  async readMeta(id) {
    const meta = await readJson(path.join(this.entryDir(id), 'meta.json'), undefined)
    return meta === undefined ? undefined : clone(meta)
  }

  async writeMeta(id, meta) {
    const dir = this.entryDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeJsonAtomic(path.join(dir, 'meta.json'), meta)
  }

  async writeSnapshot(id, snapshot) {
    const dir = this.entryDir(id)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await writeJsonAtomic(path.join(dir, 'snapshot.json'), snapshot)
  }

  async readSnapshot(id) {
    return readJson(path.join(this.entryDir(id), 'snapshot.json'), undefined)
  }

  async removeEntry(id) {
    await rm(this.entryDir(id), { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
  }
}
