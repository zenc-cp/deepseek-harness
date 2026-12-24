/** Completed-Turn timing and outcome disclosure, independent of token usage. */
import { createPortal } from 'react-dom'
import { IconGaugeOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TurnReceipt } from '../contract/turn-receipt.ts'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import { formatDuration } from './StatsPills.tsx'
import { useStatDialog } from './stat-dialog.ts'
import css from './TurnUsagePanel.module.css'
import dialogCss from './stat-dialog.module.css'
export interface TurnTimingPanelProps {
  receipt: TurnReceipt
  /** The owning view's locale seat, passed down as a plain prop. */
  t: ChatViewSlotProps['t']
}
function share(part: number, whole: number): string {
  return whole > 0 ? `${Math.round(part / whole * 100)}%` : '—'
}
const OUTCOME_KINDS = ['returned', 'denied', 'notStarted', 'error', 'unknown'] as const

function outcomeCount(kind: typeof OUTCOME_KINDS[number], count: number, t: ChatViewSlotProps['t']): string {
  return `${t(`message.turnTiming.outcome.${kind}`)} ${count}`
}
/**
 * Turn-timing IconActions pill with a click-open details dialog.
 * @param props - Allow-listed receipt facts and the locale seat.
 * @returns The trigger and, while open, its portaled dialog anchored above the trigger.
 */
export function TurnTimingPanel({ receipt, t }: TurnTimingPanelProps) {
  const { open, setOpen, rootRef, panelRef, anchorName } = useStatDialog()
  const ms = receipt.wholeMs
  const label = ms === null ? t('message.turnTiming.unknown') : formatDuration(ms, t)
  const outcomes = receipt.calls
  return (
    <span ref={rootRef} style={{ anchorName }} className={css.root} data-turn-timing={receipt.status}>
      <button
        type="button"
        className={css.trigger}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('message.turnTiming.title')}
        onClick={() => { setOpen(!open) }}
      >
        <IconGaugeOutlineRegular />
        <span className={css.label}>{label}</span>
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          className={dialogCss.panel}
          role="dialog"
          aria-label={t('message.turnTiming.title')}
          style={{ positionAnchor: anchorName }}
        >
          <div className={dialogCss.title}>
            <span className={dialogCss.titleLabel}>
              <IconGaugeOutlineRegular />
              {t('message.turnTiming.title')}
            </span>
          </div>
          <div className={dialogCss.titleRule} aria-hidden />
          <dl className={dialogCss.details} data-turn-timing-details>
            <dt>{t('message.turnTiming.status')}</dt>
            <dd>{t(`message.turnTiming.status.${receipt.status}`)}</dd>
            <dt>{t('message.turnTiming.elapsed')}</dt>
            <dd>{ms === null ? '—' : formatDuration(ms, t)}</dd>
            {receipt.steps !== null && (<>
              <dt>{t('message.turnTiming.steps')}</dt>
              <dd>{receipt.steps}</dd>
            </>)}
            {receipt.retries !== null && receipt.retries > 0 && (<>
              <dt>{t('message.turnTiming.retries')}</dt>
              <dd>{receipt.retries}</dd>
            </>)}
            {receipt.firstTokenMs !== null && (<>
              <dt>{t('message.turnTiming.firstToken')}</dt>
              <dd>{formatDuration(receipt.firstTokenMs, t)}</dd>
            </>)}
            {receipt.answerTextMs !== null && (<>
              <dt>{t('message.turnTiming.answerText')}</dt>
              <dd>{formatDuration(receipt.answerTextMs, t)}</dd>
            </>)}
            {receipt.modelMs !== null && (<>
              <dt>{t('message.turnTiming.model')}</dt>
              <dd>{formatDuration(receipt.modelMs, t)}{ms !== null && ` (${share(receipt.modelMs, ms)})`}</dd>
            </>)}
            {receipt.toolMs !== null && (<>
              <dt>{t('message.turnTiming.tools')}</dt>
              <dd>{formatDuration(receipt.toolMs, t)}{ms !== null && ` (${share(receipt.toolMs, ms)})`}</dd>
            </>)}
            {receipt.otherMs !== null && (<>
              <dt>{t('message.turnTiming.other')}</dt>
              <dd>{formatDuration(receipt.otherMs, t)}</dd>
            </>)}
            {outcomes !== null && (<>
              <dt>{t('message.turnTiming.calls')}</dt>
              <dd>{t('message.turnTiming.count', { count: outcomes.requested })}</dd>
              <dt>{t('message.turnTiming.discovery')}</dt>
              <dd>{outcomes.discovery}</dd>
              <dt>{t('message.turnTiming.outcomes')}</dt>
              <dd>{OUTCOME_KINDS.map(kind => outcomeCount(kind, outcomes[kind], t)).join(' · ')}</dd>
            </>)}
          </dl>
          {receipt.partial && <p className={dialogCss.note}>{t('message.turnTiming.partial')}</p>}
          <p className={dialogCss.note}>{t('message.turnTiming.note')}</p>
        </div>,
        document.body,
      )}
    </span>
  )
}
