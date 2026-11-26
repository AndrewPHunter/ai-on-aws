// Gate test for the model servers.
//
// Answers one question: do the lab's three OpenAI-compatible servers meet what the lab needs from them?
// The chat server:
//   1. It rejects missing and wrong API keys.
//   2. It completes tool-calling conversations correctly while several run at once,
//      both streaming and non-streaming.
//   3. It holds several long prompts in context at the same time.
// The embedding server:
//   4. It rejects missing and wrong keys, lists its model, returns vectors of the configured number of
//      dimensions and of unit length, ranks the passage that answers a query first, refuses an input over its
//      limit, and answers several batches sent at once.
// The reranker server:
//   5. It rejects missing and wrong keys, lists its model, ranks the passage that answers a query first,
//      refuses a document over its limit unless max_tokens_per_doc is sent, and answers several requests
//      sent at once.
//
// Zero dependencies: Node 22 built-ins only, so it runs in a stock Node image with no install step.
// Usage: node gate.ts <config.json>
//   Environment, all required: MODEL_BASE_URL, MODEL_ID, MODEL_API_KEY (the chat server and the key of all
//   three); MODEL_EMBED_BASE_URL, EMBED_MODEL_ID, EMBED_DIMENSIONS, EMBED_MAX_MODEL_LEN (the embedding server);
//   MODEL_RERANK_BASE_URL, RERANK_MODEL_ID, RERANK_MAX_MODEL_LEN (the reranker server).
// Exit codes: 0 = gate passed, 1 = gate failed, 2 = the test itself could not run.
// The JSON report goes to stdout; progress goes to stderr.

import { readFileSync } from 'node:fs'

import { passagesOf, RETRIEVAL_CASES } from './retrieval-cases.ts'
import {
  answeredFirst,
  cosine,
  embeddingVerdict,
  isUnitLength,
  rerankerVerdict,
  type EmbeddingEvidence,
  type KeyStatuses,
  type RerankerEvidence,
} from './retrieval.ts'

// ---------- configuration ----------

type GateConfig = {
  temperature: number
  seed: number
  requestTimeoutMs: number
  toolCalling: { rounds: number; concurrency: number; maxTokens: number; minCorrectRate: number }
  context: { concurrency: number; minPromptTokens: number; maxTokens: number }
  embedding: { unitLengthTolerance: number; minAnsweredFirstRate: number; concurrency: number; batchSize: number }
  reranker: { minAnsweredFirstRate: number; concurrency: number; maxTokensPerDoc: number }
}

class UsageError extends Error {}

function requiredEnv(name: string): string {
  const value = process.env[name]
  if (!value) throw new UsageError(`Missing required environment variable ${name}`)
  return value
}

function numberAt(source: unknown, path: string[]): number {
  let cursor: unknown = source
  for (const key of path) {
    if (typeof cursor !== 'object' || cursor === null || !(key in cursor)) {
      throw new UsageError(`Config is missing ${path.join('.')}`)
    }
    cursor = (cursor as Record<string, unknown>)[key]
  }
  if (typeof cursor !== 'number' || !Number.isFinite(cursor)) {
    throw new UsageError(`Config value ${path.join('.')} must be a number`)
  }
  return cursor
}

function loadConfig(path: string): GateConfig {
  const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
  return {
    temperature: numberAt(raw, ['temperature']),
    seed: numberAt(raw, ['seed']),
    requestTimeoutMs: numberAt(raw, ['requestTimeoutMs']),
    toolCalling: {
      rounds: numberAt(raw, ['toolCalling', 'rounds']),
      concurrency: numberAt(raw, ['toolCalling', 'concurrency']),
      maxTokens: numberAt(raw, ['toolCalling', 'maxTokens']),
      minCorrectRate: numberAt(raw, ['toolCalling', 'minCorrectRate']),
    },
    context: {
      concurrency: numberAt(raw, ['context', 'concurrency']),
      minPromptTokens: numberAt(raw, ['context', 'minPromptTokens']),
      maxTokens: numberAt(raw, ['context', 'maxTokens']),
    },
    embedding: {
      unitLengthTolerance: numberAt(raw, ['embedding', 'unitLengthTolerance']),
      minAnsweredFirstRate: numberAt(raw, ['embedding', 'minAnsweredFirstRate']),
      concurrency: numberAt(raw, ['embedding', 'concurrency']),
      batchSize: numberAt(raw, ['embedding', 'batchSize']),
    },
    reranker: {
      minAnsweredFirstRate: numberAt(raw, ['reranker', 'minAnsweredFirstRate']),
      concurrency: numberAt(raw, ['reranker', 'concurrency']),
      maxTokensPerDoc: numberAt(raw, ['reranker', 'maxTokensPerDoc']),
    },
  }
}

