//! Free memory on the NVIDIA card, read with `nvidia-smi` before a model is loaded so a model
//! that cannot fit fails with a clear sentence instead of a crash halfway through loading.

use serde::Serialize;
use std::process::Command;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuMemory {
    pub name: String,
    pub free_mb: u64,
    pub total_mb: u64,
}

/// Room kept beside the model file for the context and llama.cpp's buffers.
pub const HEADROOM_MB: u64 = 2048;

/// `None` when there is no NVIDIA driver (the check is then skipped, not failed).
pub fn query() -> Option<GpuMemory> {
    let mut command = Command::new("nvidia-smi");
    command.args(["--query-gpu=memory.free,memory.total,name", "--format=csv,noheader,nounits"]);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(super::process::CREATE_NO_WINDOW);
    }
    let output = command.output().ok()?;
    if !output.status.success() {
        return None;
    }
    parse(&String::from_utf8_lossy(&output.stdout))
}

/// First card of `nvidia-smi`'s CSV: `30123, 32607, NVIDIA GeForce RTX 5090`.
pub fn parse(text: &str) -> Option<GpuMemory> {
    let line = text.lines().find(|line| !line.trim().is_empty())?;
    let mut parts = line.splitn(3, ',').map(str::trim);
    let free_mb = parts.next()?.parse().ok()?;
    let total_mb = parts.next()?.parse().ok()?;
    let name = parts.next().unwrap_or_default().to_string();
    Some(GpuMemory { name, free_mb, total_mb })
}

/// The megabytes a model needs: its file plus [`HEADROOM_MB`].
pub fn needed_mb(model_bytes: u64) -> u64 {
    model_bytes.div_ceil(1024 * 1024) + HEADROOM_MB
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_first_card() {
        let gpu = parse("30123, 32607, NVIDIA GeForce RTX 5090\n1000, 8000, Other\n").unwrap();
        assert_eq!(
            gpu,
            GpuMemory {
                name: "NVIDIA GeForce RTX 5090".into(),
                free_mb: 30123,
                total_mb: 32607
            }
        );
    }

    #[test]
    fn garbage_is_no_answer() {
        assert_eq!(parse(""), None);
        assert_eq!(parse("[N/A], [N/A], card"), None);
    }

    #[test]
    fn a_model_needs_its_size_plus_headroom() {
        assert_eq!(needed_mb(12 * 1024 * 1024 * 1024), 12 * 1024 + HEADROOM_MB);
    }
}
