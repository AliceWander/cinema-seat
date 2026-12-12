import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app';
import {
  listOpenOrderSeatKeys,
  listTicketKeys,
  type TicketKey,
} from '../src/order/order-reconcile.queries';
import {
  collectMismatches,
  intersectMismatches,
  reconcile,
  toReport,
  type Mismatch,
} from '../src/ops/reconcile.service';
import { listActiveLocks, type ActiveLockRow } from '../src/seat/lock.queries';
import { listSeatStatusRows, type SeatStatusRow } from '../src/seat/seat-reconcile.queries';
import { prisma } from '../src/shared/db';

/**
 * 对账告警（Story 3.3 / FR-14）—— 冻结块的 I/O 矩阵与 AC1–AC7。
 *
 * 两段：
 * 1. **注入快照**：直接给 `createApp` 传四份假数据，逐条钉住四条规则、排序去重、截断、403、
 *    双扫去抖动与读错误 500。这一段的判据不依赖库里有什么，因此「零误报」是可精确断言的。
 * 2. **真库 + 真查询**：夹具一场四座（`available` / `locked`+有效锁 / `sold`+票 /
 *    `locked`+`pending` 接管），`available` 座上另压一张 `closed` 订单（已关单不算占位），
 *    验证三份新查询的 SQL 形状与组合根接线；断言只针对本夹具的
 *    `showId` —— 对账是全库的，别人留下的行不该让本文件红。
 */
const OPERATOR_TOKEN = 'test-operator-token';

const ZERO_COUNTS = {
  ACTIVE_LOCK_ON_UNLOCKED_SEAT: 0,
  LOCKED_SEAT_WITHOUT_OWNER: 0,
  ORDER_ON_SELLABLE_SEAT: 0,
  SOLD_WITHOUT_TICKET: 0,
  TICKET_WITHOUT_SOLD_SEAT: 0,
  VOIDED_WITHOUT_REFUND: 0,
};

interface KeyRow {
  showId: number;
  seatId: number;
}

interface Snapshot {
  seats: SeatStatusRow[];
  activeLocks: ActiveLockRow[];
  /** Story 3.2 起票带作废态：规则 2 只对有效票说话；`refunded` 供规则 6 判「作废是否落退款账」。 */
  tickets: TicketKey[];
  openOrderSeats: KeyRow[];
}

interface MismatchBody {
  type: string;
  showId: number;
  seatId: number;
  seatMissing?: boolean;
}

interface ReconcileBody {
  status: 'consistent' | 'mismatch';
  checkedAt: string;
  scanned: { seats: number; activeLocks: number; tickets: number; openOrders: number };
  total: number;
  counts: typeof ZERO_COUNTS;
  mismatches: MismatchBody[];
  truncated: boolean;
}

/** 一把有效锁的完整行：`ActiveLockRow` 的字段集由 3.1 冻结，对账只用其中两个键。 */
function lockOf(showId: number, seatId: number): ActiveLockRow {
  return {
    id: seatId,
    showId,
    seatId,
    holderId: 'reconcile-holder',
    expiresAt: new Date('2026-12-12T00:00:00.000Z'),
  };
}

/**
 * 健康数据（矩阵行 1）：`available` / `locked`+有效锁 / `sold`+票 / `locked`+`pending` 接管，
 * 另加一座 `sold` 由 `paid` 订单接管后出票 —— `paid` 也必须算占位，否则每次支付成功都误报。
 */
function healthySnapshot(): Snapshot {
  return {
    seats: [
      { id: 10, showId: 1, status: 'available' },
      { id: 11, showId: 1, status: 'locked' },
      { id: 12, showId: 1, status: 'sold' },
      { id: 13, showId: 1, status: 'locked' },
      { id: 14, showId: 1, status: 'sold' },
    ],
    activeLocks: [lockOf(1, 11)],
    tickets: [
      { showId: 1, seatId: 12, voided: false, refunded: false },
      { showId: 1, seatId: 14, voided: false, refunded: false },
    ],
    openOrderSeats: [
      { showId: 1, seatId: 13 },
      { showId: 1, seatId: 14 },
    ],
  };
}

/** 把快照包成四个可断言的 reader，再装成 app。 */
function appWith(snapshot: Snapshot) {
  const readers = {
    listSeatStatusRows: vi.fn(async () => snapshot.seats),
    listActiveLocks: vi.fn(async (_now: Date) => snapshot.activeLocks),
    listTicketKeys: vi.fn(async () => snapshot.tickets),
    listOpenOrderSeatKeys: vi.fn(async () => snapshot.openOrderSeats),
  };

  return { app: createApp(readers), readers };
}

