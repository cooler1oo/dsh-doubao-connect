/**
 * Stateless view sections for DoubaoQuotaCard.
 */
import type { ReactElement } from 'react'
import { formatCompactTokens } from '../shared/index.ts'
import { formatLatencyMs, formatRatePercent } from './card-api.ts'
import { QuotaBar } from './QuotaBar.tsx'
import type { QuotaCardController } from './useQuotaCardController.ts'

export function QuotaSection(props: { ctrl: QuotaCardController }): ReactElement {
  const { ctrl } = props
  const { t, quota, quotaFailure, quotaBusy, now, onRefresh } = ctrl
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('quota.plan')}</span>
        <span className="dbq-count">{quota?.plan ?? '—'}</span>
      </div>
      {quota?.available !== null && quota?.available !== undefined && (
        <div className="dbq-row">
          <div className="dbq-row-head">
            <span className="dbq-label">{t('quota.available')}</span>
            <span className="dbq-figure">{quota.available.toLocaleString('en-US')}</span>
          </div>
        </div>
      )}
      {quota?.windows.package !== null && quota?.windows.package !== undefined && (
        <QuotaBar
          label={t('quota.package')}
          usedPercent={quota.windows.package.usedPercent}
          resetsInMs={quota.windows.package.resetsInMs}
          resetsAt={quota.windows.package.resetsAt}
          startsOnUse={quota.windows.package.startsOnUse}
          usedAmount={quota.windows.package.usedAmount}
          totalAmount={quota.windows.package.totalAmount}
          t={t}
          now={now}
        />
      )}
      {(quota?.windows.incentive ?? []).map((window, index) => (
        <QuotaBar
          key={`incentive-${index}`}
          label={window.label ?? t('quota.incentive')}
          usedPercent={window.usedPercent}
          resetsInMs={window.resetsInMs}
          resetsAt={window.resetsAt}
          usedAmount={window.usedAmount}
          totalAmount={window.totalAmount}
          instantKind="expire"
          t={t}
          now={now}
        />
      ))}
      {quota?.windows.fiveHour !== null && quota?.windows.fiveHour !== undefined && (
        <QuotaBar
          label={t('quota.fiveHour')}
          usedPercent={quota.windows.fiveHour.usedPercent}
          resetsInMs={quota.windows.fiveHour.resetsInMs}
          resetsAt={quota.windows.fiveHour.resetsAt}
          startsOnUse={quota.windows.fiveHour.startsOnUse}
          usedAmount={quota.windows.fiveHour.usedAmount}
          totalAmount={quota.windows.fiveHour.totalAmount}
          t={t}
          now={now}
        />
      )}
      {quota?.windows.weekly !== null && quota?.windows.weekly !== undefined && (
        <QuotaBar
          label={t('quota.weekly')}
          usedPercent={quota.windows.weekly.usedPercent}
          resetsInMs={quota.windows.weekly.resetsInMs}
          resetsAt={quota.windows.weekly.resetsAt}
          startsOnUse={quota.windows.weekly.startsOnUse}
          usedAmount={quota.windows.weekly.usedAmount}
          totalAmount={quota.windows.weekly.totalAmount}
          t={t}
          now={now}
        />
      )}
      {quotaFailure !== null && quotaFailure !== '' && (
        <div className="dbq-note dbq-error">{t('quota.fetchFailed', { reason: quotaFailure })}</div>
      )}
      <div className="dbq-actions">
        <button type="button" className="dbq-btn" onClick={() => void onRefresh()} disabled={quotaBusy}>
          {quotaBusy ? t('quota.refreshing') : t('quota.refresh')}
        </button>
        <span className="dbq-note">{t('quota.autoNote')}</span>
      </div>
    </div>
  )
}

