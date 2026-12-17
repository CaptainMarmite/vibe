// @vitest-environment jsdom

import { describe, expect, it } from 'vitest'
import { DEFAULT_AI, presetPrompt, presets, type AiClient } from '~/lib/ai'
import type { Job } from './use-transcribe-queue'
import { runSummary, shouldAutoSummarize } from './use-summaries'

const segments = [{ start: 0, stop: 1, text: 'New transcript' }]

function completed(overrides: Partial<Pick<Job, 'status' | 'hydrated' | 'summary' | 'segments'>> = {}) {
	return { status: 'done', hydrated: false, summary: undefined, segments, ...overrides } as Pick<Job, 'status' | 'hydrated' | 'summary' | 'segments'>
}

describe('automatic summaries', () => {
	it('is opt-in by default', () => {
		expect(DEFAULT_AI.tasks.summary.autoOnFinish).toBe(false)
	})

	it('runs only when a session job transitions to done', () => {
		expect(shouldAutoSummarize(completed(), 'running')).toBe(true)
		expect(shouldAutoSummarize(completed(), undefined)).toBe(false)
		expect(shouldAutoSummarize(completed(), 'done')).toBe(false)
	})

	it('never auto-runs for hydrated, empty, or already summarized jobs', () => {
		expect(shouldAutoSummarize(completed({ hydrated: true }), 'running')).toBe(false)
		expect(shouldAutoSummarize(completed({ segments: [] }), 'running')).toBe(false)
		expect(shouldAutoSummarize(completed({ summary: 'Existing' }), 'running')).toBe(false)
	})
})

/** A model that records every prompt it is sent. */
function recordingClient() {
	const prompts: string[] = []
	const client: AiClient = {
		ask: async (prompt) => {
			prompts.push(prompt)
			return `part ${prompts.length}`
		},
		stream: async (prompt, onToken) => {
			prompts.push(prompt)
			onToken('summary')
			return 'summary'
		},
	}
	return { client, prompts }
}

const PLACEHOLDER = /\{(timed_transcript|transcript|text|language|speakers)\}|%s/

function input(lines: string[], contextTokens = 24_576) {
	return {
		language: 'French',
		speakers: 'Adrien',
		transcript: () => lines.join('\n'),
		timedTranscript: () => lines.map((line, index) => `[00:${String(index).padStart(2, '0')}] ${line}`).join('\n'),
		contextTokens,
	}
}

describe('runSummary', () => {
	it('puts the transcript in the prompt for every summary preset', async () => {
		for (const preset of presets.filter((candidate) => candidate.task === 'summary')) {
			const { client, prompts } = recordingClient()
			await runSummary(client, preset.prompt, input(['Bonjour à tous']))
			expect(prompts).toHaveLength(1)
			expect(prompts[0], preset.id).not.toMatch(PLACEHOLDER)
			expect(prompts[0], preset.id).toContain('Bonjour à tous')
		}
	})

	it('sends the timed transcript to « Points clés » (« Améliorer le résumé » runs the same prompt)', async () => {
		const { client, prompts } = recordingClient()
		await runSummary(client, presetPrompt('key-points'), input(['Bonjour', 'Au revoir']))
		expect(prompts[0]).toContain('[00:00] Bonjour\n[00:01] Au revoir')
		expect(prompts[0]).not.toContain('{timed_transcript}')
	})

	it('fills every part and the final pass when a long transcript is split', async () => {
		const lines = Array.from({ length: 400 }, (_, index) => `ligne ${index} ${'x'.repeat(80)}`)
		const { client, prompts } = recordingClient()
		const progress: number[] = []
		await runSummary(client, presetPrompt('key-points'), { ...input(lines, 4096), onProgress: (done) => progress.push(done) })
		expect(prompts.length).toBeGreaterThan(2)
		for (const prompt of prompts) expect(prompt).not.toMatch(PLACEHOLDER)
		expect(prompts.slice(0, -1).join('\n')).toContain('[00:00] ligne 0')
		expect(prompts[prompts.length - 1]).toContain('--- Part 1 of')
		expect(progress[progress.length - 1]).toBe(prompts.length - 1)
	})

	it('still sends the transcript when a custom prompt names no placeholder', async () => {
		const { client, prompts } = recordingClient()
		await runSummary(client, 'Résume en trois points.', input(['Bonjour à tous']))
		expect(prompts[0]).toContain('Résume en trois points.')
		expect(prompts[0]).toContain('Bonjour à tous')
	})
})
