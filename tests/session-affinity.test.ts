import { describe, expect, it } from 'vitest'
import {
  ConversationStore,
  TITLE_PURPOSE,
  resolveSessionKey,
  sessionKeyOf,
} from '../src/domain/session/index.ts'

describe('ConversationStore (accountId, epoch) affinity isolation', () => {
  it('isolates remembered conversations across different accounts', () => {
    const store = new ConversationStore()
    const key = sessionKeyOf([{ role: 'user', content: 'hello' }], 'dsh-session-1')

    store.remember(key, 'conv-acct-a', 2, 1_000, { accountId: 'acct-a', epoch: 1 })
    store.remember(key, 'conv-acct-b', 2, 1_000, { accountId: 'acct-b', epoch: 1 })

    expect(store.get(key, 1_500, { accountId: 'acct-a', epoch: 1 })?.conversationId).toBe('conv-acct-a')
    expect(store.get(key, 1_500, { accountId: 'acct-b', epoch: 1 })?.conversationId).toBe('conv-acct-b')
    expect(store.get(key, 1_500, { accountId: 'acct-c', epoch: 1 })).toBeUndefined()
  })

  it('isolates remembered conversations when epoch increments on relogin or session_dead', () => {
    const store = new ConversationStore()
    const key = sessionKeyOf([{ role: 'user', content: 'hello' }], 'dsh-session-1')

    store.remember(key, 'conv-epoch-1', 2, 1_000, { accountId: 'primary', epoch: 1 })
    expect(store.get(key, 1_500, { accountId: 'primary', epoch: 1 })?.conversationId).toBe('conv-epoch-1')
    // Epoch bumped to 2 -> must NOT reuse epoch 1 conversationId
    expect(store.get(key, 1_500, { accountId: 'primary', epoch: 2 })).toBeUndefined()

    store.remember(key, 'conv-epoch-2', 2, 2_000, { accountId: 'primary', epoch: 2 })
    expect(store.get(key, 2_500, { accountId: 'primary', epoch: 2 })?.conversationId).toBe('conv-epoch-2')
  })

  it('forgets and invalidates scoped affinity entries without affecting other accounts', () => {
    const store = new ConversationStore()
    const key = sessionKeyOf([{ role: 'user', content: 'hello' }], 'dsh-session-1')

    store.remember(key, 'conv-a1', 2, 1_000, { accountId: 'acct-a', epoch: 1 })
    store.remember(key, 'conv-b1', 2, 1_000, { accountId: 'acct-b', epoch: 1 })

    store.invalidateAffinity('acct-a', 1)
    expect(store.get(key, 1_500, { accountId: 'acct-a', epoch: 1 })).toBeUndefined()
    expect(store.get(key, 1_500, { accountId: 'acct-b', epoch: 1 })?.conversationId).toBe('conv-b1')
  })

  it('isolates session-title purpose so title generation never attaches to the main thread', () => {
    const messages = [{ role: 'user', content: 'Summarize this chat title' }]
    expect(resolveSessionKey(messages, 'dsh-session-1', TITLE_PURPOSE)).toBeUndefined()
    expect(resolveSessionKey(messages, 'dsh-session-1', 'chat')).toBeUndefined()
    expect(resolveSessionKey(messages, 'dsh-session-1', undefined)).toBe(
      sessionKeyOf(messages, 'dsh-session-1'),
    )
  })
})
