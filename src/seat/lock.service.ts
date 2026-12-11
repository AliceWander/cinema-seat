import { Prisma } from '../generated/prisma/client';
import { config } from '../shared/config';
import { prisma } from '../shared/db';
import {
  concurrentConflict,
  lockLimitExceeded,
  notLockHolder,
  seatNotAvailable,
  seatNotCancellable,
  seatNotFound,
  showNotFound,
} from '../shared/errors';
import { releaseLockedSeat } from './seat-release';
import { transitionSeat } from './seat-state';

/** 201 的响应体形状：只说「这把锁」，座位图 DTO 不加字段（见 spec 的 Never）。 */
export interface LockView {
  id: number;
  seatId: number;
  expiresAt: string;
}

/**
 * 锁座（FR-2 / FR-5 / ADR-1）。
 *
 * 互斥**只由数据库判定**，进程内没有任何 Map / mutex：
 * 0. 事务一开头先取事务级 advisory 锁 `pg_advisory_xact_lock(hashtext(holderId))`，把**同一 holder**
 *    的并发锁座串行化（FR-5 限购的前提，见下方「为什么需要它」）。
 * 1. 先经状态机做条件更新 `available → locked`（`transitionSeat`），影响行数 == 1 作为唯一成功判据。
 *    并发第二个请求在该行锁上等待，前一个提交后 READ COMMITTED 重新求值 WHERE → 0 行 → 409。
 *    座位级的三种失败（不存在 / 不属于该场次 404、已被他人锁 / 已售 409、自己重复锁 409）都在这
 *    一步由「0 行 + 补读」给出，**先于限购判定** —— 限购只在「座位确实可锁」时才有资格说话。
 * 2. 跃迁赢下之后才数该 holder 的「有效锁」（`holder_id = ? AND released_at IS NULL AND
 *    expires_at > 应用时钟`）；已达 `config.maxLocksPerHolder` 就抛 409 `LOCK_LIMIT_EXCEEDED`。
 *    此时跃迁那一行已经写了，但抛错让整个事务回滚 —— 座位回到 available，不留「占了座却没锁」的半态。
 * 3. 未超限才插锁记录；偏唯一索引 `(seat_id, show_id) WHERE released_at IS NULL` 撞车时
 *    整个事务回滚，不会留下「座位已锁、却没有锁记录」的半态。
 * 4. 0 行之后补读一次 seat 只用于拼 404/409 文案，不参与判定，因此不加 FOR UPDATE。
 *
 * 为什么需要 advisory 锁（而不是「先 count 再 insert」）：它不是为了降低竞争，而是正确性的前提。
 * READ COMMITTED 下并发事务互相读不到对方未提交的锁行，8 个并发各自 count 都只看到 3 把，
 * 然后各自插入 —— 名额会被超过。advisory 锁不存任何状态，只把同一 holder 的事务排成队：
 * 前一个提交后，后一个的 count 才在**已提交**的行上重新求值，于是「第 5 个」必然看到 4 把。
 * 不同 holder 互不排队（键是 `hashtext(holder_id)`）；`hashtext` 是 32 位，不同 holder 有极小概率
 * 撞同一个键，表现为偶发串行 —— 只损吞吐、不影响正确性（各自计数仍准确），故不引入 64 位拼接。
 * `hashtext` 属于 `pg_catalog` 的内部函数（未在官方文档中列出，但自 8.x 起长期稳定）；spec 明确指定
 * 用它，换来的是「不需要额外建表 / 不引入第二份计数状态」。
 *
 * 为什么要「计数表」之外的第二份状态不行：上限是「有效锁行数」这个**派生值**，有效期由 expires_at
 * 与回收扫描器决定；再维护一份计数器就要跟着「创建 / 取消 / 到期回收 / 订单接管」四条路径同步，
 * 漏改一条就长期偏移。advisory 锁只在事务期间排队，不落任何状态。
 *
 * 计数的三个条件缺一不可：`released_at IS NULL` 排除已取消 / 已被订单接管的锁；
 * `expires_at > 应用时钟` 排除「已到期但 1.3 的扫描器还没回收」的锁 —— 否则观众会被自己的过期锁
 * 白占名额 120s。时钟用应用进程时间，与写 `expiresAt`、与 1.3 的扫描器同一个源（ADR-2）。
 *
 * 顺序是 advisory → 跃迁 → count → 插锁，「先占后数」也不会超发：advisory 已经把同一 holder 的
 * 锁座事务排成队，count 发生在**本事务插入之前**，数到的正是此前已提交的那批有效锁；同一 holder
 * 不存在「另一个事务正在插入、却数不到」的窗口。排在跃迁之后是为了让座位级错误（404 / 座位冲突 /
 * 自己重复锁）由状态机先说话 —— 若先计数，「满 4 把时锁一个不存在的座位」会报限购而不是 404，
 * 「满 4 把时重复锁自己已持有的座位」也会把 FR-5 的「已有有效锁 → 409 SEAT_NOT_AVAILABLE」盖成限购。
 * 代价是超限时白占一次座位行锁（跃迁写入随后回滚），换来的是两条既有契约都不被限购改变。
 *
 * 不做幂等返回：FR-5 明文「已有有效锁时再锁返回冲突」，同一 holder 重复锁同座同样 409
 * `SEAT_NOT_AVAILABLE`（限购只数名额，不改这条判定口径）。
 */
