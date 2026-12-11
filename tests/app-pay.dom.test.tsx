// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../web/src/App';
import type { OrderItem, OrderStatus, SeatStatus } from '../web/src/types';

/**
 * 支付页（Story 2.2b）：三态回显、错误分支、刷新恢复、窗口到期后的关单轮询。
 *
 * 替身只模拟「服务端的事实」：座位表、订单表、网关裁决。前端的状态机、api 层、clientId 都是真代码。
 * 关单由替身在 `GET /api/orders` 里按 `expiresAt` 推进（等价于 2.5 的扫描），前端只能**读到**结果 ——
 * 这正是被测的那条纪律：倒计时归零不构成「已关闭」。
 */

const SHOW = {
  id: 7,
  title: '测试场次 · 支付',
  screen: '1 号厅',
  startsAt: '2027-06-01T11:30:00.000Z',
};

const OTHER_SHOW = { ...SHOW, id: 8, title: '测试场次 · 别场' };

const SEAT_A3 = { id: 33, rowLabel: 'A', colLabel: '3' };
const SEAT_A4 = { id: 34, rowLabel: 'A', colLabel: '4' };

/** 支付窗口：测试里用 5 秒而不是 300 秒（窗口长度不是被测对象，判定路径才是）。 */
const WINDOW_MS = 5000;
const AMOUNT_CENTS = 4500;

let seatStatuses: Record<number, SeatStatus> = {};
let seatPending: Record<number, boolean> = {};
let orders: OrderItem[] = [];
let nextOrderId = 100;

/** 下单出口：默认 201；`already` 造 409 + 顶层摘要；`already-no-summary` 造 P2002 兜底（无摘要）；`no-lock` 造 400。 */
let createResult: 'ok' | 'already' | 'already-no-summary' | 'no-lock' = 'ok';
/** 网关请求直接抛错（网络中断 / 请求超时）：请求可能已到后端，前端不得断言「支付失败」。 */
let payThrows = false;
/** 扫描器停摆：`GET /api/orders` 不再关单，用来测轮询上限。 */
let neverClose = false;
/** 订单/票列表请求次数：用来证明轮询在上限后真的停手（不是「还在发但没人看」）。 */
let listCalls = 0;
/** 网关出口：默认成功；其余造对应失败。 */
let payResult: 'success' | 'fail' | 'timeout' | 'not-found' | 'not-payable' | 'conflict' = 'success';
let payCalls = 0;
/** 网关回包的闸门：非 null 时请求挂在这里，用来观察「在途时按钮全禁、只发一次」。 */
let payGate: Promise<void> | null = null;

function json(body: unknown, status = 200): Response {
  return { ok: status >= 200 && status < 300, status, json: async () => body } as unknown as Response;
}

function makeOrder(seat: { id: number; rowLabel: string; colLabel: string }, overrides: Partial<OrderItem> = {}): OrderItem {
  return {
    id: nextOrderId++,
    showId: SHOW.id,
    seatId: seat.id,
    status: 'pending',
    amountCents: AMOUNT_CENTS,
    expiresAt: new Date(Date.now() + WINDOW_MS).toISOString(),
    createdAt: new Date().toISOString(),
    closedAt: null,
    show: { title: SHOW.title, startsAt: SHOW.startsAt },
    seat: { rowLabel: seat.rowLabel, colLabel: seat.colLabel },
    ...overrides,
  };
}

function settle(order: OrderItem, status: OrderStatus): void {
  order.status = status;
  order.closedAt = status === 'closed' ? new Date().toISOString() : null;
  seatPending[order.seatId] = false;
  // 座位跃迁（2.3 / 2.4 的效果）：paid → sold，closed → available。
  seatStatuses[order.seatId] = status === 'paid' ? 'sold' : 'available';
}

/** 模拟 2.5 的关单扫描：只在「查询时」推进，前端拿到的永远是服务端事实。 */
function sweepExpiredOrders(): void {
  for (const order of orders) {
    if (order.status === 'pending' && Date.parse(order.expiresAt) <= Date.now()) {
      settle(order, 'closed');
    }
  }
}

