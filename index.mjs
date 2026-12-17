// AGH community plugin: agent squads.
//
// The source package was a Web GUI panel plus a host half. This conversion
// keeps the squad definition domain (one ledger of squads and members with
// preset, permission, model pin, reasoning effort and brief) and both halves
// of the source experience: the ten model-facing tools plus a run-history
// tool, a browser panel registered through agnes.clientDescriptors, and the
// documented AGH CLI session launch for a member or a squad Lead.
//
// The source called a host-private in-process launcher. AGH exposes no such
// plugin API, but its own CLI starts the same real sessions on the same
// daemon with the same preset, permission, model and system-prompt seams;
// the run gateway uses that path and records every run.

import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { AgentsError, isAgentsError, isId, parseMemberDraft, parseSquadDraft } from './lib/protocol.mjs'
import { Ledger } from './lib/ledger.mjs'
import { SquadService } from './lib/service.mjs'
import { AGH_PERMISSION_BY_AGENTS, launchArguments, resolveWorkspace, startSession } from './lib/runs.mjs'

const Kind = Symbol.for('TypeBox.Kind')
const Optional = Symbol.for('TypeBox.Optional')

const PERMISSION_HINT = 'one of read-only, workspace-write or danger-full-access'

function stringSchema(description, extra = {}) {
  return { [Kind]: 'String', type: 'string', description, ...extra }
}

function optionalStringSchema(description, extra = {}) {
  return { [Kind]: 'String', type: 'string', description, ...extra, [Optional]: true }
}

function objectSchema(properties, required = []) {
  return { [Kind]: 'Object', type: 'object', properties, required, additionalProperties: false }
}

const MEMBER_PROPERTIES = {
  name: stringSchema('成员显示名，不能为空。'),
  preset: optionalStringSchema('该成员会话使用的智能体预设 id。'),
  permission: optionalStringSchema('成员会话在第一步之前套用的权限预设：' + PERMISSION_HINT + '。'),
  model: optionalStringSchema('模型路由，写成 provider/model，或只写模型 id。'),
  reasoningEffort: optionalStringSchema('模型锁定对应的推理强度 id；只随模型锁定一起生效。'),
  brief: optionalStringSchema('成员级简报，会进入该成员会话的系统提示。'),
}

function readOnlyMeta() {
  return { isReadOnly: true, isDestructive: false, isConcurrencySafe: true, isOpenWorld: false }
}

function writeMeta() {
  return { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: false }
}

function destructiveMeta() {
  return { isReadOnly: false, isDestructive: true, isConcurrencySafe: false, isOpenWorld: false }
}

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] }
}

function failure(error) {
  if (isAgentsError(error)) return text({ ok: false, code: error.code, message: error.message })
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, code: 'internal-error', message }, null, 2) }], isError: true }
}

function refused(code, message) {
  return { ok: false, code, message }
}

function invalidId(what) {
  return refused('invalid-request', what + ': every id must be a non-blank string of at most 200 characters')
}

function merged(next, current) {
  return next === '' ? undefined : next === undefined ? current : next
}

/** Read at use time: the ledger root is the deployment's own state directory. */
function agentsHomeDirectory(env = process.env) {
  const home = typeof env.AGH_HOME === 'string' && env.AGH_HOME.trim() !== '' ? env.AGH_HOME : join(homedir(), '.agh')
  return join(home, 'agh-agents')
}

export { agentsHomeDirectory }

function memberSummary(member) {
  return {
    id: member.id,
    name: member.name,
    ...(member.preset === undefined ? {} : { preset: member.preset }),
    ...(member.permission === undefined ? {} : { permission: member.permission }),
    ...(member.model === undefined ? {} : { model: member.model }),
    ...(member.reasoningEffort === undefined ? {} : { reasoningEffort: member.reasoningEffort }),
  }
}

function squadSummary(team) {
  return {
    id: team.id,
    name: team.name,
    ...(team.description === undefined ? {} : { description: team.description }),
    ...(team.workspaceId === undefined ? {} : { workspaceId: team.workspaceId }),
    ...(team.leadPreset === undefined ? {} : { leadPreset: team.leadPreset }),
    memberCount: team.members.length,
    members: team.members.map(memberSummary),
  }
}

