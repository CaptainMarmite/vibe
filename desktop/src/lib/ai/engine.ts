import { invoke } from '@tauri-apps/api/core'
import { fetch } from '@tauri-apps/plugin-http'
import { LMSTUDIO_BASE_URL } from './config'

/**
 * The built-in engine: llama.cpp's server, started by the app on a model LM Studio already
 * downloaded (see `src-tauri/src/llm_engine`). It speaks the OpenAI API on a private port and key.
 */

export interface EngineModel {
	/** Path under LM Studio's models folder, `publisher/repo/file.gguf`. */
	id: string
	name: string
	sizeBytes: number
}

export interface EngineStatus {
	server: { path: string; origin: { kind: 'appFolder' } | { kind: 'lmStudio'; version: string } } | null
	modelsDir: string
	running: { model: string; contextTokens: number } | null
	gpu: { name: string; freeMb: number; totalMb: number } | null
}

export interface EngineEndpoint {
	baseUrl: string
	apiKey: string
	model: string
}

export const engineStatus = () => invoke<EngineStatus>('llm_engine_status')
export const engineModels = () => invoke<EngineModel[]>('llm_engine_models')
export const stopEngine = () => invoke<boolean>('llm_engine_stop')

/** Start (or reuse) the engine, run `work` against it, and hand it back so the idle timer can run. */
export async function withEngine<T>(model: string, contextTokens: number, work: (endpoint: EngineEndpoint) => Promise<T>): Promise<T> {
	const endpoint = await invoke<EngineEndpoint>('llm_engine_acquire', { model, contextTokens })
	try {
		return await work(endpoint)
	} finally {
		await invoke('llm_engine_release').catch(() => undefined)
	}
}

export function gigabytes(bytes: number) {
	return (bytes / 1024 ** 3).toFixed(1)
}

/**
 * The chat model LM Studio (or Bionic, which runs on it) holds in memory right now, so
 * "Share the model" can reuse it instead of loading a second copy on the card. Helpers that
 * cannot write a summary (embeddings) are left out. Empty when LM Studio is off.
 */
export async function lmStudioLoadedModel(baseUrl = LMSTUDIO_BASE_URL): Promise<string> {
	const root = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
	try {
		const response = await fetch(`${root}/api/v0/models`)
		if (!response.ok) return ''
		const models: Array<{ id?: string; type?: string; state?: string }> = (await response.json())?.data ?? []
		return models.find((model) => model.state === 'loaded' && (model.type === 'llm' || model.type === 'vlm') && model.id)?.id ?? ''
	} catch {
		return ''
	}
}
