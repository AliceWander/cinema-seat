# Deferred Work

> 评审与实施中确认「不属于当前故事、但真实存在」的事项。每条含来源 spec、一句话摘要、以及为什么它是真的。
> 状态：`open` 未处理 / `resolved` 已在后续故事消除 / `partial` 部分消除。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: resolved（Story 1.3，提交 `2eb39d3`）
  summary: 1.2 交付后锁的 TTL 并不生效：过期锁在 1.3 的回收扫描器落地前会让座位一直 409。
  evidence: `lockSeat` 只判 `seat.status='available'`，没有任何路径比较 `expires_at`；1.2 的 Never 明确不做回收扫描（1.3 的 FR-3）。**已由 1.3 的 1s 扫描器消除**：`tests/concurrency/lock-timeout.test.ts` 断言「到期点 + 一个周期内回到 available」，并有一条经真实 `lockSeat` 的端到端（TTL 120s → 注入 now → 收回）。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: resolved（Story 1.3 建 `expires_at` 偏索引，Story 1.5 建 `holder_id` 偏索引）
  summary: `lock` 表只有 `(seat_id, released_at)` 索引，1.3 的到期扫描与 1.5 的按人计数都没有索引支撑。
  evidence: 1.3 的扫描条件是 `released_at IS NULL AND expires_at <= ?`，1.2 的索引第二列是 `released_at`，对 `expires_at` 范围过滤无帮助。**1.3 按实际 WHERE 建** `lock_expires_at_active_idx ON "lock"(expires_at) WHERE released_at IS NULL`（迁移 `20261211160000`，`tests/concurrency/lock-timeout.test.ts` 断言 indexdef 形状）。**1.5 另建** `lock_holder_active_idx ON "lock"(holder_id) WHERE released_at IS NULL`（迁移 `20261211170000`，`tests/lock-limit.test.ts` 断言 indexdef 形状），未复用前者 —— 两者条件列不同。`expires_at` 过滤留在索引外作残差：单个 holder 的有效锁至多 4 行，回表代价可忽略。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: resolved（Story 1.3）
  summary: `lock.expires_at` 落的是 `TIMESTAMP(3)`（无时区），1.3 若用 raw `now()`（timestamptz）比较会差 8 小时。
  evidence: `git grep "TIMESTAMP" prisma/migrations` 显示全仓既有时间列同型，Prisma 写入的是 UTC 值；`now()` 返回 timestamptz，比较时按会话时区把 timestamp 视作本地时间，UTC 值会被减掉 8 小时。**1.3 全程用应用进程时间 `new Date()` 比较**（与 1.2 写 `expires_at` 同源），未出现任何 SQL `now()`；spec 的 Always 第 2 条与扫描器注释都钉死了这条。README 里手工释放锁的 SQL 也已改为 `now() AT TIME ZONE 'UTC'`。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`
  status: resolved（Story 1.5 按声明的口径处理，不改）
  summary: 1.2 的 409 文案不区分「自己已持有」与「他人持有」，1.5 做限购时若需要区分，得在锁座路径上补一次账本查询。
  evidence: FR-5 明文「已有有效锁时再锁返回冲突」，故两者都 409 `SEAT_NOT_AVAILABLE`；`seatNotAvailable()` 只按 `seat.status` 拼文案，不带 `holder_id`。**1.5 的裁定：不改文案、不加账本查询。** 理由是 AC2 只要求「返回冲突」，而限购与「同座重复锁」是两个不同动作：`lockSeat` 的顺序是 advisory → 跃迁 → 计数，跃迁 0 行时先给座位级 409，因此 `LOCK_LIMIT_EXCEEDED` 不会盖掉这条既有语义（`tests/lock-limit.test.ts` 有专例钉住）。前端 `pendingSeatId` 仍挡掉重复点击。

---

以下为实验 A 与 1.3 实施中新登记的遗留。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`
  status: open
  summary: 种子数据里「`seat.status='locked'` 但没有任何有效锁记录」的 10 个座位，回收扫描器结构上收不到，会永久停在 `locked`。
  evidence: 扫描器以「锁表行」为驱动（`WHERE released_at IS NULL AND expires_at <= now`），没有锁行的座位永远不会被选中；`prisma/seed.ts` 为展示三态直接写了 10 个 `locked` 座位。真实流程下 `locked` 必有账本（1.2 的事务保证），故这不是运行时缺陷，是**演示数据与运行态语义不一致**。处置建议二选一：种子改为「只置 available + sold，locked 由演示脚本真锁」，或 3.1 的监控面板显式标出「无账本的 locked 座位」并允许运营释放。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`
  status: open
  summary: `getLockSweeperStats()` 没有任何消费者，`/health` 不反映 `lastRunAt`，扫描器停摆对运维不可见。
  evidence: 1.3 只做了 `rounds / skippedTicks / maxConcurrentRounds / lastRunAt / lastRunDurationMs` 五个统计量，没有暴露入口；`src/app.ts` 的 `/health` 仍是静态 200。Story 3.1（锁座监控）应把「扫描器最后一轮时间」纳入健康判定，否则「到期不回收」只能靠人查库发现。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`
  status: open（第 4 轮评审后范围缩小）
  summary: 关停时若在途轮迟迟不收尾，只靠 3s 放弃等待兜底，没有端到端用例验证「放弃后不会在断连之后再查询」。
  evidence: `src/server.ts` 的 `shutdown()` 已抽出并可导入，`tests/concurrency/lock-timeout.test.ts` 覆盖了「等到在途轮收尾」与「超时放弃」两条。**第 4 轮评审后的变化**：回收事务加了语句级超时（提交 `e526b69`），被行锁阻塞的语句 500ms 就被数据库取消，一条被占住的行已经拖不住一轮，原先「需要一条持续 >3s 的外部行锁」的触发方式不存在了。「超时放弃」那条用例因此改为用一条永不结束的 `stopLockSweeper()` 代表迟迟不收尾的在途轮，只钉住 `shutdown` 自己的上限行为。现实中剩下的触发条件是连接池被占满时扫描查询拿不到连接，这种场景没有做真实注入，本条仍然 open。若后续出现 SIGTERM 挂住或「连接已关闭」刷屏，回看本条。