function positiveIntegerEnv(name: string): number {
  const value = requiredEnv(name)
  if (!/^[1-9][0-9]*$/.test(value)) throw new UsageError(`Environment variable ${name} must be a positive integer`)
  return Number(value)
}

// ---------- deterministic test data ----------

// mulberry32: a small seeded generator, so every run issues the same codes and filler text.
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hexCode(random: () => number, prefix: string): string {
  let hex = ''
  for (let i = 0; i < 10; i++) hex += Math.floor(random() * 16).toString(16)
  return `${prefix}-${hex}`
}

const FILLER_WORDS = [
  'amber', 'basalt', 'cedar', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper',
  'kelp', 'lantern', 'meadow', 'nickel', 'orchard', 'pebble', 'quartz', 'river', 'saffron', 'timber',
]

function fillerLine(random: () => number, lineNumber: number): string {
  const words: string[] = []
  for (let i = 0; i < 12; i++) {
    const word = FILLER_WORDS[Math.floor(random() * FILLER_WORDS.length)]
    if (word === undefined) throw new Error('fillerLine: random() must return a number in [0, 1)')
    words.push(word)
  }
  return `Log entry ${lineNumber}: ${words.join(' ')}.`
}

// ---------- OpenAI-compatible client ----------

type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } }

type ChatMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string }

type Completion = {
  content: string
  toolCalls: ToolCall[]
  finishReason: string | null
  promptTokens: number | null
  reasoningChars: number
}

// thinking: false sends chat_template_kwargs { enable_thinking: false }; true sends nothing, so the model's own default holds.
type ChatOptions = { stream: boolean; maxTokens: number; seed: number; thinking: boolean; tools?: unknown[] }

