/**
 * 座位状态契约测试。唯一来源是 prisma/schema.prisma 的 enum SeatStatus：
 * 后端从生成类型派生，而 web 的类型、图例文案、CSS 都是手写副本。
 * 这里用「编译期键集相等 + 运行时枚举驱动断言」把副本钉在枚举上 ——
 * 任何一处漂移都会让 `npm run typecheck` 或本文件失败，而不是等到页面渲染异常。
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SeatStatus as BackendSeatStatus } from '../src/generated/prisma/enums';
import { STATUS_LABEL } from '../web/src/SeatMap';
import type { SeatStatus as WebSeatStatus } from '../web/src/types';

// 这两张表只为编译期报错而存在：Record 的键集必须与枚举完全一致，
// 少一个值或多一个值都会让 `npm run typecheck` 失败（tests/** 在 tsconfig.include 内）。
const BACKEND_TO_WEB: Record<BackendSeatStatus, WebSeatStatus> = {
  available: 'available',
  locked: 'locked',
  sold: 'sold',
};

const WEB_TO_BACKEND: Record<WebSeatStatus, BackendSeatStatus> = {
  available: 'available',
  locked: 'locked',
  sold: 'sold',
};

const CSS = readFileSync(resolve(process.cwd(), 'web/src/seat-map.css'), 'utf8');

function ruleBody(selector: string): string | null {
  return CSS.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? null;
}

describe('座位状态契约（enum ↔ web 类型 ↔ 图例文案 ↔ CSS）', () => {
  it('两端的键集相等，且映射双向自洽', () => {
    expect(Object.keys(BACKEND_TO_WEB).sort()).toEqual(Object.values(BackendSeatStatus).sort());
    expect(Object.keys(WEB_TO_BACKEND).sort()).toEqual(Object.keys(BACKEND_TO_WEB).sort());

    for (const [backend, web] of Object.entries(BACKEND_TO_WEB)) {
      expect(WEB_TO_BACKEND[web]).toBe(backend);
    }
  });

  it('每个枚举值都有图例文案、自己的 .seat--* 规则与图例点，且三色互异', () => {
    const backgrounds: string[] = [];

    for (const status of Object.values(BackendSeatStatus)) {
      expect(STATUS_LABEL[status], `${status} 缺少图例文案`).toBeTruthy();

      const variable = CSS.match(new RegExp(`--seat-${status}-bg:\\s*([^;]+);`));
      expect(variable, `--seat-${status}-bg 未定义`).not.toBeNull();
      backgrounds.push(variable?.[1].trim() ?? '');

      // 规则必须引用自己的变量：否则「把 .seat--sold 改成 locked 的背景」仍会通过。
      for (const selector of [`\\.seat--${status}`, `\\.legend__dot--${status}`]) {
        const body = ruleBody(selector);
        expect(body, `${selector.replaceAll('\\.', '.')} 规则缺失`).not.toBeNull();
        expect(body).toContain(`var(--seat-${status}-bg)`);
      }
    }

    expect(new Set(backgrounds).size).toBe(backgrounds.length);
  });
});
