import { useId } from 'react'
import { cn } from '~/lib/style'

/** A four-pointed star with curved sides, centred in a 24×24 box. */
function starPath(cx: number, cy: number, r: number) {
	const k = r * 0.16
	return [
		`M${cx} ${cy - r}`,
		`C${cx + k} ${cy - k} ${cx + k} ${cy - k} ${cx + r} ${cy}`,
		`C${cx + k} ${cy + k} ${cx + k} ${cy + k} ${cx} ${cy + r}`,
		`C${cx - k} ${cy + k} ${cx - k} ${cy + k} ${cx - r} ${cy}`,
		`C${cx - k} ${cy - k} ${cx - k} ${cy - k} ${cx} ${cy - r}`,
		'Z',
	].join(' ')
}

/**
 * The AI mark: a gold star with a soft halo and a small sparkle, drawn like Griffon's. `tone="light"`
 * is the version that sits on a gold button, pale with a dark gold outline so it still stands out.
 */
export function GoldStar({ className, tone = 'gold', title }: { className?: string; tone?: 'gold' | 'light'; title?: string }) {
	const id = useId().replace(/:/g, '')
	const fill = `gold-star-fill-${id}`
	const halo = `gold-star-halo-${id}`
	const light = tone === 'light'

	return (
		<svg
			viewBox="0 0 24 24"
			role={title ? 'img' : undefined}
			aria-label={title}
			aria-hidden={title ? undefined : true}
			className={cn('h-4 w-4 shrink-0 overflow-visible', className)}>
			<defs>
				<linearGradient id={fill} x1="0" y1="0" x2="1" y2="1">
					{light ? (
						<>
							<stop offset="0" stopColor="#ffffff" />
							<stop offset="0.55" stopColor="#fff6cc" />
							<stop offset="1" stopColor="#ffe27a" />
						</>
					) : (
						<>
							<stop offset="0" stopColor="#fff2b0" />
							<stop offset="0.45" stopColor="#e6b422" />
							<stop offset="1" stopColor="#946200" />
						</>
					)}
				</linearGradient>
				<radialGradient id={halo}>
					<stop offset="0" stopColor={light ? '#ffffff' : '#e6b422'} stopOpacity={light ? 0.55 : 0.4} />
					<stop offset="1" stopColor={light ? '#ffffff' : '#e6b422'} stopOpacity="0" />
				</radialGradient>
			</defs>
			<circle cx="11" cy="13" r="10.5" fill={`url(#${halo})`} />
			<path
				d={starPath(11, 13, 9.5)}
				fill={`url(#${fill})`}
				stroke={light ? '#7a5200' : '#946200'}
				strokeOpacity={light ? 0.75 : 0.55}
				strokeWidth="0.9"
				strokeLinejoin="round"
			/>
			<path
				d={starPath(19.5, 4.5, 3.6)}
				fill={`url(#${fill})`}
				stroke={light ? '#7a5200' : '#946200'}
				strokeOpacity={light ? 0.75 : 0.55}
				strokeWidth="0.6"
				strokeLinejoin="round"
			/>
			<circle cx="11" cy="13" r="1.6" fill="#fffef0" opacity="0.85" />
		</svg>
	)
}