class HttpError extends Error {
  readonly status: number
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`)
    this.status = status
  }
}

type Client = {
  status(path: string, apiKey: string | null): Promise<number>
  getJson(path: string): Promise<unknown>
  chat(messages: ChatMessage[], options: ChatOptions): Promise<Completion>
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function createClient(baseUrl: string, modelId: string, apiKey: string, config: GateConfig): Client {
  const root = baseUrl.replace(/\/+$/, '')
  const headers = (key: string | null): Record<string, string> =>
    key === null
      ? { 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }
  const timeout = (): AbortSignal => AbortSignal.timeout(config.requestTimeoutMs)

  async function status(path: string, key: string | null): Promise<number> {
    const response = await fetch(`${root}${path}`, { headers: headers(key), signal: timeout() })
    await response.arrayBuffer()
    return response.status
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await fetch(`${root}${path}`, { headers: headers(apiKey), signal: timeout() })
    const text = await response.text()
    if (!response.ok) throw new HttpError(response.status, text)
    return JSON.parse(text)
  }

  async function chat(messages: ChatMessage[], options: ChatOptions): Promise<Completion> {
    const body: Record<string, unknown> = {
      model: modelId,
      messages,
      temperature: config.temperature,
      seed: options.seed,
      max_tokens: options.maxTokens,
      stream: options.stream,
    }
    if (options.tools) body.tools = options.tools
    if (!options.thinking) body.chat_template_kwargs = { enable_thinking: false }
    if (options.stream) body.stream_options = { include_usage: true }

    const response = await fetch(`${root}/chat/completions`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal: timeout(),
    })
    if (!response.ok) throw new HttpError(response.status, await response.text())
    return options.stream ? readStream(response) : readWhole(asRecord(await response.json()))
  }

  return { status, getJson, chat }
}

function readWhole(payload: Record<string, unknown>): Completion {
  const choice = asRecord(asArray(payload.choices)[0])
  const message = asRecord(choice.message)
  const toolCalls = asArray(message.tool_calls).map((entry): ToolCall => {
    const call = asRecord(entry)
    const fn = asRecord(call.function)
    return { id: asString(call.id), type: 'function', function: { name: asString(fn.name), arguments: asString(fn.arguments) } }
  })
  const usage = asRecord(payload.usage)
  return {
    content: asString(message.content),
    toolCalls,
    finishReason: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    promptTokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : null,
    reasoningChars: (asString(message.reasoning) || asString(message.reasoning_content)).length,
  }
}

async function readStream(response: Response): Promise<Completion> {
  if (!response.body) throw new Error('Streaming response has no body')
  const result: Completion = { content: '', toolCalls: [], finishReason: null, promptTokens: null, reasoningChars: 0 }
  const decoder = new TextDecoder()
  let buffered = ''

  const consume = (line: string): void => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (data === '' || data === '[DONE]') return
    const chunk = asRecord(JSON.parse(data))
    const usage = asRecord(chunk.usage)
    if (typeof usage.prompt_tokens === 'number') result.promptTokens = usage.prompt_tokens
    const choice = asRecord(asArray(chunk.choices)[0])
    if (typeof choice.finish_reason === 'string') result.finishReason = choice.finish_reason
    const delta = asRecord(choice.delta)
    result.content += asString(delta.content)
    result.reasoningChars += (asString(delta.reasoning) || asString(delta.reasoning_content)).length
    for (const entry of asArray(delta.tool_calls)) {
      const part = asRecord(entry)
      const index = typeof part.index === 'number' ? part.index : 0
      while (result.toolCalls.length <= index) {
        result.toolCalls.push({ id: '', type: 'function', function: { name: '', arguments: '' } })
      }
      const fn = asRecord(part.function)
      const target = result.toolCalls[index]
      if (target === undefined) throw new Error(`Streamed tool call index ${index} is not a non-negative integer`)
      target.id += asString(part.id)
      target.function.name += asString(fn.name)
      target.function.arguments += asString(fn.arguments)
    }
  }

  for await (const bytes of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffered += decoder.decode(bytes, { stream: true })
    let newline = buffered.indexOf('\n')
    while (newline !== -1) {
      consume(buffered.slice(0, newline).trimEnd())
      buffered = buffered.slice(newline + 1)
      newline = buffered.indexOf('\n')
    }
  }
  consume(buffered.trimEnd())
  return result
}

// ---------- check 1: authentication ----------

type AuthResult = { missingKeyStatus: number; wrongKeyStatus: number; validKeyStatus: number; passed: boolean }

async function checkAuth(client: Client, apiKey: string): Promise<AuthResult> {
  const missingKeyStatus = await client.status('/models', null)
  const wrongKeyStatus = await client.status('/models', `${apiKey}-wrong`)
  const validKeyStatus = await client.status('/models', apiKey)
  return {
    missingKeyStatus,
    wrongKeyStatus,
    validKeyStatus,
    passed: missingKeyStatus === 401 && wrongKeyStatus === 401 && validKeyStatus === 200,
  }
}

// ---------- check 2: tool calling under concurrency ----------

type ToolOutcome =
  | 'ok'
  | 'http_error' // the server refused or failed the request
  | 'truncated' // a reply was cut off by the token limit
  | 'unparsed_tool_markup' // tool-call markup came back as plain text instead of a tool call
  | 'cross_talk' // a reply used another conversation's service or code
  | 'no_tool_call'
  | 'wrong_tool'
  | 'bad_arguments'
  | 'repeated_tool_call'
  | 'wrong_answer'

// Outcomes that indicate a server or parser fault rather than a model mistake. None are tolerated.
const SERVER_FAULTS: ToolOutcome[] = ['http_error', 'truncated', 'unparsed_tool_markup', 'cross_talk']

type Conversation = { index: number; round: number; stream: boolean; service: string; code: string }

type ConversationResult = {
  index: number
  round: number
  stream: boolean
  outcome: ToolOutcome
  detail: string
  latencyMs: number
  reasoningChars: number // how much thinking text the model produced; 0 means thinking was off
}

const LOOKUP_TOOL = {
  type: 'function',
  function: {
    name: 'lookup_deployment',
    description: 'Look up the current status of a deployment.',
    parameters: {
      type: 'object',
      properties: {
        service: { type: 'string', description: 'Service name' },
        environment: { type: 'string', description: 'Deployment environment' },
      },
      required: ['service', 'environment'],
      additionalProperties: false,
    },
  },
}

const TOOL_SYSTEM_PROMPT =
  'Use the lookup_deployment tool for deployment information. ' +
  'Report the exact verification code returned by the tool; never invent one.'

const TOOL_MARKUP = /<tool_call|<function=|<\/tool_call>/

function classifyToolRequest(reply: Completion, own: Conversation, all: Conversation[]): { outcome: ToolOutcome; detail: string } {
  if (reply.finishReason === 'length') return { outcome: 'truncated', detail: 'tool request cut off by the token limit' }
  if (reply.toolCalls.length === 0) {
    return TOOL_MARKUP.test(reply.content)
      ? { outcome: 'unparsed_tool_markup', detail: reply.content.slice(0, 200) }
      : { outcome: 'no_tool_call', detail: reply.content.slice(0, 200) }
  }
  const wrongTool: { outcome: ToolOutcome; detail: string } = { outcome: 'wrong_tool', detail: reply.toolCalls.map((call) => call.function.name).join(',') }
  if (reply.toolCalls.length !== 1) return wrongTool
  const call = reply.toolCalls[0]
  if (call === undefined) throw new Error('classifyToolRequest: a list of one tool call has no element 0')
  if (call.function.name !== 'lookup_deployment') return wrongTool
  let args: Record<string, unknown>
  try {
    args = asRecord(JSON.parse(call.function.arguments))
  } catch {
    return { outcome: 'bad_arguments', detail: call.function.arguments.slice(0, 200) }
  }
  if (args.service === own.service && args.environment === 'local') return { outcome: 'ok', detail: '' }
  const borrowed = all.some((other) => other.index !== own.index && other.service === args.service)
  return { outcome: borrowed ? 'cross_talk' : 'bad_arguments', detail: JSON.stringify(args).slice(0, 200) }
}

function classifyFinalAnswer(reply: Completion, own: Conversation, all: Conversation[]): { outcome: ToolOutcome; detail: string } {
  if (reply.finishReason === 'length') return { outcome: 'truncated', detail: 'final answer cut off by the token limit' }
  if (reply.toolCalls.length > 0) return { outcome: 'repeated_tool_call', detail: '' }
  if (reply.content.includes(own.code)) return { outcome: 'ok', detail: '' }
  if (all.some((other) => other.index !== own.index && reply.content.includes(other.code))) {
    return { outcome: 'cross_talk', detail: reply.content.slice(0, 200) }
  }
  if (TOOL_MARKUP.test(reply.content)) return { outcome: 'unparsed_tool_markup', detail: reply.content.slice(0, 200) }
  return { outcome: 'wrong_answer', detail: reply.content.slice(0, 200) }
}

async function runToolConversation(client: Client, config: GateConfig, own: Conversation, all: Conversation[]): Promise<ConversationResult> {
  const started = performance.now()
  let reasoningChars = 0
  const finish = (outcome: ToolOutcome, detail: string): ConversationResult => ({
    index: own.index,
    round: own.round,
    stream: own.stream,
    outcome,
    detail,
    latencyMs: Math.round(performance.now() - started),
    reasoningChars,
  })
  const options: ChatOptions = {
    stream: own.stream,
    maxTokens: config.toolCalling.maxTokens,
    seed: config.seed + own.index,
    thinking: true,
    tools: [LOOKUP_TOOL],
  }
  const messages: ChatMessage[] = [
    { role: 'system', content: TOOL_SYSTEM_PROMPT },
    { role: 'user', content: `Look up the service "${own.service}" in the "local" environment. Report its status and exact verification code.` },
  ]
  try {
    const request = await client.chat(messages, options)
    reasoningChars += request.reasoningChars
    const first = classifyToolRequest(request, own, all)
    if (first.outcome !== 'ok') return finish(first.outcome, first.detail)

    const call = request.toolCalls[0]
    if (call === undefined) throw new Error('classifyToolRequest returned ok for a request without exactly one tool call')
    messages.push({ role: 'assistant', content: request.content === '' ? null : request.content, tool_calls: request.toolCalls })
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      content: JSON.stringify({ status: 'ready', verification_code: own.code }),
    })
    const answer = await client.chat(messages, options)
    reasoningChars += answer.reasoningChars
    const second = classifyFinalAnswer(answer, own, all)
    return finish(second.outcome, second.detail)
  } catch (error) {
    return finish('http_error', error instanceof Error ? error.message : String(error))
  }
}

function percentile(sorted: number[], fraction: number): number {
  if (sorted.length === 0) return 0
  const value = sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]
  if (value === undefined) throw new Error(`percentile: fraction ${fraction} must be in (0, 1]`)
  return value
}

type ToolCallingResult = {
  conversations: number
  concurrency: number
  outcomes: Record<string, number>
  correctRate: number
  serverFaults: number
  conversationsWithReasoning: number
  latencyMs: { p50: number; p95: number; max: number }
  roundWallMs: { p50: number; max: number }
  failures: ConversationResult[]
  passed: boolean
}

async function checkToolCalling(client: Client, config: GateConfig, random: () => number): Promise<ToolCallingResult> {
  const { rounds, concurrency, minCorrectRate } = config.toolCalling
  const all: Conversation[] = []
  for (let index = 0; index < rounds * concurrency; index++) {
    all.push({
      index,
      round: Math.floor(index / concurrency),
      stream: index % 2 === 1, // alternate, so streaming and non-streaming run side by side
      service: `svc-${hexCode(random, 'gate')}`,
      code: hexCode(random, 'CODE'),
    })
  }

  const results: ConversationResult[] = []
  const roundWall: number[] = []
  for (let round = 0; round < rounds; round++) {
    const started = performance.now()
    const batch = all.filter((conversation) => conversation.round === round)
    results.push(...(await Promise.all(batch.map((own) => runToolConversation(client, config, own, all)))))
    roundWall.push(Math.round(performance.now() - started))
    process.stderr.write(`tool calling: round ${round + 1}/${rounds} done\n`)
  }

  const outcomes: Record<string, number> = {}
  for (const result of results) outcomes[result.outcome] = (outcomes[result.outcome] ?? 0) + 1
  const correct = outcomes.ok ?? 0
  const serverFaults = results.filter((result) => SERVER_FAULTS.includes(result.outcome)).length
  const latencies = results.map((result) => result.latencyMs).sort((a, b) => a - b)
  const walls = [...roundWall].sort((a, b) => a - b)
  const correctRate = correct / results.length
  return {
    conversations: results.length,
    concurrency,
    outcomes,
    correctRate,
    serverFaults,
    conversationsWithReasoning: results.filter((result) => result.reasoningChars > 0).length,
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: latencies[latencies.length - 1] ?? 0 },
    roundWallMs: { p50: percentile(walls, 0.5), max: walls[walls.length - 1] ?? 0 },
    failures: results.filter((result) => result.outcome !== 'ok'),
    passed: serverFaults === 0 && correctRate >= minCorrectRate,
  }
}

// ---------- check 3: long prompts held at the same time ----------

type ContextRequestResult = {
  index: number
  promptTokens: number | null
  finishReason: string | null // the reply's finish_reason; null when the request failed
  found: boolean
  detail: string
  latencyMs: number
}

type ContextResult = {
  concurrency: number
  minPromptTokens: number
  requests: ContextRequestResult[]
  wallMs: number
  passed: boolean
}

async function checkContext(client: Client, config: GateConfig, random: () => number): Promise<ContextResult> {
  const { concurrency, minPromptTokens, maxTokens } = config.context
  const question = 'What is the verification code stated in the log above? Reply with the code only.'
  // Thinking off: the check is about holding the prompts, and reasoning would count against maxTokens.
  const plain: ChatOptions = { stream: false, maxTokens, seed: config.seed, thinking: false }

  // Measure how many tokens the server counts per filler line, then size each prompt from that.
  const sampleLines = 200
  const sample: string[] = []
  for (let line = 0; line < sampleLines; line++) sample.push(fillerLine(random, line))
  const probe = await client.chat([{ role: 'user', content: `${sample.join('\n')}\n\n${question}` }], { ...plain, maxTokens: 1 })
  if (probe.promptTokens === null) throw new Error('Server did not report prompt token usage')
  const lineCount = Math.ceil((minPromptTokens / (probe.promptTokens / sampleLines)) * 1.03)

  // Each request gets its own filler text, so the server cannot share cached context between them.
  const prompts: { index: number; code: string; text: string }[] = []
  for (let index = 0; index < concurrency; index++) {
    const code = hexCode(random, 'CTX')
    const lines: string[] = []
    for (let line = 0; line < lineCount; line++) {
      lines.push(fillerLine(random, line))
      if (line === Math.floor(lineCount / 2)) lines.push(`The verification code for this log is ${code}.`)
    }
    prompts.push({ index, code, text: `${lines.join('\n')}\n\n${question}` })
  }

  const started = performance.now()
  const requests = await Promise.all(
    prompts.map(async (prompt): Promise<ContextRequestResult> => {
      const requestStarted = performance.now()
      try {
        const reply = await client.chat([{ role: 'user', content: prompt.text }], plain)
        const leaked = prompts.some((other) => other.index !== prompt.index && reply.content.includes(other.code))
        return {
          index: prompt.index,
          promptTokens: reply.promptTokens,
          finishReason: reply.finishReason,
          found: reply.content.includes(prompt.code) && !leaked,
          detail: reply.content.slice(0, 120),
          latencyMs: Math.round(performance.now() - requestStarted),
        }
      } catch (error) {
        return {
          index: prompt.index,
          promptTokens: null,
          finishReason: null,
          found: false,
          detail: error instanceof Error ? error.message : String(error),
          latencyMs: Math.round(performance.now() - requestStarted),
        }
      }
    }),
  )
  const wallMs = Math.round(performance.now() - started)
  const passed = requests.every((request) => request.found && request.promptTokens !== null && request.promptTokens >= minPromptTokens)
  return { concurrency, minPromptTokens, requests, wallMs, passed }
}

// ---------- the embedding and reranker servers: a client for their JSON endpoints ----------

type PoolingClient = {
  status(path: string, apiKey: string | null): Promise<number>
  listedIds(): Promise<string[]>
  post(path: string, body: unknown): Promise<{ status: number; body: unknown }>
}

function createPoolingClient(baseUrl: string, apiKey: string, config: GateConfig): PoolingClient {
  const root = baseUrl.replace(/\/+$/, '')
  const headers = (key: string | null): Record<string, string> =>
    key === null
      ? { 'Content-Type': 'application/json' }
      : { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` }
  const timeout = (): AbortSignal => AbortSignal.timeout(config.requestTimeoutMs)

  async function status(path: string, key: string | null): Promise<number> {
    const response = await fetch(`${root}${path}`, { headers: headers(key), signal: timeout() })
    await response.arrayBuffer()
    return response.status
  }

  async function listedIds(): Promise<string[]> {
    const response = await fetch(`${root}/models`, { headers: headers(apiKey), signal: timeout() })
    const text = await response.text()
    if (!response.ok) throw new HttpError(response.status, text)
    return asArray(asRecord(JSON.parse(text)).data).map((entry) => asString(asRecord(entry).id))
  }

  async function post(path: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const response = await fetch(`${root}${path}`, {
      method: 'POST',
      headers: headers(apiKey),
      body: JSON.stringify(body),
      signal: timeout(),
    })
    const text = await response.text()
    let parsed: unknown = null
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = text.slice(0, 300)
    }
    return { status: response.status, body: parsed }
  }

  return { status, listedIds, post }
}

