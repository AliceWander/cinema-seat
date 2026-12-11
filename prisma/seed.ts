import { SeatStatus } from '../src/generated/prisma/enums';
import { prisma } from '../src/shared/db';

/** 确定性种子：1 场次 · 8×12 = 96 座 · 80 available / 10 locked / 6 sold。 */
const SEED_SHOW = {
  title: '流浪地球 3',
  screen: '1 号厅',
  // 存 UTC；页面按 Asia/Shanghai 展示。
  // 必须用远期固定值：Story 3.2 的 AC 是「未开场才允许释放座位」，若种子日期被时间追上，
  // 到 M3 时所有种子场次都已开场，断言会反转（旧值 2026-12-11 即当天）。
  startsAt: new Date('2027-06-01T11:30:00.000Z'),
  // 单场统一票价（整数分，NFR-5）：4500 = 45.00 元。Story 2.1 起订单金额只取这一列，
  // 故这里**显式**写值而不是靠迁移的 DEFAULT（DEFAULT 只兜存量行）。
  priceCents: 4500,
};

const ROW_LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;
const COL_LABELS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12'] as const;

const SOLD_SEATS: ReadonlyArray<readonly [string, string]> = [
  ['C', '5'],
  ['C', '6'],
  ['D', '5'],
  ['D', '6'],
  ['E', '4'],
  ['F', '6'],
];

const LOCKED_SEATS: ReadonlyArray<readonly [string, string]> = [
  ['A', '12'],
  ['B', '3'],
  ['B', '4'],
  ['E', '9'],
  ['F', '9'],
  ['G', '4'],
  ['G', '5'],
  ['H', '7'],
  ['H', '8'],
  ['H', '9'],
];

function statusOf(rowLabel: string, colLabel: string): SeatStatus {
  const key = `${rowLabel}:${colLabel}`;
  if (SOLD_SEATS.some(([row, col]) => `${row}:${col}` === key)) return SeatStatus.sold;
  if (LOCKED_SEATS.some(([row, col]) => `${row}:${col}` === key)) return SeatStatus.locked;
  return SeatStatus.available;
}

async function main(): Promise<void> {
  const show = await prisma.show.upsert({
    where: { id: 1 },
    update: {
      title: SEED_SHOW.title,
      screen: SEED_SHOW.screen,
      startsAt: SEED_SHOW.startsAt,
      priceCents: SEED_SHOW.priceCents,
    },
    create: {
      id: 1,
      title: SEED_SHOW.title,
      screen: SEED_SHOW.screen,
      startsAt: SEED_SHOW.startsAt,
      priceCents: SEED_SHOW.priceCents,
    },
  });

  const counts: Record<SeatStatus, number> = { available: 0, locked: 0, sold: 0 };

  for (const rowLabel of ROW_LABELS) {
    for (const colLabel of COL_LABELS) {
      const status = statusOf(rowLabel, colLabel);
      counts[status] += 1;

      const key = {
        showId_rowLabel_colLabel: { showId: show.id, rowLabel, colLabel },
      };

      await prisma.seat.upsert({
        where: key,
        update: { status },
        create: { showId: show.id, rowLabel, colLabel, status },
      });
    }
  }

  // show 用显式 id=1 写入，不会推进 show_id_seq；不补这一步，全新库 seed 后首个自增插入会撞 show_pkey。
  await prisma.$executeRaw`
    SELECT setval(
      pg_get_serial_sequence('"show"', 'id'),
      (SELECT COALESCE(MAX(id), 1) FROM "show")
    )
  `;

  console.log(
    `[seed] show#${show.id} ${show.title} · 座位 ${ROW_LABELS.length}×${COL_LABELS.length}`,
    `available=${counts.available} locked=${counts.locked} sold=${counts.sold}`,
  );
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error: unknown) => {
    console.error('[seed] 失败', error);
    await prisma.$disconnect();
    process.exit(1);
  });
