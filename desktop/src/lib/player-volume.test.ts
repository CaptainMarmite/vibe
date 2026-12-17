import { describe, expect, it } from 'vitest'
import { clampVolume, volumeLevel } from './player-volume'

describe('clampVolume', () => {
	it.each([
		[0.4, 0.4],
		[-1, 0],
		[3, 1],
		[Number.NaN, 1],
		['loud', 1],
		[undefined, 1],
	] as const)('turns %s into %s', (stored, volume) => {
		expect(clampVolume(stored)).toBe(volume)
	})
})

describe('volumeLevel', () => {
	it('is muted when the mute switch is on, whatever the volume', () => {
		expect(volumeLevel(1, true)).toBe('muted')
	})

	it('is muted at zero volume', () => {
		expect(volumeLevel(0, false)).toBe('muted')
	})

	it('splits low and high at half volume', () => {
		expect(volumeLevel(0.3, false)).toBe('low')
		expect(volumeLevel(0.5, false)).toBe('high')
	})
})
