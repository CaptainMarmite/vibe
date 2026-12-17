import { type RefObject, useCallback, useEffect } from 'react'
import { CONFIG_KEYS } from '~/lib/config-keys'
import { usePersisted } from '~/lib/config-store'

/** Step for the arrow keys on the volume slider. */
export const VOLUME_STEP = 0.05

/** Volume given back when unmuting a player whose slider sits at zero. */
export const UNMUTE_VOLUME = 0.5

/** Any stored value becomes a usable volume: a number between 0 and 1, 1 when unreadable. */
export function clampVolume(value: unknown): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) return 1
	return Math.min(Math.max(value, 0), 1)
}

/** What the speaker icon shows: silent, low or loud. */
export function volumeLevel(volume: number, muted: boolean): 'muted' | 'low' | 'high' {
	if (muted || volume <= 0) return 'muted'
	return volume < 0.5 ? 'low' : 'high'
}

/**
 * A single global, persisted volume and mute switch shared by every player, applied to the audio
 * element behind `audioRef`. `audioKey` changes when that element is replaced (a new file).
 */
export function usePlayerVolume(audioRef: RefObject<HTMLAudioElement | null>, audioKey: unknown) {
	const [storedVolume, setStoredVolume] = usePersisted<number>(CONFIG_KEYS.playerVolume, 1)
	const [storedMuted, setStoredMuted] = usePersisted<boolean>(CONFIG_KEYS.playerMuted, false)
	const volume = clampVolume(storedVolume)
	const muted = storedMuted === true

	useEffect(() => {
		const audio = audioRef.current
		if (!audio) return
		audio.volume = volume
		audio.muted = muted
	}, [audioKey, audioRef, muted, volume])

	/** Moving the slider above zero also lifts the mute, like any media player. */
	const setVolume = useCallback(
		(next: number) => {
			const value = clampVolume(next)
			setStoredVolume(value)
			if (value > 0 && muted) setStoredMuted(false)
		},
		[muted, setStoredMuted, setStoredVolume],
	)

	const toggleMute = useCallback(() => {
		if (muted || volume <= 0) {
			if (volume <= 0) setStoredVolume(UNMUTE_VOLUME)
			setStoredMuted(false)
		} else {
			setStoredMuted(true)
		}
	}, [muted, setStoredMuted, setStoredVolume, volume])

	return { volume, muted, setVolume, toggleMute }
}
