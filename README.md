# agh-agents

智能体小队定义台账：可复用的小队与成员定义（智能体预设、权限、模型锁定、推理强度、成员简报），以一组工具暴露给任意会话。

## 转换范围

上游包是一个 GUI 面板加一个宿主半边：面板、HTTP 路由、设置卡片与客户端插槽属于那个 GUI 的宿主。可独立成立的部分是**小队定义域**：一份台账，加上局部合并、确认删除、稳定失败码这些规则。本包保留这套域逻辑，暴露上游声明的十个模型侧工具加一个运行历史工具；工具在进程内调用同一服务，并通过注册的面板查询共享同一份状态。

上游两个启动真实会话的工具改用 AGH 自己的无头 CLI 启动真实会话：成员的简报与整队目标走 `--append-system-prompt`，预设、工作区、权限与模型锁定分别走 `--preset`、`--cwd`、`--permission`、`--model`；运行记录在台账中持久化并可查询。每个锁定项都在任何会话存在之前校验并失败关闭：`workspaceId` 必须是已存在的目录（`workspace-unavailable` / `workspace-unknown`），预设先用 `agh config dump --preset` 证实（`preset-registry-unavailable` / `preset-unknown`），成员权限按 `read-only`→`read-only`、`workspace-write`→`workspace-write`、`danger-full-access`→`full-access` 映射到 CLI 的取值。推理强度只随模型锁定生效；本部署的 CLI 没有会话语义上的推理强度入口，因此锁定推理强度会以 `reasoning-effort-unavailable` 明确拒绝，而不是静默丢弃。运行记录先写入台账再启动会话：启动失败时该记录被标记为 `failed`，且只有在 CLI 输出会话事件后才报告 `running`（失败码 `session-create-failed` / `session-launcher-unavailable`）。

## 工具

| 工具 | 输入 | 成功值 |
| --- | --- | --- |
| `squads_list` | `{}` | `{ ok: true, squads }`，每个小队带成员数与紧凑名册 |
| `squads_read` | `{ squadId }` | `{ ok: true, squad }`，完整定义（含简报与时间戳） |
| `squads_create` | `{ name, description?, workspaceId?, leadPreset?, members? }` | `{ ok: true, squad }` |
| `squads_update` | `{ squadId, name?, description?, workspaceId?, leadPreset? }` | `{ ok: true, squad }` |
| `squads_delete` | `{ squadId, confirm: true }` | `{ ok: true, deleted: { id, name } }` |
| `squad_member_add` | `{ squadId, name, preset?, permission?, model?, reasoningEffort?, brief? }` | `{ ok: true, squad, member }` |
| `squad_member_update` | `{ squadId, memberId, name?, preset?, permission?, model?, reasoningEffort?, brief? }` | `{ ok: true, squad, member }` |
| `squad_member_remove` | `{ squadId, memberId, confirm: true }` | `{ ok: true, deleted: { id, name, squadId } }` |
| `squads_run_member` | `{ squadId, memberId, firstMessage? }` | `{ ok: true, run }`（真实会话，简报走系统提示） |
| `squads_run_squad` | `{ squadId, goal? }` | `{ ok: true, run }`（真实 Lead 会话，目标走系统提示） |

| `squads_runs` | `{ squadId? }` | `{ ok: true, runs }`（最近 50 条运行） |

## 面板

`client/agnes.client.json` 通过 `agnes.clientDescriptors` 绑定同一插件行，`client/index.js` 注册工作台侧栏页签，调用 `agh.squads.panel` 查询读取同一台账的小队与运行历史；三语文案（en、ru、zh）随 `locale/` 一起打包。

## 局部合并

- 省略字段＝保持现有值。
- 空字符串＝清除可选字段（包括权限锁定）。
- `name` 不接受空字符串。
- 未知字段被拒绝：调用方不能自己写 id 或时间戳。

## 存储

- 一份 JSON 台账位于 `$AGH_HOME/agh-agents/ledger.json`，由带 fsync 的临时文件加 rename 写入，并通过 `ledger.json.lock` 由单个 pid 持有。
- 台账不可读、损坏或代际不符时报告 `ledger-corrupt` 并保持文件逐字节不变：本包从不重置、隔离或覆盖用户的定义。

## 失败面

领域拒绝是返回值而不是异常：`{"ok": false, "code", "message"}`。code 包括 `invalid-request`、`team-not-found`、`member-not-found`、`ledger-corrupt`、`ledger-owned`、`ledger-write-failed`、`session-launcher-unavailable`、`session-create-failed`、`preset-registry-unavailable`、`preset-unknown`、`workspace-unavailable`、`workspace-unknown`、`permission-unknown`、`model-unavailable`、`model-pin-invalid`、`reasoning-effort-unavailable`。只有本插件没有主动抛出的失败才会被当成工具错误。

## 安装

```sh
agh plugins add agh-agents
```