- source_spec: `_bmad-output/experiments/experiment-A/record.md`
  status: resolved（合并提交 `3be13ea`；三项均已处理，结论见 evidence）
  summary: Story 1.4 的实现（主动取消锁座）封存在 `experiment/baseline-Y`，尚未合并进 `main`；合并时需补三项 Y 组不知情的交付要求。
  evidence: 已原样合并（`3be13ea`，分支与 tag `experiment-A-Y-sealed` 未改动）。三项处理结果：① README 已补取消接口一览与测试树（`cancel-lock.test.ts`），计数更新为 11 文件 / 118 项。② `tests/cancel-lock.test.ts` **留在 `tests/`，不移入 `tests/concurrency/`**：27 例是一个接口的 I/O 矩阵（400 / 404 / 403 / 409 判定顺序），只有 3 例是交错断言（取消与锁座并发、同一 holder 并发取消、A 取消后 B 立刻锁）；`tests/concurrency/` 按 AGENTS.md 放的是 NFR-1 / NFR-2 的指标级证据（N=100 抢同座、1s 回收时效），1.4 没有对应的 NFR 指标，与 `tests/lock.test.ts` 留在 `tests/` 同一口径。③ 事务预算不同是有意的：`lockSeat` / `cancelLock` 是同步请求，取 `maxWait 3s + timeout 5s`（最坏 8s），上限来自前端 `REQUEST_TIMEOUT_MS = 10_000`，再长就会出现「页面报超时、锁其实已提交」的假失败；并且请求路径确实会在行锁上排队（`tests/concurrency/lock-mutex.test.ts` 有一条用例让外部事务持住座位行 2.5s，锁座请求必须等到它提交后仍返回 201），预算压到 500ms 会把这种正常排队误判成失败。扫描器是后台任务，只处理到期锁，正常情况下无人与它争行，所以取 `config.lockSweepReleaseTimeoutMs = 500`：它同时是等待连接、事务与单条语句的上限，被阻塞的语句 500ms 就被数据库取消，一条回收装得进 1s 的轮预算，满足 NFR-2 的回收时延，并短于关停时对扫描器的 3s 停等上限（D-039）。

以下为 1.4 合并后新登记的遗留。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-2-seat-lock-mutex.md`（第 1 轮评审 #69）
  status: resolved（Story 1.4b，写请求序号）
  summary: 旧场次 POST 的 `finally { setLockingSeatId(null) }` 会清掉新场次的在途锁标记；当时写的是「建议并入 1.4」，但 1.4 没有修它。
  evidence: #69 的修复需要给 `web/src/App.tsx` 加请求序号守卫。1.4 的需求原文（`claims-Y.md`）限定「只做后端接口和测试，前端界面这次不动」，所以合并进来的 1.4 没有触碰 `web/src/App.tsx`（只给 `api.ts` 的错误码表加了一行）。**1.4b 已修**：`writeSeq` + `pendingWriteRef`，`finally` 按「本次写请求序号是否仍是当前序号」收尾，而不是比对场次 id —— 只比场次会被 A→B→A 骗过（旧请求回来时场次 id 又对上了）。`beginSeatWrite` 读 ref 而非 state，同一 tick 的两次点击也只会放行一次。用例见 `tests/app-lock.dom.test.tsx` 的「#69 旧场次的写请求收尾，不清掉新场次的在途标记」。

- source_spec: `decision-log.md` D-027 / `_bmad-output/implementation-artifacts/epic-1-context.md`
  status: resolved（提交 `7ef4431`，决策见 `decision-log.md` D-049）
  summary: 「释放一把锁」曾有两份各自独立的实现：`cancelLock`（`src/seat/lock.service.ts`）与 `releaseExpiredLock`（`src/seat/lock-sweeper.ts`）。
  evidence: 两者都是「账本条件更新置 `released_at` → `transitionSeat(locked → available)` → 同一事务」，但 WHERE 条件、成功判据（取消用 `>= 1`，扫描用 `== 1`）、失败后的处理都各写一份。这是 D-027 刻意留下的：实验期间两边必须独立编码、互不引用，所以直到合并提交 `3be13ea` 才第一次出现在同一个代码库里。合并时没有顺手重构，为的是让「实验 A 的原始实现」保持可对照。**已抽**：只抽「账本置位后放开座位」这一步（`src/seat/seat-release.ts` 的 `releaseLockedSeat`），批量取锁、WHERE、成功判据、错误映射与 warn 文案全部留在原处 —— 这三处两边本来就该不同，参数化会把「凭什么算释放成功」藏进布尔返回值（D-049）。**行为不变的证据**：`npm run typecheck` 干净、`npm test` 12 文件 161 项全绿，`tests/cancel-lock.test.ts` 的 27 例与 `tests/concurrency/lock-timeout.test.ts` 的 31 例断言一行未改。Epic 2 的支付失败释放与订单超时关单直接复用这一步。

## Deferred from: code review of spec-1-3-lock-timeout-release (2026-12-11)

> 来源：Story 1.3 第 4 轮评审（合并 1.4 后的复核），`spec-1-3-lock-timeout-release.md` 的 `### Review Findings`。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`（第 4 轮，边界用例）
  status: open
  summary: 请求路径上被行锁阻塞的语句同样不受 Prisma 事务 `timeout` 中断，`lockSeat` 注释里的「最坏 8s」在语句被阻塞时不成立。
  evidence: 实测同一机制：事务 `timeout: 500` 时，被行锁阻塞的语句在 2527ms 才返回，P2028 到下一条语句才抛出。`lockSeat` / `cancelLock` 的 `maxWait 3s + timeout 5s` 因此不是请求耗时的上界，前端 10s 超时先到时会出现「页面报超时、事务随后仍提交」。触发条件是有人持住座位行或锁行超过 8s，评审没有给出应用内的可达路径，故记为未证实（若成立为 medium）。验证方法：用一个持行锁超过 8s 的事务挡住 `lockSeat` 或 `cancelLock`，观察请求耗时。扫描器同一问题的处置见 `spec-1-3` 的 Review Findings 第 2 条：人方选择给**回收事务**加语句级超时，该改动没有覆盖请求路径（`lockSeat` / `cancelLock` 的代码与注释未改），本条继续 open。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`（第 4 轮，验收审计）
  status: open
  summary: `shutdown` 等待扫描器 3s 后放弃，仍然继续 `$disconnect()`。
  evidence: 与本文件上方「关停时若在途轮正卡在被长事务占住的行上」是同一件事，不重复处置；第 4 轮评审再次确认了它，没有新的处置结论。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-3-lock-timeout-release.md`（第 1 轮评审 #14，补登）
  status: open
  summary: 扫描器的两处批量查询（取到期锁、取座位状态）没有语句级超时。
  evidence: 第 1 轮评审 #14 的处置记为「延」，但当时没有写进本文件，现补登。这两条查询直接走连接池，不在回收事务的预算之内；连接池被占满时，它们要等到连接池超时才会失败，这一段时间计入整轮耗时。第 4 轮给**回收事务**加了语句级超时（提交 `e526b69`），它只管事务内的语句，这两条批量查询不在覆盖范围内，本条仍然 open。

