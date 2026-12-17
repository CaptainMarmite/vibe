//! The built-in AI engine: llama.cpp's `llama-server`, started by the app itself on the models
//! LM Studio already downloaded, so a summary needs no other program open. It speaks the OpenAI
//! API, which the webview's summary code already talks to.
//!
//! The webview asks for it with `llm_engine_acquire` before a request and hands it back with
//! `llm_engine_release` after. The engine stops with the app, when another model is asked for,
//! on `llm_engine_stop`, and after [`IDLE_LIMIT`] with nothing asked of it.

mod discover;
mod gpu;
mod process;

use crate::cmd::CommandError;
use discover::{EngineModel, Origin, ServerBinary};
use process::EngineProcess;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};
use tokio::sync::Mutex;

/// The engine stops after this long without a request, to give the graphics card back.
const IDLE_LIMIT: Duration = Duration::from_secs(15 * 60);
const IDLE_CHECK_EVERY: Duration = Duration::from_secs(30);
/// How long to wait for the speech server to drop its model before loading anyway.
const SPEECH_UNLOAD_WAIT: Duration = Duration::from_secs(5);

#[derive(Default)]
pub struct LlmEngine {
    process: Mutex<Option<EngineProcess>>,
    activity: StdMutex<Activity>,
}

struct Activity {
    /// Requests between an acquire and its release: never idle while one runs.
    active: u32,
    last_used: Instant,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            active: 0,
            last_used: Instant::now(),
        }
    }
}

fn error(code: &str, message: impl Into<String>) -> CommandError {
    CommandError {
        code: code.into(),
        message: message.into(),
    }
}

fn home(app: &AppHandle) -> Result<PathBuf, CommandError> {
    app.path().home_dir().map_err(|e| error("internal_error", e.to_string()))
}

fn models_dir(app: &AppHandle) -> Result<PathBuf, CommandError> {
    Ok(discover::lmstudio_home(&home(app)?).join("models"))
}

fn find_server(app: &AppHandle) -> Result<Option<ServerBinary>, CommandError> {
    let exe_dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(PathBuf::from));
    Ok(discover::find_server(exe_dir.as_deref(), &home(app)?))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    path: String,
    origin: Origin,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunningInfo {
    model: String,
    context_tokens: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    server: Option<ServerInfo>,
    models_dir: String,
    running: Option<RunningInfo>,
    gpu: Option<gpu::GpuMemory>,
}

#[tauri::command]
pub async fn llm_engine_status(app: AppHandle, engine: State<'_, LlmEngine>) -> Result<EngineStatus, CommandError> {
    let server = find_server(&app)?.map(|server| ServerInfo {
        path: server.path.to_string_lossy().into_owned(),
        origin: server.origin,
    });
    let running = {
        let mut guard = engine.process.lock().await;
        let alive = guard.as_mut().is_some_and(EngineProcess::is_alive);
        guard.as_ref().filter(|_| alive).map(|process| RunningInfo {
            model: process.model_id.clone(),
            context_tokens: process.context_tokens,
        })
    };
    let gpu = tokio::task::spawn_blocking(gpu::query).await.ok().flatten();
    Ok(EngineStatus {
        server,
        models_dir: models_dir(&app)?.to_string_lossy().into_owned(),
        running,
        gpu,
    })
}

#[tauri::command]
pub async fn llm_engine_models(app: AppHandle) -> Result<Vec<EngineModel>, CommandError> {
    let dir = models_dir(&app)?;
    Ok(tokio::task::spawn_blocking(move || discover::scan_models(&dir))
        .await
        .unwrap_or_default())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    base_url: String,
    api_key: String,
    model: String,
}

/// The engine running `model` with `context_tokens`, started (or restarted on another model)
/// if needed. Pair every successful call with `llm_engine_release`.
#[tauri::command]
pub async fn llm_engine_acquire(
    app: AppHandle,
    engine: State<'_, LlmEngine>,
    model: String,
    context_tokens: u32,
) -> Result<Endpoint, CommandError> {
    let mut guard = engine.process.lock().await;
    let reusable = guard
        .as_mut()
        .is_some_and(|process| process.is_alive() && process.model_id == model && process.context_tokens == context_tokens);
    if !reusable {
        // The old model's memory first, so the check below sees it free.
        guard.take();
        let process = start(&app, &model, context_tokens).await?;
        *guard = Some(process);
    }
    let process = guard.as_ref().expect("engine just started");
    let mut activity = engine.activity.lock().unwrap();
    activity.active += 1;
    activity.last_used = Instant::now();
    Ok(Endpoint {
        base_url: format!("{}/v1", process.base_url()),
        api_key: process.api_key.clone(),
        model: process.model_id.clone(),
    })
}

