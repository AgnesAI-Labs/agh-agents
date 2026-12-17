---
name: agent-squads
description: 维护智能体小队定义（小队与成员的增删改查、局部合并、确认删除、稳定失败码）时使用。
---

# 智能体小队

一个**小队**是有序定义：名称、可选用途说明、可选锁定工作区、可选排序，以及一组成员。
一个**成员**是可复用定义：显示名、可选智能体预设 id、权限、模型锁定、推理强度与一段简报。

小队是名册，不是运行中的团队：定义本身不会执行任何东西。

## 工具

| 工具 | 用途 | 关键约束 |
| --- | --- | --- |
| `squads_list` | 列出全部小队与成员锁定值 | 只读，不返回简报 |
| `squads_read` | 读一个小队的完整定义（含简报） | 局部更新前先读 |
| `squads_create` | 建小队，可同时带成员 | 整体校验后才写台账 |
| `squads_update` | 改小队字段 | 局部合并，空字符串清除 |
| `squads_delete` | 删小队与其成员 | 必须 `confirm: true` |
| `squad_member_add` | 加成员 | 回复带新成员 id |
| `squad_member_update` | 改成员 | 不能跨小队移动 |
| `squad_member_remove` | 删成员 | 必须 `confirm: true` |
| `squads_run_member` | 启动一个成员的真实会话并记录运行 | 简报走系统提示 |
| `squads_run_squad` | 启动整队的 Lead 会话并记录运行 | 目标走系统提示，不改首条消息 |
| `squads_runs` | 查看最近运行记录 | 只读 |

## 更新语义

- 省略一个字段＝保持该字段现有值。
- 传空字符串＝清除一个可选字段（含权限锁定）。
- `name` 不接受空字符串，任何更新都不能把它清空。
- 未知字段会被拒绝，调用方写不进台账自己铸的 id 或时间戳。

## 失败面

领域拒绝是返回值而不是异常：`{"ok": false, "code": ..., "message": ...}`。常见 code：

- `invalid-request`：调用形状不对。
- `team-not-found` / `member-not-found`：目标定义不存在。
- `ledger-corrupt`：台账不可解析，文件保持逐字节不变，绝不重置或覆盖。
- `ledger-owned`：另一个进程持有台账锁，稍后重试。
- `session-launcher-unavailable`：当前部署没有会话启动面，未创建任何会话、未消耗配额。

## 顺序建议

1. `squads_list` 找到小队 id。
2. `squads_read` 读到当前值。
3. 只发改动的字段调用 `squads_update` / `squad_member_update`。
4. 删除前先向用户确认，再传 `confirm: true`。
