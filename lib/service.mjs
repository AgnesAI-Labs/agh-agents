// Squad definition service.
//
// The source package kept one service behind both its browser panel and its
// model-facing tools, so a page edit and a tool call drove one ledger through
// one set of rules. This conversion keeps that shape: the tools and the
// registered panel query call these methods in process, so there is no HTTP
// route and no second copy of a business rule.

import { randomUUID } from 'node:crypto'
import { AgentsError, RUN_HISTORY_LIMIT, isId } from './protocol.mjs'

function sortTeams(teams) {
  return [...teams].sort((left, right) => {
    const leftOrder = left.order ?? Number.POSITIVE_INFINITY
    const rightOrder = right.order ?? Number.POSITIVE_INFINITY
    if (leftOrder !== rightOrder) return leftOrder < rightOrder ? -1 : 1
    if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

/** Newest run first; ties stay deterministic by id. */
function sortRuns(runs) {
  return [...runs].sort((left, right) => {
    if (left.createdAt !== right.createdAt) return right.createdAt - left.createdAt
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  })
}

function createTeam(draft, now, id) {
  return {
    id,
    name: draft.name,
    ...(draft.description === undefined ? {} : { description: draft.description }),
    ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
    ...(draft.leadPreset === undefined ? {} : { leadPreset: draft.leadPreset }),
    ...(draft.order === undefined ? {} : { order: draft.order }),
    createdAt: now,
    updatedAt: now,
    members: [],
  }
}

/** Replace all editable fields; ledger-owned identity and timestamps survive. */
function applyTeamDraft(team, draft, now) {
  return {
    id: team.id,
    name: draft.name,
    ...(draft.description === undefined ? {} : { description: draft.description }),
    ...(draft.workspaceId === undefined ? {} : { workspaceId: draft.workspaceId }),
    ...(draft.leadPreset === undefined ? {} : { leadPreset: draft.leadPreset }),
    ...(draft.order === undefined ? {} : { order: draft.order }),
    createdAt: team.createdAt,
    updatedAt: now,
    members: team.members,
  }
}

function createMember(draft, teamId, now, id) {
  return {
    id,
    teamId,
    name: draft.name,
    ...(draft.preset === undefined ? {} : { preset: draft.preset }),
    ...(draft.permission === undefined ? {} : { permission: draft.permission }),
    ...(draft.model === undefined ? {} : { model: draft.model }),
    ...(draft.reasoningEffort === undefined ? {} : { reasoningEffort: draft.reasoningEffort }),
    ...(draft.brief === undefined ? {} : { brief: draft.brief }),
    createdAt: now,
    updatedAt: now,
  }
}

/** Keep id, teamId and createdAt; an edit cannot move a member between squads. */
function applyMemberDraft(member, draft, now) {
  return {
    ...createMember(draft, member.teamId, member.createdAt, member.id),
    createdAt: member.createdAt,
    updatedAt: now,
  }
}

export class SquadService {
  constructor({ ledger, now = () => Date.now(), newId = () => randomUUID() }) {
    this.ledger = ledger
    this.now = now
    this.newId = newId
  }

  /** The whole visible state: squads in display order and newest runs first. */
  stateView() {
    const document = this.ledger.read()
    return {
      teams: sortTeams(document.teams),
      runs: sortRuns(document.runs),
    }
  }

  /** Append one durable run record, keeping the newest RUN_HISTORY_LIMIT rows. */
  recordRun(entry) {
    const document = this.ledger.write(current => ({
      ...current,
      runs: [...current.runs, entry].slice(-RUN_HISTORY_LIMIT),
    }))
    return document.runs.find(run => run.id === entry.id)
  }

  /**
   * Attach the launched process to a run that is already in the ledger, so the
   * record exists before any session does and gains its pid only after the CLI
   * confirmed the session.
   */
  attachRun(runId, patch) {
    const document = this.ledger.write(current => ({
      ...current,
      runs: current.runs.map(run =>
        run.id === runId
          ? {
              ...run,
              ...(patch.pid === undefined ? {} : { pid: patch.pid }),
              ...(patch.binary === undefined ? {} : { binary: patch.binary }),
              ...(patch.argv === undefined ? {} : { argv: patch.argv }),
              ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
              ...(patch.workspace === undefined ? {} : { workspace: patch.workspace }),
              ...(patch.permission === undefined ? {} : { permission: patch.permission }),
              ...(patch.model === undefined ? {} : { model: patch.model }),
              status: patch.status ?? run.status,
              updatedAt: this.now(),
            }
          : run,
      ),
    }))
    return document.runs.find(run => run.id === runId)
  }

  /** Settle a run once its detached session process ends or fails to start. */
  finishRun(runId, status, error) {
    const document = this.ledger.write(current => ({
      ...current,
      runs: current.runs.map(run =>
        run.id === runId
          ? { ...run, status, updatedAt: this.now(), ...(error === undefined ? {} : { error }) }
          : run,
      ),
    }))
    return document.runs.find(run => run.id === runId)
  }

  /** Create a squad, or replace the editable fields of the squad whose id the draft names. */
  saveSquad(draft) {
    const now = this.now()
    const document = this.ledger.write(current => {
      if (draft.id === undefined) {
        const team = createTeam(draft, now, this.newId())
        return { ...current, teams: [...current.teams, team] }
      }
      const existing = current.teams.find(team => team.id === draft.id)
      if (existing === undefined) throw new AgentsError('team-not-found', 'no squad has the id "' + draft.id + '"')
      const updated = applyTeamDraft(existing, draft, now)
      return { ...current, teams: current.teams.map(team => (team.id === draft.id ? updated : team)) }
    })
    return document.teams.find(team => team.id === (draft.id ?? document.teams[document.teams.length - 1].id))
  }

  deleteSquad(squadId) {
    if (!isId(squadId)) throw new AgentsError('invalid-request', 'a squad id must be a non-blank string of at most 200 characters')
    this.ledger.write(current => {
      if (!current.teams.some(team => team.id === squadId)) {
        throw new AgentsError('team-not-found', 'no squad has the id "' + squadId + '"')
      }
      return { ...current, teams: current.teams.filter(team => team.id !== squadId) }
    })
  }

  /** Add a member, or replace one whose id the draft names, and return the saved squad. */
  saveMember(squadId, draft) {
    const now = this.now()
    const document = this.ledger.write(current => {
      const team = current.teams.find(candidate => candidate.id === squadId)
      if (team === undefined) throw new AgentsError('team-not-found', 'no squad has the id "' + squadId + '"')
      if (draft.id !== undefined) {
        if (!team.members.some(member => member.id === draft.id)) {
          throw new AgentsError('member-not-found', 'no member has the id "' + draft.id + '" in squad "' + team.name + '"')
        }
        const updated = team.members.map(member => (member.id === draft.id ? applyMemberDraft(member, draft, now) : member))
        const nextTeam = { ...team, updatedAt: now, members: updated }
        return { ...current, teams: current.teams.map(candidate => (candidate.id === squadId ? nextTeam : candidate)) }
      }
      const member = createMember(draft, squadId, now, this.newId())
      const nextTeam = { ...team, updatedAt: now, members: [...team.members, member] }
      return { ...current, teams: current.teams.map(candidate => (candidate.id === squadId ? nextTeam : candidate)) }
    })
    return document.teams.find(candidate => candidate.id === squadId)
  }

  deleteMember(squadId, memberId) {
    if (!isId(squadId) || !isId(memberId)) {
      throw new AgentsError('invalid-request', 'a squad id and a member id must both be non-blank strings of at most 200 characters')
    }
    const now = this.now()
    this.ledger.write(current => {
      const team = current.teams.find(candidate => candidate.id === squadId)
      if (team === undefined) throw new AgentsError('team-not-found', 'no squad has the id "' + squadId + '"')
      if (!team.members.some(member => member.id === memberId)) {
        throw new AgentsError('member-not-found', 'no member has the id "' + memberId + '" in squad "' + team.name + '"')
      }
      const nextTeam = { ...team, updatedAt: now, members: team.members.filter(member => member.id !== memberId) }
      return { ...current, teams: current.teams.map(candidate => (candidate.id === squadId ? nextTeam : candidate)) }
    })
  }
}