export async function lockSeat(showId: number, seatId: number, holderId: string): Promise<LockView> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        // 同一 holder 的锁座串行化。刻意写在事务内：`_xact_` 版本在提交 / 回滚时自动释放，
        // 不需要配对 unlock，也不会因为抛错而泄漏。
        // 用 $executeRaw 而不是 $queryRaw：`pg_advisory_xact_lock` 返回 void，driver adapter 无法把
        // void 列反序列化成结果行（P2010 UnsupportedNativeDataType），而 executeRaw 只取受影响行数。
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${holderId}))`;

        // 先跃迁：座位的三种失败（404 / 已被他人锁 / 自己重复锁）由这里先给出，限购不得盖掉它们。
        const won = await transitionSeat(tx, { seatId, showId, from: 'available', to: 'locked' });

        if (!won) {
          const seat = await tx.seat.findFirst({
            where: { id: seatId },
            select: { showId: true, status: true },
          });

          // 座位不存在，或存在却属于别的场次：对外一律 404，且本次事务未写入任何行。
          if (seat === null || seat.showId !== showId) throw seatNotFound(seatId, showId);

          throw seatNotAvailable(seat.status);
        }

        // 座位已确实可锁，才轮到名额：计「有效锁」——未释放 **且** 未到期，与座位状态无关
        // （账本与状态分叉时以账本为准，FR-5 的口径是名额不是座位）。
        const countedAt = new Date();
        const activeLocks = await tx.lock.count({
          where: { holderId, releasedAt: null, expiresAt: { gt: countedAt } },
        });

        // 超限：跃迁那一行已写，抛错让整个事务回滚 —— 座位回到 available，账本不留新行。
        if (activeLocks >= config.maxLocksPerHolder) {
          throw lockLimitExceeded(config.maxLocksPerHolder);
        }

        // TTL 在**赢下跃迁之后**才算：挂在事务外算会把排队等锁的时间算进这 120s，
        // 赢家的实际窗口被侵蚀（并发越大越明显）。
        // 仍用应用时钟（ADR-2：expires_at 是唯一真相源），1.3 的扫描器与 3.1 的剩余时长
        // 以同一个时钟比较，不与库时钟各执一词。
        const expiresAt = new Date(Date.now() + config.lockTtlSeconds * 1000);

        try {
          const lock = await tx.lock.create({
            data: { seatId, showId, holderId, expiresAt },
            select: { id: true, seatId: true, expiresAt: true },
          });

          return { id: lock.id, seatId: lock.seatId, expiresAt: lock.expiresAt.toISOString() };
        } catch (error) {
          // 物理兜底被触发：该座位已有未释放的锁记录（数据不一致，或并发下另一条路径已写入）。
          // 抛错让 Prisma 回滚整个事务，座位状态随跃迁一并撤销。
          if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
            throw seatNotAvailable('locked');
          }
          throw error;
        }
      },
      {
        // 100 并发抢同一座位时，没抢到的请求会排在行锁后面。这里刻意压在 web 端 10s 请求超时之内
        // （maxWait 3s + timeout 5s = 最坏 8s）：否则会出现「页面报超时，锁其实已提交」的假失败。
        maxWait: 3_000,
        timeout: 5_000,
        // 显式声明：判定依赖「对方提交后重新求值 WHERE」，这正是 READ COMMITTED 的语义。
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    // advisory 锁把同一 holder 的请求排成队，队排得太长时会等到 maxWait（P2024）/ timeout（P2028），
    // 写冲突是 P2034。这些与 cancelLock 同口径映射为可重试的 409，不以 500 暴露；原始 code 落日志。
    if (isRetryableConflict(error)) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'unknown';
      console.warn('[api] lockSeat 遇到可重试冲突，映射为 409', code, error);
      throw concurrentConflict(error);
    }
    throw error;
  }
}

/** 取消锁 200 的响应体：只说明「这把座位回到了可选」，不暴露曾由谁持有。 */
export interface CancelLockView {
  seat: { id: number; status: 'available' };
}

/**
 * 取消自己的持锁：座位立即回到 available，别人下一毫秒就能锁（新需求）。
 *
 * 判定口径与锁座一致 —— 仍然只由数据库说话，进程内没有任何互斥。成功要**两步都过**：
 * 1. 账本层：`UPDATE lock SET released_at = <应用进程时间>
 *    WHERE seat_id=? AND show_id=? AND holder_id=? AND released_at IS NULL` 影响行数 >= 1
 *    （`released_at IS NULL` 是判据的一部分：只有「未释放」的锁才是可取消的锁）。
 *    别人持锁时影响 0 行、且**没有任何写入**，所以 403 不可能留下副作用；同一 holder 并发两次取消，
 *    也只有一条会赢（另一条 0 行 → 409）。
 *    时间取进程内的 `new Date()`，不是 SQL `now()`：与 `lockSeat` 写 `expiresAt` 用同一个应用时钟
 *    （ADR-2），回收扫描与剩余时长也按它比较；改用库时钟会让两套时钟在机器间漂移时各执一词。
 *    released_at 置位是「释放」这个动作本身（有效性看的是 expires_at，时间口径不因它改变）。
 * 2. 座位状态层：赢下账本后才把座位放回可选，走共用的一步 `releaseLockedSeat`（内部即
 *    `transitionSeat` 的条件更新，影响行数 == 1）；它返回 false 时整事务回滚，不留
 *    「锁已释放、座位仍锁死」或反向的半态。这一步与 1.3 的回收共用，但账本置位的 WHERE、
 *    成功判据与失败处置两边不同，刻意不抽（`decision-log.md` D-049）。
 * 3. `>= 1` 能成立，是因为同一座位同一场次至多一条「未释放」的锁 —— 由迁移里的偏唯一索引
 *    `UNIQUE (seat_id, show_id) WHERE released_at IS NULL` 物理保证
 *    （`prisma/migrations/20261211034244_add_seat_lock/migration.sql`，Prisma schema 表达不了，手工声明）。
 *    写成 >= 而不是 == 1，是为了库被外部改脏（多出第二条有效锁）时仍能放开，而不是报「没有可取消的锁」。
 * 4. 判定之外的补读（show / seat / lock）只决定**失败原因的归属**，固定顺序：404 → 403 → 409。
 *    403 优先于 409，是因为需求里唯一的硬规则是「解别人的锁直接 403」——只要该座位挂着别人的有效锁，
 *    哪怕座位状态看起来是 available / sold，也不该用「未被锁定 / 已售出」把这条硬规则盖掉。
 *    补读不参与成功与否的判定，也不保证「补读到的原因」与判定那一刻完全同一（并发下座位可能刚好被别人
 *    锁走或刚被回收）；因此这里刻意不提高隔离级别，读到已经变化的原因是允许的，只是文案可能偏旧。
 *
 * 索引：账本查询的等值条件 (seat_id, show_id) + `released_at IS NULL` 正好被上面那条偏唯一索引覆盖，
 * 至多命中 1 行；holder_id 只是这一行上的残差过滤，不需要为它单独建索引（本次未新增迁移）。
 *
 * 座位不存在或属于别的场次一律 404；场次本身不存在同样 404，但用既有 SHOW_NOT_FOUND，
 * 免得同一个 URL 上 GET 与 DELETE 对「场次不存在」给出两种语义。
 * 不对 `expires_at` 设门槛：已到期但扫描器尚未回收的锁仍是「本人名下的锁」，
 * 允许观众主动放开比让他干等更符合需求；置 released_at 只是账本记账，不影响 ADR-2 的有效性口径。
 *
 * 重复取消：同一 holder 第二次 DELETE 命中 0 行 → 409 SEAT_NOT_AVAILABLE（「未被锁定」），不做幂等
 * 204。这是刻意的：需求只规定了「解别人的锁 403」，自己的重复取消未定；与锁座「同一 holder 重复锁同座
 * 409」保持同口径，避免同一资源上并存两套「重试算成功」的语义。
 *
 * 加锁顺序是 lock → seat，与 `lockSeat` 的 seat → lock 相反。不为此调换顺序：先改座位状态就得在
 * 「是不是本人」还没判出来时白写一次 seat，而这个写是必须回滚的。两个方向的重叠窗口只出现在同一座位
 * 的并发取消/锁座上，且 lockSeat 的跃迁要求 `status='available'` —— 只要座位还是 locked，它就拿不到
 * 新锁。真的撞上死锁 / 事务超时（P2034 / P2028 / P2024 / 40P01）时按可重试冲突映射为 409，
 * 原始错误挂在 cause 上并打一条 warn，而不是让它以 500 暴露或凭空消失。
 */
export async function cancelLock(
  showId: number,
  seatId: number,
  holderId: string,
): Promise<CancelLockView> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        const releasedAt = new Date();

        // 成功判据：>= 1 行被释放。用 >= 而不是 == 1，账本万一有两条本人的有效锁（偏唯一索引不该允许，
        // 但数据被外部改过时不至于把「明明释放了」报成「没有可取消的锁」）。
        const released = await tx.lock.updateMany({
          where: { seatId, showId, holderId, releasedAt: null },
          data: { releasedAt },
        });

        if (released.count >= 1) {
          const freed = await releaseLockedSeat(tx, { seatId, showId });
          if (freed) return { seat: { id: seatId, status: 'available' } };
          // 跃迁不成立（座位已不在 locked）：落到下面统一补读，只为把失败原因说准；事务必然回滚。
        }

        const show = await tx.show.findUnique({ where: { id: showId }, select: { id: true } });
        if (show === null) throw showNotFound(showId);

        const seat = await tx.seat.findFirst({
          where: { id: seatId },
          select: { showId: true, status: true },
        });

        if (seat === null || seat.showId !== showId) throw seatNotFound(seatId, showId);

        // 403 只看归属，不看座位状态：需求唯一的硬规则是「解别人的锁直接 403」，
        // 座位状态再异常也不该把这条规则盖成 409 文案。
        const activeLock = await tx.lock.findFirst({
          where: { seatId, showId, releasedAt: null },
          select: { holderId: true },
        });

        // 本人那条锁在上面没命中，说明这条有效锁不归自己（否则影响行数会 >= 1）。
        if (activeLock !== null && activeLock.holderId !== holderId) throw notLockHolder(seatId);

        // 剩下才是「没得取消」：已售 / 已被放开 / 锁定却无锁记录，文案按座位状态说。
        throw seatNotCancellable(seat.status);
      },
      {
        // 与锁座同一组参数（见 lockSeat）：取消同样必须在 web 端 10s 请求超时之内给出确定答案。
        maxWait: 3_000,
        timeout: 5_000,
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      },
    );
  } catch (error) {
    // 死锁 / 写冲突 / 事务与连接池超时都是并发下可重试的 409，不是 500。
    if (isRetryableConflict(error)) {
      const code = error instanceof Prisma.PrismaClientKnownRequestError ? error.code : 'unknown';
      console.warn('[api] cancelLock 遇到可重试冲突，映射为 409', code, error);
      throw concurrentConflict(error);
    }
    throw error;
  }
}

/** 事务级并发/容量冲突：Prisma P2034（写冲突）、P2028（事务超时）、P2024（连接池等待超时）。 */
const RETRYABLE_CONFLICT_CODES = new Set(['P2034', 'P2028', 'P2024']);

/**
 * 可重试 → true。先按结构化码判定；结构化码没命中时**不直接否定**，退回文案匹配 ——
 * 驱动把 SQLSTATE 塞在 message 里（如 `P2010` 包裹的 `40P01 deadlock detected`）时仍能识别。
 */
function isRetryableConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError && RETRYABLE_CONFLICT_CODES.has(error.code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : '';
  return message.includes('40P01') || message.includes('deadlock detected');
}