export function StatsSection(props: { ctrl: QuotaCardController }): ReactElement {
  const { ctrl } = props
  const { t, stats, statsBusy, onRefreshStats, onResetStats } = ctrl
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('stats.title')}</span>
        <span className="dbq-count">
          {stats === undefined
            ? '—'
            : t('stats.sessionsActive', { count: stats.activeConversations })}
        </span>
      </div>
      {stats === undefined || stats.totals.requests === 0 ? (
        <div className="dbq-note">{stats === undefined ? t('stats.loadFailed') : t('stats.empty')}</div>
      ) : (
        <>
          <div className="dbq-row">
            <div className="dbq-row-head">
              <span className="dbq-label">{t('stats.requestsLabel')}</span>
              <span className="dbq-figure">
                {t('stats.requestsValue', {
                  succeeded: stats.totals.succeeded,
                  continuations: stats.totals.continuations,
                  failed: stats.totals.failed,
                })}
              </span>
            </div>
          </div>
          <div className="dbq-row">
            <div className="dbq-row-head">
              <span className="dbq-label">{t('stats.totalTokensLabel')}</span>
              <span className="dbq-figure">
                {t('stats.totalTokensValue', {
                  total: formatCompactTokens(stats.totals.totalTokens),
                  input: formatCompactTokens(stats.totals.promptTokens),
                  output: formatCompactTokens(stats.totals.completionTokens),
                })}
              </span>
            </div>
            <div className="dbq-row-foot">
              <span className="dbq-meta">
                {t('stats.tokenBreakdown', {
                  uncached: formatCompactTokens(stats.totals.uncachedInputTokens),
                  cached: formatCompactTokens(stats.totals.cachedInputTokens),
                  reasoning: formatCompactTokens(stats.totals.reasoningTokens),
                })}
              </span>
              <span className="dbq-figure-sub">
                {t('stats.cacheHitRate', { rate: formatRatePercent(stats.totals.cacheHitRate) })}
              </span>
            </div>
          </div>
          <div className="dbq-row">
            <div className="dbq-row-head">
              <span className="dbq-label">{t('stats.latencyLabel')}</span>
              <span className="dbq-figure">
                {t('stats.latencyValue', {
                  ttft: formatLatencyMs(stats.totals.avgTtftMs),
                  tps: stats.totals.avgTps === null ? '--' : String(stats.totals.avgTps),
                })}
              </span>
            </div>
          </div>
          {stats.lastTurn?.upstreamContextWindow != null && (
            <div className="dbq-row">
              <div className="dbq-row-head">
                <span className="dbq-label">{t('stats.upstreamWindowLabel')}</span>
                <span className="dbq-meta">
                  {t('stats.upstreamWindowValue', {
                    used: formatCompactTokens(stats.lastTurn.upstreamContextWindow.totalUsed),
                    window: formatCompactTokens(stats.lastTurn.upstreamContextWindow.totalWindowSize),
                    system: formatCompactTokens(stats.lastTurn.upstreamContextWindow.systemPrompt),
                    messages: formatCompactTokens(stats.lastTurn.upstreamContextWindow.messages),
                    tools: formatCompactTokens(stats.lastTurn.upstreamContextWindow.tools),
                  })}
                </span>
              </div>
            </div>
          )}
        </>
      )}
      <div className="dbq-actions">
        <button type="button" className="dbq-btn" onClick={() => void onRefreshStats()} disabled={statsBusy}>
          {statsBusy ? t('stats.refreshing') : t('stats.refresh')}
        </button>
        <button
          type="button"
          className="dbq-btn"
          onClick={() => void onResetStats()}
          disabled={statsBusy || (stats?.totals.requests ?? 0) === 0}
        >
          {t('stats.reset')}
        </button>
        <span className="dbq-note">{t('stats.note')}</span>
      </div>
    </div>
  )
}

export function AccountAndAuthSection(props: { ctrl: QuotaCardController }): ReactElement {
  const { ctrl } = props
  const { t, quota, quotaFetchError, stateTone, stateText, auth, authBusy, authLoading, authError, relogin } = ctrl
  return (
    <>
      <div className="dbq-section">
        <div className="dbq-section-title"><span>{t('account.title')}</span></div>
        <div className="dbq-state">
          <span className={`dbq-dot${stateTone}`} />
          <span className="dbq-state-text">{stateText}</span>
        </div>
        {quota?.profile !== undefined && (
          <div className="dbq-profile">{t('account.profile')}: {quota.profile}</div>
        )}
        {quota === undefined && quotaFetchError !== null && (
          <div className="dbq-profile">{quotaFetchError}</div>
        )}
      </div>

      <div className="dbq-section">
        <div className="dbq-section-title">
          <span>{t('auth.title')}</span>
          <span className="dbq-count">
            {auth === undefined
              ? '—'
              : auth.signedIn ? t('auth.signedIn') : t('auth.signedOut')}
          </span>
        </div>
        {auth?.signedIn === true && (
          <div className="dbq-note">
            {auth.expiresAt === null
              ? t('auth.expiryUnknown')
              : t('auth.expires', { days: auth.daysLeft ?? 0 })}
          </div>
        )}
        {auth?.signedIn === false && auth.detail !== null && (
          <div className="dbq-note dbq-warn">{auth.detail}</div>
        )}
        <div className="dbq-actions">
          <button
            type="button"
            className="dbq-btn dbq-primary"
            onClick={() => void relogin()}
            disabled={authBusy || authLoading}
          >
            {authBusy ? t('auth.relogining') : t('auth.relogin')}
          </button>
        </div>
        {authError !== null && <span className="dbq-error">{authError}</span>}
      </div>
    </>
  )
}