function post(app: ReturnType<typeof createApp>, token: string | null = OPERATOR_TOKEN) {
  const pending = request(app).post('/api/ops/reconcile');
  return token === null ? pending : pending.set('X-Operator-Token', token);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('一致即零误报（AC1，矩阵行 1）', () => {
  it('200 consistent、total=0、四类 counts 全 0、scanned 四值正确、no-store、健康路径单扫', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { app, readers } = appWith(healthySnapshot());

    const response = await post(app);
    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');

    const body = response.body as ReconcileBody;
    expect(body.status).toBe('consistent');
    expect(body.total).toBe(0);
    expect(body.counts).toEqual(ZERO_COUNTS);
    expect(body.mismatches).toEqual([]);
    expect(body.truncated).toBe(false);

    // 快照读数：五个座位、一把有效锁、两张票、两份未关单占位。
    expect(body.scanned).toEqual({ seats: 5, activeLocks: 1, tickets: 2, openOrders: 2 });

    // 字段集冻结（Design Note 6）：多一个字段就是一次 API 变更。
    expect(Object.keys(body).sort()).toEqual(
      ['checkedAt', 'counts', 'mismatches', 'scanned', 'status', 'total', 'truncated'].sort(),
    );
    expect(Number.isNaN(Date.parse(body.checkedAt))).toBe(false);
    expect(body.checkedAt).toBe(new Date(body.checkedAt).toISOString());

    // 一致时既不打告警，也不复扫（4 条语句 × 1 轮）。
    expect(warn).not.toHaveBeenCalled();
    for (const reader of Object.values(readers)) expect(reader).toHaveBeenCalledTimes(1);
  });
});

describe('逐条注入 R1–R6（AC2，矩阵行 2）', () => {
  const cases: {
    rule: string;
    inject: (snapshot: Snapshot) => void;
    type: keyof typeof ZERO_COUNTS;
    key: KeyRow;
  }[] = [
    {
      rule: 'R1 座位 sold 但无票',
      inject: (snapshot) => snapshot.seats.push({ id: 20, showId: 1, status: 'sold' }),
      type: 'SOLD_WITHOUT_TICKET',
      key: { showId: 1, seatId: 20 },
    },
    {
      rule: 'R2 有票但座位不是 sold',
      inject: (snapshot) => snapshot.tickets.push({ showId: 1, seatId: 11, voided: false, refunded: false }),
      type: 'TICKET_WITHOUT_SOLD_SEAT',
      key: { showId: 1, seatId: 11 },
    },
    {
      // 判据是「座位存在且 status ≠ sold」，不只盯 `locked`：`available` 座位带票同样是脏数据。
      rule: 'R2 有票但座位是 available',
      inject: (snapshot) => snapshot.tickets.push({ showId: 1, seatId: 10, voided: false, refunded: false }),
      type: 'TICKET_WITHOUT_SOLD_SEAT',
      key: { showId: 1, seatId: 10 },
    },
    {
      rule: 'R3 有效锁压在 available 座位上',
      inject: (snapshot) => snapshot.activeLocks.push(lockOf(1, 10)),
      type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT',
      key: { showId: 1, seatId: 10 },
    },
    {
      // 判据是「座位存在且 status ≠ locked」，不只盯 `available`：`sold` 座位上还留着有效锁同样要报。
      rule: 'R3 有效锁压在 sold 座位上',
      inject: (snapshot) => snapshot.activeLocks.push(lockOf(1, 12)),
      type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT',
      key: { showId: 1, seatId: 12 },
    },
    {
      rule: 'R4 locked 座位既无有效锁也无未关单',
      inject: (snapshot) => snapshot.seats.push({ id: 21, showId: 1, status: 'locked' }),
      type: 'LOCKED_SEAT_WITHOUT_OWNER',
      key: { showId: 1, seatId: 21 },
    },
    {
      rule: 'R5 未关单订单占着 available 座位',
      inject: (snapshot) => snapshot.openOrderSeats.push({ showId: 1, seatId: 10 }),
      type: 'ORDER_ON_SELLABLE_SEAT',
      key: { showId: 1, seatId: 10 },
    },
    {
      // 规则 6：座位另起一格（`sold` + 只有一张作废票），规则 1 认「有票」故不报，
      // 唯一的错在「作废没有退款账」—— 两类判据互不吞并。
      rule: 'R6 已作废票但没有退款登记',
      inject: (snapshot) => {
        snapshot.seats.push({ id: 22, showId: 1, status: 'sold' });
        snapshot.tickets.push({ showId: 1, seatId: 22, voided: true, refunded: false });
      },
      type: 'VOIDED_WITHOUT_REFUND',
      key: { showId: 1, seatId: 22 },
    },
  ];

  for (const testCase of cases) {
    it(`${testCase.rule}：200 mismatch、该类 counts=1、其余五类为 0、明细含该键`, async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const snapshot = healthySnapshot();
      testCase.inject(snapshot);

      const response = await post(appWith(snapshot).app);
      expect(response.status).toBe(200);

      const body = response.body as ReconcileBody;
      expect(body.status).toBe('mismatch');
      expect(body.total).toBe(1);
      expect(body.counts).toEqual({ ...ZERO_COUNTS, [testCase.type]: 1 });
      expect(body.mismatches).toHaveLength(1);
      expect(body.mismatches[0]).toEqual({ type: testCase.type, ...testCase.key });

      // 不串类：这一条不该被归到别的规则下。
      expect(body.mismatches[0]?.type).toBe(testCase.type);
      // 座位行存在 ⇒ 不带 `seatMissing`（该字段只给孤儿行）。
      expect(body.mismatches[0]).not.toHaveProperty('seatMissing');
    });
  }
});

