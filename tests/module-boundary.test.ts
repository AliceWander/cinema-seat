/**
 * 表所有权契约测试（AGENTS.md：每张表只有一个 owner 模块，禁止跨模块直接读写对方的表）。
 *
 * 为什么用静态扫描而不是行为断言：这条规则**违反之后系统照样能跑**，只是把「`seat.status`
 * 的语义只有一份」这个前提悄悄复制成了两份。行为测试抓不到它 —— 2.1 的下单路径与 2.5 的
 * 关单路径都曾在订单域直接读写 `seat` 表，全套行为测试一直是绿的。所以这里读源码做边界检查，
 * 与 `error-code-contract.test.ts`（错误码集中）、`seat-contract.test.ts`（枚举↔web 副本）同一手法：
 * 把「只能有一份」的东西钉在唯一来源上，漂移当场变红。
 *
 * 已知的唯一例外写在下面第 3 组里，不是漏网：下单路径的 `SELECT ... FOR UPDATE` 行锁读。
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = resolve(process.cwd(), 'src');

interface SourceFile {
  path: string; // 相对仓库根的 posix 路径，报错时直接可读
  text: string;
}

function readModule(module: string): SourceFile[] {
  return readdirSync(join(SRC, module))
    .filter((name) => name.endsWith('.ts'))
    .map((name) => ({
      path: `src/${module}/${name}`,
      text: readFileSync(join(SRC, module, name), 'utf8'),
    }));
}

/** 命中位置 → `文件:行号` 列表，用于失败时直接指出该改哪一行。 */
function hits(files: SourceFile[], pattern: RegExp): string[] {
  const found: string[] = [];
  for (const file of files) {
    file.text.split('\n').forEach((line, index) => {
      if (pattern.test(line)) found.push(`${file.path}:${index + 1}  ${line.trim()}`);
    });
  }
  return found;
}

// Prisma 客户端的任何一种持有形式：全局单例、事务句柄、显式传入的 client。
// 只匹配「拿模型去访问表」的调用，注释里提到 `prisma.seat.findMany` 不算。
const SEAT_VIA_ORM = /(?:prisma|tx|client)\.seat\.[a-zA-Z]/;
const ORDER_TABLES_VIA_ORM = /(?:prisma|tx|client)\.(?:order|ticket)\.[a-zA-Z]/;
// 裸 SQL 里对 seat 表的读写。`ORDER BY "seat"` 这类不会出现，故只认 FROM / JOIN / UPDATE / INSERT INTO。
const SEAT_VIA_RAW_SQL = /(?:FROM|JOIN|UPDATE|INTO)\s+"seat"/i;

describe('表所有权（AGENTS.md：禁止跨模块直接读写对方的表）', () => {
  it('订单域不通过 ORM 访问 seat 表 —— 要座位状态就问 `src/seat/seat-status.ts`', () => {
    const found = hits(readModule('order'), SEAT_VIA_ORM);
    expect(found, `订单域直读了 seat 表：\n${found.join('\n')}`).toEqual([]);
  });

  it('座位域不通过 ORM 访问 order / ticket 表 —— 锁的回收与关单是两个域', () => {
    const found = hits(readModule('seat'), ORDER_TABLES_VIA_ORM);
    expect(found, `座位域直读了订单域的表：\n${found.join('\n')}`).toEqual([]);
  });

  it('订单域的裸 SQL 只有一处例外：下单路径的 FOR UPDATE 行锁读', () => {
    // 唯一例外：`order.service.ts` 接管锁之前要锁座位行（`SELECT ... FOR UPDATE`）。
    // Prisma 没有 FOR UPDATE API，座位域也没有（也不该有）一个「带行锁的读」出口 ——
    // 行锁的持有范围由调用方的事务决定，抽成座位域函数会把「锁到什么时候」藏进调用顺序里。
    // 只要它还在 order.service.ts 的接管事务内，就继续认；多出第二处、或挪到别处，必须重新论证。
    const found = hits(readModule('order'), SEAT_VIA_RAW_SQL);

    expect(found, `订单域对 seat 表出现了第二处裸 SQL：\n${found.join('\n')}`).toHaveLength(1);
    expect(found[0]).toContain('src/order/order.service.ts');
  });
});
