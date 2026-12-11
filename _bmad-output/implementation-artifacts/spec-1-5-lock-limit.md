---
title: 'Story 1.5 持锁规则（每人上限 4）'
type: 'feature'
created: '2026-12-11'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '2e5ab15'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** 1.2 给了锁的创建与互斥、1.3 给了到期回收、1.4 给了主动取消，但没有任何路径限制「一个 holder 能同时持几把锁」。FR-5 要求上限 4、第 5 个返回 409，当前同一 `clientId` 可以把整场 96 个座位全部锁走，其他人全部 409 —— 这正是 AC1 要挡的囤锁。

**Approach:** 在锁座事务内先取事务级 advisory 锁把**同一 holder** 串行化，再数「有效锁」，达到上限即抛 409 `LOCK_LIMIT_EXCEEDED`；未达上限才走 1.2 既有的「状态机条件更新 → 插锁」。AC2（同座重复锁冲突）1.2 已实现，本故事只补回归用例。

## Boundaries & Constraints

**Always:**
- 「有效锁」= `holder_id = ?` **且** `released_at IS NULL` **且** `expires_at > <应用时钟>`。三个条件缺一不可：已释放的、已到期但扫描器尚未回收的都不占名额，否则观众会被自己的过期锁白占 120s。
- 上限取 `src/shared/config.ts` 的 `maxLocksPerHolder = 4`（AGENTS.md 点名的四个魔数之一），禁止散落。
- 同一 holder 的并发必须由 DB 串行化：事务开头 `pg_advisory_xact_lock(hashtext(holderId))`。禁止进程内 Map/mutex（AGENTS.md）；也禁止「先 count 再 insert」裸奔 —— READ COMMITTED 下并发事务互相读不到对方未提交的行，8 个并发会全过。
- 计数与后续跃迁、插锁在**同一事务**内；未达上限才写，超限时事务内一行都没写就返回。
- 新错误码 `LOCK_LIMIT_EXCEEDED`（409）集中在 `src/shared/errors.ts`；`web/src/api.ts` 的 `API_ERROR_CODES` 同步加键（既有契约测试要求键集双向相等）。
- 新增偏索引 `lock_holder_active_idx ON "lock"(holder_id) WHERE released_at IS NULL`，手写迁移，`IF NOT EXISTS`；**不复用** 1.3 的 `lock_expires_at_active_idx`（条件列不同，`deferred-work.md` 明写）。

**Never:**
- 不按 IP / 设备指纹 / 跨浏览器累计限购。`clientId` 可伪造（1.2 已定口径），AC 只承诺「同一浏览器」，破坏性绕过不在本故事范围。
- 不改 1.2 的互斥判定：座位归属仍由 `transitionSeat` 的条件更新影响行数说话，计数不为它提供任何判据。
- 不新增 HTTP 接口（复用 `POST .../lock`）、不做前端名额展示、不做「超限时提示取消哪个」的引导。
- 不在计数前写任何行（不做「先插后校验」：快照读不到并发行，计数会恒等于自己这条）。

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output | Error Handling |
|---|---|---|---|
| 未达上限 | 该 holder 有效锁 0–3 把，目标座位 `available` | 201 + `{lock}` | — |
| 已达上限再锁 | 该 holder 有效锁 4 把，目标座位 `available` | 409 | `LOCK_LIMIT_EXCEEDED`，文案给「最多同时锁定 4 个」 |
| 并发 8 个不同座位 | 同一 holder，8 个 `available` 座位同时 POST | 恰 4 个 201、4 个 409；终态该 holder 有效锁 = 4，座位 `locked` = 4 | 4 个 409 全是 `LOCK_LIMIT_EXCEEDED` |
| 上限中有已到期未回收 | 4 把锁中 1 把 `expires_at <= now`、`released_at NULL`、座位仍 `locked` | 201（到期锁不占名额） | — |
| 上限中有已取消 | 4 把中 1 把 `released_at` 已置位 | 201 | — |
| 他人已持 4 把 | 另一 `holder_id` 持 4 把 | 201（按 holder 隔离，互不影响） | — |
| 目标座位已被他人锁 | 座位 `locked`，本人 0 把 | 409 | `SEAT_NOT_AVAILABLE`（1.2 既有，回归） |
| 同座重复锁（本人） | 本人已持有该座有效锁 | 409 | `SEAT_NOT_AVAILABLE`（FR-5 明文，1.2 口径不变） |
| 缺 / 非法 `X-Client-Id` | — | 400 | `INVALID_ARGUMENT`，不触达 DB（既有） |

