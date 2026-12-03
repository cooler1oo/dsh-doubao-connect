/**
 * Compile-time required seam between the Cordis plugin entrypoint (`src/index.ts`)
 * and the adapter / loopback layers (`PiAiAdapter` & `LoopbackShim`).
 *
 * Eliminates optional-callback drift (e.g. forgetting to pass dynamic live models
 * to `LoopbackShim`) and `as never` casts at the host boundary.
 *
 * @module dsh-doubao-connect/app/host-bridge
 */
import type { PiAiAdapterOptions } from '@deepseek-ai/dsh-llm-pi-ai'
import type { DoubaoModelInfo } from '../domain/catalog/index.ts'

export type HostAttachmentsService = ReturnType<NonNullable<PiAiAdapterOptions['resolveAttachments']>>

export interface HostBridge {
  /** Live model catalog (static + client cache + online menu). */
  getLiveModels(): readonly DoubaoModelInfo[]
  /** Effective `EnabledModels` (`undefined` = unconfigured/all, `[]` = none). */
  getEnabledModelIds(): string[] | undefined
  /** Whether `doubao-tool` emulation is enabled. */
  isToolEmulationEnabled(): boolean
  /** Durable attachment service exposed by the DSH host, when available. */
  resolveAttachments(): HostAttachmentsService
  /** Map a host attachment path into the active tool execution world. */
  resolveProcessPath(hostPath: string): string | undefined
}
