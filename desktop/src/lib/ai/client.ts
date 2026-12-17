import { fetch } from '@tauri-apps/plugin-http'
import { PLACEHOLDERS, lmstudioBaseUrl, type AiConnection } from './config'
import { engineModels, withEngine } from './engine'

/** Output ceiling; the input side of the context is what is left after it and a margin. */
const MAX_OUTPUT_TOKENS = 8_192
const SAFETY_TOKENS = 1_024
const BYTES_PER_TOKEN = 4

export interface AiClient {
	/** The whole answer at once. */
	ask(prompt: string): Promise<string>
	/** The answer as it arrives; resolves with the whole text. */
	stream(prompt: string, onToken: (text: string) => void): Promise<string>
}

export function outputTokens(contextTokens: number) {
	return Math.max(1, Math.min(MAX_OUTPUT_TOKENS, Math.floor(contextTokens / 4)))
}

/** Bytes of prompt that fit beside the answer in this context. */
export function inputBudgetBytes(contextTokens: number) {
	return Math.max(1, contextTokens - outputTokens(contextTokens) - SAFETY_TOKENS) * BYTES_PER_TOKEN
}

export function utf8Bytes(value: string) {
	let bytes = 0
	for (const character of value) {
		const code = character.codePointAt(0)!
		bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
	}
	return bytes
}

/**
 * Fill `{transcript}`, `{timed_transcript}`, `{text}`, `{language}`, `{speakers}`; `%s` still works
 * for old prompts. Both transcript placeholders take `transcript`: the caller passes the timed text
 * when the prompt asks for it (see {@link wantsTimestamps}).
 */
export function fillPrompt(template: string, values: { transcript?: string; text?: string; language?: string; speakers?: string }) {
	const body = values.transcript ?? values.text ?? ''
	return template
		.replace(/%s/g, body)
		.split(PLACEHOLDERS.timedTranscript)
		.join(values.transcript ?? body)
		.split(PLACEHOLDERS.transcript)
		.join(values.transcript ?? body)
		.split(PLACEHOLDERS.text)
		.join(values.text ?? body)
		.split(PLACEHOLDERS.language)
		.join(values.language ?? '')
		.split(PLACEHOLDERS.speakers)
		.join(values.speakers ?? '')
}

/** The prompt has somewhere to put the text. `%s` is the pre-3.2 spelling and still works. */
export function promptHasBody(prompt: string, task: 'summary' | 'dictation') {
	if (task === 'summary' && prompt.includes(PLACEHOLDERS.timedTranscript)) return true
	const body = task === 'summary' ? PLACEHOLDERS.transcript : PLACEHOLDERS.text
	return prompt.includes(body) || prompt.includes('%s')
}

/**
 * A summary prompt that names no transcript gets one appended, so the model is never sent the
 * instructions without the text they are about.
 */
export function withTranscriptSlot(template: string) {
	return promptHasBody(template, 'summary') ? template : `${template.trimEnd()}\n\n"""\n${PLACEHOLDERS.transcript}\n"""`
}

/** The prompt wants every transcript line prefixed with its timestamp. */
export function wantsTimestamps(template: string) {
	return template.includes(PLACEHOLDERS.timedTranscript)
}

/**
 * Split a transcript's lines into pieces that each fit the context beside the prompt,
 * cutting only between lines. One piece when it all fits.
 */
export function chunkLines(lines: string[], template: string, contextTokens: number): string[] {
	const budget = inputBudgetBytes(contextTokens) - utf8Bytes(template)
	const chunks: string[] = []
	let current: string[] = []
	let size = 0
	for (const line of lines) {
		const bytes = utf8Bytes(line) + 1
		if (size + bytes > budget && current.length > 0) {
			chunks.push(current.join('\n'))
			current = []
			size = 0
		}
		current.push(line)
		size += bytes
	}
	if (current.length > 0) chunks.push(current.join('\n'))
	return chunks.length > 0 ? chunks : ['']
}

/** Read an SSE or NDJSON body line by line. */
async function readLines(response: Response, onLine: (line: string) => void) {
	const reader = response.body?.getReader()
	if (!reader) {
		onLine(await response.text())
		return
	}
	const decoder = new TextDecoder()
	let buffer = ''
	for (;;) {
		const { value, done } = await reader.read()
		if (done) break
		buffer += decoder.decode(value, { stream: true })
		let newline = buffer.indexOf('\n')
		while (newline >= 0) {
			onLine(buffer.slice(0, newline).replace(/\r$/, ''))
			buffer = buffer.slice(newline + 1)
			newline = buffer.indexOf('\n')
		}
	}
	if (buffer) onLine(buffer)
}

