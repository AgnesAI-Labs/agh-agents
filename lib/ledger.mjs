// One JSON ledger, written by an fsynced temporary file plus rename, owned by
// one pid through a lock file. An unreadable, corrupt or foreign-generation
// ledger is reported and left byte-identical: this package never resets,
// quarantines or overwrites a user's squad definitions.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { AgentsError } from './protocol.mjs'

export const LEDGER_FILE = 'ledger.json'
export const LEDGER_LOCK_FILE = 'ledger.json.lock'

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function emptyDocument() {
  return { schemaVersion: 1, revision: 0, teams: [], runs: [] }
}

export class Ledger {
  constructor({ dir, now = () => Date.now(), pid = () => process.pid } = {}) {
    this.dir = dir
    this.file = join(dir, LEDGER_FILE)
    this.lockFile = join(dir, LEDGER_LOCK_FILE)
    this.now = now
    this.pid = pid
    this.cache = undefined
    this.corrupt = false
  }

  /** Read once, then serve the cached document; corruption is sticky. */
  read() {
    if (this.corrupt) throw new AgentsError('ledger-corrupt', 'the squad ledger is unreadable and was left untouched; fix or move ' + this.file + ' before editing definitions')
    if (this.cache !== undefined) return this.cache
    let raw
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        this.cache = emptyDocument()
        return this.cache
      }
      this.corrupt = true
      throw new AgentsError('ledger-corrupt', 'the squad ledger could not be read (' + (error?.code ?? 'unknown') + '); the file was left byte-identical')
    }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      this.corrupt = true
      throw new AgentsError('ledger-corrupt', 'the squad ledger is not valid JSON; the file was left byte-identical')
    }
    const document = validateDocument(parsed)
    if (document === undefined) {
      this.corrupt = true
      throw new AgentsError('ledger-corrupt', 'the squad ledger does not match this package ledger schema; the file was left byte-identical')
    }
    this.cache = document
    return this.cache
  }

  /** Serialize one mutation behind the pid lock, then fsync and rename. */
  write(mutate) {
    this.acquire()
    try {
      const current = this.read()
      const next = mutate({
        schemaVersion: 1,
        revision: current.revision + 1,
        teams: current.teams,
        runs: current.runs,
      })
      this.persist(next)
      this.cache = next
      return next
    } finally {
      this.release()
    }
  }

  acquire() {
    mkdirSync(this.dir, { recursive: true })
    const owner = String(this.pid())
    try {
      const fd = openSync(this.lockFile, 'wx')
      writeSync(fd, owner)
      closeSync(fd)
      this.held = true
      return
    } catch (error) {
      if (error?.code !== 'EEXIST') throw new AgentsError('ledger-write-failed', 'the squad ledger lock could not be taken (' + (error?.code ?? 'unknown') + ')')
    }
    let holder = NaN
    try {
      holder = Number.parseInt(readFileSync(this.lockFile, 'utf8').trim(), 10)
    } catch {
      holder = NaN
    }
    if (processIsAlive(holder)) {
      throw new AgentsError('ledger-owned', 'another process (pid ' + holder + ') holds the squad ledger lock; retry after it finishes')
    }
    try {
      unlinkSync(this.lockFile)
      const fd = openSync(this.lockFile, 'wx')
      writeSync(fd, owner)
      closeSync(fd)
      this.held = true
    } catch (error) {
      throw new AgentsError('ledger-write-failed', 'the stale squad ledger lock could not be replaced (' + (error?.code ?? 'unknown') + ')')
    }
  }

  release() {
    if (this.held !== true) return
    this.held = false
    try {
      unlinkSync(this.lockFile)
    } catch {}
  }

  persist(document) {
    const tmp = this.file + '.' + this.pid() + '.tmp'
    const body = JSON.stringify(document, null, 2) + '\n'
    let fd
    try {
      fd = openSync(tmp, 'w', 0o600)
      writeSync(fd, body)
      fsyncSync(fd)
      closeSync(fd)
      fd = undefined
      renameSync(tmp, this.file)
    } catch (error) {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {}
      }
      try {
        unlinkSync(tmp)
      } catch {}
      throw new AgentsError('ledger-write-failed', 'the squad ledger could not be written (' + (error?.code ?? 'unknown') + '); the previous file is unchanged')
    }
  }
}