## Deferred from: 1.5 持锁上限（2026-12-11）

> 来源：Story 1.5 实现与单轮评审（盲审 + 边界），`spec-1-5-lock-limit.md` 的 `## Review Findings`。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-5-lock-limit.md`
  status: resolved（Story 1.4b 的界面接入）
  summary: 限购与取消界面的死结：达到 4 把上限后，错误码文案只能写「等待到期」，因为选座页没有取消按钮，观众没有别的出路。
  evidence: 1.4 的需求范围限定「只做后端接口」，`DELETE .../lock` 当时只能 curl 调用（README 已注明）。1.5 的错误文案因此从「先取消其中一把」改成「等待已锁定座位到期后再选」—— 后者是唯一可执行的路径，但体验很差（最长等 120s）。**1.4b 已消除**：座位图 DTO 新增 `mine: boolean`（服务端按 `X-Client-Id` + 未释放且未到期比对，不暴露 `holderId`），`SeatMap` 把自己的 locked 座位变成取消入口，点一下即发 DELETE 并立即回到 `available`。限购文案也随之改回可执行动作：「最多同时锁定 4 个座位，请先释放一个已锁的座位」。`tests/seat-map.test.ts` 覆盖「本人有效锁 / 已释放 / 跨场次」三种来源，`tests/app-lock.dom.test.tsx` 覆盖点击 → DELETE → 回可选的完整路径。

- source_spec: `_bmad-output/implementation-artifacts/spec-1-5-lock-limit.md`
  status: open（口径已声明，不修）
  summary: 限购可被清除 `localStorage` 或换浏览器绕过，因为 `holderId` 就是客户端自报的 `X-Client-Id`。
  evidence: 1.2 已明确「不防伪造」，1.5 的 AC 只承诺「同一浏览器」口径。这不是实现缺陷，是身份强度决定的边界；要真正防囤锁必须引入登录或服务端会话（1.2 已作为备选否决）。1.4b 补了「同一浏览器多标签页共享一个 `clientId`」（`storage` 事件收敛），消除了「两标签页各算一个 holder、名额翻倍」，但**清 localStorage 仍会得到新身份**。演示与答辩时按「同一浏览器、不防清库」表述，不要声称「防黄牛」。

## Deferred from: 2.1 由持锁座位下单（2026-12-11）

- source_spec: `_bmad-output/implementation-artifacts/spec-2-1-create-order-from-lock.md`（Design Notes「`mine` 的跨域遗留」）
  status: resolved（2.2b 已交付：`pending` 字段 + 组合根注入，落点按依赖方向修正过）
  summary: 下单接管后座位图的 `mine` 变 false，观众自己那张「待支付的座位」在界面上会显示成「被他人锁定」。
  evidence: `mine` 的唯一来源是「本人未释放且未到期的锁」（`src/seat/seat-map.service.ts`）。2.1 的接管会在同一事务里置位 `lock.released_at`，于是 `mine` 立刻为 false，而座位仍 `locked`（本故事刻意不改座位状态）。正确语义是「`mine` 也认本人 `pending` 订单」，但 `seat/` 不能反向依赖 `order/`（架构脊柱的域边界：一张表只有一个 owner 模块）。裁定：2.1 不改（无 UI，不产生用户可见问题），2.2 接入支付页时在**路由层**把两域结果合并 —— `seat-map.routes` 调 order 域的只读查询取「本人 pending 订单的座位集合」，再回填 DTO，`seat-map.service` 保持只认锁。若 2.2 忘了做，表现是「刷新后自己的待支付座位显示为他人锁定、且点不动」。
  **2.2b 落地时的修正（2026-12-12）**：合并落点不能是 `seat-map.routes` 直接调 order 域 —— 那会让 `src/seat/` 反向 import `src/order/`，违反 `epic-2-context.md` 的依赖方向与 AGENTS.md 的表所有权条款。实际做法是路由改工厂 `createSeatMapRouter({ findPendingSeatIds })`，实现由 `src/app.ts`（组合根）绑定；且**没有复用 `mine`**，而是新增 `pending: boolean` —— 订单接管后 `lock.released_at` 已置位，`mine` 用来表达「可取消」，两者合成一个布尔会产出「可取消但取消必得 409」的按钮（见 `decision-log.md` D-056 与 spec-2-2b 决策 3）。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-1-create-order-from-lock.md`（下单事务的 `FOR UPDATE`）
  status: open
  summary: 下单事务第 2 步的 `SELECT ... FROM "seat" WHERE id = ? FOR UPDATE` 被外部行锁挡住时，不受 Prisma 事务 `timeout` 中断 —— 请求可能远超「maxWait 3s + timeout 5s」的预算才返回。
  evidence: 与 1.3 第 4 轮评审登记的「请求路径上被行锁阻塞的语句同样不受 Prisma 事务 `timeout` 中断」是同一机制（当时实测：`timeout: 500` 时被行锁阻塞的语句在 2527ms 才返回，P2028 要到下一条语句才抛）。`createOrderFromLock` 的事务预算取 `maxWait 3s + timeout 5s`，但那只是「Prisma 不再发新语句」的上限，已经发出的 `FOR UPDATE` 会一直等到行锁释放；前端 `REQUEST_TIMEOUT_MS = 10_000` 先到时表现为「页面报超时，事务随后仍提交」，反过来也只会在下游超时，不会在 5s 处被取消。实测方式：另开一条连接执行 `BEGIN; SELECT id FROM "seat" WHERE id = <seatId> FOR UPDATE;` 并保持 >8s 不提交，同时 `POST /api/shows/:showId/seats/:seatId/orders`（该座位已由本人有效锁占用），记录请求耗时与最终状态码。处置备选与回收事务一致：在事务开头 `SELECT set_config('statement_timeout', '<ms>', true)` 给语句设上限（`src/seat/lock-sweeper.ts` 已有先例），但请求路径的阈值必须容忍正常的并发排队（`tests/concurrency/lock-mutex.test.ts` 有一条让外部事务持座位行 2.5s 的用例），需先定阈值再改。