async function failure(label: string, response: Response) {
	let detail = ''
	try {
		const text = await response.text()
		try {
			const json = JSON.parse(text)
			detail = json?.error?.message ?? json?.error ?? text
		} catch {
			detail = text
		}
	} catch {
		// no body
	}
	return new Error(`${label}: ${response.status} ${response.statusText}${detail ? ` · ${String(detail).slice(0, 300)}` : ''}`)
}

class Ollama implements AiClient {
	constructor(private connection: AiConnection) {}
	private body(prompt: string, stream: boolean) {
		return JSON.stringify({
			model: this.connection.model,
			prompt,
			stream,
			options: { num_ctx: this.connection.contextTokens, num_predict: outputTokens(this.connection.contextTokens) },
		})
	}
	private headers() {
		// Ollama checks Origin; the plugin's unsafe-headers feature lets us set it.
		return { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1' }
	}
	async ask(prompt: string) {
		const response = await fetch(`${this.connection.ollamaBaseUrl.replace(/\/+$/, '')}/api/generate`, {
			method: 'POST',
			headers: this.headers(),
			body: this.body(prompt, false),
		})
		if (!response.ok) throw await failure('Ollama', response)
		return (await response.json())?.response ?? ''
	}
	async stream(prompt: string, onToken: (text: string) => void) {
		const response = await fetch(`${this.connection.ollamaBaseUrl.replace(/\/+$/, '')}/api/generate`, {
			method: 'POST',
			headers: this.headers(),
			body: this.body(prompt, true),
		})
		if (!response.ok) throw await failure('Ollama', response)
		let text = ''
		await readLines(response, (line) => {
			if (!line.trim()) return
			try {
				const piece = JSON.parse(line)?.response
				if (piece) {
					text += piece
					onToken(piece)
				}
			} catch {
				// a partial line; the next read completes it
			}
		})
		return text
	}
}

class OpenAICompatible implements AiClient {
	constructor(
		private connection: AiConnection,
		private label = 'OpenAI',
	) {}
	private url() {
		return `${(this.connection.openaiBaseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')}/chat/completions`
	}
	private headers() {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' }
		if (this.connection.openaiApiKey) headers.Authorization = `Bearer ${this.connection.openaiApiKey}`
		return headers
	}
	private body(prompt: string, stream: boolean) {
		// OpenAI's newer models reject `max_tokens` and require `max_completion_tokens` (#1667), but
		// many OpenAI-compatible servers only know `max_tokens`, so the new name goes to OpenAI alone.
		const limitKey = new URL(this.url()).hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens'
		return JSON.stringify({
			model: this.connection.model,
			[limitKey]: outputTokens(this.connection.contextTokens),
			stream,
			messages: [{ role: 'user', content: prompt }],
		})
	}
	async ask(prompt: string) {
		const response = await fetch(this.url(), { method: 'POST', headers: this.headers(), body: this.body(prompt, false) })
		if (!response.ok) throw await failure(this.label, response)
		return (await response.json()).choices?.[0]?.message?.content ?? ''
	}
	async stream(prompt: string, onToken: (text: string) => void) {
		const response = await fetch(this.url(), { method: 'POST', headers: this.headers(), body: this.body(prompt, true) })
		if (!response.ok) throw await failure(this.label, response)
		let text = ''
		await readLines(response, (line) => {
			if (!line.startsWith('data:')) return
			const data = line.slice(5).trim()
			if (data === '[DONE]') return
			try {
				const piece = JSON.parse(data).choices?.[0]?.delta?.content
				if (piece) {
					text += piece
					onToken(piece)
				}
			} catch {
				// keep-alive or partial line
			}
		})
		return text
	}
}

class Claude implements AiClient {
	constructor(private connection: AiConnection) {}
	private headers() {
		return { Origin: '', Referer: '', 'X-API-Key': this.connection.claudeApiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' }
	}
	private body(prompt: string, stream: boolean) {
		return JSON.stringify({
			model: this.connection.model,
			max_tokens: outputTokens(this.connection.contextTokens),
			stream,
			messages: [{ role: 'user', content: prompt }],
		})
	}
	async ask(prompt: string) {
		const response = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: this.headers(), body: this.body(prompt, false) })
		if (!response.ok) throw await failure('Claude', response)
		return (await response.json()).content?.[0]?.text ?? ''
	}
	async stream(prompt: string, onToken: (text: string) => void) {
		const response = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: this.headers(), body: this.body(prompt, true) })
		if (!response.ok) throw await failure('Claude', response)
		let text = ''
		await readLines(response, (line) => {
			if (!line.startsWith('data:')) return
			try {
				const event = JSON.parse(line.slice(5).trim())
				const piece = event?.type === 'content_block_delta' ? event.delta?.text : undefined
				if (piece) {
					text += piece
					onToken(piece)
				}
			} catch {
				// partial line
			}
		})
		return text
	}
}