async function checkKeys(client: PoolingClient, apiKey: string): Promise<KeyStatuses> {
  return {
    missingKeyStatus: await client.status('/models', null),
    wrongKeyStatus: await client.status('/models', `${apiKey}-wrong`),
    validKeyStatus: await client.status('/models', apiKey),
  }
}

const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error))

// Synthetic text of at least `words` words. Every word is at least one token, so `words` above a server's
// limit in tokens makes an input over that limit.
function textOfWords(random: () => number, words: number): string {
  const lines: string[] = []
  for (let line = 0; line * 12 < words; line++) lines.push(fillerLine(random, line))
  return lines.join('\n')
}

// ---------- check 4: the embedding server ----------

type EmbeddingServer = { baseUrl: string; modelId: string; dimensions: number; maxModelLen: number }

type EmbedReply = { status: number | null; vectors: number[][] | null; detail: string }

async function embed(client: PoolingClient, modelId: string, inputs: string[]): Promise<EmbedReply> {
  try {
    const reply = await client.post('/embeddings', { model: modelId, input: inputs })
    if (reply.status !== 200) return { status: reply.status, vectors: null, detail: JSON.stringify(reply.body).slice(0, 300) }
    const data = asArray(asRecord(reply.body).data).map((entry) => asRecord(entry))
    const ordered = [...data].sort((a, b) => Number(a.index) - Number(b.index))
    const vectors = ordered.map((entry) => asArray(entry.embedding).filter((value): value is number => typeof value === 'number'))
    if (vectors.length !== inputs.length) {
      return { status: reply.status, vectors: null, detail: `${vectors.length} vectors for ${inputs.length} inputs` }
    }
    return { status: reply.status, vectors, detail: '' }
  } catch (error) {
    return { status: null, vectors: null, detail: describeError(error) }
  }
}