function isText(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function optionalText(value, max) {
  return value === undefined || (typeof value === 'string' && value.length <= max)
}

function isTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

function validateMember(row, teamId) {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined
  if (!isText(row.id, 200) || row.teamId !== teamId) return undefined
  if (!isText(row.name, 120)) return undefined
  if (!optionalText(row.preset, 200) || !optionalText(row.model, 200)) return undefined
  if (!optionalText(row.reasoningEffort, 200) || !optionalText(row.brief, 8000)) return undefined
  if (row.permission !== undefined && !['read-only', 'workspace-write', 'danger-full-access'].includes(row.permission)) return undefined
  if (!isTimestamp(row.createdAt) || !isTimestamp(row.updatedAt)) return undefined
  return row
}

function validateTeam(row) {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined
  if (!isText(row.id, 200) || !isText(row.name, 120)) return undefined
  if (!optionalText(row.description, 400) || !optionalText(row.workspaceId, 200)) return undefined
  if (!optionalText(row.leadPreset, 200)) return undefined
  if (row.order !== undefined && !Number.isInteger(row.order)) return undefined
  if (!isTimestamp(row.createdAt) || !isTimestamp(row.updatedAt)) return undefined
  if (!Array.isArray(row.members)) return undefined
  const seen = new Set()
  for (const member of row.members) {
    if (validateMember(member, row.id) === undefined) return undefined
    if (seen.has(member.id)) return undefined
    seen.add(member.id)
  }
  return row
}

function validateRun(row) {
  if (typeof row !== 'object' || row === null || Array.isArray(row)) return undefined
  if (!isText(row.id, 200) || !isText(row.teamId, 200)) return undefined
  if (!isTimestamp(row.createdAt)) return undefined
  if (!['running', 'completed', 'failed', 'cancelled'].includes(row.status)) return undefined
  if (row.kind !== 'member' && row.kind !== 'squad') return undefined
  if (row.memberId !== undefined && typeof row.memberId !== 'string') return undefined
  if (row.pid !== undefined && !(Number.isInteger(row.pid) && row.pid > 0)) return undefined
  if (!optionalText(row.binary, 400) || !optionalText(row.preset, 200)) return undefined
  if (!optionalText(row.permission, 40) || !optionalText(row.model, 200)) return undefined
  if (!optionalText(row.effort, 200)) return undefined
  if (!optionalText(row.goal, 4000) || !optionalText(row.firstMessage, 8000)) return undefined
  if (!optionalText(row.sessionId, 200) || !optionalText(row.workspace, 400)) return undefined
  if (row.argv !== undefined && (!Array.isArray(row.argv) || row.argv.some(part => typeof part !== 'string'))) return undefined
  if (!optionalText(row.error, 2000)) return undefined
  if (row.updatedAt !== undefined && !isTimestamp(row.updatedAt)) return undefined
  if (row.memberId !== undefined && !isText(row.memberId, 200)) return undefined
  return row
}

/** Accept only rows exactly as written; malformed data makes the document corrupt. */
export function validateDocument(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  if (value.schemaVersion !== 1 || !Number.isInteger(value.revision)) return undefined
  if (!Array.isArray(value.teams) || !Array.isArray(value.runs)) return undefined
  const ids = new Set()
  for (const team of value.teams) {
    if (validateTeam(team) === undefined) return undefined
    if (ids.has(team.id)) return undefined
    ids.add(team.id)
  }
  for (const run of value.runs) {
    if (validateRun(run) === undefined) return undefined
  }
  return value
}