/** LM Studio speaks the OpenAI API on its own local URL and needs no key. */
function asLmStudio(connection: AiConnection): AiConnection {
	return { ...connection, openaiBaseUrl: lmstudioBaseUrl(connection), openaiApiKey: '' }
}

/**
 * The built-in engine: started (or reused) for each request, then handed back so it can stop
 * after a quiet spell. Once up it is one more OpenAI-compatible server, on a private port and key.
 */
class Integrated implements AiClient {
	constructor(private connection: AiConnection) {}
	private run<T>(work: (client: AiClient) => Promise<T>) {
		return withEngine(this.connection.model, this.connection.contextTokens, (endpoint) =>
			work(new OpenAICompatible({ ...this.connection, openaiBaseUrl: endpoint.baseUrl, openaiApiKey: endpoint.apiKey }, 'Moteur intégré')),
		)
	}
	ask(prompt: string) {
		return this.run((client) => client.ask(prompt))
	}
	stream(prompt: string, onToken: (text: string) => void) {
		return this.run((client) => client.stream(prompt, onToken))
	}
}

export function createClient(connection: AiConnection): AiClient {
	if (connection.platform === 'integrated') return new Integrated(connection)
	if (connection.platform === 'lmstudio') return new OpenAICompatible(asLmStudio(connection), 'LM Studio')
	if (connection.platform === 'ollama') return new Ollama(connection)
	if (connection.platform === 'openai') return new OpenAICompatible(connection)
	return new Claude(connection)
}

/** One tiny round trip: how long it took, or the exact error, before anyone waits on a summary. */
export async function testConnection(connection: AiConnection): Promise<{ ok: true; ms: number; reply: string } | { ok: false; error: string }> {
	const started = performance.now()
	try {
		const reply = await createClient(connection).ask('Reply with the single word OK.')
		return { ok: true, ms: Math.round(performance.now() - started), reply: reply.trim().slice(0, 40) }
	} catch (error) {
		return { ok: false, error: String(error instanceof Error ? error.message : error) }
	}
}

/**
 * The models a local server has, so nobody has to type LM Studio's long ids by hand. Embedding
 * models are left out: they cannot write a summary. Empty for Claude, and on any failure.
 */
export async function listModels(connection: AiConnection): Promise<string[]> {
	try {
		if (connection.platform === 'integrated') return (await engineModels()).map((model) => model.id)
		if (connection.platform === 'ollama') {
			const response = await fetch(`${connection.ollamaBaseUrl.replace(/\/+$/, '')}/api/tags`, { headers: { Origin: 'http://127.0.0.1' } })
			if (!response.ok) return []
			const models: Array<{ name?: string }> = (await response.json())?.models ?? []
			return models.map((model) => model.name ?? '').filter(Boolean)
		}
		if (connection.platform === 'claude') return []
		const resolved = connection.platform === 'lmstudio' ? asLmStudio(connection) : connection
		const headers: Record<string, string> = {}
		if (resolved.openaiApiKey) headers.Authorization = `Bearer ${resolved.openaiApiKey}`
		const response = await fetch(`${resolved.openaiBaseUrl.replace(/\/+$/, '')}/models`, { headers })
		if (!response.ok) return []
		const models: Array<{ id?: string }> = (await response.json())?.data ?? []
		return models.map((model) => model.id ?? '').filter((id) => id && !/embed/i.test(id))
	} catch {
		return []
	}
}