describe('四类同时注入：排序与去重（AC3）', () => {
  it('total=4、明细按 type/showId/seatId 升序、同一键只出现一次', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const snapshot = healthySnapshot();

    // 四类各一条，且分散在两个场次 / 不同座位：`type` 是主序，`showId` 只在同 type 内起作用。
    snapshot.seats.push({ id: 20, showId: 2, status: 'sold' });
    snapshot.seats.push({ id: 21, showId: 1, status: 'locked' });
    snapshot.seats.push({ id: 30, showId: 2, status: 'available' });
    snapshot.tickets.push({ showId: 1, seatId: 11, voided: false, refunded: false });
    // 脏库才会有的重复票行：同一 (showId, seatId) 只应报一条。
    snapshot.tickets.push({ showId: 1, seatId: 11, voided: false, refunded: false });
    snapshot.activeLocks.push(lockOf(2, 30));

    const response = await post(appWith(snapshot).app);
    const body = response.body as ReconcileBody;

    expect(body.total).toBe(4);
    expect(body.counts).toEqual({
      ACTIVE_LOCK_ON_UNLOCKED_SEAT: 1,
      LOCKED_SEAT_WITHOUT_OWNER: 1,
      ORDER_ON_SELLABLE_SEAT: 0,
      SOLD_WITHOUT_TICKET: 1,
      TICKET_WITHOUT_SOLD_SEAT: 1,
      VOIDED_WITHOUT_REFUND: 0,
    });

    expect(body.mismatches).toEqual([
      { type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT', showId: 2, seatId: 30 },
      { type: 'LOCKED_SEAT_WITHOUT_OWNER', showId: 1, seatId: 21 },
      { type: 'SOLD_WITHOUT_TICKET', showId: 2, seatId: 20 },
      { type: 'TICKET_WITHOUT_SOLD_SEAT', showId: 1, seatId: 11 },
    ]);

    // 去重：键集合与行数一致。
    const keys = new Set(body.mismatches.map((row) => `${row.type}|${row.showId}|${row.seatId}`));
    expect(keys.size).toBe(body.mismatches.length);

    // 一条摘要告警（不逐条刷屏）。
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('同一 type 内按 showId、seatId 升序（type 是主序，不按规则编号）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const snapshot: Snapshot = {
      seats: [
        { id: 33, showId: 2, status: 'sold' },
        { id: 31, showId: 1, status: 'sold' },
        { id: 32, showId: 1, status: 'sold' },
      ],
      activeLocks: [],
      tickets: [],
      openOrderSeats: [],
    };

    const body = (await post(appWith(snapshot).app)).body as ReconcileBody;

    expect(body.mismatches.map((row) => `${row.showId}:${row.seatId}`)).toEqual([
      '1:31',
      '1:32',
      '2:33',
    ]);
  });
});

