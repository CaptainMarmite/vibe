//! Where the built-in engine finds its program and its models. Nothing is downloaded: the
//! program is llama.cpp's `llama-server`, from the app's own `moteurs\llama.cpp` folder or the
//! CUDA build LM Studio already installed, and the models are the `.gguf` files in LM Studio's
//! models folder.

use serde::Serialize;
use std::path::{Path, PathBuf};

#[cfg(windows)]
pub const SERVER_EXE: &str = "llama-server.exe";
#[cfg(not(windows))]
pub const SERVER_EXE: &str = "llama-server";

/// The program to run, the folders its libraries live in (added to `PATH`), and where it came from.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerBinary {
    pub path: PathBuf,
    pub library_dirs: Vec<PathBuf>,
    pub origin: Origin,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Origin {
    /// `moteurs/llama.cpp` beside the app, or one level up so it survives a new `vibe-app-N` folder.
    AppFolder,
    /// The llama.cpp backend LM Studio installed, with its version.
    LmStudio { version: String },
}

/// One model the engine can load.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineModel {
    /// Path relative to the models folder, with `/`: `publisher/repo/file.gguf`.
    pub id: String,
    /// The file name without the extension or the split suffix.
    pub name: String,
    /// All the parts of a split model together.
    pub size_bytes: u64,
    #[serde(skip)]
    pub path: PathBuf,
}

pub fn lmstudio_home(home: &Path) -> PathBuf {
    home.join(".lmstudio")
}

/// The app's own copy first, then LM Studio's CUDA build (newest CUDA major, then newest
/// version). `None` when neither exists.
pub fn find_server(app_dir: Option<&Path>, home: &Path) -> Option<ServerBinary> {
    if let Some(dir) = app_dir {
        for base in [Some(dir), dir.parent()].into_iter().flatten() {
            let folder = base.join("moteurs").join("llama.cpp");
            if folder.join(SERVER_EXE).is_file() {
                return Some(ServerBinary {
                    path: folder.join(SERVER_EXE),
                    library_dirs: vec![folder],
                    origin: Origin::AppFolder,
                });
            }
        }
    }
    find_lmstudio_backend(&lmstudio_home(home).join("extensions").join("backends"))
}

fn find_lmstudio_backend(backends: &Path) -> Option<ServerBinary> {
    let entries = std::fs::read_dir(backends).ok()?;
    let mut found: Vec<(u32, Vec<u32>, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            let (cuda, version) = parse_backend_name(&name)?;
            let dir = entry.path();
            dir.join(SERVER_EXE).is_file().then_some((cuda, version, dir))
        })
        .collect();
    found.sort();
    let (_, version, dir) = found.pop()?;
    let mut library_dirs = vec![dir.clone()];
    // The CUDA runtime DLLs ship as separate "vendor" packages that the manifest names.
    if let Ok(text) = std::fs::read_to_string(dir.join("backend-manifest.json")) {
        if let Ok(manifest) = serde_json::from_str::<serde_json::Value>(&text) {
            for name in manifest["vendor_lib_package_names"].as_array().into_iter().flatten() {
                if let Some(name) = name.as_str() {
                    library_dirs.push(backends.join("vendor").join(name));
                }
            }
        }
    }
    Some(ServerBinary {
        path: dir.join(SERVER_EXE),
        library_dirs,
        origin: Origin::LmStudio {
            version: version.iter().map(u32::to_string).collect::<Vec<_>>().join("."),
        },
    })
}

/// `llama.cpp-win-x86_64-nvidia-cuda13-1.52.1` → (13, [1, 52, 1]). Only NVIDIA CUDA builds:
/// the engine is meant for the graphics card.
pub fn parse_backend_name(name: &str) -> Option<(u32, Vec<u32>)> {
    let rest = name.strip_prefix("llama.cpp-")?;
    let at = rest.find("-nvidia-cuda")?;
    let after = &rest[at + "-nvidia-cuda".len()..];
    let (cuda, version) = after.split_once('-')?;
    let cuda: u32 = cuda.parse().ok()?;
    let version: Vec<u32> = version.split('.').map(|part| part.parse().ok()).collect::<Option<_>>()?;
    (!version.is_empty()).then_some((cuda, version))
}

/// Not a chat model: vision projectors, draft and multi-token-prediction helpers, embeddings.
fn is_helper(file_name: &str) -> bool {
    let lower = file_name.to_lowercase();
    lower.starts_with("mmproj")
        || lower.contains("fastmtp")
        || lower.contains("embed")
        || ["-draft", "_draft", ".draft"].iter().any(|tag| lower.contains(tag))
}

/// `name-00001-of-00003.gguf` → Some((1, 3, "name")).
fn split_part(file_name: &str) -> Option<(u32, u32, &str)> {
    let stem = file_name.strip_suffix(".gguf").or_else(|| file_name.strip_suffix(".GGUF"))?;
    let (rest, total) = stem.rsplit_once("-of-")?;
    let (base, part) = rest.rsplit_once('-')?;
    if part.len() != 5 || total.len() != 5 {
        return None;
    }
    Some((part.parse().ok()?, total.parse().ok()?, base))
}