function seatMapBody(showId: number) {
  const seats = showId === SHOW.id ? [SEAT_A3, SEAT_A4] : [];
  return {
    show: showId === SHOW.id ? SHOW : OTHER_SHOW,
    seats: seats.map((seat) => ({
      ...seat,
      status: seatStatuses[seat.id] ?? 'available',
      mine: false,
      pending: seatPending[seat.id] ?? false,
    })),
  };
}

const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const method = init?.method ?? 'GET';

  if (url === '/api/shows') return json({ shows: [SHOW] });

  if (url.startsWith('/api/orders')) {
    listCalls += 1;
    if (!neverClose) sweepExpiredOrders();
    const params = new URL(url, 'http://localhost').searchParams;
    const status = params.get('status');
    const items = orders.filter((order) => status === null || order.status === status);
    return json({ total: items.length, page: 1, pageSize: 100, items });
  }

  if (url === '/api/mock-gateway/pay') {
    payCalls += 1;
    if (payThrows) throw new TypeError('Failed to fetch');
    const body = JSON.parse(String(init?.body ?? '{}')) as { orderId: number; result: string };
    const order = orders.find((row) => row.id === body.orderId);

    if (payResult === 'not-found') {
      return json({ error: { code: 'ORDER_NOT_FOUND', message: '订单不存在' } }, 404);
    }
    if (payResult === 'not-payable') {
      return json({ error: { code: 'ORDER_NOT_PAYABLE', message: '订单状态与本次支付相斥' } }, 409);
    }
    if (payResult === 'conflict') {
      return json({ error: { code: 'CONCURRENT_CONFLICT', message: '操作与并发请求冲突' } }, 409);
    }
    if (order === undefined) return json({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } }, 500);

    let response: Response;
    if (body.result === 'timeout') {
      // 不投递回调：订单仍是 pending，座位仍是 locked。
      response = json({ order: { status: 'pending' } });
    } else if (body.result === 'fail') {
      settle(order, 'closed');
      response = json({ order: { status: 'closed' } });
    } else {
      settle(order, 'paid');
      response = json({ order: { status: 'paid' }, ticket: { id: 9 } });
    }

    if (payGate !== null) await payGate;
    return response;
  }

  if (method === 'POST' && url.endsWith('/orders')) {
    if (createResult === 'no-lock') {
      return json({ error: { code: 'NO_ACTIVE_LOCK', message: '该座位没有你的有效锁' } }, 400);
    }
    if (createResult === 'already-no-summary') {
      // P2002 兜底：错误体只有 `error`，没有顶层 `order` 摘要。
      return json({ error: { code: 'ORDER_ALREADY_EXISTS', message: '你已为该座位下过单' } }, 409);
    }
    if (createResult === 'already') {
      // 预置过同座位的订单就复用它（round 2：找回的订单可能已是终态），否则现场造一笔 pending。
      const existing = orders.find((row) => row.seatId === SEAT_A3.id) ?? makeOrder(SEAT_A3);
      if (!orders.includes(existing)) orders.push(existing);
      seatPending[SEAT_A3.id] = true;
      return json(
        {
          error: { code: 'ORDER_ALREADY_EXISTS', message: '你已为该座位下过单' },
          order: { id: existing.id, status: existing.status, expiresAt: existing.expiresAt },
        },
        409,
      );
    }

    const order = makeOrder(SEAT_A3);
    orders.push(order);
    seatPending[SEAT_A3.id] = true;
    return json(
      {
        order: {
          id: order.id,
          showId: order.showId,
          seatId: order.seatId,
          status: 'pending',
          amountCents: order.amountCents,
          expiresAt: order.expiresAt,
        },
      },
      201,
    );
  }

  if (method === 'DELETE') {
    const seatId = Number(url.split('/')[5]);
    seatStatuses[seatId] = 'available';
    return json({ seat: { id: seatId, status: 'available' } });
  }

  // 锁座
  if (method === 'POST') {
    const seatId = Number(url.split('/')[5]);
    seatStatuses[seatId] = 'locked';
    return json({ lock: { id: 1, seatId, expiresAt: new Date(Date.now() + 120_000).toISOString() } }, 201);
  }

  return json(seatMapBody(Number(url.split('/')[3])));
});

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

function seatButton(container: HTMLElement, label: string): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(`[data-seat="${label}"]`);
  if (element === null) throw new Error(`找不到座位 ${label}`);
  return element;
}