export function ModelChecklistSection(props: { ctrl: QuotaCardController }): ReactElement {
  const { ctrl } = props
  const {
    t, catalog, catalogBusy, models, draft, enabledCount, dirty, saved, saveError,
    canWrite, saveBusy, loadCatalog, toggle, selectAll, selectNone, onSave,
  } = ctrl
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('models.title')}</span>
        <span className="dbq-count">{t('models.enabledCount', { count: enabledCount })}</span>
      </div>
      <div className="dbq-note">{t('models.routingNote')}</div>
      {!canWrite && <div className="dbq-note">{t('models.readOnly')}</div>}
      {catalog === undefined && <div className="dbq-note">{t('models.loadFailed')}</div>}
      {catalog?.ok === true && models.length === 0 && <div className="dbq-note">{t('models.empty')}</div>}
      {models.some(model => model.rate !== null) && (
        <div className="dbq-note">{t('models.rateNote')}</div>
      )}
      {models.some(model => model.isNew) && (
        <div className="dbq-note">{t('models.newNote')}</div>
      )}

      <div className="dbq-models">
        {models.map(model => (
          <label key={model.id} className="dbq-model">
            <input
              type="checkbox"
              checked={draft?.has(model.id) ?? false}
              disabled={!canWrite || draft === undefined}
              onChange={() => toggle(model.id)}
            />
            <span className="dbq-model-main">
              <span className="dbq-model-name">
                <span>{model.name}</span>
                {model.badge !== null && <span className="dbq-badge">{model.badge}</span>}
                {model.isNew && <span className="dbq-badge">{t('models.newBadge')}</span>}
                {model.rate !== null && (
                  <span className={model.rate.kind === 'promo' ? 'dbq-rate dbq-rate-promo' : 'dbq-rate'}>
                    {model.rate.text}
                  </span>
                )}
              </span>
              {model.reasoningLevels.length > 0 && (
                <span className="dbq-levels">
                  {model.reasoningLevels.map(level => (
                    <span
                      key={level.id}
                      className={level.verified ? 'dbq-level' : 'dbq-level dbq-level-unverified'}
                      title={level.verified ? t('models.levelVerified') : t('models.levelUnverified')}
                    >
                      {level.name}
                    </span>
                  ))}
                </span>
              )}
            </span>
          </label>
        ))}
      </div>

      <div className="dbq-actions">
        <button type="button" className="dbq-btn" onClick={() => void loadCatalog()} disabled={catalogBusy}>
          {catalogBusy ? t('models.refreshing') : t('models.refresh')}
        </button>
        <button type="button" className="dbq-btn" onClick={selectAll} disabled={!canWrite}>{t('models.selectAll')}</button>
        <button type="button" className="dbq-btn" onClick={selectNone} disabled={!canWrite}>{t('models.selectNone')}</button>
        <button
          type="button"
          className={`dbq-btn dbq-primary${dirty ? ' dbq-dirty' : ''}`}
          onClick={() => void onSave()}
          disabled={!canWrite || !dirty || saveBusy}
        >
          {saveBusy ? t('models.saving') : t('models.save')}
        </button>
        {dirty && <span className="dbq-dirty-flag">{t('models.dirty')}</span>}
        {!dirty && saved && <span className="dbq-saved">{t('models.saved')}</span>}
        {saveError !== null && <span className="dbq-error">{saveError}</span>}
      </div>
    </div>
  )
}

export function ToolEmulationSection(props: { ctrl: QuotaCardController }): ReactElement {
  const { ctrl } = props
  const { t, toolsOn, canWrite, onToggleTools, toolsError } = ctrl
  return (
    <div className="dbq-section">
      <div className="dbq-section-title">
        <span>{t('tools.title')}</span>
        <span className="dbq-count">{toolsOn ? t('tools.enabled') : t('tools.disabled')}</span>
      </div>
      <div className="dbq-note">{t('tools.note')}</div>
      <label className="dbq-model">
        <input
          type="checkbox"
          checked={toolsOn}
          disabled={!canWrite}
          onChange={event => void onToggleTools(event.currentTarget.checked)}
        />
        <span className="dbq-model-main">
          <span className="dbq-model-name"><span>{t('tools.toggle')}</span></span>
        </span>
      </label>
      {toolsOn && <div className="dbq-note dbq-warn">{t('tools.warning')}</div>}
      {toolsError !== null && <span className="dbq-error">{toolsError}</span>}
    </div>
  )
}