type EmbeddingResult = EmbeddingEvidence & {
  modelId: string
  dimensions: number
  maxModelLen: number
  rankingCases: { query: string; answered: boolean; answerScore: number | null; bestOtherScore: number | null; detail: string }[]
  overLimitDetail: string
  concurrentFailures: string[]
  failures: string[]
  passed: boolean
}

async function checkEmbedding(server: EmbeddingServer, apiKey: string, config: GateConfig, random: () => number): Promise<EmbeddingResult> {
  const client = createPoolingClient(server.baseUrl, apiKey, config)
  const { unitLengthTolerance, minAnsweredFirstRate, concurrency, batchSize } = config.embedding
  const vectors = { count: 0, wrongDimensions: 0, notUnitLength: 0 }
  const tally = (received: number[][]): void => {
    for (const vector of received) {
      vectors.count++
      if (vector.length !== server.dimensions) vectors.wrongDimensions++
      if (!isUnitLength(vector, unitLengthTolerance)) vectors.notUnitLength++
    }
  }

  process.stderr.write('embedding: checking key handling\n')
  const keys = await checkKeys(client, apiKey)
  const modelListed = (await client.listedIds()).includes(server.modelId)

  process.stderr.write('embedding: ranking the fixed set\n')
  const rankingCases: EmbeddingResult['rankingCases'] = []
  for (const [caseIndex, entry] of RETRIEVAL_CASES.entries()) {
    const { passages, answerIndex } = passagesOf(entry, caseIndex)
    const reply = await embed(client, server.modelId, [entry.query, ...passages])
    if (reply.vectors === null) {
      rankingCases.push({ query: entry.query, answered: false, answerScore: null, bestOtherScore: null, detail: `HTTP ${String(reply.status)}: ${reply.detail}` })
      continue
    }
    tally(reply.vectors)
    const [queryVector, ...passageVectors] = reply.vectors
    if (queryVector === undefined || reply.vectors.some((vector) => vector.length !== server.dimensions)) {
      rankingCases.push({ query: entry.query, answered: false, answerScore: null, bestOtherScore: null, detail: 'vectors of the wrong number of dimensions' })
      continue
    }
    const scores = passageVectors.map((vector) => cosine(queryVector, vector))
    const others = scores.filter((_, index) => index !== answerIndex)
    rankingCases.push({
      query: entry.query,
      answered: answeredFirst(scores, answerIndex),
      answerScore: scores[answerIndex] ?? null,
      bestOtherScore: others.length === 0 ? null : Math.max(...others),
      detail: '',
    })
  }

  process.stderr.write('embedding: sending an input over the limit\n')
  const overLimit = await embed(client, server.modelId, [textOfWords(random, 2 * server.maxModelLen)])

  process.stderr.write('embedding: sending batches together\n')
  const batches: string[][] = []
  for (let batch = 0; batch < concurrency; batch++) {
    const inputs: string[] = []
    for (let line = 0; line < batchSize; line++) inputs.push(fillerLine(random, line))
    batches.push(inputs)
  }
  const replies = await Promise.all(batches.map((inputs) => embed(client, server.modelId, inputs)))
  const concurrentFailures: string[] = []
  let answered = 0
  for (const reply of replies) {
    if (reply.vectors === null) {
      concurrentFailures.push(`HTTP ${String(reply.status)}: ${reply.detail}`)
    } else {
      tally(reply.vectors)
      answered++
    }
  }

  const evidence: EmbeddingEvidence = {
    keys,
    modelListed,
    vectors,
    ranking: { cases: rankingCases.length, answeredFirst: rankingCases.filter((entry) => entry.answered).length },
    overLimitStatus: overLimit.status,
    concurrent: { requests: replies.length, answered },
  }
  const failures = embeddingVerdict(evidence, { minAnsweredFirstRate })
  return {
    modelId: server.modelId,
    dimensions: server.dimensions,
    maxModelLen: server.maxModelLen,
    ...evidence,
    rankingCases,
    overLimitDetail: overLimit.detail,
    concurrentFailures,
    failures,
    passed: failures.length === 0,
  }
}

