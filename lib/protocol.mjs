// Wire-facing limits and draft parsers for squad definitions.
//
// The source package refused a malformed definition before its ledger was
// touched, and answered every refusal with a stable code instead of an
// exception. Both rules are kept here verbatim; only the storage root and the
// code names that named the old host were renamed.

export const LEDGER_SCHEMA_VERSION = 1

export const ID_MAX_LENGTH = 200
export const NAME_MAX_LENGTH = 120
export const DESCRIPTION_MAX_LENGTH = 400
export const PIN_MAX_LENGTH = 200
export const BRIEF_MAX_LENGTH = 8000
export const SQUAD_GOAL_MAX_LENGTH = 4000

export const RUN_HISTORY_LIMIT = 200

/** The three sandbox modes a member may pin; anything else is refused. */
export const AGENTS_PERMISSIONS = ['read-only', 'workspace-write', 'danger-full-access']

export function isAgentsPermission(value) {
  return typeof value === 'string' && AGENTS_PERMISSIONS.includes(value)
}

export class AgentsError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AgentsError'
    this.code = code
  }
}

export function isAgentsError(value) {
  return value instanceof AgentsError
}

function isText(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max
}

function optionalText(value, max) {
  return value === undefined || (typeof value === 'string' && value.length <= max)
}

export function isId(value) {
  return isText(value, ID_MAX_LENGTH)
}

function pickOptional(row, key) {
  return row[key] === undefined ? {} : { [key]: row[key] }
}

/** A member draft keeps only the fields a caller may set; ids stay ledger-owned. */
export function parseMemberDraft(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value
  const allowed = ['id', 'name', 'preset', 'permission', 'model', 'reasoningEffort', 'brief']
  if (Object.keys(row).some(key => !allowed.includes(key))) return undefined
  if (!isText(row.name, NAME_MAX_LENGTH)) return undefined
  if (!optionalText(row.preset, PIN_MAX_LENGTH) || !optionalText(row.model, PIN_MAX_LENGTH)) return undefined
  if (!optionalText(row.reasoningEffort, PIN_MAX_LENGTH) || !optionalText(row.brief, BRIEF_MAX_LENGTH)) return undefined
  if (row.permission !== undefined && !isAgentsPermission(row.permission)) return undefined
  if (row.id !== undefined && !isId(row.id)) return undefined
  return {
    ...(row.id === undefined ? {} : { id: row.id }),
    name: row.name,
    ...pickOptional(row, 'preset'),
    ...pickOptional(row, 'permission'),
    ...pickOptional(row, 'model'),
    ...pickOptional(row, 'reasoningEffort'),
    ...pickOptional(row, 'brief'),
  }
}

/** A squad draft refuses unknown keys so a caller cannot stamp ledger-owned rows. */
export function parseSquadDraft(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const row = value
  const allowed = ['id', 'name', 'description', 'workspaceId', 'leadPreset', 'order']
  if (Object.keys(row).some(key => !allowed.includes(key))) return undefined
  if (!isText(row.name, NAME_MAX_LENGTH)) return undefined
  if (!optionalText(row.description, DESCRIPTION_MAX_LENGTH)) return undefined
  if (!optionalText(row.workspaceId, PIN_MAX_LENGTH) || !optionalText(row.leadPreset, PIN_MAX_LENGTH)) return undefined
  if (row.order !== undefined && !Number.isInteger(row.order)) return undefined
  if (row.id !== undefined && !isId(row.id)) return undefined
  return {
    ...(row.id === undefined ? {} : { id: row.id }),
    name: row.name,
    ...pickOptional(row, 'description'),
    ...pickOptional(row, 'workspaceId'),
    ...pickOptional(row, 'leadPreset'),
    ...pickOptional(row, 'order'),
  }
}

export function parseGoal(value) {
  if (value === undefined) return {}
  if (typeof value !== 'string' || value.length > SQUAD_GOAL_MAX_LENGTH) return undefined
  return { goal: value }
}