const SQUADS_LIST = {
  name: 'squads_list',
  description:
    '列出宿主保存的每个小队定义，以及成员的围墙与各自锁定值。只读且免费。要看某一个小队的完整定义（含此处不重复的成员简报）请用 squads_read。',
  parameters: objectSchema({}, []),
  meta: readOnlyMeta(),
  async execute() {
    try {
      const state = service().stateView()
      return text({ ok: true, squads: state.teams.map(squadSummary) })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_READ = {
  name: 'squads_read',
  description: '读取一个小队的完整定义：身份、工作区与 Lead 预设、时间戳，以及每个成员的简报。只读且免费。在局部更新之前先调用它，这样被省略的字段是已知的而不是猜的。',
  parameters: objectSchema({ squadId: stringSchema('小队 id，即 squads_list 报告的值。必填。') }, ['squadId']),
  meta: readOnlyMeta(),
  async execute(args) {
    const squadId = args?.squadId
    if (!isId(squadId)) return text(invalidId('squads_read 只接受一个小队'))
    try {
      const team = service().stateView().teams.find(candidate => candidate.id === squadId)
      if (team === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      return text({ ok: true, squad: team })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_CREATE = {
  name: 'squads_create',
  description:
    '创建一个小队定义，可在同一次调用里带上成员。小队是可复用的名册而不是运行中的团队：在调用 squads_run_member 或 squads_run_squad 之前什么都不会执行。整个请求在写入台账之前校验完毕，被拒绝的成员不会留下半成品小队。',
  parameters: objectSchema(
    {
      name: stringSchema('小队名称；不能为空，并会作为该小队启动的每个会话标题前缀。'),
      description: optionalStringSchema('小队用途，显示在面板里。'),
      workspaceId: optionalStringSchema('该小队每次运行落地的工作区 id。可选：不锁定时运行在宿主默认会话目录。'),
      leadPreset: optionalStringSchema('整队运行时用来组成 Lead 会话的智能体预设 id。'),
      members: {
        [Kind]: 'Array',
        type: 'array',
        description: '同一次调用里添加的成员定义，按名册顺序。',
        [Optional]: true,
        items: objectSchema(MEMBER_PROPERTIES, ['name']),
      },
    },
    ['name'],
  ),
  meta: writeMeta(),
  async execute(args) {
    const body = parseSquadDraft({
      name: args?.name,
      ...(args?.description === undefined ? {} : { description: args.description }),
      ...(args?.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }),
      ...(args?.leadPreset === undefined ? {} : { leadPreset: args.leadPreset }),
    })
    if (body === undefined) return text(refused('invalid-request', '小队草稿不是可用的定义：名称不能为空，且每个文本字段都不超过上限'))
    const members = []
    for (const candidate of args?.members ?? []) {
      const member = parseMemberDraft(candidate)
      if (member === undefined) {
        return text(refused('invalid-request', '成员 "' + candidate?.name + '" 不是可用的定义：名称不能为空，权限必须是三种沙箱模式之一，且每个文本字段都不超过上限'))
      }
      members.push(member)
    }
    try {
      const store = service()
      let team = store.saveSquad(body)
      for (const member of members) team = store.saveMember(team.id, member)
      return text({ ok: true, squad: team })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_UPDATE = {
  name: 'squads_update',
  description:
    '修改一个小队定义。局部合并：本次调用省略的字段保持小队现有值，空字符串清除可选字段。名称不能为空。成员通过 squad_member_add、squad_member_update 与 squad_member_remove 修改，不在这里。',
  parameters: objectSchema(
    {
      squadId: stringSchema('要修改的小队 id。必填。'),
      name: optionalStringSchema('新的名称；不能为空。'),
      description: optionalStringSchema('新的用途说明；空字符串清除它。'),
      workspaceId: optionalStringSchema('新的工作区 id；空字符串清除它，未锁定的运行在宿主默认会话目录。'),
      leadPreset: optionalStringSchema('新的 Lead 智能体预设 id；空字符串清除它。'),
    },
    ['squadId'],
  ),
  meta: writeMeta(),
  async execute(args) {
    const squadId = args?.squadId
    if (!isId(squadId)) return text(invalidId('squads_update 只接受一个小队'))
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      const body = parseSquadDraft({
        id: current.id,
        name: args?.name === undefined ? current.name : args.name,
        description: merged(args?.description, current.description),
        workspaceId: merged(args?.workspaceId, current.workspaceId),
        leadPreset: merged(args?.leadPreset, current.leadPreset),
        ...(current.order === undefined ? {} : { order: current.order }),
      })
      if (body === undefined) return text(refused('invalid-request', '小队更新不是可用的定义：名称不能为空，且每个文本字段都不超过上限'))
      return text({ ok: true, squad: store.saveSquad(body) })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_DELETE = {
  name: 'squads_delete',
  description:
    '删除一个小队定义以及它持有的全部成员。破坏性且不可恢复：只有在用户确认之后再传 confirm: true。运行历史保留，因为它记录的是宿主打开过的会话而不是定义的一部分。回复会给出被删除对象的名称。',
  parameters: objectSchema(
    {
      squadId: stringSchema('要删除的小队 id。必填。'),
      confirm: { [Kind]: 'Boolean', type: 'boolean', description: '必须正好是 true；其他值会在台账被触碰之前被拒绝。' },
    },
    ['squadId'],
  ),
  meta: destructiveMeta(),
  async execute(args) {
    if (args?.confirm !== true) return text(refused('invalid-request', 'squads_delete 会删除小队定义；用户确认删除后再传 confirm: true'))
    const squadId = args?.squadId
    if (!isId(squadId)) return text(invalidId('squads_delete 只接受一个小队'))
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      store.deleteSquad(squadId)
      return text({ ok: true, deleted: { id: current.id, name: current.name } })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUAD_MEMBER_ADD = {
  name: 'squad_member_add',
  description:
    '向一个小队添加一个成员定义。这里不执行任何东西：该成员通过 squads_run_member 才可运行，整队运行由小队的 Lead 预设组成 Lead，而不是由这个成员。回复带上保存后的小队、新成员以及宿主铸出的 id。',
  parameters: objectSchema({ squadId: stringSchema('要添加成员的小队。必填。'), ...MEMBER_PROPERTIES }, ['squadId', 'name']),
  meta: writeMeta(),
  async execute(args) {
    const squadId = args?.squadId
    if (!isId(squadId)) return text(invalidId('squad_member_add 只接受一个小队'))
    const member = parseMemberDraft({
      name: args?.name,
      ...(args?.preset === undefined ? {} : { preset: args.preset }),
      ...(args?.permission === undefined ? {} : { permission: args.permission }),
      ...(args?.model === undefined ? {} : { model: args.model }),
      ...(args?.reasoningEffort === undefined ? {} : { reasoningEffort: args.reasoningEffort }),
      ...(args?.brief === undefined ? {} : { brief: args.brief }),
    })
    if (member === undefined) return text(refused('invalid-request', '成员草稿不是可用的定义：名称不能为空，权限必须是三种沙箱模式之一，且每个文本字段都不超过上限'))
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      const known = new Set(current.members.map(existing => existing.id))
      const saved = store.saveMember(squadId, member)
      const added = saved.members.find(existing => !known.has(existing.id))
      if (added === undefined) throw new Error('宿主没有为 squad_member_add 保存任何成员行')
      return text({ ok: true, squad: saved, member: memberSummary(added) })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUAD_MEMBER_UPDATE = {
  name: 'squad_member_update',
  description:
    '修改某个小队的一个成员定义。局部合并：本次调用省略的字段保持成员现有值，空字符串清除可选字段（包括权限锁定）。名称不能为空。成员不能移动到另一个小队，请删除后添加。',
  parameters: objectSchema(
    {
      squadId: stringSchema('成员所属的小队。必填。'),
      memberId: stringSchema('成员 id，即 squads_read 报告的值。必填。'),
      name: optionalStringSchema('新的显示名；不能为空。'),
      preset: optionalStringSchema('新的智能体预设 id；空字符串清除它。'),
      permission: optionalStringSchema('新的权限预设，' + PERMISSION_HINT + '；空字符串清除该锁定。'),
      model: optionalStringSchema('新的模型路由；空字符串清除它。'),
      reasoningEffort: optionalStringSchema('新的推理强度 id；空字符串清除它。'),
      brief: optionalStringSchema('新的成员简报；空字符串清除它。'),
    },
    ['squadId', 'memberId'],
  ),
  meta: writeMeta(),
  async execute(args) {
    const squadId = args?.squadId
    const memberId = args?.memberId
    if (!isId(squadId) || !isId(memberId)) return text(invalidId('squad_member_update 只接受一个小队里的一个成员'))
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      const member = current.members.find(candidate => candidate.id === memberId)
      if (member === undefined) return text(refused('member-not-found', '小队 "' + current.name + '" 里没有 id 为 "' + memberId + '" 的成员'))
      const body = parseMemberDraft({
        id: member.id,
        name: args?.name === undefined ? member.name : args.name,
        preset: merged(args?.preset, member.preset),
        permission: merged(args?.permission, member.permission),
        model: merged(args?.model, member.model),
        reasoningEffort: merged(args?.reasoningEffort, member.reasoningEffort),
        brief: merged(args?.brief, member.brief),
      })
      if (body === undefined) return text(refused('invalid-request', '成员更新不是可用的定义：名称不能为空，权限必须是三种沙箱模式之一，且每个文本字段都不超过上限'))
      const saved = store.saveMember(squadId, body)
      const updated = saved.members.find(candidate => candidate.id === member.id)
      if (updated === undefined) throw new Error('宿主没有返回它刚更新的成员行')
      return text({ ok: true, squad: saved, member: memberSummary(updated) })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUAD_MEMBER_REMOVE = {
  name: 'squad_member_remove',
  description:
    '删除某个小队的一个成员定义。破坏性且不可恢复：只有在用户确认之后再传 confirm: true。小队本身与它的运行历史都保留，回复会给出被删除成员的名字。',
  parameters: objectSchema(
    {
      squadId: stringSchema('成员所属的小队。必填。'),
      memberId: stringSchema('要删除的成员 id。必填。'),
      confirm: { [Kind]: 'Boolean', type: 'boolean', description: '必须正好是 true；其他值会在台账被触碰之前被拒绝。' },
    },
    ['squadId', 'memberId'],
  ),
  meta: destructiveMeta(),
  async execute(args) {
    if (args?.confirm !== true) return text(refused('invalid-request', 'squad_member_remove 会删除成员定义；用户确认删除后再传 confirm: true'))
    const squadId = args?.squadId
    const memberId = args?.memberId
    if (!isId(squadId) || !isId(memberId)) return text(invalidId('squad_member_remove 只接受一个小队里的一个成员'))
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      const member = current.members.find(candidate => candidate.id === memberId)
      if (member === undefined) return text(refused('member-not-found', '小队 "' + current.name + '" 里没有 id 为 "' + memberId + '" 的成员'))
      store.deleteMember(squadId, memberId)
      return text({ ok: true, deleted: { id: member.id, name: member.name, squadId } })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_RUN_MEMBER = {
  name: 'squads_run_member',
  description:
    '为某个小队的一个成员启动一个真实 AGH 会话并记录这次运行。这不是免费的：它会创建会话并消耗 API 配额。启动前会失败关闭地检查：锁定的工作区必须是已存在的目录、锁定的智能体预设必须能被宿主解析、成员权限会被映射到 AGH 的权限级别、成员锁定的模型路由必须可用；成员的推理强度在本部署没有对应的会话语义，因此锁定推理强度会被明确拒绝而不是静默丢弃。成员的简报通过系统提示（--append-system-prompt）进入会话，因此 firstMessage 只会是第一条用户消息。运行记录先写入台账再启动会话：启动失败时该记录被标记为 failed 并返回 session-create-failed 或 session-launcher-unavailable，且只有在 CLI 确认会话事件之后才报告 running。',
  parameters: objectSchema(
    {
      squadId: stringSchema('成员所属的小队。必填。'),
      memberId: stringSchema('要启动的成员 id。必填。'),
      firstMessage: optionalStringSchema('在新会话上排队的可选第一条用户消息。省略则发送一条开始执行的提示。'),
    },
    ['squadId', 'memberId'],
  ),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  async execute(args, toolCtx) {
    const squadId = args?.squadId
    const memberId = args?.memberId
    if (!isId(squadId) || !isId(memberId)) return text(invalidId('squads_run_member 只接受一个小队里的一个成员'))
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      const member = current.members.find(candidate => candidate.id === memberId)
      if (member === undefined) return text(refused('member-not-found', '小队 "' + current.name + '" 里没有 id 为 "' + memberId + '" 的成员'))
      const argv = launchArguments({ kind: 'member', team: current, member, firstMessage: args?.firstMessage })
      const workspace = resolveWorkspace(current.workspaceId, toolCtx?.cwd ?? process.cwd())
      argv.push('--cwd', workspace)
      const runId = store.newId()
      const createdAt = Date.now()
      // The record exists before the session does, so a ledger failure leaves no live session.
      store.recordRun({
        id: runId,
        teamId: current.id,
        memberId: member.id,
        kind: 'member',
        status: 'running',
        workspace,
        preset: member.preset,
        permission: member.permission === undefined ? undefined : AGH_PERMISSION_BY_AGENTS[member.permission],
        effort: member.reasoningEffort,
        model: member.model,
        firstMessage: args?.firstMessage,
        createdAt,
        updatedAt: createdAt,
      })
      let started
      try {
        started = await startSession({
          args: argv,
          cwd: workspace,
          newId: () => runId,
          onExit: event => {
            try {
              store.finishRun(runId, event.status, event.error)
            } catch {}
          },
        })
      } catch (error) {
        try {
          store.finishRun(runId, 'failed', error instanceof Error ? error.message : String(error))
        } catch {}
        throw error
      }
      const run = started.status === 'running'
        ? store.attachRun(runId, { pid: started.pid, binary: started.binary, argv: started.argv, sessionId: started.sessionId })
        : store.attachRun(runId, { status: started.status, binary: started.binary, argv: started.argv })
      return text({ ok: true, run })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_RUN_SQUAD = {
  name: 'squads_run_squad',
  description:
    '为整个小队启动 Lead 会话并记录这次运行。这不是免费的：它会创建会话并消耗 API 配额，随后 Lead 会通过它组成的团队工作。目标与 Lead 预设通过小队系统提示（--append-system-prompt）传达，而不是作为第一条消息，因此 Lead 把它读作自己的章程。启动前会失败关闭地检查：锁定的工作区必须是已存在的目录、Lead 预设必须能被宿主解析，否则在任何会话存在之前就拒绝运行。运行记录先写入台账再启动会话；启动失败时该记录被标记为 failed 并返回 session-create-failed 或 session-launcher-unavailable。',
  parameters: objectSchema(
    {
      squadId: stringSchema('要领导的小队。必填。'),
      goal: optionalStringSchema('小队必须达成的目标，由小队上下文承载。省略则 Lead 没有声明的目标。', { maxLength: 4000 }),
    },
    ['squadId'],
  ),
  meta: { isReadOnly: false, isDestructive: false, isConcurrencySafe: false, isOpenWorld: true },
  async execute(args, toolCtx) {
    const squadId = args?.squadId
    if (!isId(squadId)) return text(invalidId('squads_run_squad 只接受一个小队'))
    if (args?.goal !== undefined && (typeof args.goal !== 'string' || args.goal.length > 4000)) {
      return text(refused('invalid-request', '目标最多 4000 个字符'))
    }
    try {
      const store = service()
      const current = store.stateView().teams.find(candidate => candidate.id === squadId)
      if (current === undefined) return text(refused('team-not-found', '没有 id 为 "' + squadId + '" 的小队'))
      const argv = launchArguments({ kind: 'squad', team: current, goal: args?.goal })
      const workspace = resolveWorkspace(current.workspaceId, toolCtx?.cwd ?? process.cwd())
      argv.push('--cwd', workspace)
      const runId = store.newId()
      const createdAt = Date.now()
      store.recordRun({
        id: runId,
        teamId: current.id,
        kind: 'squad',
        status: 'running',
        workspace,
        preset: current.leadPreset,
        goal: args?.goal,
        createdAt,
        updatedAt: createdAt,
      })
      let started
      try {
        started = await startSession({
          args: argv,
          cwd: workspace,
          newId: () => runId,
          onExit: event => {
            try {
              store.finishRun(runId, event.status, event.error)
            } catch {}
          },
        })
      } catch (error) {
        try {
          store.finishRun(runId, 'failed', error instanceof Error ? error.message : String(error))
        } catch {}
        throw error
      }
      const run = started.status === 'running'
        ? store.attachRun(runId, { pid: started.pid, binary: started.binary, argv: started.argv, sessionId: started.sessionId })
        : store.attachRun(runId, { status: started.status, binary: started.binary, argv: started.argv })
      return text({ ok: true, run })
    } catch (error) {
      return failure(error)
    }
  },
}

const SQUADS_RUNS = {
  name: 'squads_runs',
  description: '列出最近的小队运行记录（成员或整队 Lead）、它们的启动参数、pid 与状态。只读且免费；面板读取同一份记录。',
  parameters: objectSchema({ squadId: optionalStringSchema('只看某个小队的运行记录。') }, []),
  meta: readOnlyMeta(),
  async execute(args) {
    try {
      const runs = service().stateView().runs
      const filtered = args?.squadId === undefined ? runs : runs.filter(run => run.teamId === args.squadId)
      return text({ ok: true, runs: filtered.slice(0, 50) })
    } catch (error) {
      return failure(error)
    }
  },
}

let serviceInstance

function service() {
  if (serviceInstance === undefined) {
    serviceInstance = new SquadService({ ledger: new Ledger({ dir: agentsHomeDirectory() }) })
  }
  return serviceInstance
}

const SKILL_PATH = new URL('./SKILL.md', import.meta.url)

/** Host-side entry: the ten squad tools plus one bundled skill that explains them. */
export const main = {
  inject: ['tools', 'skills', 'services'],
  apply(ctx) {
    const tools = [
      SQUADS_LIST,
      SQUADS_READ,
      SQUADS_CREATE,
      SQUADS_UPDATE,
      SQUADS_DELETE,
      SQUAD_MEMBER_ADD,
      SQUAD_MEMBER_UPDATE,
      SQUAD_MEMBER_REMOVE,
      SQUADS_RUN_MEMBER,
      SQUADS_RUN_SQUAD,
      SQUADS_RUNS,
    ]
    for (const tool of tools) ctx.tools.register(tool)
    // The browser panel reads the exact same service state through one query.
    if (ctx.services !== undefined && typeof ctx.services.register === 'function') {
      ctx.services.register({
        name: 'agh.squads.panel',
        kind: 'query',
        scope: 'session',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: {
          type: 'object',
          properties: {
            squads: { type: 'array' },
            runs: { type: 'array' },
          },
          required: ['squads', 'runs'],
          additionalProperties: false,
        },
        timeoutMs: 1000,
        maxResultBytes: 262144,
        handler() {
          const state = service().stateView()
          return { squads: state.teams.map(squadSummary), runs: state.runs.slice(0, 50) }
        },
      })
    }
    if (ctx.skills !== undefined && typeof ctx.skills.register === 'function') {
      ctx.skills.register({
        name: 'agent-squads',
        description: '维护智能体小队定义与运行：小队与成员的增删改查、局部合并、确认删除、真实会话启动与运行历史。',
        body: readFileSync(SKILL_PATH, 'utf8'),
      })
    }
  },
}
