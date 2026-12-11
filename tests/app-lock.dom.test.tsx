// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../web/src/App';
import { getClientId } from '../web/src/client-id';
import type { SeatStatus } from '../web/src/types';

/**
 * App 的轮询与锁座反馈（spec 的 Always：轮询只走同一个读接口，且只在页面可见时触发；
 * 后台失败只标「数据已过期」，不弹错误条、不置 loading）。
 * 这里把 fetch 换成可编排的替身（含 abort 语义），其余（React 状态机、api 层、clientId）都是真代码。
 */
const SHOW_A = {
  id: 7,
  title: '测试场次 · 轮询',
  screen: '1 号厅',
  startsAt: '2027-06-01T11:30:00.000Z',
};

const SHOW_B = {
  id: 8,
  title: '测试场次 · 另一场',
  screen: '2 号厅',
  startsAt: '2027-06-01T15:30:00.000Z',
};

const SEATS = [
  { id: 33, showId: SHOW_A.id, rowLabel: 'A', colLabel: '3' },
  { id: 34, showId: SHOW_A.id, rowLabel: 'A', colLabel: '4' },
  { id: 41, showId: SHOW_B.id, rowLabel: 'B', colLabel: '1' },
];

const POLL_MS = 1000;

let statuses: Record<number, SeatStatus> = {};
/** 服务端按 holder 算出的 mine（按座位 id）。 */
let mines: Record<number, boolean> = {};
let pollFails = false;
let lockResult: 201 | 409 = 201;
/** 409 的原因：座位已被抢（默认）/ 本人持锁名额已满（LOCK_LIMIT_EXCEEDED）。 */
let lockConflict: 'seat' | 'limit' = 'seat';
/** 锁座请求的异常出口：网络层抛错 / 服务端 500。null 表示按 lockResult 正常回包。 */
let lockFailure: 'network' | 'server' | null = null;
/** 取消锁的出口：200 成功 / 403 不是本人 / 409 没得取消 / 409 事务级并发冲突（可重试）。 */
let cancelResult: 200 | 403 | 409 | 'conflict' = 200;
/** 把读 / 写的响应挂住，模拟「服务端迟迟不回」。 */
let holdRead = false;
let holdLock = false;
let releases: Array<() => void> = [];

function json(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function abortError(): Error {
  // 浏览器里 fetch 被取消抛的就是 AbortError；替身必须照做，否则「abort 真能打断请求」这层守卫无人验证。
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

/** 挂住响应直到 releaseAll()；期间 signal 若被 abort 则按浏览器语义 reject。 */
function hold(response: Response, signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(abortError());
      return;
    }

    const onAbort = (): void => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
    releases.push(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(response);
    });
  });
}

function releaseAll(): void {
  const pending = releases;
  releases = [];
  for (const release of pending) release();
}

/** 只放行最早挂住的那一个响应：用于「旧请求回来时新请求仍在途」这类顺序断言。 */
function releaseNext(): void {
  const [first] = releases;
  releases = releases.slice(1);
  first?.();
}

function seatMapBody(showId: number) {
  return {
    show: showId === SHOW_B.id ? SHOW_B : SHOW_A,
    seats: SEATS.filter((seat) => seat.showId === showId).map(({ id, rowLabel, colLabel }) => ({
      id,
      rowLabel,
      colLabel,
      status: statuses[id] ?? 'available',
      mine: mines[id] ?? false,
      // 2.2b 起的字段：本文件不涉及支付，恒 false（真相由订单域按 holder 算）。
      pending: false,
    })),
  };
}