- source_spec: `_bmad-output/implementation-artifacts/spec-2-1-create-order-from-lock.md`（Story 2.5 之前的中途放弃路径）
  status: resolved（2.5 已落地：`src/order/order-sweeper.ts` 的 1s 关单扫描把 `pending` 且 `expires_at <= now` 的订单关掉并放出座位，出口恢复的证据见 `tests/concurrency/order-timeout.test.ts` 的「关闭后出口恢复」用例）
  summary: 「订单 `pending` + 锁已被接管」的座位在 2.5 落地前没有任何出口：观众不能取消（锁的 `released_at` 已置位、`locked → available` 属 2.4/2.5）、不能重下（409 `ORDER_ALREADY_EXISTS`）、1.3 的扫描器也扫不到（它只认 `released_at IS NULL`），300s 支付窗口过后座位仍停在 `locked`，直到有人手工改库。
  evidence: 2.1 的接管是「置位 `released_at` + 插 `pending` 订单」，座位刻意保持 `locked`（spec 的 Never：`locked → sold` 属 2.3、`locked → available` 属 2.4/2.5）。三条既有出口因此全部失效：`cancelLock` 的 WHERE 含 `released_at IS NULL`（0 行 → 409）；下单的判定链在账本 0 行后先补读到本人 `pending` 订单（409 带摘要）；`sweepExpiredLocks` 的查询条件是 `released_at IS NULL AND expires_at <= now`，接管后这条锁永久退出待回收集合，订单侧又还没有关单扫描（2.5）。这是**按设计的分阶段缺口**，不是缺陷：2.5 的关单扫描落地后，`pending` 订单到期 → 座位回 `available`，出口即恢复。在 2.5 之前演示时不要演示「下单后放弃支付」，观众会看到一个永远锁死、点不动的座位；要演示自救只能改库（把该订单置 `closed`、座位置 `available`）。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-1-create-order-from-lock.md`（订单表的索引形状）
  status: resolved（2.6 落地时裁定：不建排序索引，理由见本条的「处置」）
  summary: `order` 表没有 `show_id` 单列索引，也没有支撑按 `created_at` 排序的索引 —— 2.6 的分页查询与测试/运维按场次清理会退化成顺序扫描。
  evidence: 迁移 `20261211190000_add_order` 只建了三类索引：`order_seat_active_idx`（`(seat_id, show_id)` 偏唯一）、`order_holder_id_status_idx`、`order_status_expires_at_idx`。`order` 与 `lock` 同口径**不建外键**，所以删场次不会级联删订单，`tests/order-create.test.ts` 的 `afterAll` 与将来 2.6 的分页都只能 `WHERE show_id = ?`；现有三条索引都不以 `show_id` 打头，这个条件只能走顺序扫描（单影院演示量级无感，数据一多就退化）。2.6 若按「我的订单」倒序分页，`(holder_id, status)` 能定位到人但排序还要额外 sort，`created_at` 上也没有任何索引支撑。处置：**2.6 按实际 WHERE 与 ORDER BY 建**（预期 `(show_id, created_at)` 与/或 `(holder_id, created_at)`，仍走新建迁移 + 手写偏索引的既有风格），2.1 不提前建 —— 索引形状应由查询形状决定，提前猜测只会留下无人命中的索引，还要吃写入成本。
  **2.6 落地时的裁定（2026-12-11）：不建。** 实际查询形状是 `WHERE holder_id = ? [AND status = ?] ORDER BY created_at DESC, id DESC LIMIT ≤100`，现有 `order_holder_id_status_idx` 已能定位到人；排序是对「本人订单」这一小集合做内存排序，单影院量级（每人 ≤4 张活单 + 历史数十）代价可忽略。NFR-3 的 P95 ≤200ms 约束的是座位图，不覆盖本接口，没有可供断言的阈值。加 `(holder_id, created_at)` 会让每次下单多维护一个索引而收益为零 —— 真有量级证据时按 FR-11 的实测补，不提前猜。`show_id` 单列索引同理：本故事没有按场次查订单的接口。

以下为 2.2 spec 规划时拆出的范围（2026-12-11）。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: resolved（Story 2.2b 已交付，2026-12-12）
  summary: 支付页 UI 与座位图 `mine` 的跨域合并不在 2.2 内，另立 Story 2.2b（照 1.4 / 1.4b 先例）。
  evidence: 2.2 的交付物是「网关 + 统一回调 + 票表」，全是后端；支付页需要新页面、订单摘要展示、三态按钮与结果回显，属独立可评审可合并的交付面。`mine` 的合并裁定见 2.1 遗留条目（`seat-map.routes` 调 order 域只读查询取本人 `pending` 订单座位集合，`seat-map.service` 保持只认锁），它只在有支付页时才有用户可见意义，故与 UI 同批。`web/src/api.ts` 已把 `ORDER_ALREADY_EXISTS` 的顶层 `order` 摘要透传到 `ApiError.order`（D-046 事后验证），2.2b 直接用。

  **交付记录**：`web/src/PaymentPanel.tsx`（三态 / 倒计时 / 三个网关出口）+ `App.tsx` 的支付态状态机；
  `fetchTickets` 未实现（本故事不显示票列表，留着就是死代码），完整「我的票」列表页仍未做。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: open（留给 3.2 / 3.3）
  summary: 已 `closed` 的订单收到 success 回调时，2.2 只返回 409 `ORDER_NOT_PAYABLE`，不落退款记录、不告警。
  evidence: ADR-4 的字面是「拒绝出票 + 生成退款记录 + 告警」。2.2 的裁定是先只做「拒绝」：退款记录表 `refund_record` 与告警通道由 Story 3.2（作废与退款登记）/ 3.3（对账告警）建立，此刻仓里没有任何消费方，提前建表会多一份无人读取的账本，也让 3.2 的表结构被一次无消费的推断钉死（与 D-015「不做 mock 退款回调、不为闭环而闭环」同口径）。代价是「钱已付、座位已放走」这类异常在 2.2 阶段只能被日志与 409 响应看见；3.3 对账落地后应把这条纳入告警范围。

以下为 2.2 评审（盲审 + 边界 2 层）拆出的遗留（2026-12-11）。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: resolved（人类裁定选 ①，两条已标 `done` 并注明由 2.2 一并交付，见 `decision-log.md` D-053）
  summary: 2.2 已交付「支付成功出票」与「支付失败释放」，但 `sprint-status.yaml` 的 `2-3-payment-success-ticketing` 与 `2-4-payment-fail-release` 仍是 `backlog`。
  evidence: 出票（`ticket` 表 + `settlePayment` 的 success 三步）与失败释放（fail 两步）都在 2.2 的 diff 里，两条故事的实际工作量为零。留 `backlog` 会让 sprint 状态与代码不一致（评分红线「文档与代码不一致」），也会让人误以为还有两条未开工的故事。处置：由人类决定是标 `done` 并注明「由 2.2 一并交付」，还是把两条故事重定义为 2.2 之外的增量（例如 2.3 只做「票查询口径」）。这项工作流不替人类改写进度账。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: open（接真实渠道前必须补）
  summary: `POST /api/payments/callback` 无任何鉴权，任何人可投递 `{result:'fail'}` 关掉他人订单；mock 网关端点也没有环境开关。
  evidence: 冻结意图明写「回调入口不校验身份（网关不认人）」，故 2.2 不补签名/共享密钥是遵意而非遗漏。代价是：回调端点等于一个「按 orderId 改状态」的公开写入口，且 `409 ORDER_NOT_PAYABLE` 与 `404 ORDER_NOT_FOUND` 可被用来探测订单是否存在/是否已支付（网关侧的归属校验对回调侧不适用）。接真实渠道时必须加签名校验（HMAC + 时间戳防重放）与网关下线开关；单影院内网演示可接受，但不能原样上线。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: open（3.2 落地时必须回答）
  summary: 票表的 `UNIQUE (seat_id, show_id)` 是**全量**唯一，Story 3.2 作废退款后再售同一座位会插不进第二张票，除非作废时删除票行。
  evidence: 2.2 的冻结边界把「一座一票」定为全量唯一（不是偏索引），因为它要当超卖的最终闸；这同时意味着票是「一辈子一张」的账本。3.2 的作废要么删票行（丢历史），要么把唯一约束改成偏索引 `WHERE voided_at IS NULL`（要新迁移 + 新列）。2.2 不预判这个形状，只保证此刻的闸是真的（`tests/payment-callback.test.ts` 有 P2002 用例）。

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: resolved（2.5 的谓词就是 `status = 'pending' AND expires_at <= now`（`src/order/order-sweeper.ts` 的 `closeExpiredOrder`），「已支付但过窗」用例钉住 `paid` 不动、座位仍 `sold`、票 1 张）
  summary: 2.5 的关单扫描必须只扫 `status = 'pending'` 且已超窗的订单，否则会把「越过 300s 但已付」的订单关掉。
  evidence: 2.2 裁定「判定只认订单状态，不看 `expires_at`」：越窗但 2.5 还没关单时回调照样出票（用例「越过 300s 但订单仍 pending…先到者赢」）。若 2.5 按 `expires_at < now()` 无差别关单，就会把刚付完的 `paid` 订单改成 `closed`，等于「钱收了、座位放走」。扫描器与回调共用同一条 ADR-4 骨架（`FOR UPDATE` 订单行 → 见 `pending` 才动）时此风险自然消失，2.5 的 spec 应把它写成第一条边界。

## Deferred from: code review of spec-2-2-mock-payment-gateway + spec-2-5-order-timeout-close (2026-12-11)

- source_spec: `_bmad-output/implementation-artifacts/spec-2-2-mock-payment-gateway.md`
  status: open
  summary: AGENTS.md 的「幂等键统一在 `src/shared/` 实现」未兑现 —— 判重（`FOR UPDATE` + 判定表 + P2002 回读）全部长在 `src/order/payment.service.ts` 里，`src/shared/` 没有幂等模块。
  evidence: 2.2 的判重不是通用工具，而是「订单行锁 + 三态判定表」这一具体形状；抽成 `src/shared/` 的通用函数会把「这条订单凭什么算已结算」藏进参数里（与 D-049 拒抽通用释放函数同一理由）。修法有两条且互斥：① 把判重搬进 `src/shared/`，② 改 AGENTS.md 条款为其收窄表述（如「幂等键的**命名与唯一约束**统一，判重逻辑留在各域」）。后者要动 `bmad-project-context` 受管块，故本轮不处理；3.2 的作废幂等会第二次撞上这条，届时必须二选一。

- 复用（本轮复现、结论不变，不重复登记）：`POST /api/payments/callback` 无鉴权（见上面 2.2 段「回调入口不校验身份」条）、票表 `UNIQUE (seat_id, show_id)` 全量唯一与 3.2 作废的冲突（见上面 2.2 段对应条）。两者状态仍为 `open`。

## Deferred from: 2.2b 支付页（2026-12-12）

- source_spec: `tests/concurrency/lock-timeout.test.ts`（不是 spec 缺陷，是全量套件的稳定性问题）
  status: open
  summary: `lock-timeout.test.ts` 的实时定时器用例在全量套件负载下偶发失败（一次全量跑出 9 条红：`expected 0 to be greater than or equal to 1` / `expected 1 to be greater than or equal to 2` / `shutdown 在在途轮收尾前就返回了`），单独跑该文件 31 项全绿，随后两次全量也全绿。
  evidence: 这些用例用**真实** 1s 定时器而不是注入时钟（1.3 的矩阵用例用的是 `sweepExpiredLocks({ now })`，端到端那条才用真定时器），依赖「预算内取消」「下一拍被跳过」这类与墙钟赛跑的断言；套件从 16 个文件涨到 18 个、单轮耗时从 ~55s 涨到 ~65s 后，抖动窗口变窄。**不是 2.2b 引入的缺陷**（本轮唯一的后端改动是座位图多一次 `order` 查询，这些用例不经过该路径），但会污染「全绿」这个信号。
  evidence_2: 处置备选 ① 把这些断言也改成注入时钟（`startLockSweeper` 接受 `now` 提供者），② 保留真定时器但把断言窗口放宽到 2 个周期。①更彻底、更慢；②会把「重入保护」的严格性降低。**下次动 1.3 的扫描器或加并发用例时必须先解决**，否则「全绿」将逐渐失去证据价值。

- source_spec: `web/src/api.ts`（2.2b 的交付边界）
  status: open
  summary: 「我的票」完整列表页未做 —— 支付页只在 `paid` 当场显示结算响应里的票号，刷新之后看不到已购的票。
  evidence: 2.2b 的 `Never` 明确「只显示刚出的那张票」，完整列表属独立交付面（`GET /api/tickets` 已在 2.6 就绪，缺的只是页面）。做它要回答「票列表和订单列表是两个页面还是一个」，与会话式的「一次一笔」交互不同，值得单独一轮设计而不是塞进支付页。

## Deferred from: 2.2b 评审轮 round 1（2026-12-12）

- source_spec: `web/src/App.tsx`（`openOrderPanel` 与场次选择的关系）
  status: open
  summary: 支付面板开着时切换场次，面板仍是原场次的订单，座位图已换成新场次；`paid` 文案「座位图上这一格已变为已售」指向一个不存在的格。
  evidence: 面板是**订单级**对象（`PayPanelState.order` 自带 `showId`），场次是**页面级**选择（`selectedShowId`），两者没有约束关系。可选的三种处置：① 切场次即收起面板（最省事，但用户会失去「先去看看别场再回来付」的能力）② 切场次时若面板属于别场，在面板上标注「这单属于 XX 场次」并禁止「继续选座」的误导 ③ 面板固定在订单场次、切换场次时提示「你有未支付订单」。三者的取舍取决于「一次只买一场还是可以并行」这个产品问题，本故事 AC 未覆盖，**建议与「我的票」列表页一起设计**（那页天然要回答「跨场次的订单怎么组织」）。
  evidence_2: 现状不会产生错误数据：支付仍打到正确的 `orderId`，座位图刷新用的也是 `order.showId`（`handlePay` 的 404 分支与成功分支都显式传 `order.showId`），受影响的只是文案指向与视觉一致性。

## Deferred from: 3.1 锁座实时监控（2026-12-12）

- source_spec: `_bmad-output/implementation-artifacts/spec-3-1-lock-monitoring.md`
  status: open（留给 3.3 一并理顺）
  summary: 扫描器**整轮查询抛错**时 `lastRunAt` 与 `rounds` 仍会刷新（`lock-sweeper.ts` / `order-sweeper.ts` 的 `finally` 语义是「进程还在扫」），于是一个「每拍都失败」的 sweeper 在 `/health` 里表现为 `running=true` 且 `lastRunAt` 新鲜 —— 判据①②都看不见它。
  evidence: 3.1 的冻结块 `Never` 第二条禁止改两个扫描器的内部判定（只许读它们已有的 stats 出口），所以本故事不修。可见的只剩症状侧：若整轮查询一直失败，到期锁不被回收 → 超过 2 个周期后判据③（staleExpiredLocks）会 degraded。判据②要能看见「轮在但不出活」，需要一个**只增不改语义**的新 stats 字段（例如 `lastErrorAt` / 连续失败轮数），那是扫描器的改动 + 新规格。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-1-lock-monitoring.md`
  status: open（3.3 对账告警时一并处理）
  summary: `/health` 里 `countStaleExpiredLocks` 的查询失败（含超过 1s 预算被取消）落 **500**（`serializeError` 的兜底），不是 503 degraded —— 探针能判坏（「非 200 即坏」），但 500 与 503 的语义在本接口混用。
  evidence: 冻结块把 degraded 的判据限死在三个可观测信号，吞错转 503 属于越界（Design Note 9 的裁定）。副作用是每拍都会打一条 `[api] 未预期错误`，日志噪音在库故障期间会持续放大。理顺方式有两条（需人方裁定）：① 允许「查询失败」成为第四个判据并映射成 503；② 保持 500，但在探针文档里写明「500 与 503 都算不健康，503 才代表『进程活着但任务没在干活』」。

