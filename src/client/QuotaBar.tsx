/**
 * Single quota bar: label, remaining figure, progress bar, and reset countdown.
 */
import type { ReactElement } from 'react'
import { clampPercent } from '../shared/index.ts'
import { instantLabel, type CardTranslate } from './card-api.ts'

export interface QuotaBarProps {
  label: string
  usedPercent: number | undefined
  resetsAt: number | null | undefined
  resetsInMs: number | null | undefined
  startsOnUse?: boolean | undefined
  usedAmount?: number | null | undefined
  totalAmount?: number | null | undefined
  instantKind?: 'reset' | 'expire'
  t: CardTranslate
  now: number
}

export function QuotaBar(props: QuotaBarProps): ReactElement {
  const { label, usedPercent, resetsAt, resetsInMs, startsOnUse, usedAmount, totalAmount, instantKind, t, now } = props
  if (usedPercent === undefined) {
    return (
      <div className="dbq-row">
        <div className="dbq-row-head">
          <span className="dbq-label">{label}</span>
          <span className="dbq-meta">{t('quota.windowMissing')}</span>
        </div>
      </div>
    )
  }
  const used = clampPercent(usedPercent)
  const percent = clampPercent(100 - used)
  const instantMs =
    resetsAt !== null && resetsAt !== undefined && resetsAt > 0 ? Math.max(0, resetsAt - now) : null
  const liveMs = instantMs ?? resetsInMs
  const remainingAmount =
    totalAmount !== null && totalAmount !== undefined && totalAmount > 0
      ? Math.max(0, totalAmount - (usedAmount ?? 0))
      : null
  const tone = percent <= 0 ? ' dbq-full' : percent <= 20 ? ' dbq-warn' : ''
  return (
    <div className="dbq-row">
      <div className="dbq-row-head">
        <span className="dbq-label">{label}</span>
        <span className="dbq-figure">
          {remainingAmount !== null
            ? t('quota.remainingAmount', {
                remaining: remainingAmount,
                total: totalAmount ?? 0,
              })
            : t('quota.remainingPercent', { percent })}
        </span>
      </div>
      <div
        className="dbq-bar"
        role="progressbar"
        aria-valuenow={percent}
        aria-valuetext={t('quota.remainingPercent', { percent })}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={label}
      >
        <div className={`dbq-fill${tone}`} style={{ width: `${percent}%` }} />
      </div>
      <div className="dbq-row-foot">
        <span className="dbq-meta">
          {startsOnUse === true && (liveMs === null || liveMs === undefined)
            ? t('quota.startsOnUse')
            : instantLabel(t, liveMs, instantKind === 'expire' ? 'expire' : 'reset')}
        </span>
        {remainingAmount !== null && (
          <span className="dbq-figure-sub">{t('quota.usedAmounts', { used: usedAmount ?? used, total: totalAmount ?? 0 })}</span>
        )}
      </div>
      <span className="dbq-meta" hidden>{`now=${now}`}</span>
    </div>
  )
}
