import type { MockGatewayResult, OrderItem, OrderStatus } from './types';

/** 面板展示的阶段：与 `order.status` 一一对应，没有第四种。 */
export type PaymentPhase = OrderStatus;

export interface PaymentPanelProps {
  order: OrderItem;
  phase: PaymentPhase;
  /** 已出票时的票号（只在 `paid` 有值；本故事不查票列表，就用结算响应里那一个）。 */
  ticketId: number | null;
  /** `closed` 的成因：网关回 fail（当场关单）/ 超时无回调（2.5 扫描关单）。文案不同。 */
  closedReason: 'fail' | 'timeout' | null;
  /** 正在结算的那一次；null 表示空闲。在途时三个按钮全禁，避免重复提交。 */
  paying: MockGatewayResult | null;
  /** 剩余秒数由调用方按 `expiresAt` 算好传进来：面板不碰时钟，也不碰「是否已关闭」的判断。 */
  remainingSeconds: number;
  /** 场次与座位的可读文案（格式化在调用方，面板只管排版）。 */
  showLabel: string;
  seatLabel: string;
  error: string | null;
  onPay: (result: MockGatewayResult) => void;
  /** 「稍后支付」/「继续选座」：只收起面板，不改任何后端状态。 */
  onDismiss: () => void;
}

function formatAmount(amountCents: number): string {
  // NFR-5：金额全程整数分，只有展示层做这一次除法；不做任何算术。
  return `¥${(amountCents / 100).toFixed(2)}`;
}

function formatCountdown(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

const PHASE_TITLE: Record<PaymentPhase, string> = {
  pending: '待支付',
  paid: '支付成功',
  closed: '订单已关闭',
};

/**
 * 支付面板（Story 2.2b）：纯展示 + 回调，不自己发请求、不自己判超时。
 *
 * 为什么把「阶段」当参数而不是从 `order.status` 现算：`timeout` 之后前端手里的订单仍是
 * `pending`，阶段要等后端说 `closed` 才变；调用方是唯一知道「现在显示哪一阶段」的人。
 */
export function PaymentPanel({
  order,
  phase,
  ticketId,
  closedReason,
  paying,
  remainingSeconds,
  showLabel,
  seatLabel,
  error,
  onPay,
  onDismiss,
}: PaymentPanelProps) {
  const busy = paying !== null;

  return (
    <section className="pay" aria-label="支付">
      <header className="pay__head">
        <h2 className="pay__title">{PHASE_TITLE[phase]}</h2>
        <span className="pay__order">订单 #{order.id}</span>
      </header>

      <p className="pay__line">
        {showLabel} · 座位 {seatLabel}
      </p>
      <p className="pay__amount">{formatAmount(order.amountCents)}</p>

      {phase === 'pending' ? (
        remainingSeconds > 0 ? (
          <p className="pay__countdown" data-pay-countdown="">
            剩余支付时间 {formatCountdown(remainingSeconds)}
          </p>
        ) : (
          <p className="pay__countdown" data-pay-countdown="">
            支付窗口已结束，等待系统关单…
          </p>
        )
      ) : null}

      {phase === 'paid' ? (
        <p className="pay__notice" role="status">
          已出票{ticketId === null ? '' : `：票号 #${ticketId}`}。座位图上这一格已变为已售。
        </p>
      ) : null}

      {phase === 'closed' ? (
        <p className="pay__notice" role="status">
          {closedReason === 'timeout'
            ? '支付超时，系统已关闭订单并释放座位。'
            : '支付失败，座位已释放。'}
        </p>
      ) : null}

      {error !== null ? (
        <p className="page__error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="pay__actions">
        {phase === 'pending' ? (
          <>
            <button
              type="button"
              className="button"
              onClick={() => onPay('success')}
              disabled={busy}
            >
              {paying === 'success' ? '支付中…' : '模拟支付成功'}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => onPay('fail')}
              disabled={busy}
            >
              {paying === 'fail' ? '提交中…' : '模拟支付失败'}
            </button>
            <button
              type="button"
              className="button"
              onClick={() => onPay('timeout')}
              disabled={busy}
              title="网关不投递任何回调，订单留在待支付，由后台扫描在窗口到期后关单"
            >
              {paying === 'timeout' ? '提交中…' : '模拟网关超时（不回调）'}
            </button>
            <button type="button" className="button button--ghost" onClick={onDismiss} disabled={busy}>
              稍后支付
            </button>
          </>
        ) : (
          <button type="button" className="button" onClick={onDismiss}>
            {phase === 'paid' ? '继续选座' : '重新选座'}
          </button>
        )}
      </div>
    </section>
  );
}
