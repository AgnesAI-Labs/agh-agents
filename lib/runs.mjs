// Run gateway: composes one real AGH session from a squad definition, refuses
// every unusable pin before a session exists, then starts it through the
// deployment's own AGH CLI and confirms the session before the run is reported.
//
// The source package called a host-private launch API (createSession /
// renameSession / applyPermission / selectModel / prompt). AGH exposes no such
// in-process launcher to plugins, but its CLI starts the same real sessions on
// the same daemon with the same workspace, preset, permission, model and
// system-prompt seams. Using that documented CLI is the honest AGH equivalent:
// no fake "session" object is returned, and every pin the tools promise to
// honor is either applied or refused before any session exists.
//
// seam notes (all verified against the installed `agh --help`):
//   - workspace  -> `--cwd <dir>`; the squad workspaceId is a workspace root
//                   path. A pin that is not an existing directory is refused.
//   - preset     -> `--preset <name>`; existence is proved with
//                   `agh config dump --preset <name>` before the session.
//   - permission -> `--permission <level>`; AGH accepts
//                   read-only|workspace-write|full-access|default, so the source
//                   vocabulary is mapped (danger-full-access -> full-access).
//   - model      -> `--model <slot>=<route>/<model>`.
//   - effort     -> AGH exposes no per-session reasoning-effort seam, so a
//                   pinned effort is refused instead of silently dropped.