describe('孤儿行：seatMissing（Design Note 4）', () => {
  it('票 / 锁指向不存在的座位时归入对应规则并带 seatMissing: true', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const snapshot: Snapshot = {
      seats: [],
      activeLocks: [lockOf(7, 701)],
      tickets: [{ showId: 7, seatId: 700, voided: false, refunded: false }],
      openOrderSeats: [],
    };

    const body = (await post(appWith(snapshot).app)).body as ReconcileBody;

    expect(body.status).toBe('mismatch');
    expect(body.total).toBe(2);
    expect(body.mismatches).toEqual([
      { type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT', showId: 7, seatId: 701, seatMissing: true },
      { type: 'TICKET_WITHOUT_SOLD_SEAT', showId: 7, seatId: 700, seatMissing: true },
    ]);
    expect(body.counts.ACTIVE_LOCK_ON_UNLOCKED_SEAT).toBe(1);
    expect(body.counts.TICKET_WITHOUT_SOLD_SEAT).toBe(1);
  });
});

describe('明细截断（AC4，矩阵行 3）', () => {
  it('250 条同类：counts=250、明细 200、truncated=true，且明细按 seatId 升序取前 200', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seats: SeatStatusRow[] = Array.from({ length: 250 }, (_unused, index) => ({
      id: index + 1,
      showId: 1,
      status: 'sold',
    }));

    const body = (
      await post(appWith({ seats, activeLocks: [], tickets: [], openOrderSeats: [] }).app)
    ).body as ReconcileBody;

    expect(body.status).toBe('mismatch');
    expect(body.total).toBe(250);
    expect(body.counts.SOLD_WITHOUT_TICKET).toBe(250);
    expect(body.mismatches).toHaveLength(200);
    expect(body.truncated).toBe(true);
    expect(body.mismatches[0]).toEqual({ type: 'SOLD_WITHOUT_TICKET', showId: 1, seatId: 1 });
    expect(body.mismatches[199]).toEqual({ type: 'SOLD_WITHOUT_TICKET', showId: 1, seatId: 200 });

    // 一致性：total 是 counts 之和，不随截断缩水。
    expect(Object.values(body.counts).reduce((sum, value) => sum + value, 0)).toBe(body.total);
  });

  it('恰好 200 条不标 truncated（边界：截断只在「超过」时发生）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const seats: SeatStatusRow[] = Array.from({ length: 200 }, (_unused, index) => ({
      id: index + 1,
      showId: 1,
      status: 'sold',
    }));

    const body = (
      await post(appWith({ seats, activeLocks: [], tickets: [], openOrderSeats: [] }).app)
    ).body as ReconcileBody;

    expect(body.mismatches).toHaveLength(200);
    expect(body.truncated).toBe(false);
  });
});

describe('运营令牌闸（AC5，矩阵行 4）', () => {
  it('缺令牌 / 错令牌：403、body 逐字节相同、no-store，且四个 reader 零调用', async () => {
    const { app, readers } = appWith(healthySnapshot());

    const missing = await post(app, null);
    const wrong = await post(app, 'not-the-token');

    expect(missing.status).toBe(403);
    expect(wrong.status).toBe(403);
    expect(missing.body.error.code).toBe('OPERATOR_UNAUTHORIZED');
    expect(wrong.text).toBe(missing.text);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(wrong.headers['cache-control']).toBe('no-store');

    // 未授权一次 DB 都不碰：否则响应时间就成了「库里有没有数据」的探测通道。
    for (const reader of Object.values(readers)) expect(reader).not.toHaveBeenCalled();

    const allowed = await post(app);
    expect(allowed.status).toBe(200);
    for (const reader of Object.values(readers)) expect(reader).toHaveBeenCalledTimes(1);
  });
});

describe('双扫去抖动（AC6，Design Note 2）', () => {
  it('不一致只存在于首扫（读之间刚好有提交）：最终不报，且确实复扫了一次', async () => {
    const seats: SeatStatusRow[] = [{ id: 1, showId: 1, status: 'sold' }];
    const listTicketKeysSpy = vi
      .fn<() => Promise<TicketKey[]>>()
      .mockResolvedValueOnce([]) // 首扫：票还不可见 → 命中规则 1
      .mockResolvedValueOnce([{ showId: 1, seatId: 1, voided: false, refunded: false }]); // 复扫：票已可见 → 不再命中

    const app = createApp({
      listSeatStatusRows: vi.fn(async () => seats),
      listActiveLocks: vi.fn(async (_now: Date) => []),
      listTicketKeys: listTicketKeysSpy,
      listOpenOrderSeatKeys: vi.fn(async () => []),
    });

    const body = (await post(app)).body as ReconcileBody;

    expect(body.status).toBe('consistent');
    expect(body.total).toBe(0);
    expect(body.counts).toEqual(ZERO_COUNTS);
    expect(listTicketKeysSpy).toHaveBeenCalledTimes(2);
  });

  it('两扫都命中的真不一致照常报（交集不会把它洗掉）', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { app, readers } = appWith({
      seats: [{ id: 1, showId: 1, status: 'sold' }],
      activeLocks: [],
      tickets: [],
      openOrderSeats: [],
    });

    const body = (await post(app)).body as ReconcileBody;

    expect(body.status).toBe('mismatch');
    expect(body.total).toBe(1);
    expect(body.mismatches).toEqual([{ type: 'SOLD_WITHOUT_TICKET', showId: 1, seatId: 1 }]);
    for (const reader of Object.values(readers)) expect(reader).toHaveBeenCalledTimes(2);
  });
});