// ---------- check 5: the reranker server ----------

type RerankerServer = { baseUrl: string; modelId: string; maxModelLen: number }

type RerankReply = { status: number | null; ranked: number[] | null; detail: string }

// The documents' indexes in the order the server ranked them, best first.
async function rerank(client: PoolingClient, modelId: string, query: string, documents: string[], maxTokensPerDoc: number | null): Promise<RerankReply> {
  const body: Record<string, unknown> = { model: modelId, query, documents }
  if (maxTokensPerDoc !== null) body.max_tokens_per_doc = maxTokensPerDoc
  try {
    const reply = await client.post('/rerank', body)
    if (reply.status !== 200) return { status: reply.status, ranked: null, detail: JSON.stringify(reply.body).slice(0, 300) }
    const ranked = asArray(asRecord(reply.body).results).map((entry) => asRecord(entry).index)
    if (ranked.length !== documents.length || !ranked.every((index): index is number => typeof index === 'number')) {
      return { status: reply.status, ranked: null, detail: `results do not rank each of the ${documents.length} documents once` }
    }
    return { status: reply.status, ranked, detail: '' }
  } catch (error) {
    return { status: null, ranked: null, detail: describeError(error) }
  }
}

type RerankerResult = RerankerEvidence & {
  modelId: string
  maxModelLen: number
  rankingCases: { query: string; answered: boolean; rankedFirst: number | null; answerIndex: number; detail: string }[]
  overLimitDetail: { withoutLimit: string; withLimit: string }
  concurrentFailures: string[]
  failures: string[]
  passed: boolean
}