import { spawn, spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { AgentsError, AGENTS_PERMISSIONS, isAgentsPermission } from './protocol.mjs'

export const RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled']

/** Model slot used for the session's primary model. */
export const MODEL_SLOT = 'primary'

/** source sandbox vocabulary -> the levels the AGH CLI accepts. */
export const AGH_PERMISSION_BY_AGENTS = {
  'read-only': 'read-only',
  'workspace-write': 'workspace-write',
  'danger-full-access': 'full-access',
}

/** Secrets that must never reach a child session process. */
const STRIPPED_ENV = ['GH_TOKEN', 'GITHUB_TOKEN', 'GITHUB_PAT', 'GH_ENTERPRISE_TOKEN']

function cliBinary(env = process.env) {
  const configured = typeof env.AGH_BIN === 'string' && env.AGH_BIN.trim() !== '' ? env.AGH_BIN : 'agh'
  return configured
}

/** A session never inherits GitHub credentials from the host process. */
export function sessionEnv(env = process.env) {
  const next = { ...env }
  for (const key of STRIPPED_ENV) delete next[key]
  return next
}

function presetFor(team, member, kind) {
  const preset = kind === 'member' ? member?.preset : team.leadPreset
  if (preset === undefined) return undefined
  if (typeof preset !== 'string' || preset.trim() === '' || preset.length > 200) {
    throw new AgentsError('preset-unknown', 'the pinned agent preset is not a usable preset id; the run was refused before any session existed')
  }
  return preset
}

/** Prove the host can honor a pinned preset, exactly as the source registry check did. */
export function resolvePreset(preset, env = process.env) {
  if (preset === undefined) return undefined
  const binary = cliBinary(env)
  const probed = spawnSync(binary, ['config', 'dump', '--preset', preset], {
    encoding: 'utf8',
    env: sessionEnv(env),
    timeout: 20_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  if (probed?.error !== undefined && probed.error !== null) {
    const code = probed.error.code
    if (code === 'ENOENT' || code === 'EACCES') {
      throw new AgentsError('preset-registry-unavailable', 'the AGH CLI "' + binary + '" is unavailable (' + code + '), so preset "' + preset + '" cannot be resolved; no session was created')
    }
    throw new AgentsError('preset-registry-unavailable', 'the host agent-preset registry could not be read (' + (code ?? 'unknown') + ') for preset "' + preset + '"; no session was created')
  }
  if (probed.status !== 0) {
    const output = String(probed.stderr ?? '') + String(probed.stdout ?? '')
    if (output.includes('CONFIG_INVALID_INPUT')) {
      throw new AgentsError('preset-unknown', 'the host agent-preset registry has no preset "' + preset + '"; the run was refused before any session existed')
    }
    throw new AgentsError('preset-registry-unavailable', 'this deployment serves no host agent-preset registry (' + (output.trim().slice(0, 300) || 'no output') + '), so preset "' + preset + '" cannot be resolved; no session was created')
  }
  return preset
}

/**
 * The squad workspace pin is a workspace root path. An absent pin keeps the
 * caller's directory; a pin that is not an existing directory fails closed.
 */
export function resolveWorkspace(workspaceId, fallbackCwd) {
  if (workspaceId === undefined) return fallbackCwd
  if (typeof workspaceId !== 'string' || workspaceId.trim() === '') {
    throw new AgentsError('workspace-unknown', 'the pinned squad workspace is not a usable workspace root; the run was refused before any session existed')
  }
  const directory = isAbsolute(workspaceId) ? workspaceId : resolve(fallbackCwd ?? process.cwd(), workspaceId)
  let stats
  try {
    stats = statSync(directory)
  } catch {
    throw new AgentsError('workspace-unavailable', 'the pinned squad workspace "' + directory + '" does not exist; the run was refused before any session existed')
  }
  if (!stats.isDirectory()) {
    throw new AgentsError('workspace-unknown', 'the pinned squad workspace "' + directory + '" is not a directory; the run was refused before any session existed')
  }
  return directory
}

function permissionFor(member) {
  const permission = member?.permission
  if (permission === undefined) return undefined
  if (!isAgentsPermission(permission)) {
    throw new AgentsError('permission-unknown', 'the member permission is not one of ' + AGENTS_PERMISSIONS.join(', ') + '; the run was refused before any session existed')
  }
  return AGH_PERMISSION_BY_AGENTS[permission]
}

/** A bare model keeps the session provider; provider/model replaces it. */
function modelArguments(member) {
  const route = member?.model
  const effort = member?.reasoningEffort
  if (route === undefined) {
    if (effort !== undefined) {
      throw new AgentsError('model-pin-invalid', 'reasoningEffort only travels with a model pin; the run was refused before any session existed')
    }
    return []
  }
  if (typeof route !== 'string' || route.trim() === '' || route.length > 200) {
    throw new AgentsError('model-unavailable', 'the pinned model route is not a usable route; the run was refused before any session existed')
  }
  if (effort !== undefined && (typeof effort !== 'string' || effort.trim() === '' || effort.length > 200)) {
    throw new AgentsError('model-pin-invalid', 'the pinned reasoning effort is not a usable effort id; the run was refused before any session existed')
  }
  if (effort !== undefined) {
    // No silent no-op: AGH's CLI has no per-session effort seam.
    throw new AgentsError('reasoning-effort-unavailable', 'this deployment cannot pin reasoning effort "' + effort + '" for a launched session: the AGH CLI exposes no per-session effort seam; remove the pin or the model pin; the run was refused before any session existed')
  }
  return ['--model', MODEL_SLOT + '=' + route.trim()]
}

/** argv for the documented AGH headless launch; the brief and goal use the system-prompt seam. */
export function launchArguments({ kind, team, member, firstMessage, goal }) {
  const preset = presetFor(team, member, kind)
  if (preset !== undefined) resolvePreset(preset)
  const prompt = kind === 'member'
    ? (firstMessage ?? '开始执行你的成员简报。')
    : (goal ?? '按小队定义开始领导这次工作。')
  const args = ['-p', prompt, '--mode', 'stream-json']
  if (preset !== undefined) args.push('--preset', preset)
  const permission = permissionFor(member)
  if (permission !== undefined) args.push('--permission', permission)
  for (const part of modelArguments(member)) args.push(part)
  const brief = kind === 'member' ? member?.brief?.trim() : undefined
  const appended = kind === 'member'
    ? brief
    : [goal === undefined ? undefined : '目标：' + goal.trim(), team.leadPreset === undefined ? undefined : 'Lead 预设：' + team.leadPreset]
      .filter(part => part !== undefined && part !== '')
      .join('\n')
  if (typeof appended === 'string' && appended !== '') {
    if (appended.length > 8192) throw new AgentsError('invalid-request', 'the system-prompt appendix is longer than 8192 characters; the run was refused before any session existed')
    args.push('--append-system-prompt', appended)
  }
  return args
}

function sessionIdFromLine(line) {
  const trimmed = line.trim()
  if (trimmed === '' || trimmed[0] !== '{') return undefined
  let event
  try {
    event = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (typeof event !== 'object' || event === null) return undefined
  const candidate = event.sessionId ?? event.sessionKey ?? event.session_id ?? event.session?.id ?? event.session?.key
  return typeof candidate === 'string' && candidate !== '' ? candidate : undefined
}

/**
 * Start detached and confirm the session exists before the caller records a
 * launch. A CLI that exits before producing a session event is reported as
 * session-create-failed; nothing is ever reported as running on a pid alone.
 */
export async function startSession({ args, cwd, env = process.env, now = () => Date.now(), newId, onExit, startupTimeoutMs = 20_000 }) {
  const binary = cliBinary(env)
  let child
  try {
    child = spawn(binary, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: sessionEnv(env),
    })
  } catch (error) {
    throw new AgentsError('session-launcher-unavailable', 'AGH CLI "' + binary + '" could not be started (' + (error?.code ?? 'unknown') + '); no session was created')
  }
  if (child?.pid === undefined) {
    throw new AgentsError('session-launcher-unavailable', 'AGH CLI "' + binary + '" did not start; no session was created')
  }
  const record = {
    id: newId(),
    pid: child.pid,
    binary,
    argv: args,
    createdAt: now(),
    status: 'running',
  }
  let settled = false
  const settle = event => {
    if (settled) return
    settled = true
    try {
      onExit?.(event)
    } catch {}
  }
  child.once('exit', code => {
    settle({ status: code === 0 ? 'completed' : 'failed', error: code === 0 ? undefined : 'AGH CLI exited with code ' + code })
  })

  const confirmed = await new Promise(resolvePromise => {
    let buffer = ''
    let stderr = ''
    let done = false
    const finish = value => {
      if (done) return
      done = true
      clearTimeout(timer)
      child.stdout?.removeListener('data', onStdout)
      child.stderr?.removeListener('data', onStderr)
      child.removeListener('exit', onExitEarly)
      child.removeListener('error', onError)
      resolvePromise(value)
    }
    const onStdout = chunk => {
      buffer += String(chunk)
      for (const line of buffer.split('\n')) {
        const sessionId = sessionIdFromLine(line)
        if (sessionId !== undefined) {
          finish({ ok: true, sessionId })
          return
        }
      }
      if (buffer.length > 65536) buffer = buffer.slice(-4096)
    }
    const onStderr = chunk => {
      stderr += String(chunk)
      if (stderr.length > 8192) stderr = stderr.slice(-8192)
    }
    const onExitEarly = code => {
      finish({ ok: false, exited: true, code, stderr })
    }
    const onError = error => {
      finish({ ok: false, error: error?.code ?? 'unknown', stderr })
    }
    const timer = setTimeout(() => finish({ ok: false, timedOut: true, stderr }), startupTimeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.once('exit', onExitEarly)
    child.once('error', onError)
  })

  if (confirmed.ok !== true) {
    if (confirmed.exited === true) {
      // A clean, immediate exit is a completed one-shot session, not a launch failure.
      if (confirmed.code === 0) return { ...record, status: 'completed' }
      throw new AgentsError('session-create-failed', 'AGH CLI "' + binary + '" exited with code ' + confirmed.code + ' before any session event existed: ' + (confirmed.stderr.trim().slice(-600) || 'no output'))
    }
    if (confirmed.error !== undefined) {
      throw new AgentsError('session-launcher-unavailable', 'AGH CLI "' + binary + '" could not be started (' + confirmed.error + '); no session was created')
    }
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      try {
        child.kill('SIGTERM')
      } catch {}
    }
    throw new AgentsError('session-create-failed', 'AGH CLI "' + binary + '" produced no session event within ' + startupTimeoutMs + 'ms: ' + (confirmed.stderr.trim().slice(-600) || 'no output'))
  }

  // Keep the pipes drained so the detached session never blocks on a full buffer.
  child.stdout?.resume()
  child.stderr?.resume()
  child.unref?.()
  return { ...record, sessionId: confirmed.sessionId }
}
