/**
 * Shared HTTP route paths and write-guard header constants between
 * the host routes and the browser settings card.
 *
 * Zero Node dependencies.
 *
 * @module dsh-doubao-connect/shared/routes
 */

/** Route the card reads for quota snapshots, relative to the Harness web server origin. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-doubao-connect/quota'

/** Host-side route serving the model catalog for the checklist. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-doubao-connect/catalog'

/** Host-side settings read/write route. */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-doubao-connect/__save'

/** Host route that reports the session status and triggers browser sign-in on POST. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-doubao-connect/auth'

/** Host route serving runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-doubao-connect/stats'

/**
 * Non-simple custom header required on mutating requests to the loopback host routes.
 * Prevents cross-origin simple requests from triggering state changes.
 */
export const DOUBAO_WRITE_HEADER = 'x-dsh-doubao-write'