async function checkReranker(server: RerankerServer, apiKey: string, config: GateConfig, random: () => number): Promise<RerankerResult> {
  const client = createPoolingClient(server.baseUrl, apiKey, config)
  const { minAnsweredFirstRate, concurrency, maxTokensPerDoc } = config.reranker

  process.stderr.write('reranker: checking key handling\n')
  const keys = await checkKeys(client, apiKey)
  const modelListed = (await client.listedIds()).includes(server.modelId)

  process.stderr.write('reranker: ranking the fixed set\n')
  const rankingCases: RerankerResult['rankingCases'] = []
  for (const [caseIndex, entry] of RETRIEVAL_CASES.entries()) {
    const { passages, answerIndex } = passagesOf(entry, caseIndex)
    const reply = await rerank(client, server.modelId, entry.query, passages, null)
    const rankedFirst = reply.ranked?.[0] ?? null
    rankingCases.push({
      query: entry.query,
      answered: rankedFirst === answerIndex,
      rankedFirst,
      answerIndex,
      detail: reply.ranked === null ? `HTTP ${String(reply.status)}: ${reply.detail}` : '',
    })
  }

  process.stderr.write('reranker: sending a document over the limit, without and with max_tokens_per_doc\n')
  const first = RETRIEVAL_CASES[0]
  if (first === undefined) throw new Error('checkReranker: the fixed set is empty')
  const longDocuments = [first.answer, textOfWords(random, 2 * server.maxModelLen)]
  const withoutLimit = await rerank(client, server.modelId, first.query, longDocuments, null)
  const withLimit = await rerank(client, server.modelId, first.query, longDocuments, maxTokensPerDoc)

  process.stderr.write('reranker: sending requests together\n')
  const requests = Array.from({ length: concurrency }, (_, index) => {
    const caseIndex = index % RETRIEVAL_CASES.length
    const entry = RETRIEVAL_CASES[caseIndex]
    if (entry === undefined) throw new Error(`checkReranker: no case at index ${caseIndex}`)
    return { query: entry.query, passages: passagesOf(entry, caseIndex).passages }
  })
  const replies = await Promise.all(requests.map((request) => rerank(client, server.modelId, request.query, request.passages, null)))
  const concurrentFailures = replies.filter((reply) => reply.ranked === null).map((reply) => `HTTP ${String(reply.status)}: ${reply.detail}`)

  const evidence: RerankerEvidence = {
    keys,
    modelListed,
    ranking: { cases: rankingCases.length, answeredFirst: rankingCases.filter((entry) => entry.answered).length },
    overLimit: { withoutLimitStatus: withoutLimit.status, withLimitStatus: withLimit.status },
    concurrent: { requests: replies.length, answered: replies.length - concurrentFailures.length },
  }
  const failures = rerankerVerdict(evidence, { minAnsweredFirstRate })
  return {
    modelId: server.modelId,
    maxModelLen: server.maxModelLen,
    ...evidence,
    rankingCases,
    overLimitDetail: { withoutLimit: withoutLimit.detail, withLimit: withLimit.detail },
    concurrentFailures,
    failures,
    passed: failures.length === 0,
  }
}

