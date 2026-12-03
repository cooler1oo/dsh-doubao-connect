/**
 * Shared HTTP helpers and interfaces for `src/app/status/` routes.
 *
 * @module dsh-doubao-connect/app/status/http-helpers
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { DOUBAO_WRITE_HEADER } from '../../shared/index.ts'
import { guardLoopbackStatusRequest } from '../shim/index.ts'

export const WRITE_HEADER = DOUBAO_WRITE_HEADER

/** Minimal shape of the `webServer` service the status routes need. */
export interface WebServerLike {
  register(route: {
    kind: 'exact'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

/** Minimal shape of the `settings` service the presentation claim needs. */
export interface SettingsLike {
  describe(): Array<{ ns: string; value?: unknown }>
  mutate(ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, revision?: unknown): Promise<unknown>
}

export function guardStatusRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: { write?: boolean } = {},
): boolean {
  return guardLoopbackStatusRequest(req, res, options)
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

export function safeMessage(error: unknown): string {
  const message = (error as Error)?.message ?? 'unknown error'
  return message.slice(0, 200)
}

export async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 64 * 1024) throw new Error('body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}
