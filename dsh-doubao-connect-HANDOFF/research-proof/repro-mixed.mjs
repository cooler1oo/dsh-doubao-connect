import { createProvider, createModels } from '@earendil-works/pi-ai'          // host 1.3.0
import { openAICompletionsApi } from '/tmp/piai-legacy/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.lazy.js' // legacy 0.82.1 subpath

const levels = { minimal: '3', low: '3', medium: '8', high: '5', xhigh: null, max: null, off: '3' }
const model = {
  id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash', api: 'openai-completions', provider: 'doubao',
  baseUrl: 'http://127.0.0.1:1/v1', input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000, maxTokens: 4096, reasoning: true,
  thinkingLevelMap: levels, compat: { supportsReasoningEffort: true },
}
const base = createProvider({ id: 'doubao', name: 'Doubao',
  auth: { apiKey: { name: 's', async resolve() { return { auth: { apiKey: 'x' }, source: 'Doubao' } } } },
  models: [model], api: openAICompletionsApi() })
const provider = { ...base, getModels: () => [model] }
const models = createModels(); models.setProvider(provider)
const context = { systemPrompt: 'You are helpful', messages: [{ role: 'user', content: 'hi', timestamp: 0 }] }
try {
  const stream = models.streamSimple(model, context, { apiKey: 'x', maxRetries: 0, timeoutMs: 500 })
  for await (const event of stream) if (event.type === 'error') console.log('ERROR:', event.error?.errorMessage)
} catch (e) {
  console.log('THROWN:', e.message)
  console.log(e.stack?.split('\n').slice(0, 14).join('\n'))
}
