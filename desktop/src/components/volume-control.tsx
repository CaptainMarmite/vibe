import { Volume1, Volume2, VolumeX } from 'lucide-react'
import { useCallback, useRef } from 'react'
import { Button } from '~/components/ui/button'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { VOLUME_STEP, volumeLevel } from '~/lib/player-volume'
import { cn } from '~/lib/style'
import { m } from '~/paraglide/messages.js'

interface VolumeControlProps {
	volume: number
	muted: boolean
	onVolumeChange: (volume: number) => void
	onToggleMute: () => void
}

/** Speaker button (mute) and a small slider, drawn like the player's seek bar. */
export function VolumeControl({ volume, muted, onVolumeChange, onToggleMute }: VolumeControlProps) {
	const trackRef = useRef<HTMLDivElement>(null)
	const level = volumeLevel(volume, muted)
	const Icon = level === 'muted' ? VolumeX : level === 'low' ? Volume1 : Volume2
	const shown = muted ? 0 : volume
	const percent = Math.round(shown * 100)
	const muteLabel = level === 'muted' ? m.unmute() : m.mute()

	const setFromClientX = useCallback(
		(clientX: number) => {
			const track = trackRef.current
			if (!track) return
			const rect = track.getBoundingClientRect()
			if (rect.width === 0) return
			onVolumeChange(Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1))
		},
		[onVolumeChange],
	)

	return (
		<div dir="ltr" className="group/volume flex shrink-0 items-center gap-1.5">
			<Tooltip>
				<TooltipTrigger asChild>
					<Button
						type="button"
						variant="ghost"
						size="iconSm"
						onClick={onToggleMute}
						aria-label={muteLabel}
						aria-pressed={level === 'muted'}
						className={cn('shrink-0 rounded-full', level === 'muted' ? 'text-muted-foreground' : 'text-foreground')}>
						<Icon className="h-4 w-4" />
					</Button>
				</TooltipTrigger>
				<TooltipContent side="top">{muteLabel}</TooltipContent>
			</Tooltip>

			<div
				ref={trackRef}
				role="slider"
				tabIndex={0}
				aria-label={m.volume()}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={percent}
				aria-valuetext={`${percent} %`}
				onPointerDown={(event) => {
					event.currentTarget.setPointerCapture(event.pointerId)
					setFromClientX(event.clientX)
				}}
				onPointerMove={(event) => {
					if (!event.currentTarget.hasPointerCapture(event.pointerId)) return
					setFromClientX(event.clientX)
				}}
				onPointerUp={(event) => {
					if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
				}}
				onWheel={(event) => onVolumeChange(shown + (event.deltaY < 0 ? VOLUME_STEP : -VOLUME_STEP))}
				onKeyDown={(event) => {
					if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
						event.preventDefault()
						onVolumeChange(shown + VOLUME_STEP)
					} else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
						event.preventDefault()
						onVolumeChange(shown - VOLUME_STEP)
					} else if (event.key === 'Home') {
						event.preventDefault()
						onVolumeChange(0)
					} else if (event.key === 'End') {
						event.preventDefault()
						onVolumeChange(1)
					} else if (event.key === 'm' || event.key === 'M') {
						event.preventDefault()
						onToggleMute()
					}
				}}
				className="relative hidden h-6 w-20 cursor-pointer touch-none items-center rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/80 sm:flex">
				<div className="h-1 w-full overflow-hidden rounded-full bg-muted">
					<div className="h-full rounded-full bg-foreground" style={{ width: `${percent}%` }} />
				</div>
				<div
					aria-hidden
					className="pointer-events-none absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-primary opacity-0 shadow-sm transition-opacity duration-150 group-hover/volume:opacity-100 group-focus-within/volume:opacity-100"
					style={{ left: `${percent}%` }}
				/>
			</div>
		</div>
	)
}
