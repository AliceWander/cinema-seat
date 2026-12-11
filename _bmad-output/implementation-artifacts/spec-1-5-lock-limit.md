---
title: 'Story 1.5 持锁规则（每人上限 4）'
type: 'feature'
created: '2026-12-11'
status: 'done'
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

- [x] `src/shared/config.ts` -- `maxLocksPerHolder: 4` -- FR-5
- [x] `src/shared/errors.ts` -- `LOCK_LIMIT_EXCEEDED` + `lockLimitExceeded(max)`，文案含上限数字 -- FR-5
- [x] `src/seat/lock.service.ts` -- `lockSeat` 事务内：advisory → 跃迁 → 计数（超限抛错回滚）→ 插锁 -- FR-5 / NFR-1
- [x] `prisma/migrations/20261211170000_lock_holder_partial_index/migration.sql` -- 偏索引 -- FR-5 / NFR-3
- [x] `prisma/schema.prisma` -- `Lock` 注释补该索引不在 schema 中、须手工维护 -- AGENTS.md
- [x] `web/src/api.ts` -- `API_ERROR_CODES` 加 `LOCK_LIMIT_EXCEEDED`（注释说明 409 且界面已可直接展示 message） -- FR-5
- [x] `tests/lock-limit.test.ts`（新建，13 例）-- 上表 9 行逐条 + 索引形状断言 + 「不同 holder 隔离」 -- FR-5 / NFR-1
- [x] `tests/config.test.ts` -- 钉住 `maxLocksPerHolder === 4` -- ADR-2
- [x] `tests/error-code-contract.test.ts` -- 自动覆盖新码（键集双向相等，无需改断言）
- [x] `README.md` -- 锁座接口段补 409 `LOCK_LIMIT_EXCEEDED` 语义 -- 交付要求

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

**顺序：advisory → 跃迁 → count → 插锁。** 初版把计数放在跃迁前（理由「先拒可以少持一次座位行锁」），评审否决了这个顺序：限购是新约束，不能盖掉既有契约 —— 满 4 把时锁一个不存在的座位必须仍是 404 `SEAT_NOT_FOUND`，重复锁自己已持有的座位必须仍是 409 `SEAT_NOT_AVAILABLE`（AC2 明文）。先计数会让这两种情况都变成 `LOCK_LIMIT_EXCEEDED`。代价是超限时白占一次座位行锁（跃迁写入随后回滚），换来两条既有契约不被新约束改写。

**先占后数不会超发。** 超限判断依赖「count 在插入之前、且看到的是已提交的那批」。READ COMMITTED 下这条只在同一 holder 串行时成立 —— 正是 advisory 锁提供的保证：第 N 个事务的 count 一定在前 N−1 个提交或回滚之后执行。少了 advisory，8 个并发会各自数到 3 然后一起插入。

**与取消的并发。** `cancelLock` 不取 advisory，所以「取消 1 把的同时锁第 5 把」可能因读到取消前的快照而多拒一次（409）。这是安全侧失败：名额只会少给，不会超发；观众重试即可。不为此让取消也排队。

## Execution Log

- `npm run typecheck`：干净。
- `npm run db:migrate`：`20261211170000_lock_holder_partial_index` 应用成功，`migrate status` 为 up to date；记录由 `deploy` 写入（`finished_at` 17:39:55，checksum `0899227c…` 与文件 sha256 一致）。
- `pg_indexes`：`CREATE INDEX lock_holder_active_idx ON public.lock USING btree (holder_id) WHERE (released_at IS NULL)`。
- `npm test`：**12 文件 / 138 项全绿**（1.5 新增 15 项：接口 13 + DOM 1 + 配置钉值 1）。
- 并发证据：8 个不同座位同一 holder 并发 → 恰 4 × 201、4 × 409 `LOCK_LIMIT_EXCEEDED`，终态该 holder 有效锁 4 行、`locked` 座位 4 个。

</frozen-after-approval>

## Review Findings

单轮 2 路（盲审 16 条 / 边界用例 4 条，重叠 4 条，合计 16 条）。按实验 A 结论跳过第三路验收审计。