pub fn scan_models(models_dir: &Path) -> Vec<EngineModel> {
    let mut files = Vec::new();
    collect_gguf(models_dir, 0, &mut files);
    files.sort();
    let mut models = Vec::new();
    for path in &files {
        let file_name = path.file_name().unwrap_or_default().to_string_lossy().to_string();
        if is_helper(&file_name) {
            continue;
        }
        let (name, size_bytes) = match split_part(&file_name) {
            Some((1, total, base)) => {
                let parent = path.parent().unwrap_or(models_dir);
                let size = (1..=total)
                    .map(|part| parent.join(format!("{base}-{part:05}-of-{total:05}.gguf")))
                    .filter_map(|part| std::fs::metadata(part).ok())
                    .map(|meta| meta.len())
                    .sum();
                (base.to_string(), size)
            }
            Some(_) => continue,
            None => (
                file_name.trim_end_matches(".gguf").trim_end_matches(".GGUF").to_string(),
                std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0),
            ),
        };
        let id = path
            .strip_prefix(models_dir)
            .unwrap_or(path)
            .components()
            .map(|part| part.as_os_str().to_string_lossy().to_string())
            .collect::<Vec<_>>()
            .join("/");
        models.push(EngineModel {
            id,
            name,
            size_bytes,
            path: path.clone(),
        });
    }
    models
}

fn collect_gguf(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth > 6 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_gguf(&path, depth + 1, out);
        } else if path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("gguf")) {
            out.push(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A fresh folder under the system temp dir, removed when dropped.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("vibe-llm-test-{}", crate::ffmpeg::random_string(12)));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn touch(path: &Path, bytes: usize) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, vec![0u8; bytes]).unwrap();
    }

    #[test]
    fn backend_names_give_cuda_major_and_version() {
        assert_eq!(
            parse_backend_name("llama.cpp-win-x86_64-nvidia-cuda13-1.52.1"),
            Some((13, vec![1, 52, 1]))
        );
        assert_eq!(parse_backend_name("llama.cpp-win-x86_64-vulkan-avx2-1.52.1"), None);
        assert_eq!(parse_backend_name("vendor"), None);
    }

    #[test]
    fn the_newest_cuda_build_wins_and_brings_its_vendor_libraries() {
        let home = TempDir::new();
        let backends = home.path().join(".lmstudio/extensions/backends");
        for name in [
            "llama.cpp-win-x86_64-nvidia-cuda12-1.60.0",
            "llama.cpp-win-x86_64-nvidia-cuda13-1.9.0",
            "llama.cpp-win-x86_64-nvidia-cuda13-1.52.1",
        ] {
            touch(&backends.join(name).join(SERVER_EXE), 1);
        }
        std::fs::write(
            backends.join("llama.cpp-win-x86_64-nvidia-cuda13-1.52.1/backend-manifest.json"),
            r#"{"vendor_lib_package_names":["win-llama-cuda13-vendor-v2"]}"#,
        )
        .unwrap();
        let found = find_server(None, home.path()).unwrap();
        assert_eq!(
            found.path,
            backends.join("llama.cpp-win-x86_64-nvidia-cuda13-1.52.1").join(SERVER_EXE)
        );
        assert_eq!(found.library_dirs[1], backends.join("vendor/win-llama-cuda13-vendor-v2"));
        assert_eq!(
            found.origin,
            Origin::LmStudio {
                version: "1.52.1".into()
            }
        );
    }

    #[test]
    fn the_apps_own_engine_folder_comes_first_even_one_level_up() {
        let home = TempDir::new();
        touch(
            &home
                .path()
                .join(".lmstudio/extensions/backends/llama.cpp-win-x86_64-nvidia-cuda13-1.0.0")
                .join(SERVER_EXE),
            1,
        );
        let root = TempDir::new();
        let app_dir = root.path().join("vibe-app-30401");
        std::fs::create_dir_all(&app_dir).unwrap();
        touch(&root.path().join("moteurs/llama.cpp").join(SERVER_EXE), 1);
        let found = find_server(Some(&app_dir), home.path()).unwrap();
        assert_eq!(found.origin, Origin::AppFolder);
        assert_eq!(found.path, root.path().join("moteurs/llama.cpp").join(SERVER_EXE));
    }

    #[test]
    fn models_skip_helpers_and_count_every_part_of_a_split_file() {
        let dir = TempDir::new();
        touch(
            &dir.path().join("lmstudio-community/gpt-oss-20b-GGUF/gpt-oss-20b-MXFP4.gguf"),
            10,
        );
        touch(&dir.path().join("unsloth/Big-GGUF/Big-Q4-00001-of-00002.gguf"), 7);
        touch(&dir.path().join("unsloth/Big-GGUF/Big-Q4-00002-of-00002.gguf"), 5);
        touch(&dir.path().join("unsloth/Vision-GGUF/mmproj-F16.gguf"), 3);
        touch(&dir.path().join("nomic/embed/nomic-embed-text-v1.5.Q8_0.gguf"), 3);
        let models = scan_models(dir.path());
        let ids: Vec<_> = models.iter().map(|model| model.id.as_str()).collect();
        assert_eq!(
            ids,
            [
                "lmstudio-community/gpt-oss-20b-GGUF/gpt-oss-20b-MXFP4.gguf",
                "unsloth/Big-GGUF/Big-Q4-00001-of-00002.gguf"
            ]
        );
        assert_eq!(models[1].name, "Big-Q4");
        assert_eq!(models[1].size_bytes, 12);
        assert_eq!(models[0].name, "gpt-oss-20b-MXFP4");
    }

    #[test]
    fn a_missing_models_folder_is_just_empty() {
        assert!(scan_models(Path::new("/does/not/exist")).is_empty());
    }
}
