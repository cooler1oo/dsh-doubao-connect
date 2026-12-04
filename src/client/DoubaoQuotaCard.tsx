/**
 * The Doubao quota + model card, rendered into the host's Plugin
 * configuration surface.
 *
 * Thin composition shell: all state and HTTP logic live in
 * `useQuotaCardController.ts`; each visual block lives in `QuotaCardSections.tsx`.
 *
 * @module dsh-doubao-connect/client-card
 */
import { useEffect } from 'react'
import type { ReactElement } from 'react'
import { ensureDoubaoStyles } from './styles.ts'
import { useQuotaCardController } from './useQuotaCardController.ts'
import type { DoubaoCardInjected, DoubaoCardProps } from './useQuotaCardController.ts'
import {
  AccountAndAuthSection,
  ModelChecklistSection,
  QuotaSection,
  StatsSection,
  ToolEmulationSection,
} from './QuotaCardSections.tsx'

export type { DoubaoCardInjected, DoubaoCardProps }

export function DoubaoQuotaCard(props: DoubaoCardProps): ReactElement {
  useEffect(() => {
    ensureDoubaoStyles()
  }, [])
  const ctrl = useQuotaCardController(props)

  return (
    <div className="dbq-card">
      <div className="dbq-head">
        <span className="dbq-title">{ctrl.t('card.title')}</span>
        <span className="dbq-sub">{ctrl.t('card.subtitle')}</span>
      </div>
      <QuotaSection ctrl={ctrl} />
      <StatsSection ctrl={ctrl} />
      <AccountAndAuthSection ctrl={ctrl} />
      <ModelChecklistSection ctrl={ctrl} />
      <ToolEmulationSection ctrl={ctrl} />
    </div>
  )
}

export default DoubaoQuotaCard
