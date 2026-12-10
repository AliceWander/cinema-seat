// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SeatMap } from '../web/src/SeatMap';
import type { SeatStatus, SeatView } from '../web/src/types';

const SEATS: SeatView[] = [
  { id: 1, rowLabel: 'A', colLabel: '1', status: 'available' },
  { id: 2, rowLabel: 'A', colLabel: '2', status: 'locked' },
  { id: 3, rowLabel: 'A', colLabel: '3', status: 'sold' },
];

/**
 * 用类型标注而非 `as` 断言：从 union 里删掉一个状态时这里会编译失败，
 * 而 `['available','locked','sold'] as SeatStatus[]` 会先放宽成 string[] 再下转，永远不报错。
 * 枚举「加」值由 tests/seat-contract.test.ts 的枚举驱动断言覆盖。
 */
const ALL_STATUSES: SeatStatus[] = ['available', 'locked', 'sold'];

function seatElements(container: HTMLElement): HTMLButtonElement[] {
  return [...container.querySelectorAll<HTMLButtonElement>('.seat')];
}

describe('SeatMap 渲染', () => {
  it('每个座位元素恰含一个 seat--* class，且与状态一致', () => {
    const { container } = render(<SeatMap seats={SEATS} loading={false} />);

    const elements = seatElements(container);
    expect(elements).toHaveLength(3);

    for (const element of elements) {
      const statusClasses = [...element.classList].filter((name) => name.startsWith('seat--'));
      expect(statusClasses).toHaveLength(1);
      expect(statusClasses[0]).toBe(`seat--${element.dataset.seatStatus}`);
    }

    const statuses = elements.map((element) =>
      [...element.classList].find((name) => name.startsWith('seat--')),
    );
    expect(statuses).toEqual(['seat--available', 'seat--locked', 'seat--sold']);
  });

  it('已锁/已售座位不可点击，可选座位可点击', () => {
    const { container } = render(<SeatMap seats={SEATS} loading={false} />);
    const [available, locked, sold] = seatElements(container);

    expect(available?.disabled).toBe(false);
    expect(locked?.disabled).toBe(true);
    expect(sold?.disabled).toBe(true);
  });

  it('无座位时显示「暂无座位」', () => {
    const { container } = render(<SeatMap seats={[]} loading={false} />);

    expect(seatElements(container)).toHaveLength(0);
    expect(container.textContent).toContain('暂无座位');
  });

  it('三态各含可区分视觉属性（CSS 契约）', () => {
    const css = readFileSync(resolve(process.cwd(), 'web/src/seat-map.css'), 'utf8');

    const backgrounds = ALL_STATUSES.map((status) => {
      const variable = css.match(new RegExp(`--seat-${status}-bg:\\s*([^;]+);`));
      expect(variable, `--seat-${status}-bg 未定义`).not.toBeNull();

      const rule = css.match(new RegExp(`\\.seat--${status}\\s*\\{([^}]*)\\}`));
      expect(rule, `.seat--${status} 规则缺失`).not.toBeNull();
      expect(rule?.[1]).toMatch(/background/);
      // 每个状态规则必须引用自己的状态色变量，避免「三色互异」靠变量定义蒙混过关。
      expect(rule?.[1]).toContain(`var(--seat-${status}-bg)`);

      return variable?.[1].trim();
    });

    expect(new Set(backgrounds).size).toBe(3);
  });
});