## Deferred from: 3.1 评审（2026-12-12，三层 24 条）

- source_spec: `_bmad-output/implementation-artifacts/spec-3-1-lock-monitoring.md`（Review Triage Log #16）
  status: open
  summary: `AGENTS.md` 没有记录 3.1 引入的三条新边界（`src/ops/` 只读、只靠组合根注入；观众路由不 import ops；运营令牌与 `X-Client-Id` 是两套身份）。
  evidence: 边界已经由 `tests/module-boundary.test.ts` 的三条契约钉住，但 agent 上下文里的「Where things are / Conventions」仍只写到四个子域中的三个，下一个故事（3.2）的 agent 读 `AGENTS.md` 时看不到 ops 的规则。修法要动 `bmad-project-context` 的受管块，按纪律不在故事内改；下次刷新 context 时一并补。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-1-lock-monitoring.md`（Review Triage Log #18）
  status: open（maybe-false，未证实）
  summary: 「首轮即卡死」的扫描器会让 `/health` 永久判 ok：`running=true` 且 `lastRunAt` 一直是 `null` 时，三个判据都不命中。
  evidence: 3.1 有意不把 `lastRunAt === null` 当第四个信号（冻结块只认三个），代价就是这个窗口。能否发生取决于「首轮会不会永久挂住」：回收事务有 500ms 语句级超时，但扫描器的两处**批量查询**没有（见本文件上方 1.3 第 1 轮评审 #14 那条），连接池占满 + 无超时时理论上成立。3.1 补了探针侧的查询超时（超时 → 500），所以真发生时至少不再挂死、探针能报坏；但「绿灯」这一形态本身仍未被证实或否定。要证实需要：占满连接池并让首轮批量查询永挂，观察 `/health` 是否持续 200。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-1-lock-monitoring.md`（Review Triage Log #9/#6 的文档部分已修，此处留接口语义）
  status: open（3.3 对账时一并回答）
  summary: 持锁列表的 `total` 是「未释放的锁数」而非「被占座位数」——已被订单接管的 pending 座位不在其中，运营若按 `total` 判断占用率会偏低。
  evidence: 列表的取数条件是 `released_at IS NULL`（与回收扫描器一致），而 2.1 的接管会把 `released_at` 置位、座位仍 `locked`。README 已写明这层差异（3.1 评审 #9），但没有「当前占用视图」这个接口；3.3 的对账要同时读座位状态与订单，是回答它的合适位置。

