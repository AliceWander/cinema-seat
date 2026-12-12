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
const SHOW_VIA_ORM = /(?:prisma|tx|client)\.show\.[a-zA-Z]/;
const ORDER_TABLES_VIA_ORM = /(?:prisma|tx|client)\.(?:order|ticket)\.[a-zA-Z]/;
// 裸 SQL 里对 seat 表的读写。`ORDER BY "seat"` 这类不会出现，故只认 FROM / JOIN / UPDATE / INSERT INTO。
const SEAT_VIA_RAW_SQL = /(?:FROM|JOIN|UPDATE|INTO)\s+"seat"/i;
// 跨域 import：只看模块说明符，注释里提到路径不算。座位域 → 订单域一律不许（逆向允许）。
const IMPORTS_ORDER_DOMAIN = /from\s+['"][^'"]*\/order\//;
// 动态 import() 是另一路语法：`await import('../order/query.service')` 没有 `from`，
// 上面那条完全看不见。既然后果一样（依赖方向反了），就一样要拦。
const IMPORTS_ORDER_DOMAIN_DYNAMIC = /import\s*\(\s*['"][^'"]*\/order\//;
const SHOW_VIA_RAW_SQL = /(?:FROM|JOIN|UPDATE|INTO)\s+"show"/i;
// Story 3.1：运营域的依赖方向。座位域 / 订单域一律不 import `src/ops/`（观众路由不该认识运营读出口），
// 运营域不 import `src/shared/db`（不直接碰 lock / seat / order 表），
// 也不 import 座位域 / 订单域的实现（只允许 `import type`，取数由组合根注入）。
const IMPORTS_OPS_DOMAIN = /from\s+['"][^'"]*\/ops\//;
const IMPORTS_OPS_DOMAIN_DYNAMIC = /import\s*\(\s*['"][^'"]*\/ops\//;
const IMPORTS_SHARED_DB = /from\s+['"][^'"]*\/shared\/db['"]/;
const IMPORTS_SHARED_DB_DYNAMIC = /import\s*\(\s*['"][^'"]*\/shared\/db['"]/;
const IMPORTS_SEAT_OR_ORDER_DOMAIN = /from\s+['"][^'"]*\/(?:seat|order)\//;
const IMPORTS_SEAT_OR_ORDER_DOMAIN_DYNAMIC = /import\s*\(\s*['"][^'"]*\/(?:seat|order)\//;

/** 单个「带 `type` 前缀」的导入 / 导出说明符（可带 `as` 别名）。 */
const TYPE_SPECIFIER = String.raw`type\s+[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?\s*,?\s*`;

/** 三种「纯类型」语句的写法；混入值 specifier 的语句不在其中（它仍是运行时依赖）。 */
const TYPE_ONLY_STATEMENTS = [
  // `import type { X } from '…'` / `import type X from '…'`（单行、多行都覆盖）
  /import\s+type\s[\s\S]*?from\s+['"][^'"]+['"];?/g,
  // `import { type X, type Y as Z } from '…'`：**每个** specifier 都带 `type` 才算纯类型。
  // `import { type X, f } from '…'` 里 `f` 是值导入，语句必须留着被契约抓到。
  new RegExp(`import\\s*\\{\\s*(?:${TYPE_SPECIFIER})+\\}\\s*from\\s*['"][^'"]+['"];?`, 'g'),
  // `export type { X } from '…'`（再导出，编译期同样被擦除）
  /export\s+type\s[\s\S]*?from\s+['"][^'"]+['"];?/g,
];

/**
 * 去掉纯类型导入 / 再导出语句后的源码（**行数不变**，`hits` 的报错行号仍准）。
 *
 * 为什么需要：3.1 允许运营域**只拿类型**（`ActiveLockRow` / sweeper stats）—— 类型在编译后被擦除，
 * 不构成运行时依赖。而 `from '../seat/lock.queries'` 这行文本与值导入长得一模一样，正则单看
 * `from` 分不出来，所以先按语句把纯类型导入整段抹掉。
 */
function withoutTypeOnlyImports(text: string): string {
  return TYPE_ONLY_STATEMENTS.reduce(
    (rest, pattern) => rest.replace(pattern, (match) => '\n'.repeat(match.split('\n').length - 1)),
    text,
  );
}

describe('表所有权（AGENTS.md：禁止跨模块直接读写对方的表）', () => {
  it('订单域不通过 ORM 访问 seat 表 —— 要座位状态就问 `src/seat/seat-status.ts`', () => {
    const found = hits(readModule('order'), SEAT_VIA_ORM);
    expect(found, `订单域直读了 seat 表：\n${found.join('\n')}`).toEqual([]);
  });

  it('座位域不通过 ORM 访问 order / ticket 表 —— 锁的回收与关单是两个域', () => {
    const found = hits(readModule('seat'), ORDER_TABLES_VIA_ORM);
    expect(found, `座位域直读了订单域的表：\n${found.join('\n')}`).toEqual([]);
  });

  it('座位域不 import 订单域 —— 依赖方向单向，跨域拼接只能在组合根', () => {
    // 上面那条只拦「拿 ORM 碰对方的表」。2.2b 的越界形态是另一路：座位上直接
    // `import { findPendingSeatIds } from '../order/query.service'` —— 一行表访问都没有，
    // 行为测试也全绿，但依赖方向已经反了（`epic-2-context.md`：订单域可依赖座位域，反之不许）。
    // 所以这条读 import 说明符；实现由 `src/app.ts` 注入，见 `seat-map.routes.ts` 的端口声明。
    // round 2 补第二路：动态 import() 没有关键字 `from`，静态 `from` 那条拦不住它。
    const found = hits(readModule('seat'), IMPORTS_ORDER_DOMAIN).concat(
      hits(readModule('seat'), IMPORTS_ORDER_DOMAIN_DYNAMIC),
    );
    expect(found, `座位域 import 了订单域：\n${found.join('\n')}`).toEqual([]);
  });

  it('订单域不通过 ORM 访问 show 表 —— 唯一例外是下单事务内取价', () => {
    // `show` 归座位域（座位图与锁座都在那边读写它）。2.6 的订单/票列表要把「哪一场」写到票面上，
    // 走的是座位域的 `readShowRefs`，不是自己 `prisma.show.findMany`。
    // 唯一例外：`order.service.ts` 的下单事务里 `tx.show.findUnique` 取 `price_cents` ——
    // 金额必须与插订单同一事务、同一快照定格（NFR-5），递 `tx` 到座位域反而把
    // 「金额在哪个事务里定格」藏起来。多出第二处即红，届时必须重新论证。
    const found = hits(readModule('order'), SHOW_VIA_ORM);

    expect(found, `订单域多了一处 show 表直读：\n${found.join('\n')}`).toHaveLength(1);
    expect(found[0]).toContain('src/order/order.service.ts');
  });

  it('订单域不通过裸 SQL 访问 show 表 —— 场次归座位域', () => {
    const found = hits(readModule('order'), SHOW_VIA_RAW_SQL);
    expect(found, `订单域用裸 SQL 读了 show 表：\n${found.join('\n')}`).toEqual([]);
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

/**
 * Story 3.1：运营域的边界（AC7）。
 *
 * 与上面两组同手法：这些越界**照样能跑**，只是把「表只归 owner」「依赖方向单向」这两条前提
 * 悄悄复制成第二份。运营接口的第一个故事正是最容易破例的时刻（监控想看全量锁，直接 `findMany`
 * 最省事），所以域一建起来就把方向钉住。
 */
describe('运营域边界（Story 3.1：ops 只读、只靠组合根注入）', () => {
  it('座位域与订单域都不 import 运营域 —— 观众路径不该认识运营读出口', () => {
    // 两路语法都写：静态 `from` 与动态 `import(`（同 2.2b 的踩坑记录，见上方 `IMPORTS_ORDER_DOMAIN_DYNAMIC`）。
    for (const module of ['seat', 'order']) {
      const found = hits(readModule(module), IMPORTS_OPS_DOMAIN).concat(
        hits(readModule(module), IMPORTS_OPS_DOMAIN_DYNAMIC),
      );
      expect(found, `${module} 域 import 了运营域：\n${found.join('\n')}`).toEqual([]);
    }
  });

  it('运营域不 import `src/shared/db` —— 禁止直接碰 lock / seat / order 表', () => {
    const found = hits(readModule('ops'), IMPORTS_SHARED_DB).concat(
      hits(readModule('ops'), IMPORTS_SHARED_DB_DYNAMIC),
    );
    expect(found, `运营域绕过了组合根直接拿 ORM：\n${found.join('\n')}`).toEqual([]);
  });

  it('运营域只允许 `import type` 依赖座位域 / 订单域 —— 取数实现由组合根注入', () => {
    // 先抹掉纯类型导入再扫：类型被编译期擦除，不构成运行时依赖（`ActiveLockRow` 就是这么用的）。
    const files = readModule('ops').map((file) => ({
      path: file.path,
      text: withoutTypeOnlyImports(file.text),
    }));

    const found = hits(files, IMPORTS_SEAT_OR_ORDER_DOMAIN).concat(
      hits(readModule('ops'), IMPORTS_SEAT_OR_ORDER_DOMAIN_DYNAMIC),
    );
    expect(
      found,
      `运营域 import 了座位域 / 订单域的实现（只允许 \`import type\`）：\n${found.join('\n')}`,
    ).toEqual([]);
  });

  it('纯类型导入的三种写法都不算越界（不制造假红），值导入仍被抓住', () => {
    const samples = [
      "import type { ActiveLockRow } from '../seat/lock.queries';",
      "import type {\n  ActiveLockRow,\n} from '../seat/lock.queries';",
      "import { type ActiveLockRow } from '../seat/lock.queries';",
      "import { type ActiveLockRow, type LockSweeperStats as Stats } from '../order/order-sweeper';",
      "export type { ActiveLockRow } from '../seat/lock.queries';",
    ];

    for (const sample of samples) {
      const stripped = withoutTypeOnlyImports(sample);
      // 行数不变：报错时 `文件:行号` 仍然指得准。
      expect(stripped.split('\n')).toHaveLength(sample.split('\n').length);
      expect(hits([{ path: 'src/ops/sample.ts', text: stripped }], IMPORTS_SEAT_OR_ORDER_DOMAIN)).toEqual(
        [],
      );
    }

    // 反向证明这条契约不是「全都放过」：值导入、混入值的语句都必须被扫出来。
    for (const sample of [
      "import { listActiveLocks } from '../seat/lock.queries';",
      "import { type ActiveLockRow, listActiveLocks } from '../seat/lock.queries';",
      "export { listActiveLocks } from '../seat/lock.queries';",
    ]) {
      const stripped = withoutTypeOnlyImports(sample);
      expect(
        hits([{ path: 'src/ops/sample.ts', text: stripped }], IMPORTS_SEAT_OR_ORDER_DOMAIN),
      ).toHaveLength(1);
    }
  });
});

/**
 * Story 3.2：两条运营写入口把「编排」与「写实现」分在两个域里。
 *
 * 越界形态很具体：运营路由为了省一层注入，直接 `import { forceReleaseSeat } from '../seat/...'`
 * —— 它照样能跑、行为测试全绿，但运营域从此能拿到座位域的写路径，依赖方向与「写命令由组合根注入」
 * 同时失效。第三个域（`src/shared/`）是唯一允许被所有域依赖的地方，所以审计写入口落在那里，
 * 而不是 `src/ops/`。
 */
describe('运营写入口的边界（Story 3.2：编排在 ops、写在各自域）', () => {
  const OPS_WRITE_IMPORTS = [
    /from\s+['"][^'"]*\/seat\/force-release\.service['"]/,
    /from\s+['"][^'"]*\/order\/void-ticket\.service['"]/,
    /import\s*\(\s*['"][^'"]*\/(?:seat\/force-release|order\/void-ticket)\.service['"]/,
  ];

  it('运营域对两条写实现只允许 `import type`（值导入 = 绕过了组合根注入）', () => {
    const files = readModule('ops').map((file) => ({
      path: file.path,
      text: withoutTypeOnlyImports(file.text),
    }));

    for (const pattern of OPS_WRITE_IMPORTS) {
      const found = hits(files, pattern);
      expect(found, `运营域值导入了写实现：\n${found.join('\n')}`).toEqual([]);
    }
  });

  it('两条写实现确实落在各自域（不是被搬进 `src/ops/`）', () => {
    for (const relative of ['seat/force-release.service.ts', 'order/void-ticket.service.ts']) {
      expect(readFileSync(join(SRC, relative), 'utf8').length).toBeGreaterThan(0);
    }
    const opsFiles = readdirSync(join(SRC, 'ops'));
    expect(opsFiles).not.toContain('force-release.service.ts');
    expect(opsFiles).not.toContain('void-ticket.service.ts');
  });

  it('审计的唯一写入口在 `src/shared/audit.ts`，两域都经它写、运营域不直接写表', () => {
    // 两域都要落审计：放进 `src/ops/` 就会逼着座位域 / 订单域反向依赖运营域（上一条测试要拦的）。
    const audit = readFileSync(join(SRC, 'shared/audit.ts'), 'utf8');
    expect(audit).toContain('opsActionLog.create');

    // 只有 `writeOpsAudit` 能碰 `ops_action_log` 的模型访问：任何一处直接 `tx.opsActionLog.x`
    // 都会让「每次处置恰一行、且与处置同事务」这条契约出现第二个写入点。
    const directWrites = hits(
      [...readModule('seat'), ...readModule('order'), ...readModule('ops')],
      /(?:prisma|tx|client)\.opsActionLog\.[a-zA-Z]/,
    );
    expect(directWrites, `绕过了 writeOpsAudit 直接写审计表：\n${directWrites.join('\n')}`).toEqual([]);

    // 两域都真的在用这个入口（正向锚点：删掉调用会让上面那条「没有第二个写入点」空成立）。
    for (const module of ['seat', 'order']) {
      const found = hits(readModule(module), /writeOpsAudit\(/);
      expect(found.length, `${module} 域没有调用 writeOpsAudit`).toBeGreaterThan(0);
    }
  });
});

/**
 * Story 3.2 / D-061：`sold → available` 只留给「作废未开场的票」这一条路径。
 *
 * 状态机白名单在 3.2 放开了这条边（不加就是**静默 false**：票作废了、座位永远停在 `sold`）。
 * 但「放开一条边」与「这条边可以随便用」是两件事：它一旦被支付失败 / 关单 / 回收路径误用，
 * 就等于允许把已售的座位退回可选，同一座位会被卖第二次（超卖）。这类越界**行为测试抓不到** ——
 * 多写一处 `from: 'sold'` 照样能跑绿，所以照 2.2b / 3.1 的先例钉在源码上。
 */
describe('座位状态机的 sold → available 只有作废路径（D-061）', () => {
  const FROM_SOLD = /from:\s*'sold'/;

  it('白名单里有 `sold→available`（正向锚点：删掉它，「作废释放座位」会静默失效）', () => {
    const stateMachine = readFileSync(join(SRC, 'seat/seat-state.ts'), 'utf8');
    expect(stateMachine).toContain("'sold→available'");
  });

  it('全 `src/` 只有 `void-ticket.service.ts` 传 `from: sold`', () => {
    const files = ['seat', 'order', 'ops', 'shared'].flatMap((module) => readModule(module));
    const found = hits(files, FROM_SOLD);

    expect(
      found,
      `sold 出发的跃迁出现在作废路径之外（已售座位退回可选的唯一合法理由是作废）：\n${found.join('\n')}`,
    ).toHaveLength(1);
    expect(found[0]).toContain('src/order/void-ticket.service.ts');
  });

  it('反向自检：别处写下 `from: sold` 会被这条契约抓到', () => {
    // 与 3.1 的「纯类型导入样例」同手法：证明正则不是空转。
    const sample = [{ path: 'src/seat/sample.ts', text: "        from: 'sold',\n" }];
    expect(hits(sample, FROM_SOLD)).toHaveLength(1);
  });
});