describe('读取出错（AC7，矩阵行 6）', () => {
  it('reader 抛错 → 500 INTERNAL_ERROR，绝不伪装成「一致」', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const app = createApp({
      ...{
        listSeatStatusRows: vi.fn(async () => [] as SeatStatusRow[]),
        listActiveLocks: vi.fn(async (_now: Date) => [] as ActiveLockRow[]),
        listOpenOrderSeatKeys: vi.fn(async () => [] as KeyRow[]),
      },
      listTicketKeys: vi.fn(async () => {
        throw new Error('db down');
      }),
    });

    const response = await post(app);

    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('INTERNAL_ERROR');
    expect(response.text).not.toContain('consistent');
    expect(response.body.status).toBeUndefined();
  });
});

describe('reconcile 纯函数（与路由解耦）', () => {
  it('limit 只截明细，不动 counts / total', () => {
    const seats: SeatStatusRow[] = Array.from({ length: 3 }, (_unused, index) => ({
      id: index + 1,
      showId: 1,
      status: 'sold',
    }));

    const report = reconcile({ seats, activeLocks: [], tickets: [], openOrderSeats: [], limit: 1 });

    expect(report.total).toBe(3);
    expect(report.counts.SOLD_WITHOUT_TICKET).toBe(3);
    expect(report.mismatches).toHaveLength(1);
    expect(report.truncated).toBe(true);
  });
});