## Deferred from: 3.3 spec 规划（2026-12-12）

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Design Note 5）
  status: resolved（Story 3.2：加 `ticket.voided_at` + 规则 2 排除已作废票，见下「Deferred from: 3.2 强制释放与作废」）
  summary: `ticket` 表没有失效列，3.2 的作废若「保留票行 + 把座位释放为 available」，3.3 的规则 2（`TICKET_WITHOUT_SOLD_SEAT`）会把每一张作废票报成不一致 —— 对账从此常态误报。
  evidence: `prisma/schema.prisma:139-155` 的 `Ticket` 只有 `id/orderId/showId/seatId/holderId/createdAt`，无 `voided_at`；而 `tests/module-boundary` 与 3.3 的 `Always` 都禁止 3.3 自己改 schema。二选一：3.2 加 `voided_at`（新迁移）并让规则 2 排除已作废票，或 3.2 作废直接删票行（则规则 2 无需改）。选哪条决定 3.3 的实现是否需要跟着改判据。

## Deferred from: 3.3 评审（2026-12-12，三层 21 条裁定）

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #1，盲审 #1 / 边界 #1 / 盲审 #8 合并）
  status: resolved（Story 3.2 追加规则 5 `ORDER_ON_SELLABLE_SEAT`，人方 2026-12-12 11:31 批准「要，纳入 3.2」）
  summary: 四条不变式没有「订单 ↔ 座位」这条边：`paid` 订单 + 座位 `available`/`locked` + 无票时四类全为 0，对账报 `consistent`。
  evidence: `src/ops/reconcile.service.ts` 只遍历 `seat.status` 的两个分支（`sold` 查票、`locked` 查锁与未关单占位），`openOrderSeats` 只在规则 4 里当「有主」用，从不反向检查「订单占着的座位是否仍可选」。这正是「已 `closed` 收 success 回调只 409、不落退款」（2.2 条，见上方）在库中的可见形态之一，以及 3.2 作废「删票行 + 释放座位 + 订单仍 `paid`」的形态。**3.3 不加第五条规则**：四条规则是冻结块逐条列出、人方批准的范围，加规则属意图变更。3.2 定作废口径时必须同时回答「要不要一条 `ORDER_ON_SELLABLE_SEAT`」，否则作废出来的数据对账看不见。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #7）
  status: open（原条目「3.3 对账时一并回答」的承诺未兑现，转交 3.2）
  summary: 3.1 登记的「持锁列表 `total` 是未释放锁数、不等于被占座位数」需要一个「当前占用视图」，3.3 的手动对账没提供它。
  evidence: 对账报告只有 `scanned` 四个行数与不一致明细，没有「按场次汇总 available / locked / sold / 被订单接管」这种可当占用率用的输出；`total` 口径问题因此仍然悬空。3.3 读的四份快照已包含所需的全部数据，补一个只读汇总端点成本很低，但那是独立交付面（会新增响应契约，属新故事而非 3.3 的微调）。3.2 落地时若已经在对账里加规则，可顺手把这个汇总一并给出。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #11，盲审 #12 / 边界 #5 合并）
  status: open（全仓 POST 端点的共性，非 3.3 引入）
  summary: `express.json()` 是 app 级、装在所有路由之前，于是「匿名 + 不可解析 JSON 体」的 POST 直接得到 body-parser 的 400（且该回包没有 `no-store`），连身份闸都走不到。
  evidence: `src/app.ts:82` 的 `app.use(express.json())` 在 `createOpsRouter` / `createReconcileRouter` / 订单与支付路由之前。对账端点本不接受任何 body，泄漏面为零，所以不是本条要修的理由；真正的隐患是它与「403 只用于身份、400 只用于参数」的语义口径不一致，且未来任何「先鉴权后解析」的需求都要绕开这一层。修法（按路径跳过解析 / 改 raw / body-parser 错误也回 `no-store`）会同时影响 2.x 的三条写路径，属一次跨故事改造，需单独立项。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #12，盲审 #13 / 边界 #3 合并）
  status: open（与上方 1.3 第 1 轮评审 #14「扫描器的两处批量查询没有语句级超时」同类）
  summary: 对账的四份全表读取既无语句级超时也无单飞：慢库或连接池占满时一次请求可远超前端预算，并发 POST 会成倍放大全表扫描。
  evidence: `src/ops/reconcile.routes.ts` 的 `readSnapshot` 用 `Promise.all` 直接调四个 reader，没有 `set_config('statement_timeout', ...)`（`src/seat/lock-sweeper.ts` 已有先例），也没有「同一时刻只允许一份在途快照」的合并。票表随售出永久增长，3.1 的「上限 = 限购 × 座位数」论证不适用于它，复扫命中时成本再翻一倍。单影院手动端点的量级由 spec 的 Design Note 1 明确接受，故本条按「量级证据到齐再改」处理（FR-11 的实测口径）。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #17，盲审 #18）
  status: resolved（Story 3.2 合并成 `src/ops/ops.routes.ts` 的单个 `createOpsRouter`，`/api/ops` 只挂一次）
  summary: `app.ts` 在同一个 `/api/ops` 前缀上挂了两个 router，`operatorToken` 与 `listActiveLocks` 各注入两次；将来要加前缀级中间件得写两遍。
  evidence: `src/app.ts:110`（`createOpsRouter`）与 `:121`（`createReconcileRouter`）。当前无行为影响：`/locks` 与 `/reconcile` 路径不重叠，Express 顺序无关。合并成一个 ops 路由要动 3.1 的装配与其测试（9 例），单独为它开一轮改动收益不抵风险；3.2 必然还要往 `src/ops/` 加路由，届时一并收口成一个 `createOpsRouter` 更省。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #3，盲审 #3 / 边界 #6 合并）
  status: resolved（人方 2026-12-12 11:25 裁定「改原文」，Approach 已改为「一条摘要 + 少量样本」，代码不变）
  summary: 冻结块 Approach 写「对每条打结构化告警日志」，实现与其 Tasks 一致地只打**一条摘要**（`total` / `truncated` / `counts` / `checkedAt` / `scanned` / 最多 10 条样本）。两处文本互相矛盾。
  evidence: spec 的 `<frozen-after-approval>` 内 Approach 段与 `## Tasks` 的「一条摘要 `console.warn`」直接冲突；实现选了更具体的一条，并在 Implementation Notes 记录，按 AGENTS 的纪律未改冻结块原文。按评审规则「fix 是编辑本 spec」不予修改，但这属于「冻结块与实现不一致」，需人方在两种处置里选一：① 人方改冻结块为「一条摘要 + 样本」，② 实现改为逐条结构化日志（大库上会刷屏，需配采样上限）。**人方 2026-12-12 11:25 选了 ①**：Approach 改为「一条摘要 + 少量样本」，Tasks 不动，Spec Change Log 按人方指示未加条目（授权直接记录在 Implementation Notes 与 Triage #3）。

