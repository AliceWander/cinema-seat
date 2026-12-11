// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SeatMap } from '../web/src/SeatMap';
import type { SeatStatus, SeatView } from '../web/src/types';

const SEATS: SeatView[] = [
  { id: 1, rowLabel: 'A', colLabel: '1', status: 'available', mine: false, pending: false },
  { id: 2, rowLabel: 'A', colLabel: '2', status: 'locked', mine: false, pending: false },
  { id: 3, rowLabel: 'A', colLabel: '3', status: 'sold', mine: false, pending: false },
  // 本人持有的锁：唯一的取消入口（mine 由服务端给出，前端只读）。
  { id: 4, rowLabel: 'A', colLabel: '4', status: 'locked', mine: true, pending: false },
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
    expect(elements).toHaveLength(4);

    for (const element of elements) {
      const statusClasses = [...element.classList].filter((name) => name.startsWith('seat--'));
      expect(statusClasses).toHaveLength(1);
      expect(statusClasses[0]).toBe(`seat--${element.dataset.seatStatus}`);
    }

    const statuses = elements.map((element) =>
      [...element.classList].find((name) => name.startsWith('seat--')),
    );
    expect(statuses).toEqual([
      'seat--available',
      'seat--locked',
      'seat--sold',
      'seat--locked',
    ]);
  });

  it('「mine」只用 is-mine 附加类标识，绝不多出一个 seat--* 状态类', () => {
    // 传入 onCancel 才是「真能释放」：is-mine 只在这时出现（不传的用例见下面）。
    const { container } = render(<SeatMap seats={SEATS} loading={false} onCancel={vi.fn()} />);
    const [available, otherLocked, sold, myLocked] = seatElements(container);

    // 他人的座位不带 is-mine；自己的锁带。两者状态类都仍恰一个 seat--locked。
    expect(available?.classList.contains('is-mine')).toBe(false);
    expect(otherLocked?.classList.contains('is-mine')).toBe(false);
    expect(sold?.classList.contains('is-mine')).toBe(false);
    expect(myLocked?.classList.contains('is-mine')).toBe(true);

    expect([...(myLocked?.classList ?? [])].filter((name) => name.startsWith('seat--'))).toEqual([
      'seat--locked',
    ]);
    expect([...(myLocked?.classList ?? [])]).not.toContain('seat--mine');
    expect(myLocked?.dataset.seatMine).toBe('true');
    expect(otherLocked?.dataset.seatMine).toBe('false');
  });

  it('已锁（他人）/已售座位不可点击，可选座位与自己锁的座位可点击', () => {
    const { container } = render(<SeatMap seats={SEATS} loading={false} onCancel={vi.fn()} />);
    const [available, otherLocked, sold, myLocked] = seatElements(container);

    expect(available?.disabled).toBe(false);
    expect(otherLocked?.disabled).toBe(true);
    expect(sold?.disabled).toBe(true);
    // 自己锁的座位是取消入口：可点，且文案写明「点此释放」。
    expect(myLocked?.disabled).toBe(false);
    expect(myLocked?.getAttribute('aria-label')).toContain('点此释放');
    expect(myLocked?.getAttribute('title')).toContain('点此释放');
    expect(otherLocked?.getAttribute('aria-label')).not.toContain('点此释放');
  });

  it('点自己锁的座位触发 onCancel（不是 onSelect）；他人锁的座位什么都不触发', () => {
    const onSelect = vi.fn();
    const onCancel = vi.fn();
    const { container } = render(
      <SeatMap seats={SEATS} loading={false} onSelect={onSelect} onCancel={onCancel} />,
    );
    const [, otherLocked, , myLocked] = seatElements(container);

    myLocked?.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith(SEATS[3]);
    expect(onSelect).not.toHaveBeenCalled();

    otherLocked?.click();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('不传 onCancel 时，mine 的 locked 座位不可点、无 is-mine，也不写「点此释放」', () => {
    const { container } = render(<SeatMap seats={SEATS} loading={false} />);
    const myLocked = container.querySelector<HTMLButtonElement>('[data-seat="A4"]');

    // 没有取消出口就不能装作有：按钮必须禁用，视觉/无障碍标记也不能承诺「可释放」。
    expect(myLocked?.disabled).toBe(true);
    expect(myLocked?.classList.contains('is-mine')).toBe(false);
    expect(myLocked?.getAttribute('aria-label')).not.toContain('点此释放');
    expect(myLocked?.getAttribute('title')).toBeNull();
    // 但仍如实告诉读屏：这把锁是你自己的。
    expect(myLocked?.getAttribute('aria-label')).toContain('你锁的');
    // 契约不变：仍恰一个状态类。
    expect([...(myLocked?.classList ?? [])].filter((name) => name.startsWith('seat--'))).toEqual([
      'seat--locked',
    ]);
    expect(container.textContent).toContain('你已锁 1 把');
    expect(container.textContent).not.toContain('点自己已锁的座位可释放');
  });

  it('summary 显示「你已锁 N 把」，没有自己的锁时不显示', () => {
    const withMine = render(<SeatMap seats={SEATS} loading={false} />);
    expect(withMine.container.textContent).toContain('你已锁 1 把');

    withMine.unmount();

    const withoutMine = render(
      <SeatMap seats={SEATS.filter((seat) => !seat.mine)} loading={false} />,
    );
    expect(withoutMine.container.textContent).not.toContain('你已锁');
  });

  it('点可选座位触发 onSelect；已锁/已售不触发（锁座入口只开给可选座）', () => {
    const onSelect = vi.fn();
    const { container } = render(<SeatMap seats={SEATS} loading={false} onSelect={onSelect} />);
    const [available, locked, sold] = seatElements(container);

    available?.click();
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(SEATS[0]);

    // disabled 按钮在浏览器里不派发 click；这里显式点一次，确保即便被调用也没有出口。
    locked?.click();
    sold?.click();
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('锁座进行中的座位被禁用，其余可选座位仍可点', () => {
    const onSelect = vi.fn();
    const seats: SeatView[] = [
      { id: 10, rowLabel: 'A', colLabel: '1', status: 'available', mine: false, pending: false },
      { id: 11, rowLabel: 'A', colLabel: '2', status: 'available', mine: false, pending: false },
    ];
    const { container } = render(
      <SeatMap seats={seats} loading={false} onSelect={onSelect} pendingSeatId={10} />,
    );
    const [pending, idle] = seatElements(container);

    expect(pending?.disabled).toBe(true);
    expect(idle?.disabled).toBe(false);

    pending?.click();
    expect(onSelect).not.toHaveBeenCalled();

    idle?.click();
    expect(onSelect).toHaveBeenCalledWith(seats[1]);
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
