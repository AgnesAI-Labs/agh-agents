// Browser panel for the squad ledger. It reads the same in-process service the
// ten tools call, so squads, members and run history shown here are the exact
// records the model edits; the panel never writes definitions on its own.
import { useDocumentLanguage } from '@agnes/web-ui'
import { createElement as h, useEffect, useState, useSyncExternalStore } from 'react'

const title = { en: 'Agent squads', ru: 'Отряды агентов', zh: '智能体小队' }

function pick(language, table) {
  if (language === 'zh-CN') return table.zh
  if (language === 'ru') return table.ru
  return table.en
}

function SquadList({ ctx }) {
  const language = useDocumentLanguage()
  const readiness = useSyncExternalStore(ctx.session.readiness.subscribe, ctx.session.readiness.getSnapshot)
  const binding = useSyncExternalStore(ctx.availability.subscribe, ctx.availability.getSnapshot)
  const [state, setState] = useState()

  useEffect(() => {
    if (readiness.status !== 'ready' || binding?.availability !== 'active') return
    let live = true
    const current = () =>
      live && ctx.session.readiness.getSnapshot() === readiness && ctx.availability.getSnapshot() === binding
    if (!current()) return
    void ctx.agnes.services.call('agh.squads.panel', {}).then(
      (output) => {
        if (current()) setState({ readiness, binding, ok: true, output })
      },
      () => {
        if (current()) setState({ readiness, binding, ok: false })
      },
    )
    return () => {
      live = false
    }
  }, [ctx, readiness, binding])

  if (binding?.availability !== 'active') return null
  const heading = pick(language, title)
  let body
  if (readiness.status === 'no-session') body = pick(language, { en: 'Open a session to browse squads.', ru: 'Откройте сессию, чтобы просмотреть отряды.', zh: '打开会话后可浏览小队。' })
  else if (readiness.status === 'connecting') body = pick(language, { en: 'Waiting for the session…', ru: 'Ожидание сессии…', zh: '正在等待会话…' })
  else if (state?.ok !== true || state.readiness !== readiness || state.binding !== binding) body = pick(language, { en: 'Reading squads…', ru: 'Чтение отрядов…', zh: '正在读取小队…' })
  else {
    const squads = Array.isArray(state.output?.squads) ? state.output.squads : []
    const runs = Array.isArray(state.output?.runs) ? state.output.runs : []
    body = [
      h('p', { key: 'count' }, pick(language, { en: `${squads.length} squads, ${runs.length} runs`, ru: `${squads.length} отрядов, ${runs.length} запусков`, zh: `${squads.length} 个小队，${runs.length} 次运行` })),
      h('ul', { key: 'squads' }, squads.map((squad) =>
        h('li', { key: squad.id },
          h('strong', null, squad.name),
          ` — ${squad.memberCount} `,
          pick(language, { en: 'members', ru: 'участников', zh: '名成员' }),
          squad.workspaceId ? ` · ${squad.workspaceId}` : '',
        ),
      )),
      runs.length === 0
        ? h('p', { key: 'noruns' }, pick(language, { en: 'No runs recorded yet.', ru: 'Запусков пока нет.', zh: '还没有运行记录。' }))
        : h('ul', { key: 'runs' }, runs.slice(-10).reverse().map((run) =>
            h('li', { key: run.id }, `${run.kind} · ${run.status} · ${run.id}`),
          )),
    ]
  }
  return h('section', { 'aria-label': heading }, h('h2', null, heading), body)
}

export function apply(ctx) {
  ctx.homeEntries.register({
    id: 'squads-panel',
    icon: 'plugin',
    titleKey: 'Agent squads',
    order: 0,
    placement: 'secondary',
    component: () => h(SquadList, { ctx }),
  })
}
