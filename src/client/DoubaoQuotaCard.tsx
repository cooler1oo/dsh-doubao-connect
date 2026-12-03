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
import { DOUBAO_CARD_CSS } from './styles.ts'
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

function useCardStyles(): void {
  useEffect(() => {
    if (typeof document === 'undefined') return
    const id = 'dbq-card-styles'
    if (document.getElementById(id) !== null) return
    const el = document.createElement('style')
    el.id = id
    el.textContent = DOUBAO_CARD_CSS
    document.head?.appendChild(el)
  }, [])
}

export function DoubaoQuotaCard(props: DoubaoCardProps): ReactElement {
  useCardStyles()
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