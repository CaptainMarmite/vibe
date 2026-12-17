import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_AI, migrateLegacy, modernizePrompt, presetPrompt } from './config'
import { lmStudioLoadedModel } from './engine'
import {
	chunkLines,
	createClient,
	fillPrompt,
	inputBudgetBytes,
	listModels,
	promptHasBody,
	testConnection,
	wantsTimestamps,
	withTranscriptSlot,
} from './client'

const fetchMock = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...args: unknown[]) => fetchMock(...args) }))
const invokeMock = vi.fn()
vi.mock('@tauri-apps/api/core', () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }))

afterEach(() => {
	fetchMock.mockReset()
	invokeMock.mockReset()
})

describe('migrateLegacy', () => {
	it('returns the defaults with nothing to migrate', () => {
		expect(migrateLegacy(null)).toEqual(DEFAULT_AI)
		expect(migrateLegacy(undefined)).toEqual(DEFAULT_AI)
	})

	it('moves the old prompt to the summary task and gives dictation its own', () => {
		const migrated = migrateLegacy(
			{ platform: 'ollama', enabled: true, model: 'llama3', prompt: 'Summarize: %s', ollamaBaseUrl: 'http://box:11434', contextTokens: 8192 } as never,
			true,
		)
		expect(migrated.connection).toMatchObject({ platform: 'ollama', model: 'llama3', ollamaBaseUrl: 'http://box:11434', contextTokens: 8192 })
		expect(migrated.tasks.summary).toEqual({ enabled: true, autoOnFinish: true, preset: 'custom', prompt: 'Summarize: {transcript}' })
		expect(migrated.tasks.dictation).toEqual({ enabled: true, preset: 'punctuation', prompt: presetPrompt('punctuation') })
	})

	it('keeps the summary off when it was off', () => {
		const migrated = migrateLegacy({ platform: 'claude', enabled: false, prompt: '' } as never, true)
		expect(migrated.tasks.summary.enabled).toBe(false)
		expect(migrated.tasks.summary.autoOnFinish).toBe(false)
		expect(migrated.tasks.summary.preset).toBe('summary')
	})

	it('modernizes only the placeholder', () => {
		expect(modernizePrompt('a %s b', 'dictation')).toBe('a {text} b')
	})
})

describe('fillPrompt', () => {
	it('fills every placeholder, and %s for old prompts', () => {
		expect(fillPrompt('{language}: {transcript} / {speakers}', { transcript: 'hi', language: 'Hebrew', speakers: 'A, B' })).toBe('Hebrew: hi / A, B')
		expect(fillPrompt('old %s', { text: 'hi' })).toBe('old hi')
		expect(fillPrompt('{text}', { transcript: 'hi' })).toBe('hi')
	})

	it('fills {timed_transcript} with the transcript the caller chose', () => {
		expect(fillPrompt('A {timed_transcript} B', { transcript: '[00:01] hi' })).toBe('A [00:01] hi B')
	})
})

describe('promptHasBody', () => {
	it('accepts {timed_transcript} for summaries, so « Points clés » can be used as a one-off prompt', () => {
		expect(promptHasBody(presetPrompt('key-points'), 'summary')).toBe(true)
		expect(promptHasBody('{transcript}', 'summary')).toBe(true)
		expect(promptHasBody('old %s', 'summary')).toBe(true)
		expect(promptHasBody('nothing here', 'summary')).toBe(false)
		expect(promptHasBody('{timed_transcript}', 'dictation')).toBe(false)
	})

	it('appends a transcript slot only when the prompt has none', () => {
		expect(withTranscriptSlot('A {timed_transcript}')).toBe('A {timed_transcript}')
		expect(fillPrompt(withTranscriptSlot('Résume.'), { transcript: 'hi' })).toBe('Résume.\n\n"""\nhi\n"""')
	})
})

describe('key-points preset', () => {
	it('is the offline default and asks for timestamps', () => {
		expect(DEFAULT_AI.connection.platform).toBe('integrated')
		expect(DEFAULT_AI.tasks.summary.preset).toBe('key-points')
		expect(wantsTimestamps(presetPrompt('key-points'))).toBe(true)
		expect(wantsTimestamps(presetPrompt('summary'))).toBe(false)
	})
})