## Tasks & Acceptance

- [ ] `src/shared/config.ts` -- `maxLocksPerHolder: 4` -- FR-5
- [ ] `src/shared/errors.ts` -- `LOCK_LIMIT_EXCEEDED` + `lockLimitExceeded(max)`，文案含上限数字 -- FR-5
- [ ] `src/seat/lock.service.ts` -- `lockSeat` 事务内：advisory → count → 超限抛错 → 既有跃迁与插锁 -- FR-5 / NFR-1
- [ ] `prisma/migrations/*_lock_holder_partial_index/migration.sql` -- 偏索引 -- FR-5 / NFR-3
- [ ] `prisma/schema.prisma` -- `Lock` 注释补该索引不在 schema 中、须手工维护 -- AGENTS.md
- [ ] `web/src/api.ts` -- `API_ERROR_CODES` 加 `LOCK_LIMIT_EXCEEDED`（注释说明 409 且界面已可直接展示 message） -- FR-5
- [ ] `tests/lock-limit.test.ts`（新建）-- 上表 9 行逐条 + 索引形状断言 + 「不同 holder 隔离」 -- FR-5 / NFR-1
- [ ] `tests/config.test.ts` -- 钉住 `maxLocksPerHolder === 4` -- ADR-2
- [ ] `tests/error-code-contract.test.ts` -- 自动覆盖新码（键集双向相等，无需改断言）
- [ ] `README.md` -- 锁座接口段补 409 `LOCK_LIMIT_EXCEEDED` 语义 -- 交付要求

**AC1 兑现方式：** 「4 把都成功、第 5 个 409、并发下同」= 顺序用例（先锁 4 个 201，第 5 个 409）+ 并发用例（8 并发恰 4 成功）。两者都必须断言**数据库终态**（该 holder 有效锁行数 = 4），不只断言响应码。

**AC2 兑现方式：** 1.2 的 `tests/lock.test.ts` 已有「不同 holder 抢同座恰 1 成功」；本故事补一条「本人重复锁自己已持有的座位 → 409」，确认限购改造没有把它变成 201 或 500。

## Acceptance Criteria（源自 epics.md）

**Given** 一个用户已持有 4 把有效锁
**When** 该用户发起第 5 个锁座请求
**Then** 返回 409，前 4 个成功（并发下同）
**And** 同一座位已有有效锁时再锁返回冲突

## Verify

**Commands:**
- `npm run typecheck` -- 无 TS 错误
- `npm run db:migrate` -- 迁移成功；`pg_indexes` 中 `lock_holder_active_idx` 的 `indexdef` 含 `(holder_id)` 与 `WHERE (released_at IS NULL)`
- `npm test` -- 既有 123 项全绿 + 新增全绿

**Evidence:** 并发用例的「恰 4 成功」必须在真库上跑（禁止 mock / SQLite）；索引断言读 `pg_indexes`，只断言迁移文件存在不算证据。

## Design Notes

**为什么用 advisory lock 而不是加一张计数表。** 上限是「有效锁的行数」这个派生值，有效期由 `expires_at` 与扫描器决定；维护第二份计数就要跟着锁的创建、取消、到期回收、强制释放四条路径同步，任何一条漏改就长期偏移。advisory 锁不存状态，只在事务期间把同一 holder 串行化，与 1.2「正确性只由 DB 说话」的口径一致。

**`hashtext` 碰撞的代价。** `hashtext(holderId)` 是 32 位，不同 holder 有约 1/2³² 概率落到同一个锁键，表现为两者偶发串行 —— 只损吞吐，不影响正确性（各自计数仍准确）。可接受，不为此引入 64 位哈希拼接。

**顺序：advisory → count → 跃迁。** 把计数放在跃迁前，是因为超限是最常见的拒绝原因，先拒可以少持一次座位行锁。代价是「已持 4 把又去点一个已被他人锁住的座位」会报限购而不是座位冲突 —— 前端灰座位不可点，实际难触发；两个都是 409，观众动作一致。

**与取消的并发。** `cancelLock` 不取 advisory，所以「取消 1 把的同时锁第 5 把」可能因读到取消前的快照而多拒一次（409）。这是安全侧失败：名额只会少给，不会超发；观众重试即可。不为此让取消也排队。

</frozen-after-approval>

## Review Findings

（单轮评审后填写：盲审 + 边界两路，按实验 A 结论跳过验收审计）

## Review Triage Log

（单轮评审的逐条判定）