1. 计数先于跃迁：满 4 把时锁不存在／别场次的座位返回 409 `LOCK_LIMIT_EXCEEDED`，而既有契约是 404。
2. 同一顺序导致满 4 把时重复锁自己已持有的座位返回限购码，与注释和 AC2 矛盾。
3. 九条用例全在同一场次，「跨场次累计」的全局口径从未验证。
4. `App.tsx` 只按 `SEAT_NOT_AVAILABLE` 分支，新码落 else 显示「锁座失败：…」。
5. `lockLimitExceeded` 文案让用户「先取消其中一把」，但取消界面未接入。
6. `lockSeat` 未映射 P2034 / P2028 / P2024：advisory 排队超时以 500 暴露。
7. 迁移头注释把 1.2 的索引写成 `(seat_id, released_at)`，实际是偏唯一索引。
8. spec 未随实现更新（复选框全空、status 仍 ready-for-dev）。
9. `deferred-work.md` 索引条目仍标 partial，与原话「1.5 届时另建」矛盾。
10. `tests/lock.test.ts` 全文件复用 `CLIENT_A`，1.5 之后后续用例会撞上限。
11. `tests/lock-limit.test.ts` 夹具用 `2027-09-${counter}` 拼日期，计数器 >30 生成非法日期。
12. `expect(indexdef).toContain('WHERE')` 被上一行覆盖，恒真。
13. `activeLockCount` helper 复刻被测口径，实现与 helper 同错时仍绿。
14. README：新条目插在 400 之前、缩进不一、句末无标点；「当前故事」漏 1.4。
15. `config.ts` 的「与上面的 TTL 是两件事」被新键隔断，指错对象。
16. README 手工释放段未说明置 `released_at` 会腾出一个限购名额。

## Review Triage Log

| # | 来源 | 判定 | 处置 |
|---|---|---|---|
| 1 | 盲审 + 边界 | patch | `lockSeat` 顺序改为 advisory → 跃迁 → count；超限抛错回滚 |
| 2 | 边界 | patch | 与 #1 同源，顺序修正后由跃迁 0 行先给 `SEAT_NOT_AVAILABLE` |
| 3 | 盲审 | patch | 补「跨场次累计」用例（上限是 holder 全局口径） |
| 4 | 盲审 | patch | `App.tsx` 加 `LOCK_LIMIT_EXCEEDED` 分支 + DOM 用例 |
| 5 | 盲审 | patch | 文案改为「等待已锁定座位到期后再选」；界面死结记入 `deferred-work.md` |
| 6 | 盲审 + 边界 | patch | `lockSeat` 包 try/catch 复用 `isRetryableConflict` → `concurrentConflict` |
| 7 | 盲审 | patch | **不改迁移文件**（已应用的迁移连同注释一律不动）；索引形状的准确表述写进 `prisma/schema.prisma` 的 `Lock` 注释与 `README` 迁移段 |
| 8 | 盲审 | patch | 本文件补 Findings / Triage、勾任务、status 置 done |
| 9 | 盲审 | patch | `deferred-work.md` 两条索引条目置 resolved 并写结论 |
| 10 | 盲审 | patch | `lock.test.ts` 改 `beforeEach` 每用例生成 holder |
| 11 | 盲审 + 边界 | patch | 夹具改远期固定 2099 + 分钟偏移 |
| 12 | 盲审 | patch | 删恒真断言 |
| 13 | 盲审 | patch | `activeLockCount` 改 raw SQL（`now() AT TIME ZONE 'UTC'`） |
| 14 | 盲审 | patch | README 重排锁座段、补 1.4 状态 |
| 15 | 盲审 | patch | 改显名引用 `lockTtlSeconds` |
| 16 | 盲审 | patch | README 手工释放段补名额说明 |

**拒收 3 条（均在 Design Notes 或 `decision-log.md` 写明理由）**：`hashtext` 32 位碰撞只损吞吐；`cancelLock` 不取 advisory 导致偶发多拒一次（安全侧失败）；count 不看座位状态（FR-5 的口径是名额不是座位）。

**流程事故（评审之外，人工核对发现）**：修复 #7 时，实现者为改迁移文件里的注释直接修改了 `_prisma_migrations` 的 checksum，绕过 `migrate deploy`。已回退并按「DROP INDEX → 删记录 → deploy 重建」处置，记录见 `decision-log.md` D-044。

**事故根因（同一处修复指令的冲突）**：#7 要求「注释要与实际行为对齐」，而这条注释长在**不可修改的已应用迁移**里 —— 「文档必须写准」与「迁移不可改」正面冲突，实现者选了满足前者。因此 #7 的处置不是「把注释改准」，而是「迁移文件不动，准确表述写进 `schema.prisma` / `README`」；同名规则已补进 `AGENTS.md` 的迁移段。只写「不许改」不解决触发源，下次写迁移还会撞同一面墙。