/** 锁座 → 出现操作条 → 点「去支付」→ 面板出现。返回容器供后续断言。 */
async function openPanelByLocking(): Promise<HTMLElement> {
  const { container } = render(<App />);
  await flush();

  fireEvent.click(seatButton(container, 'A3'));
  await flush();
  expect(screen.getByRole('button', { name: '去支付' })).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '去支付' }));
  await flush();

  expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
  return container;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-12T00:00:00.000Z'));
  vi.stubGlobal('fetch', fetchMock);

  seatStatuses = {};
  seatPending = {};
  orders = [];
  nextOrderId = 100;
  createResult = 'ok';
  payResult = 'success';
  payThrows = false;
  neverClose = false;
  listCalls = 0;
  payCalls = 0;
  payGate = null;
  fetchMock.mockClear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('支付页：下单与三态回显', () => {
  it('锁座后出现「去支付」，点它下单成功即进入待支付面板（含座位、金额、倒计时）', async () => {
    const container = await openPanelByLocking();

    expect(screen.getByText(/座位 A3/)).toBeTruthy();
    expect(screen.getByText('¥45.00')).toBeTruthy();
    expect(container.querySelector('[data-pay-countdown]')?.textContent).toContain('00:05');
    // 面板是「订单级」信息：订单号来自后端，不是前端编的。
    expect(screen.getByText(/订单 #\d+/)).toBeTruthy();
  });

  it('支付成功：显示票号，座位图刷新为已售', async () => {
    const container = await openPanelByLocking();

    fireEvent.click(screen.getByRole('button', { name: '模拟支付成功' }));
    await flush();

    expect(screen.getByRole('heading', { name: '支付成功' })).toBeTruthy();
    expect(screen.getByText(/票号 #9/)).toBeTruthy();

    await flush();
    expect(seatButton(container, 'A3').dataset.seatStatus).toBe('sold');
  });

  it('支付失败：文案是「支付失败」，不是「超时」（两种 closed 必须分得清）', async () => {
    await openPanelByLocking();

    fireEvent.click(screen.getByRole('button', { name: '模拟支付失败' }));
    await flush();

    expect(screen.getByRole('heading', { name: '订单已关闭' })).toBeTruthy();
    expect(screen.getByText('支付失败，座位已释放。')).toBeTruthy();
    expect(screen.queryByText(/支付超时/)).toBeNull();
  });

  it('重复下单 409 带摘要时直接进入那笔订单的支付面板，不当成错误', async () => {
    createResult = 'already';
    const { container } = render(<App />);
    await flush();

    fireEvent.click(seatButton(container, 'A3'));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '去支付' }));
    await flush();

    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
    expect(container.querySelector('.page__error')).toBeNull();
  });

  it('409 摘要找回的是一笔已被扫描关单的订单：成因按后端时间戳说「超时」，不按兜底说「失败」', async () => {
    // 另一个标签页下了单、谁也没付，窗口到期被 2.5 扫描关单：closed_at 晚于 expires_at。
    orders.push(
      makeOrder(SEAT_A3, {
        status: 'closed',
        closedAt: new Date(Date.now() + WINDOW_MS + 500).toISOString(),
      }),
    );
    seatStatuses[SEAT_A3.id] = 'available';
    createResult = 'already';

    const { container } = render(<App />);
    await flush();

    fireEvent.click(seatButton(container, 'A3'));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '去支付' }));
    await flush();

    expect(screen.getByRole('heading', { name: '订单已关闭' })).toBeTruthy();
    expect(screen.getByText('支付超时，系统已关闭订单并释放座位。')).toBeTruthy();
    expect(screen.queryByText(/支付失败/)).toBeNull();
  });

  it('409 摘要找回的是一笔被网关失败关掉的订单：文案仍是「支付失败」', async () => {
    // closed_at 早于 expires_at：网关回 fail 当场关单（closed_at 早于窗口到期）。
    orders.push(
      makeOrder(SEAT_A3, {
        status: 'closed',
        closedAt: new Date(Date.now() + 1000).toISOString(),
      }),
    );
    seatStatuses[SEAT_A3.id] = 'available';
    createResult = 'already';

    const { container } = render(<App />);
    await flush();

    fireEvent.click(seatButton(container, 'A3'));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '去支付' }));
    await flush();

    expect(screen.getByRole('heading', { name: '订单已关闭' })).toBeTruthy();
    expect(screen.getByText('支付失败，座位已释放。')).toBeTruthy();
    expect(screen.queryByText(/支付超时/)).toBeNull();
  });

  it('重复下单但错误体没有摘要（P2002 兜底）：提示刷新，不硬开一个没有事实依据的面板', async () => {
    createResult = 'already-no-summary';
    const { container } = render(<App />);
    await flush();

    fireEvent.click(seatButton(container, 'A3'));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '去支付' }));
    await flush();

    expect(screen.queryByRole('heading', { name: '待支付' })).toBeNull();
    // 矩阵原文的措辞：「该座位已有订单，请刷新」。
    expect(screen.getByRole('alert').textContent).toContain('已有订单，请刷新');
  });

  it('锁已失效（400 NO_ACTIVE_LOCK）：给出「重新选座」的提示，不进入面板', async () => {
    createResult = 'no-lock';
    const { container } = render(<App />);
    await flush();

    fireEvent.click(seatButton(container, 'A3'));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '去支付' }));
    await flush();

    expect(screen.queryByRole('heading', { name: '待支付' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('请重新选座');
  });
});