describe('双扫交集（纯函数）', () => {
  it('只留两扫都命中的键，且保留的是第二扫那一条（seatMissing 以最终快照为准）', () => {
    const first: Mismatch[] = [
      { type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT', showId: 1, seatId: 11, seatMissing: true },
      { type: 'SOLD_WITHOUT_TICKET', showId: 1, seatId: 12 },
    ];
    // 同一键在第二扫的形态不同：座位行已出现 ⇒ 不再带 seatMissing。另一条首扫独有（半提交态）。
    const second: Mismatch[] = [
      { type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT', showId: 1, seatId: 11 },
      { type: 'SOLD_WITHOUT_TICKET', showId: 1, seatId: 99 },
    ];

    const kept = intersectMismatches(first, second);

    // 只有 (ACTIVE_LOCK_ON_UNLOCKED_SEAT, 1, 11) 两扫都在：首扫独有的 seatMissing 版本被换掉。
    expect(kept).toEqual([{ type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT', showId: 1, seatId: 11 }]);
    expect(kept[0]).toBe(second[0]);
    expect(kept[0]).not.toBe(first[0]);
  });

  it('跨类注入 + limit 小于总数：明细是排序后的前 N 条，counts 仍是全量', () => {
    const snapshot: Snapshot = {
      seats: [
        { id: 1, showId: 1, status: 'sold' },
        { id: 2, showId: 1, status: 'sold' },
        { id: 3, showId: 1, status: 'sold' },
        { id: 4, showId: 1, status: 'locked' },
        { id: 5, showId: 1, status: 'available' },
        { id: 6, showId: 1, status: 'available' },
      ],
      activeLocks: [lockOf(1, 5)],
      tickets: [{ showId: 1, seatId: 6, voided: false, refunded: false }],
      openOrderSeats: [],
    };

    // 两扫一致 ⇒ 交集不去掉任何东西；截断的取舍只由排序 + limit 决定。
    const kept = intersectMismatches(collectMismatches(snapshot), collectMismatches(snapshot));
    const report = toReport(kept, 2);

    // 全量真值：三类各 1 条 + `SOLD_WITHOUT_TICKET` 3 条。
    expect(report.total).toBe(6);
    expect(report.counts).toEqual({
      ACTIVE_LOCK_ON_UNLOCKED_SEAT: 1,
      LOCKED_SEAT_WITHOUT_OWNER: 1,
      ORDER_ON_SELLABLE_SEAT: 0,
      SOLD_WITHOUT_TICKET: 3,
      TICKET_WITHOUT_SOLD_SEAT: 1,
      VOIDED_WITHOUT_REFUND: 0,
    });
    expect(report.truncated).toBe(true);
    // 取的是「排序后」的前 2 条：先 type 字典序，因此第一个 type 的两条之外一条都不留。
    expect(report.mismatches).toEqual([
      { type: 'ACTIVE_LOCK_ON_UNLOCKED_SEAT', showId: 1, seatId: 5 },
      { type: 'LOCKED_SEAT_WITHOUT_OWNER', showId: 1, seatId: 4 },
    ]);
  });
});

describe('真库 + 真查询（SQL 形状与组合根接线）', () => {
  let showId: number | null = null;
  let availableSeat = 0;
  let lockedSeat = 0;
  let soldSeat = 0;
  let takeoverSeat = 0;

  beforeAll(async () => {
    const show = await prisma.show.create({
      data: {
        title: '测试场次 · 对账',
        screen: '测试厅',
        startsAt: new Date('2026-12-12T16:00:00.000Z'),
        seats: {
          create: [
            { rowLabel: 'A', colLabel: '1', status: 'available' },
            { rowLabel: 'A', colLabel: '2', status: 'locked' },
            { rowLabel: 'A', colLabel: '3', status: 'sold' },
            { rowLabel: 'A', colLabel: '4', status: 'locked' },
          ],
        },
      },
      include: { seats: true },
    });
    showId = show.id;

    // `include` 不保证顺序：按座号取 id，不依赖数组位次。
    const idByCol = new Map(show.seats.map((seat) => [seat.colLabel, seat.id]));
    const seatId = (col: string): number => {
      const id = idByCol.get(col);
      if (id === undefined) throw new Error(`夹具座位缺失：${col}`);
      return id;
    };
    availableSeat = seatId('1');
    lockedSeat = seatId('2');
    soldSeat = seatId('3');
    takeoverSeat = seatId('4');

    const now = Date.now();

    // 座位 1：`available` 座上压一张**已关单**订单（支付失败 / 取消后的形态）——
    // 已关单不占座位，`listOpenOrderSeatKeys` 若把它算进来，规则 4 的判据就被放宽了。
    await prisma.order.create({
      data: {
        showId: show.id,
        seatId: availableSeat,
        holderId: 'reconcile-holder',
        status: 'closed',
        amountCents: 4500,
        expiresAt: new Date(now + 300_000),
      },
    });

    // 座位 2：`locked` + 有效锁（正常持锁）。
    await prisma.lock.create({
      data: {
        showId: show.id,
        seatId: lockedSeat,
        holderId: 'reconcile-holder',
        expiresAt: new Date(now + 120_000),
      },
    });

    // 座位 3：`sold` + 已支付订单 + 票（正常出票）。
    const paidOrder = await prisma.order.create({
      data: {
        showId: show.id,
        seatId: soldSeat,
        holderId: 'reconcile-holder',
        status: 'paid',
        amountCents: 4500,
        expiresAt: new Date(now + 300_000),
      },
    });
    await prisma.ticket.create({
      data: {
        orderId: paidOrder.id,
        showId: show.id,
        seatId: soldSeat,
        holderId: 'reconcile-holder',
      },
    });

    // 座位 4：订单接管（锁已释放、座位仍 `locked`、订单 `pending`）—— 合法形态，规则 4 不报。
    await prisma.lock.create({
      data: {
        showId: show.id,
        seatId: takeoverSeat,
        holderId: 'reconcile-holder',
        expiresAt: new Date(now + 120_000),
        releasedAt: new Date(now),
      },
    });
    await prisma.order.create({
      data: {
        showId: show.id,
        seatId: takeoverSeat,
        holderId: 'reconcile-holder',
        status: 'pending',
        amountCents: 4500,
        expiresAt: new Date(now + 300_000),
      },
    });
  });

  afterAll(async () => {
    if (showId !== null) {
      // 票 / 订单 / 锁对 seat 都没有外键：按「后写的先清」顺序删干净。
      await prisma.ticket.deleteMany({ where: { showId } });
      await prisma.order.deleteMany({ where: { showId } });
      await prisma.lock.deleteMany({ where: { showId } });
      await prisma.seat.deleteMany({ where: { showId } });
      await prisma.show.deleteMany({ where: { id: showId } });
    }
    await prisma.$disconnect();
  });

  it('三份窄列读回夹具行：座位状态 / 全部票 / 未关单占位 / 有效锁', async () => {
    const seats = await listSeatStatusRows();
    const mine = seats.filter((seat) => seat.showId === showId);
    expect(mine).toHaveLength(4);
    expect(mine.map((seat) => seat.status).sort()).toEqual(['available', 'locked', 'locked', 'sold']);
    // 状态逐座对得上（不是只看四种状态的集合相同）。
    const statusById = new Map(mine.map((seat) => [seat.id, seat.status]));
    expect(statusById.get(availableSeat)).toBe('available');
    expect(statusById.get(lockedSeat)).toBe('locked');
    expect(statusById.get(soldSeat)).toBe('sold');
    expect(statusById.get(takeoverSeat)).toBe('locked');

    const tickets = await listTicketKeys();
    expect(tickets).toContainEqual({ showId, seatId: soldSeat, voided: false, refunded: false });

    const openOrderSeats = await listOpenOrderSeatKeys();
    expect(openOrderSeats).toContainEqual({ showId, seatId: soldSeat });
    expect(openOrderSeats).toContainEqual({ showId, seatId: takeoverSeat });
    // 负向断言：`closed` 不是占位。放宽 `where` 成 `{}` 会让这一条红。
    expect(openOrderSeats).not.toContainEqual({ showId, seatId: availableSeat });

    // 有效锁只有座位 2（座位 4 那把 `released_at` 已置位，不属于有效持锁）。
    const locks = await listActiveLocks(new Date());
    expect(locks.map((lock) => lock.seatId)).toContain(lockedSeat);
    expect(locks.map((lock) => lock.seatId)).not.toContain(takeoverSeat);
  });

  it('真库健康夹具：本场次不出现在任何一类不一致里（零误报）', async () => {
    // 对账是全库的：开发库里若还有种子数据（10 座锁定 / 6 座已售无账本），会有一条摘要 warn。
    // 它不影响本用例的判据（只看本场次），这里静音以免把绿套件刷成红字。
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const response = await post(createApp());
    expect(response.status).toBe(200);

    const body = response.body as ReconcileBody;
    expect(body.mismatches.filter((mismatch) => mismatch.showId === showId)).toEqual([]);
    expect(body.scanned.seats).toBeGreaterThanOrEqual(4);
    expect(body.scanned.activeLocks).toBeGreaterThanOrEqual(1);
    expect(body.scanned.tickets).toBeGreaterThanOrEqual(1);
    expect(body.scanned.openOrders).toBeGreaterThanOrEqual(2);
    // counts 与 total/明细的关系在全库口径下同样成立。
    expect(Object.values(body.counts).reduce((sum, value) => sum + value, 0)).toBe(body.total);
    expect(body.mismatches.length).toBe(Math.min(body.total, 200));
  });
});

/**
 * Story 3.2：作废与对账两处判据的耦合。
 *
 * 作废同时动了三个账本（票 `voided_at`、退款行、订单 `closed`）和一个状态（座位可选 / 仍 sold），
 * 对账若不同步就会「每退一张票报一条假阳性」，或者反过来把「退掉的座位已有人买、订单却还开着」
 * 这种真不一致放过去。
 */
describe('Story 3.2：规则 2 排除已作废票、规则 5 检出可售座位上的未关单（纯函数）', () => {
  it('未作废票 + available 座位 → R2 照报（判据没被放宽）', () => {
    const mismatches = collectMismatches({
      seats: [{ id: 1, showId: 1, status: 'available' }],
      activeLocks: [],
      tickets: [{ showId: 1, seatId: 1, voided: false, refunded: false }],
      openOrderSeats: [],
    });

    expect(mismatches).toEqual([{ type: 'TICKET_WITHOUT_SOLD_SEAT', showId: 1, seatId: 1 }]);
  });

  it('已作废票 + available 座位 → 零不一致（作废的正常终态，不是脏数据）', () => {
    const snapshot: Omit<Snapshot, never> = {
      seats: [{ id: 1, showId: 1, status: 'available' }],
      activeLocks: [],
      tickets: [{ showId: 1, seatId: 1, voided: true, refunded: true }],
      openOrderSeats: [],
    };

    expect(collectMismatches(snapshot)).toEqual([]);
    expect(reconcile(snapshot).status).toBe('consistent');
  });

  it('作废后的完整终态（票 voided + 座位 available + 订单 closed）→ consistent，total=0', () => {
    // `openOrderSeats` 只含未关单订单：作废把订单置 closed，所以这里本就不该出现该座位。
    const report = reconcile({
      seats: [{ id: 1, showId: 1, status: 'available' }],
      activeLocks: [],
      tickets: [{ showId: 1, seatId: 1, voided: true, refunded: true }],
      openOrderSeats: [],
    });

    expect(report.status).toBe('consistent');
    expect(report.total).toBe(0);
    expect(report.counts).toEqual(ZERO_COUNTS);
  });

  it('R5：`paid` 订单 + 座位 available → ORDER_ON_SELLABLE_SEAT（作废只放座、不关单的形态）', () => {
    const mismatches = collectMismatches({
      seats: [{ id: 1, showId: 1, status: 'available' }],
      activeLocks: [],
      // 票已作废：R2 不管它，只有 R5 能检出这条不一致（3.3 评审 #1 的原始缺口）。
      tickets: [{ showId: 1, seatId: 1, voided: true, refunded: true }],
      openOrderSeats: [{ showId: 1, seatId: 1 }],
    });

    expect(mismatches).toEqual([{ type: 'ORDER_ON_SELLABLE_SEAT', showId: 1, seatId: 1 }]);
  });

  it('R5 零误报：`pending` / `paid` 订单 + 座位 locked（接管形态）不报', () => {
    const mismatches = collectMismatches({
      seats: [{ id: 1, showId: 1, status: 'locked' }],
      activeLocks: [],
      tickets: [],
      openOrderSeats: [{ showId: 1, seatId: 1 }],
    });

    expect(mismatches).toEqual([]);
  });

  it('R5 的边界：座位行缺失（孤儿订单）不算「可售座位上挂着订单」', () => {
    const mismatches = collectMismatches({
      seats: [],
      activeLocks: [],
      tickets: [],
      openOrderSeats: [{ showId: 9, seatId: 901 }],
    });

    expect(mismatches).toEqual([]);
  });
});

/**
 * 2026-12-12 人方裁定：规则 1 改「任意票行即一致」、新增规则 6 `VOIDED_WITHOUT_REFUND`。
 *
 * 这两条互为镜像：规则 1 只看「有没有票行」（作废票也算），规则 6 只看「作废有没有落退款账」。
 * 判据都不得引入 `starts_at` 或任何时钟 —— 对账结论必须与扫描时刻无关。
 */
describe('2026-12-12 规则修订：规则 1 认任意票行、规则 6 检出作废缺退款（纯函数）', () => {
  it('规则 1 新口径：座位 sold + 只有一张已作废票 → consistent（不再报 SOLD_WITHOUT_TICKET）', () => {
    const report = reconcile({
      seats: [{ id: 1, showId: 1, status: 'sold' }],
      activeLocks: [],
      // 已开场作废的终态：票失效、座位仍 sold。旧口径会把这一格报成「sold 但无票」。
      tickets: [{ showId: 1, seatId: 1, voided: true, refunded: true }],
      openOrderSeats: [],
    });

    expect(report.status).toBe('consistent');
    expect(report.counts.SOLD_WITHOUT_TICKET).toBe(0);
    expect(report.counts).toEqual(ZERO_COUNTS);
  });

  it('规则 1 判据没被放宽：座位 sold 且一行票都没有 → 照报', () => {
    const mismatches = collectMismatches({
      seats: [{ id: 1, showId: 1, status: 'sold' }],
      activeLocks: [],
      tickets: [],
      openOrderSeats: [],
    });

    expect(mismatches).toEqual([{ type: 'SOLD_WITHOUT_TICKET', showId: 1, seatId: 1 }]);
  });

  it('R6：已作废票 + 无退款行 → VOIDED_WITHOUT_REFUND（座位 sold 也不影响：规则 1 已认这张票）', () => {
    const mismatches = collectMismatches({
      seats: [{ id: 1, showId: 1, status: 'sold' }],
      activeLocks: [],
      tickets: [{ showId: 1, seatId: 1, voided: true, refunded: false }],
      openOrderSeats: [],
    });

    expect(mismatches).toEqual([{ type: 'VOIDED_WITHOUT_REFUND', showId: 1, seatId: 1 }]);
  });

  it('R6 误报面：有效票没有退款行是正常的（正常出票）→ 零不一致', () => {
    const mismatches = collectMismatches({
      seats: [{ id: 1, showId: 1, status: 'sold' }],
      activeLocks: [],
      tickets: [{ showId: 1, seatId: 1, voided: false, refunded: false }],
      openOrderSeats: [],
    });

    expect(mismatches).toEqual([]);
  });
});