describe('chunkLines', () => {
	it('keeps one chunk when it fits, splits between lines when it does not', () => {
		const lines = ['one', 'two', 'three']
		expect(chunkLines(lines, '{transcript}', 4096)).toEqual(['one\ntwo\nthree'])
		const long = Array.from({ length: 200 }, (_, index) => `line ${index} ${'x'.repeat(100)}`)
		const chunks = chunkLines(long, '{transcript}', 4096)
		expect(chunks.length).toBeGreaterThan(1)
		expect(chunks.join('\n')).toBe(long.join('\n'))
		const budget = inputBudgetBytes(4096)
		for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(budget)
	})
})

function streamResponse(lines: string[]) {
	const encoder = new TextEncoder()
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const line of lines) controller.enqueue(encoder.encode(line + '\n'))
			controller.close()
		},
	})
	return { ok: true, status: 200, statusText: 'OK', body, text: async () => lines.join('\n'), json: async () => ({}) }
}

describe('createClient', () => {
	it('streams Ollama NDJSON', async () => {
		fetchMock.mockResolvedValue(streamResponse(['{"response":"Hel"}', '{"response":"lo"}', '{"done":true}']))
		const tokens: string[] = []
		const text = await createClient({ ...DEFAULT_AI.connection, platform: 'ollama' }).stream('p', (token) => tokens.push(token))
		expect(text).toBe('Hello')
		expect(tokens).toEqual(['Hel', 'lo'])
		expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:11434/api/generate')
		expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ stream: true, model: DEFAULT_AI.connection.model })
	})

	it('streams OpenAI SSE and stops at [DONE]', async () => {
		fetchMock.mockResolvedValue(
			streamResponse(['data: {"choices":[{"delta":{"content":"a"}}]}', '', 'data: {"choices":[{"delta":{"content":"b"}}]}', 'data: [DONE]']),
		)
		const text = await createClient({ ...DEFAULT_AI.connection, platform: 'openai', openaiApiKey: 'k' }).stream('p', () => {})
		expect(text).toBe('ab')
		expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer k')
	})

	it('sends OpenAI max_completion_tokens and compatible servers max_tokens', async () => {
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) })
		await createClient({ ...DEFAULT_AI.connection, platform: 'openai', openaiApiKey: 'k' }).ask('p')
		const openai = JSON.parse(fetchMock.mock.calls[0][1].body)
		expect(openai.max_completion_tokens).toBeGreaterThan(0)
		expect(openai).not.toHaveProperty('max_tokens')

		await createClient({ ...DEFAULT_AI.connection, platform: 'openai', openaiBaseUrl: 'http://localhost:1234/v1' }).ask('p')
		const compatible = JSON.parse(fetchMock.mock.calls[1][1].body)
		expect(compatible.max_tokens).toBeGreaterThan(0)
		expect(compatible).not.toHaveProperty('max_completion_tokens')
	})

	it('streams Claude content deltas only', async () => {
		fetchMock.mockResolvedValue(
			streamResponse([
				'event: message_start',
				'data: {"type":"message_start"}',
				'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}',
			]),
		)
		const text = await createClient({ ...DEFAULT_AI.connection, platform: 'claude' }).stream('p', () => {})
		expect(text).toBe('hi')
	})

	it('turns an error body into a readable message', async () => {
		fetchMock.mockResolvedValue({ ok: false, status: 401, statusText: 'Unauthorized', text: async () => '{"error":{"message":"bad key"}}' })
		const result = await testConnection({ ...DEFAULT_AI.connection, platform: 'openai' })
		expect(result).toMatchObject({ ok: false, error: 'OpenAI: 401 Unauthorized · bad key' })
	})

	it('reports a working connection with its latency', async () => {
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ content: [{ text: 'OK' }] }) })
		const result = await testConnection({ ...DEFAULT_AI.connection, platform: 'claude' })
		expect(result).toMatchObject({ ok: true, reply: 'OK' })
	})
})