describe('支付页：失败分支的措辞', () => {
  it('404 ORDER_NOT_FOUND：提示已失效并退回座位图（面板消失）', async () => {
    await openPanelByLocking();
    payResult = 'not-found';

    fireEvent.click(screen.getByRole('button', { name: '模拟支付成功' }));
    await flush();

    expect(screen.queryByRole('heading', { name: '待支付' })).toBeNull();
    expect(screen.getByRole('alert').textContent).toContain('订单不存在或已失效');
  });

  it('409 ORDER_NOT_PAYABLE：提示状态相斥（不是「稍后重试」）', async () => {
    await openPanelByLocking();
    payResult = 'not-payable';

    fireEvent.click(screen.getByRole('button', { name: '模拟支付失败' }));
    await flush();

    expect(screen.getByText(/订单状态与本次支付相斥/)).toBeTruthy();
  });

  it('409 CONCURRENT_CONFLICT：文案是可重试，不是状态相斥', async () => {
    await openPanelByLocking();
    payResult = 'conflict';

    fireEvent.click(screen.getByRole('button', { name: '模拟支付成功' }));
    await flush();

    expect(screen.getByText('操作冲突，请稍后重试')).toBeTruthy();
  });

  it('网络异常：说「结果未知」，不把可能已成功的支付说成「支付失败」', async () => {
    await openPanelByLocking();
    payThrows = true;

    fireEvent.click(screen.getByRole('button', { name: '模拟支付成功' }));
    await flush();

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('支付结果未知');
    // 只断言错误条本身：页面里还有一个按钮文案叫「模拟支付失败」，不能把它当证据。
    expect(alert.textContent).not.toContain('支付失败');
    // 面板不动：状态没被前端改写，刷新后由后端说真相。
    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
  });

  it('结算在途时四个按钮全禁，且只发一次请求（重复点击不重复出票）', async () => {
    const container = await openPanelByLocking();

    let releasePay: () => void = () => undefined;
    payGate = new Promise<void>((resolve) => {
      releasePay = resolve;
    });

    fireEvent.click(screen.getByRole('button', { name: '模拟支付成功' }));
    await flush();

    // 面板内的按钮：三个网关出口 + 「稍后支付」。在途时全禁 —— 不只是被点的那个。
    const panelButtons = [...container.querySelectorAll<HTMLButtonElement>('.pay__actions button')];
    expect(panelButtons).toHaveLength(4);
    for (const button of panelButtons) expect(button.disabled).toBe(true);
    // 被点的那个改文案，让「正在结算哪一次」自己说出来。
    expect(panelButtons[0]?.textContent).toBe('支付中…');
    expect(payCalls).toBe(1);

    // 再点别的出口：不发第二个请求（幂等由后端保证，前端不许制造重复）。
    fireEvent.click(panelButtons[1] as HTMLButtonElement);
    await flush();
    expect(payCalls).toBe(1);

    payGate = null;
    releasePay();
    await flush();
    expect(screen.getByRole('heading', { name: '支付成功' })).toBeTruthy();
  });
});