const fetchMock = vi.fn(async (input: string, init?: RequestInit): Promise<Response> => {
  const url = String(input);
  const signal = init?.signal;

  if (url === '/api/shows') return json({ shows: [SHOW_A, SHOW_B] });

  // 2.2b 的刷新恢复：没有待支付订单（本文件不测支付，返回空页即可）。
  if (url.startsWith('/api/orders')) {
    return json({ total: 0, page: 1, pageSize: 100, items: [] });
  }

  if (init?.method === 'DELETE') {
    // 取消自己的锁：复用 1.4 的 DELETE，路径与锁座相同。
    const seatId = Number(url.split('/')[5]);
    let response: Response;
    if (cancelResult === 200) {
      statuses[seatId] = 'available';
      mines[seatId] = false;
      response = json({ seat: { id: seatId, status: 'available' } });
    } else if (cancelResult === 'conflict') {
      response = json(
        { error: { code: 'CONCURRENT_CONFLICT', message: '操作与并发请求冲突，请稍后重试' } },
        409,
      );
    } else if (cancelResult === 403) {
      response = json(
        { error: { code: 'NOT_LOCK_HOLDER', message: '该座位不是由你锁定的，无法取消' } },
        403,
      );
    } else {
      response = json(
        { error: { code: 'SEAT_NOT_AVAILABLE', message: '该座位当前未被锁定，无需取消' } },
        409,
      );
    }
    return holdLock ? hold(response, signal) : response;
  }

  if (init?.method === 'POST') {
    if (lockFailure === 'network') throw new TypeError('网络断了');
    if (lockFailure === 'server') {
      return json({ error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } }, 500);
    }

    const seatId = Number(url.split('/')[5]);
    let response: Response;
    if (lockResult === 409) {
      response =
        lockConflict === 'limit'
          ? json(
              {
                error: {
                  code: 'LOCK_LIMIT_EXCEEDED',
                  message: '最多同时锁定 4 个座位，请先释放一个已锁的座位',
                },
              },
              409,
            )
          : json(
              { error: { code: 'SEAT_NOT_AVAILABLE', message: '该座位已被他人锁定，请选择其他座位' } },
              409,
            );
    } else {
      statuses[seatId] = 'locked';
      response = json(
        { lock: { id: 1, seatId, expiresAt: new Date(Date.now() + 120_000).toISOString() } },
        201,
      );
    }
    // 201 与 409 都可以被挂住：要观察「在途」状态，失败回包也得能延迟。
    return holdLock ? hold(response, signal) : response;
  }

  if (pollFails) throw new TypeError('网络断了');

  // 快照：服务端在「请求到达时」算好的响应，之后状态再变也不会改这一份。
  const response = json(seatMapBody(Number(url.split('/')[3])));
  return holdRead ? hold(response, signal) : response;
});

/** 冲掉一轮微任务（fetch 的 resolve → setState → 重渲染）。 */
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

function seatElement(container: HTMLElement, label = 'A3'): HTMLButtonElement {
  const element = container.querySelector<HTMLButtonElement>(`[data-seat="${label}"]`);
  if (element === null) throw new Error(`座位 ${label} 未渲染`);
  return element;
}

function alerts(container: HTMLElement): Element[] {
  return [...container.querySelectorAll('[role="alert"]')];
}

function postCalls(): typeof fetchMock.mock.calls {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
}

function deleteCalls(): typeof fetchMock.mock.calls {
  return fetchMock.mock.calls.filter(([, init]) => init?.method === 'DELETE');
}

/** 所有写请求（锁座 + 取消）：统一在途闸的断言只看它们。 */
function writeCalls(): typeof fetchMock.mock.calls {
  return fetchMock.mock.calls.filter(
    ([, init]) => init?.method === 'POST' || init?.method === 'DELETE',
  );
}

