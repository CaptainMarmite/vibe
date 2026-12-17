import { useCallback, useEffect, useState } from 'react'
import { RefreshCw, Share2, Square } from 'lucide-react'
import { m } from '~/paraglide/messages.js'
import {
	engineModels,
	engineStatus,
	gigabytes,
	lmStudioLoadedModel,
	lmstudioBaseUrl,
	stopEngine,
	type AiConnection,
	type EngineModel,
	type EngineStatus,
} from '~/lib/ai'
import { Button } from '~/components/ui/button'
import { Spinner } from '~/components/ui/spinner'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { IconAction, SettingsRow, rowControlClass } from './shared'

/** The lightest original model: the safest first pick on any card. */
function firstPick(models: EngineModel[]) {
	const odd = (model: EngineModel) => /uncensored|abliterated/i.test(model.id)
	return [...models].sort((a, b) => Number(odd(a)) - Number(odd(b)) || a.sizeBytes - b.sizeBytes)[0]?.id ?? ''
}

/**
 * The built-in engine's rows: which llama.cpp it found, which model to run, whether it is loaded,
 * and "Share the model" to use the copy LM Studio already holds instead of loading a second one.
 */
export function IntegratedEngineFields({ connection, setConnection }: { connection: AiConnection; setConnection: (patch: Partial<AiConnection>) => void }) {
	const [status, setStatus] = useState<EngineStatus | null>(null)
	const [models, setModels] = useState<EngineModel[] | null>(null)
	const [shared, setShared] = useState('')
	const [loading, setLoading] = useState(false)

	const refresh = useCallback(async () => {
		setLoading(true)
		try {
			const [nextStatus, nextModels, loaded] = await Promise.all([engineStatus(), engineModels(), lmStudioLoadedModel(lmstudioBaseUrl(connection))])
			setStatus(nextStatus)
			setModels(nextModels)
			setShared(loaded)
			if (nextModels.length > 0 && !nextModels.some((model) => model.id === connection.model)) {
				setConnection({ model: firstPick(nextModels) })
			}
		} catch (error) {
			console.error('built-in engine status failed', error)
		} finally {
			setLoading(false)
		}
	}, [connection.model, connection.lmstudioBaseUrl])

	useEffect(() => {
		void refresh()
	}, [])

	const program = !status
		? ''
		: !status.server
			? m.engineMissing()
			: status.server.origin.kind === 'lmStudio'
				? m.engineFromLmStudio({ version: status.server.origin.version })
				: m.engineFromApp()
	const running = status?.running
	const gpu = status?.gpu

	async function share() {
		if (!shared) return
		await stopEngine().catch(() => undefined)
		setConnection({ platform: 'lmstudio', model: shared })
	}

	return (
		<>
			<SettingsRow label={m.engineProgram()} description={<span className={status && !status.server ? 'text-destructive' : ''}>{program}</span>}>
				<IconAction label={m.aiDetectModels()} icon={loading ? <Spinner className="h-3.5 w-3.5" /> : <RefreshCw />} onClick={() => void refresh()} />
			</SettingsRow>
			<SettingsRow
				label={m.llmModel()}
				description={
					models !== null && models.length === 0 ? (
						<span className="text-destructive">{m.engineNoModels()}</span>
					) : (
						m.engineModelInfo({ folder: status?.modelsDir ?? '~/.lmstudio/models' })
					)
				}>
				<Select value={connection.model || undefined} onValueChange={(model) => setConnection({ model })}>
					<SelectTrigger className={`w-64 ${rowControlClass}`}>
						<SelectValue placeholder={m.engineChooseModel()} />
					</SelectTrigger>
					<SelectContent>
						{(models ?? []).map((model) => (
							<SelectItem key={model.id} value={model.id}>
								{model.name} · {gigabytes(model.sizeBytes)} GB
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</SettingsRow>
			<SettingsRow
				label={m.engineState()}
				description={
					<>
						{running ? m.engineRunning({ model: running.model.split('/').pop() ?? running.model }) : m.engineStopped()}
						{gpu && (
							<span className="block">
								{m.engineGpu({ name: gpu.name, free: (gpu.freeMb / 1024).toFixed(1), total: (gpu.totalMb / 1024).toFixed(1) })}
							</span>
						)}
					</>
				}>
				{running && (
					<Button variant="outline" size="sm" className="rounded-lg" onClick={() => void stopEngine().then(refresh)}>
						<Square className="h-3.5 w-3.5" />
						{m.engineStop()}
					</Button>
				)}
			</SettingsRow>
			<SettingsRow label={m.engineShare()} description={shared ? m.engineShareInfo({ model: shared }) : m.engineShareNone()}>
				<Button variant="outline" size="sm" className="rounded-lg" disabled={!shared} onClick={() => void share()}>
					<Share2 className="h-3.5 w-3.5" />
					{m.engineShare()}
				</Button>
			</SettingsRow>
		</>
	)
}