## Deferred from: 3.2 强制释放与作废（2026-12-12）

- source_spec: `_bmad-output/implementation-artifacts/spec-3-2-force-release-void.md`（Implementation Notes「已知后果」）
  status: resolved（人方 2026-12-12 14:00 裁定：3.3 规则 1 改「存在任意票行（含已作废）即一致」，判据不引入 `starts_at` / 时钟）
  summary: 已开场作废的座位（票已失效、座位仍 `sold`）会被 3.3 的规则 1 报成 `SOLD_WITHOUT_TICKET` —— 每次开场后退票都会留下一条「不一致」，直到有人手动复核。
  evidence: 规则 1 的判据原是「`sold` 必须有有效票」，3.2 只被授权改规则 2（排除已作废票），规则 1 原文未动。结果就是「开场后作废」这一合法终态在报告里长成脏数据。建议文本已写进 `spec-3-3-reconciliation-alert.md` 的 `## Spec Change Log`（现标「人方裁定已采纳」），冻结块已按裁定改写；`tests/ops-actions.test.ts` 那条钉住旧口径的用例已**故意翻转**为「不再报出」。**未开场的作废不受影响**（座位已回 `available`，R1 不适用）。同日另加规则 6 `VOIDED_WITHOUT_REFUND` 接住「作废只写了一半」的形态。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-2-force-release-void.md`（Implementation Notes 第 2 条）
  status: open（可选加固，需人方定口径）
  summary: 「未开场作废但座位已不在 `sold`」时选择**不回滚**（票仍作废、退款仍登记、`seatReleased: false`），而不是像 `settlePayment` 那样整笔回滚报 409。
  evidence: 回滚会让运营永远处置不了这张异常票 —— 而「异常票无路可退」正是 FR-13 要解决的问题。代价是这种脏库形态下 AC4 的「座位回 `available`」不成立，且只有一条 `console.warn` 留痕（审计行的 `outcome` 仍记 `applied`，因为它描述的是「作废这一动作生效了」）。若要更严格，可给 `ops_action_log.outcome` 增加第二个取值（如 `applied_seat_skipped`）并让测试断言它 —— 那要改审计的语义契约，属独立小故事。

- source_spec: `_bmad-output/implementation-artifacts/spec-3-3-reconciliation-alert.md`（Triage #7）
  status: open（3.2 未顺手补「当前占用视图」）
  summary: 3.1 的「持锁列表 `total` 不等于被占座位数」所需的占用汇总视图仍然没有出口。
  evidence: 3.2 只按要求动了作废与两条写入口，没有新增只读汇总端点（新增响应契约属独立交付面，不该塞进写路径的故事）。所需数据在 3.3 的四份快照里已经齐了，补一个只读汇总成本仍然很低。