describe('LM Studio / Bionic', () => {
	it('talks OpenAI to the local server, without a key, even on settings saved before it existed', async () => {
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) })
		const { lmstudioBaseUrl: _unused, ...saved } = DEFAULT_AI.connection
		await createClient({ ...saved, platform: 'lmstudio', model: 'openai/gpt-oss-20b', openaiApiKey: 'cloud-key' }).ask('p')
		const [url, init] = fetchMock.mock.calls[0]
		expect(url).toBe('http://localhost:1234/v1/chat/completions')
		expect(init.headers.Authorization).toBeUndefined()
		expect(JSON.parse(init.body)).toMatchObject({ max_tokens: expect.any(Number), model: 'openai/gpt-oss-20b' })
	})

	it('lists the loaded models, leaving out embedding models', async () => {
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ data: [{ id: 'qwen/qwen3-32b' }, { id: 'text-embedding-nomic-embed-text-v1.5' }] }) })
		expect(await listModels({ ...DEFAULT_AI.connection, platform: 'lmstudio' })).toEqual(['qwen/qwen3-32b'])
		expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:1234/v1/models')
	})

	it('lists nothing when the server is off', async () => {
		fetchMock.mockRejectedValue(new Error('connection refused'))
		expect(await listModels({ ...DEFAULT_AI.connection, platform: 'lmstudio' })).toEqual([])
	})
})

describe('built-in engine', () => {
	const connection = { ...DEFAULT_AI.connection, platform: 'integrated' as const, model: 'lmstudio-community/gpt-oss-20b-GGUF/gpt-oss-20b-MXFP4.gguf' }

	it('starts the engine with the model and context, talks to it with its key, then hands it back', async () => {
		invokeMock.mockImplementation(async (command: string) =>
			command === 'llm_engine_acquire' ? { baseUrl: 'http://127.0.0.1:5555/v1', apiKey: 'k', model: connection.model } : undefined,
		)
		fetchMock.mockResolvedValue({ ok: true, json: async () => ({ choices: [{ message: { content: 'OK' } }] }) })
		expect(await createClient(connection).ask('p')).toBe('OK')
		expect(invokeMock.mock.calls[0]).toEqual(['llm_engine_acquire', { model: connection.model, contextTokens: connection.contextTokens }])
		const [url, init] = fetchMock.mock.calls[0]
		expect(url).toBe('http://127.0.0.1:5555/v1/chat/completions')
		expect(init.headers.Authorization).toBe('Bearer k')
		expect(invokeMock.mock.lastCall).toEqual(['llm_engine_release'])
	})

	it('hands the engine back when the request fails', async () => {
		invokeMock.mockImplementation(async (command: string) =>
			command === 'llm_engine_acquire' ? { baseUrl: 'http://127.0.0.1:5555/v1', apiKey: 'k', model: connection.model } : undefined,
		)
		fetchMock.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error', text: async () => 'boom' })
		await expect(createClient(connection).ask('p')).rejects.toThrow('Moteur intégré: 500')
		expect(invokeMock.mock.lastCall).toEqual(['llm_engine_release'])
	})

	it('lists the models LM Studio downloaded', async () => {
		invokeMock.mockResolvedValue([{ id: 'a/b/c.gguf', name: 'c', sizeBytes: 1 }])
		expect(await listModels(connection)).toEqual(['a/b/c.gguf'])
		expect(invokeMock).toHaveBeenCalledWith('llm_engine_models')
	})

	it('finds the chat model LM Studio holds in memory, to share it', async () => {
		fetchMock.mockResolvedValue({
			ok: true,
			json: async () => ({
				data: [
					{ id: 'text-embedding-nomic', type: 'embeddings', state: 'loaded' },
					{ id: 'qwen/qwen3-32b', type: 'llm', state: 'not-loaded' },
					{ id: 'openai/gpt-oss-20b', type: 'llm', state: 'loaded' },
				],
			}),
		})
		expect(await lmStudioLoadedModel('http://localhost:1234/v1')).toBe('openai/gpt-oss-20b')
		expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:1234/api/v0/models')
	})

	it('has nothing to share when LM Studio is off', async () => {
		fetchMock.mockRejectedValue(new Error('refused'))
		expect(await lmStudioLoadedModel()).toBe('')
	})
})