describe('App 锁座与轮询', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockClear();

    statuses = { 33: 'available', 34: 'available', 41: 'available' };
    mines = {};
    pollFails = false;
    lockResult = 201;
    lockConflict = 'seat';
    lockFailure = null;
    cancelResult = 200;
    holdRead = false;
    holdLock = false;
    releases = [];
  });

  afterEach(() => {
    // vitest 未开 globals：Testing Library 不会自动注册 afterEach(cleanup)，必须显式卸载，
    // 否则每个用例的 <App /> 都留在 jsdom 里，在途请求与定时器会跨用例残留。
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('页面可见时每秒轮询，别人锁了座位 ~1s 后无需手动刷新即变灰，且不闪 loading / 不弹错误条', async () => {
    const { container } = render(<App />);
    await flush();

    expect(seatElement(container).dataset.seatStatus).toBe('available');

    // 另一个浏览器锁走了 A3：服务端状态变化，客户端只等轮询。
    const before = fetchMock.mock.calls.length;
    statuses[33] = 'locked';
    await advance(POLL_MS);

    expect(seatElement(container).dataset.seatStatus).toBe('locked');
    expect(seatElement(container).className).toContain('seat--locked');

    // 轮询确实打了一次同一个读接口，且没有出现 loading 文案或错误条。
    const polledUrls = fetchMock.mock.calls.slice(before).map(([input]) => String(input));
    expect(polledUrls).toEqual([`/api/shows/${SHOW_A.id}/seats`]);
    expect(container.textContent).not.toContain('刷新中');
    expect(alerts(container)).toHaveLength(0);
  });

  it('后台轮询失败只标「数据已过期」，不弹错误条、不置 loading', async () => {
    const { container } = render(<App />);
    await flush();

    pollFails = true;
    await advance(POLL_MS);
    await advance(POLL_MS);

    expect(alerts(container)).toHaveLength(0);
    expect(container.textContent).toContain('已过期');
    expect(container.textContent).not.toContain('刷新中');
  });

  it('点可选座位成功后该座位立刻变灰（seat--locked）', async () => {
    const { container } = render(<App />);
    await flush();

    await act(async () => {
      seatElement(container).click();
    });
    await flush();

    expect(seatElement(container).dataset.seatStatus).toBe('locked');
    expect(container.textContent).toContain('已锁定 A3');

    // 打到正确的写接口，并带上浏览器身份（后端缺这个头会直接 400）。
    const [postCall] = postCalls();
    expect(postCall?.[0]).toBe(`/api/shows/${SHOW_A.id}/seats/33/lock`);

    const headers = (postCall?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers['X-Client-Id']).toBe(getClientId());
    expect(headers['X-Client-Id']).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it('座位已被抢时出现「已被选择」，不静默', async () => {
    const { container } = render(<App />);
    await flush();

    lockResult = 409;
    await act(async () => {
      seatElement(container).click();
    });
    await flush();

    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('已被选择');
    // 失败不改乐观状态：座位仍按库里的 available 显示，等下一次轮询纠正。
    expect(seatElement(container).dataset.seatStatus).toBe('available');
  });

  it('服务端返回 409 LOCK_LIMIT_EXCEEDED 时显示限购提示，且不把座位标成已锁', async () => {
    const { container } = render(<App />);
    await flush();

    lockResult = 409;
    lockConflict = 'limit';
    await act(async () => {
      seatElement(container).click();
    });
    await flush();

    // 限购与「座位被抢」同为 409，但文案必须点破原因：换座位没用，只能等。
    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('你已锁定 4 个座位，请先释放一个已锁的座位');
    expect(container.textContent).not.toContain('已被选择');
    // 限购失败不是「这把锁成功了」：座位不能被乐观置灰。
    expect(seatElement(container).dataset.seatStatus).toBe('available');
    // 失败后仍会拉一拍座位图，让显示回到库里的状态。
    expect(postCalls()).toHaveLength(1);
  });

  it('锁座请求网络出错时出现「锁座失败」提示，不静默', async () => {
    const { container } = render(<App />);
    await flush();

    lockFailure = 'network';
    await act(async () => {
      seatElement(container).click();
    });
    await flush();

    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('A3 锁座失败');
    expect(seatElement(container).dataset.seatStatus).toBe('available');
  });

  it('锁座接口返回 500 时出现「锁座失败」提示（带错误码），不静默', async () => {
    const { container } = render(<App />);
    await flush();

    lockFailure = 'server';
    await act(async () => {
      seatElement(container).click();
    });
    await flush();

    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('A3 锁座失败');
    expect(container.textContent).toContain('INTERNAL_ERROR');
    expect(seatElement(container).dataset.seatStatus).toBe('available');
  });

  it('在途锁座以失败结束后，不再显示「正在处理上一个座位」', async () => {
    const { container } = render(<App />);
    await flush();

    holdLock = true;
    lockResult = 409;
    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();

    // 在途时点第二个座位：提示「请稍候」。
    await act(async () => {
      seatElement(container, 'A4').click();
    });
    await flush();
    expect(container.textContent).toContain('正在处理上一个座位');

    // 第一个请求以 409 结束：已经没有在途请求，这句提示必须消失，只留「已被选择」。
    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).not.toContain('正在处理上一个座位');
    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('已被选择');
    expect(seatElement(container, 'A4').disabled).toBe(false);
  });

  it('锁座成功会作废在途读请求：POST 之前发出的读不覆盖乐观置灰', async () => {
    const { container } = render(<App />);
    await flush();

    // 一拍轮询挂住，它带的是 POST 之前的快照（A3 还是 available）。
    holdRead = true;
    await advance(POLL_MS);
    expect(container.textContent).not.toContain('刷新中'); // 后台读不置 loading

    // 点座位 → POST 成功 → 乐观置灰；同时作废那拍在途读。
    await act(async () => {
      seatElement(container).click();
    });
    await flush();
    expect(seatElement(container).dataset.seatStatus).toBe('locked');

    // 放行旧读（无论它被 abort 还是按 seq 丢弃）：都不许把座位打回 available。
    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(seatElement(container).dataset.seatStatus).toBe('locked');
    expect(container.textContent).toContain('已锁定 A3');
  });

  it('锁座在途点第二个座位：给出可见提示，且不发第二个 POST', async () => {
    const { container } = render(<App />);
    await flush();

    holdLock = true;
    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();
    expect(postCalls()).toHaveLength(1);

    await act(async () => {
      seatElement(container, 'A4').click();
    });
    await flush();

    expect(container.textContent).toContain('正在处理上一个座位');
    expect(postCalls()).toHaveLength(1);

    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).toContain('已锁定 A3');
    expect(seatElement(container, 'A3').dataset.seatStatus).toBe('locked');
  });

  it('锁座在途切场次：旧场次的结果不写进新场次', async () => {
    const { container } = render(<App />);
    await flush();

    holdLock = true;
    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();

    const select = container.querySelector('select');
    if (select === null) throw new Error('场次选择器未渲染');
    await act(async () => {
      fireEvent.change(select, { target: { value: String(SHOW_B.id) } });
    });
    await flush();

    // 旧场次的 POST 此刻才回来：必须被丢弃。
    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).not.toContain('已锁定 A3');
    expect(alerts(container)).toHaveLength(0);
    expect(seatElement(container, 'B1').dataset.seatStatus).toBe('available');
  });

  it('前台请求在途时轮询让路：不 abort、不叠加请求', async () => {
    const { container } = render(<App />);
    await flush();

    holdRead = true;
    const refreshButton = [...container.querySelectorAll('button')].find((button) =>
      button.textContent?.includes('刷新座位图'),
    );
    expect(refreshButton).toBeDefined();

    await act(async () => {
      refreshButton?.click();
    });
    await flush();

    const seatMapUrl = `/api/shows/${SHOW_A.id}/seats`;
    const countReads = (): number =>
      fetchMock.mock.calls.filter(([input]) => String(input) === seatMapUrl).length;

    const afterRefresh = countReads();
    expect(container.textContent).toContain('刷新中');

    // 三拍轮询：前台请求仍未回，轮询必须让路（既不 abort 它，也不叠请求）。
    await advance(POLL_MS * 3);
    expect(countReads()).toBe(afterRefresh);
    expect(container.textContent).toContain('刷新中');

    // 放行后前台请求正常落地，loading 收尾 —— 证明它没被轮询取消掉。
    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).not.toContain('刷新中');
    expect(seatElement(container).dataset.seatStatus).toBe('available');
  });

  it('页面不可见时不轮询（后台标签页不打请求）', async () => {
    const { container } = render(<App />);
    await flush();

    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    try {
      const before = fetchMock.mock.calls.length;
      await advance(POLL_MS * 3);
      expect(fetchMock.mock.calls.length).toBe(before);
    } finally {
      visibilitySpy.mockRestore();
    }

    expect(seatElement(container).dataset.seatStatus).toBe('available');
  });

  it('座位图读请求带上浏览器身份（可选头，服务端据此算 mine）', async () => {
    const { container } = render(<App />);
    await flush();

    const readCall = fetchMock.mock.calls.find(
      ([input]) => String(input) === `/api/shows/${SHOW_A.id}/seats`,
    );
    const headers = (readCall?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers['X-Client-Id']).toBe(getClientId());
    expect(seatElement(container).dataset.seatStatus).toBe('available');
  });

  it('点自己已锁的座位发出 DELETE（带 X-Client-Id），成功后回到可选并提示「已释放」', async () => {
    statuses[33] = 'locked';
    mines[33] = true;
    const { container } = render(<App />);
    await flush();

    const seat = seatElement(container, 'A3');
    expect(seat.dataset.seatStatus).toBe('locked');
    // 服务端说这把锁是我的：可点，且带 is-mine 标识。
    expect(seat.classList.contains('is-mine')).toBe(true);
    expect(seat.disabled).toBe(false);

    await act(async () => {
      seat.click();
    });
    await flush();

    // 乐观回到可选（不新增状态类、也不残留 mine 标记）。
    const released = seatElement(container, 'A3');
    expect(released.dataset.seatStatus).toBe('available');
    expect(released.classList.contains('is-mine')).toBe(false);
    expect(container.textContent).toContain('已释放 A3');

    // 复用 1.4 的 DELETE，路径与锁座相同，并带上浏览器身份。
    const [deleteCall] = deleteCalls();
    expect(deleteCall?.[0]).toBe(`/api/shows/${SHOW_A.id}/seats/33/lock`);
    const headers = (deleteCall?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers['X-Client-Id']).toBe(getClientId());
    // 一次点击只发一个写请求（随后的一拍后台读是允许的）。
    expect(writeCalls()).toHaveLength(1);
    expect(postCalls()).toHaveLength(0);
  });

  it('取消时锁已不在（409）提示「这把锁已不在」，不复用「已被选择」', async () => {
    statuses[33] = 'locked';
    mines[33] = true;
    cancelResult = 409;
    const { container } = render(<App />);
    await flush();

    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();

    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('A3 的锁已不在');
    expect(container.textContent).toContain('可能已到期或被其他标签页取消');
    expect(container.textContent).not.toContain('已被选择');
  });

  it('取消遇到并发冲突（409 CONCURRENT_CONFLICT）：提示「可能仍在，请稍后重试」，不说「锁已不在」', async () => {
    statuses[33] = 'locked';
    mines[33] = true;
    cancelResult = 'conflict';
    const { container } = render(<App />);
    await flush();

    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();

    // 事务回滚、锁多半还在：文案不能说成「没了」，座位也不能被本地改回可选。
    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('A3 操作冲突，这把锁可能仍在，请稍后重试并刷新');
    expect(container.textContent).not.toContain('锁已不在');
    expect(seatElement(container, 'A3').dataset.seatStatus).toBe('locked');
  });

  it('取消他人的锁（403）提示「不属于当前浏览器」', async () => {
    statuses[33] = 'locked';
    mines[33] = true;
    cancelResult = 403;
    const { container } = render(<App />);
    await flush();

    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();

    expect(alerts(container)).toHaveLength(1);
    expect(container.textContent).toContain('A3 的锁不属于当前浏览器');
  });

  it('取消在途时点其它座位：给出可见提示，且不发第二个写请求', async () => {
    statuses[33] = 'locked';
    mines[33] = true;
    holdLock = true;
    const { container } = render(<App />);
    await flush();

    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();
    expect(writeCalls()).toHaveLength(1);

    await act(async () => {
      seatElement(container, 'A4').click();
    });
    await flush();

    expect(container.textContent).toContain('正在处理上一个座位');
    expect(writeCalls()).toHaveLength(1);

    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).toContain('已释放 A3');
    expect(seatElement(container, 'A3').dataset.seatStatus).toBe('available');
  });

  it('取消在途切场次：旧场次的结果不写进新场次', async () => {
    statuses[33] = 'locked';
    mines[33] = true;
    holdLock = true;
    const { container } = render(<App />);
    await flush();

    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();

    const select = container.querySelector('select');
    if (select === null) throw new Error('场次选择器未渲染');
    await act(async () => {
      fireEvent.change(select, { target: { value: String(SHOW_B.id) } });
    });
    await flush();

    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).not.toContain('已释放 A3');
    expect(alerts(container)).toHaveLength(0);
    expect(seatElement(container, 'B1').dataset.seatStatus).toBe('available');
  });

  it('#69 旧场次的写请求收尾，不清掉新场次的在途标记', async () => {
    holdLock = true;
    const { container } = render(<App />);
    await flush();

    // 场次 A：锁 A3（POST 在途）。
    await act(async () => {
      seatElement(container, 'A3').click();
    });
    await flush();
    expect(postCalls()).toHaveLength(1);

    // 切到场次 B，并在 B 上发起一次新的写请求（仍挂住）。
    const select = container.querySelector('select');
    if (select === null) throw new Error('场次选择器未渲染');
    await act(async () => {
      fireEvent.change(select, { target: { value: String(SHOW_B.id) } });
    });
    await flush();

    await act(async () => {
      seatElement(container, 'B1').click();
    });
    await flush();
    expect(postCalls()).toHaveLength(2);
    expect(seatElement(container, 'B1').disabled).toBe(true);

    // 只放行旧场次那一笔：结果被丢弃，且不得清掉 B1 的在途标记（否则按钮提前解禁）。
    await act(async () => {
      releaseNext();
    });
    await flush();

    expect(container.textContent).not.toContain('已锁定 A3');
    expect(seatElement(container, 'B1').disabled).toBe(true);

    // 再放行 B 的那一笔：正常落地。
    await act(async () => {
      releaseAll();
    });
    await flush();

    expect(container.textContent).toContain('已锁定 B1');
    expect(seatElement(container, 'B1').dataset.seatStatus).toBe('locked');
  });
});