async fn start(app: &AppHandle, model_id: &str, context_tokens: u32) -> Result<EngineProcess, CommandError> {
    let server = find_server(app)?.ok_or_else(|| {
        error(
            "engine_missing",
            "llama-server introuvable : installe LM Studio (il fournit llama.cpp pour ta carte graphique) ou copie llama.cpp dans un dossier « moteurs\\llama.cpp » à côté de l'appli.",
        )
    })?;
    let models = llm_engine_models(app.clone()).await?;
    if model_id.is_empty() {
        return Err(error(
            "model_missing",
            "Choisis un modèle pour le moteur intégré dans les réglages de l'IA.",
        ));
    }
    let model = models.into_iter().find(|model| model.id == model_id).ok_or_else(|| {
        error(
            "model_missing",
            format!("Le modèle « {model_id} » n'est plus dans le dossier des modèles de LM Studio."),
        )
    })?;

    free_speech_model(app).await;

    if let Some(gpu) = tokio::task::spawn_blocking(gpu::query).await.ok().flatten() {
        let needed = gpu::needed_mb(model.size_bytes);
        if needed > gpu.free_mb {
            return Err(error(
                "gpu_memory",
                format!(
                    "Pas assez de mémoire libre sur la carte graphique : {:.1} Go libres, il en faut environ {:.1}. Décharge le modèle ouvert dans LM Studio (ou utilise « Partager le modèle »), ou choisis un modèle plus léger.",
                    gpu.free_mb as f64 / 1024.0,
                    needed as f64 / 1024.0
                ),
            ));
        }
    }

    let log_path = log_path(app);
    let mut process =
        EngineProcess::spawn(&server, &model, context_tokens, &log_path).map_err(|e| error("engine_start", format!("{e:#}")))?;
    if let Err(e) = process.wait_ready().await {
        process.kill();
        return Err(error("engine_start", format!("{e:#}. Détail dans {}", log_path.display())));
    }
    Ok(process)
}

fn log_path(app: &AppHandle) -> PathBuf {
    app.path()
        .app_log_dir()
        .or_else(|_| app.path().app_config_dir())
        .map(|dir| {
            let _ = std::fs::create_dir_all(&dir);
            dir.join("llama-server.log")
        })
        .unwrap_or_else(|_| std::env::temp_dir().join("llama-server.log"))
}

/// Whisper and the LLM share the graphics card: drop the speech model, which the next
/// transcription loads again by itself.
async fn free_speech_model(app: &AppHandle) {
    let Some(state) = app.try_state::<Mutex<crate::setup::ServerState>>() else {
        return;
    };
    let mut guard = state.lock().await;
    if let Some(process) = guard.process.as_mut() {
        if process.is_alive() {
            process.unload_model(SPEECH_UNLOAD_WAIT).await;
        }
    }
}

#[tauri::command]
pub fn llm_engine_release(engine: State<'_, LlmEngine>) {
    let mut activity = engine.activity.lock().unwrap();
    activity.active = activity.active.saturating_sub(1);
    activity.last_used = Instant::now();
}

#[tauri::command]
pub async fn llm_engine_stop(engine: State<'_, LlmEngine>) -> Result<bool, CommandError> {
    Ok(engine.process.lock().await.take().is_some())
}

/// Stop the engine once nothing has asked for it in [`IDLE_LIMIT`].
pub fn watch_idle(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(IDLE_CHECK_EVERY).await;
            let engine = app.state::<LlmEngine>();
            let idle = {
                let activity = engine.activity.lock().unwrap();
                activity.active == 0 && activity.last_used.elapsed() >= IDLE_LIMIT
            };
            if !idle {
                continue;
            }
            // Busy means a model is loading: that is not idle.
            let stopped = match engine.process.try_lock() {
                Ok(mut guard) => guard.take().is_some(),
                Err(_) => false,
            };
            if stopped {
                tracing::info!("built-in AI engine stopped after {} minutes idle", IDLE_LIMIT.as_secs() / 60);
            }
        }
    });
}

/// On the way out. The Windows job object covers a crash; this covers every other platform.
pub fn shutdown(app: &AppHandle) {
    if let Some(engine) = app.try_state::<LlmEngine>() {
        if let Ok(mut guard) = engine.process.try_lock() {
            guard.take();
        };
    }
}