describe('支付页：超时不等于已关闭', () => {
  it('点「模拟网关超时」后订单仍是待支付；窗口到期前不切换，扫描关单后才显示超时文案', async () => {
    await openPanelByLocking();

    fireEvent.click(screen.getByRole('button', { name: '模拟网关超时（不回调）' }));
    await flush();

    // 不投递回调：状态没变，面板仍是待支付，倒计时继续走。
    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();

    // 窗口还有 4 秒：轮询什么都没查到，界面不得自行宣布关闭。
    await advance(WINDOW_MS - 1000);
    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
    expect(screen.queryByText(/支付超时/)).toBeNull();

    // 越过窗口：服务端（替身）关单，下一拍轮询读到 closed 才切换。
    await advance(2000);
    expect(screen.getByRole('heading', { name: '订单已关闭' })).toBeTruthy();
    expect(screen.getByText('支付超时，系统已关闭订单并释放座位。')).toBeTruthy();
  });

  it('轮询读到 closed 且 closed_at 早于 expires_at：文案是「支付失败」，不是「超时」', async () => {
    await openPanelByLocking();

    // 另一个标签页点了「失败」：订单当场关闭，closed_at 必然早于窗口到期。
    const order = orders[0] as OrderItem;
    order.status = 'closed';
    order.closedAt = new Date(Date.now() + 1000).toISOString();

    await advance(WINDOW_MS + 2000);

    expect(screen.getByRole('heading', { name: '订单已关闭' })).toBeTruthy();
    expect(screen.getByText('支付失败，座位已释放。')).toBeTruthy();
    expect(screen.queryByText(/支付超时/)).toBeNull();
  });

  it('关单轮询上限 30 拍后停手并提示手动刷新，不假装成功', async () => {
    await openPanelByLocking();
    // 扫描器停摆：轮询每拍都问，但永远等不到 closed。
    neverClose = true;

    // 5s 窗口 + 31 拍（第 31 拍越界即停手）。
    await advance(WINDOW_MS + 31_000);

    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('还没等到关单结果');

    // 停手是真的停了：再走 5 秒，列表请求数不再增长。
    const callsAtCap = listCalls;
    await advance(5000);
    expect(listCalls).toBe(callsAtCap);
  });

  it('窗口已过但服务端迟迟不关单：界面保持待支付，且不谎称已关闭', async () => {
    await openPanelByLocking();

    // 后台把订单的窗口推到未来，等于「扫描器还没轮到它」。
    for (const order of orders) order.expiresAt = new Date(Date.now() + 60_000).toISOString();

    await advance(WINDOW_MS + 3000);
    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
  });
});

describe('支付页：刷新恢复与待支付座位入口', () => {
  it('刷新后有待支付订单：自动回到支付面板，并把场次对齐到订单所在的那一场', async () => {
    const existing = makeOrder(SEAT_A3);
    orders.push(existing);
    seatPending[SEAT_A3.id] = true;
    seatStatuses[SEAT_A3.id] = 'locked';

    render(<App />);
    await flush();

    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
    expect(screen.getByText(/订单 #/)).toBeTruthy();
  });

  it('刷新后没有待支付订单：停在座位图，不弹面板', async () => {
    const paid = makeOrder(SEAT_A3, { status: 'paid' });
    orders.push(paid);

    render(<App />);
    await flush();

    expect(screen.queryByRole('heading', { name: '待支付' })).toBeNull();
    expect(screen.queryByLabelText('支付')).toBeNull();
  });

  it('点「待支付」的座位能回到面板（座位图是 pending 而不是「他人锁定」）', async () => {
    // 一笔已存在的待支付订单：座位 locked + pending，mine 为 false。
    orders.push(makeOrder(SEAT_A3, { id: 500 }));
    seatPending[SEAT_A3.id] = true;
    seatStatuses[SEAT_A3.id] = 'locked';
    // 先让恢复逻辑把面板打开，再收起，模拟「稍后支付」后的座位图状态。
    const { container } = render(<App />);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '稍后支付' }));
    await flush();

    const seat = seatButton(container, 'A3');
    expect(seat.dataset.seatPending).toBe('true');
    expect(seat.disabled).toBe(false);

    fireEvent.click(seat);
    await flush();

    expect(screen.getByRole('heading', { name: '待支付' })).toBeTruthy();
  });
});
