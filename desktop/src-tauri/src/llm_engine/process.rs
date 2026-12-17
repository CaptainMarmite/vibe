//! One running `llama-server`: started hidden on a free loopback port with a random key, tied to
//! the app so it never outlives it (a Windows job object kills it even if the app crashes), and
//! ready once `/health` answers `ok`.

use super::discover::{EngineModel, ServerBinary};
use eyre::{bail, Context, Result};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

#[cfg_attr(not(windows), allow(dead_code))]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Loading a big model from a slow disk can take minutes; Galeon waits seven.
const LOAD_TIMEOUT: Duration = Duration::from_secs(420);
const POLL: Duration = Duration::from_millis(500);

pub struct EngineProcess {
    child: Child,
    pub port: u16,
    pub api_key: String,
    pub model_id: String,
    pub context_tokens: u32,
    #[cfg(windows)]
    _job: Option<job::Job>,
}

/// The command line, kept apart so a test can read it.
pub fn arguments(model_path: &Path, port: u16, api_key: &str, context_tokens: u32) -> Vec<String> {
    vec![
        "-m".into(),
        model_path.to_string_lossy().into_owned(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "--api-key".into(),
        api_key.into(),
        // Every layer on the graphics card.
        "-ngl".into(),
        "999".into(),
        "-c".into(),
        context_tokens.to_string(),
        // The model's own chat template, as LM Studio uses it.
        "--jinja".into(),
        // Never reach the network, not even for a model id.
        "--offline".into(),
        "--no-mmproj".into(),
    ]
}

fn free_port() -> Result<u16> {
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).context("no free local port")?;
    Ok(listener.local_addr()?.port())
}

impl EngineProcess {
    pub fn spawn(server: &ServerBinary, model: &EngineModel, context_tokens: u32, log_path: &Path) -> Result<Self> {
        let port = free_port()?;
        let api_key = crate::ffmpeg::random_string(32);
        let mut path_var = std::ffi::OsString::new();
        for dir in &server.library_dirs {
            path_var.push(dir.as_os_str());
            path_var.push(if cfg!(windows) { ";" } else { ":" });
        }
        path_var.push(std::env::var_os("PATH").unwrap_or_default());

        let log = std::fs::File::create(log_path).with_context(|| format!("cannot write {}", log_path.display()))?;
        let mut command = Command::new(&server.path);
        command
            .args(arguments(&model.path, port, &api_key, context_tokens))
            .env("PATH", path_var)
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        if let Some(dir) = server.path.parent() {
            command.current_dir(dir);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        tracing::info!(server = %server.path.display(), model = %model.id, context_tokens, "starting the built-in AI engine");
        let child = command
            .spawn()
            .with_context(|| format!("cannot start {}", server.path.display()))?;
        #[cfg(windows)]
        let job = job::Job::kill_on_close(&child)
            .inspect_err(|error| tracing::warn!("the engine is not tied to the app: {error}"))
            .ok();
        Ok(Self {
            child,
            port,
            api_key,
            model_id: model.id.clone(),
            context_tokens,
            #[cfg(windows)]
            _job: job,
        })
    }

    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    pub fn is_alive(&mut self) -> bool {
        matches!(self.child.try_wait(), Ok(None))
    }

    /// Wait for `/health` to say `ok`, or for the process to die, or for the timeout.
    pub async fn wait_ready(&mut self) -> Result<()> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(3))
            .build()?;
        let url = format!("{}/health", self.base_url());
        let deadline = Instant::now() + LOAD_TIMEOUT;
        while Instant::now() < deadline {
            if let Ok(Some(status)) = self.child.try_wait() {
                bail!("the engine stopped while loading the model ({status})");
            }
            if let Ok(response) = client.get(&url).bearer_auth(&self.api_key).send().await {
                if response.status().is_success() {
                    let body: serde_json::Value = response.json().await.unwrap_or_default();
                    if body["status"] == "ok" {
                        return Ok(());
                    }
                }
            }
            tokio::time::sleep(POLL).await;
        }
        bail!("the model took more than {} minutes to load", LOAD_TIMEOUT.as_secs() / 60)
    }

    pub fn kill(&mut self) {
        if self.is_alive() {
            tracing::info!(model = %self.model_id, "stopping the built-in AI engine");
            let _ = self.child.kill();
        }
        let _ = self.child.wait();
    }
}

impl Drop for EngineProcess {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(windows)]
mod job {
    //! `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: when the app's last handle to the job closes, which
    //! Windows does for us when the app exits or crashes, every process in it is killed.
    use eyre::Result;
    use std::os::windows::io::AsRawHandle;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE};
    use windows::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };

    pub struct Job(isize);

    impl Job {
        pub fn kill_on_close(child: &std::process::Child) -> Result<Self> {
            unsafe {
                let handle = CreateJobObjectW(None, PCWSTR::null())?;
                let job = Job(handle.0 as isize);
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )?;
                AssignProcessToJobObject(handle, HANDLE(child.as_raw_handle() as _))?;
                Ok(job)
            }
        }
    }

    impl Drop for Job {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(HANDLE(self.0 as _));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_engine_is_local_only_and_fully_on_the_gpu() {
        let args = arguments(Path::new("/models/a.gguf"), 4321, "secret", 24576).join(" ");
        assert!(args.contains("--host 127.0.0.1 --port 4321 --api-key secret"));
        assert!(args.contains("-ngl 999 -c 24576 --jinja --offline"));
    }

    #[test]
    fn free_ports_are_real_ports() {
        assert!(free_port().unwrap() > 0);
    }
}