// ---------- entry point ----------

async function main(): Promise<number> {
  const configPath = process.argv[2]
  if (!configPath) throw new UsageError('Usage: node gate.ts <config.json>')
  const config = loadConfig(configPath)
  const baseUrl = requiredEnv('MODEL_BASE_URL')
  const modelId = requiredEnv('MODEL_ID')
  const apiKey = requiredEnv('MODEL_API_KEY')
  const embeddingServer: EmbeddingServer = {
    baseUrl: requiredEnv('MODEL_EMBED_BASE_URL'),
    modelId: requiredEnv('EMBED_MODEL_ID'),
    dimensions: positiveIntegerEnv('EMBED_DIMENSIONS'),
    maxModelLen: positiveIntegerEnv('EMBED_MAX_MODEL_LEN'),
  }
  const rerankerServer: RerankerServer = {
    baseUrl: requiredEnv('MODEL_RERANK_BASE_URL'),
    modelId: requiredEnv('RERANK_MODEL_ID'),
    maxModelLen: positiveIntegerEnv('RERANK_MAX_MODEL_LEN'),
  }
  const client = createClient(baseUrl, modelId, apiKey, config)
  const random = seededRandom(config.seed)

  process.stderr.write('auth: checking key handling\n')
  const auth = await checkAuth(client, apiKey)

  const served = asArray(asRecord(await client.getJson('/models')).data).map((entry) => {
    const model = asRecord(entry)
    return { id: asString(model.id), maxModelLen: typeof model.max_model_len === 'number' ? model.max_model_len : null }
  })
  const modelListed = served.some((model) => model.id === modelId)

  const toolCalling = await checkToolCalling(client, config, random)
  process.stderr.write('context: sending long prompts together\n')
  const context = await checkContext(client, config, random)

  // The embedding and reranker checks draw from a generator of their own, so the chat checks' data stays as it was.
  const retrievalRandom = seededRandom(config.seed)
  const embedding = await checkEmbedding(embeddingServer, apiKey, config, retrievalRandom)
  const reranker = await checkReranker(rerankerServer, apiKey, config, retrievalRandom)

  const failures: string[] = []
  if (!auth.passed) failures.push('authentication')
  if (!modelListed) failures.push('model not listed')
  if (!toolCalling.passed) failures.push('tool calling')
  if (!context.passed) failures.push('context')
  if (!embedding.passed) failures.push('embedding')
  if (!reranker.passed) failures.push('reranker')

  const report = {
    gate: failures.length === 0 ? 'pass' : 'fail',
    failures,
    modelId,
    served,
    config,
    auth,
    toolCalling,
    context,
    embedding,
    reranker,
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  process.stderr.write(`gate: ${report.gate}${failures.length ? ` (${failures.join(', ')})` : ''}\n`)
  return failures.length === 0 ? 0 : 1
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`gate could not run: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 2
  },
)
