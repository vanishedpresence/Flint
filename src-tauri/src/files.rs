//! The Windows file chooser. Web file inputs do not work reliably inside Flint,
//! so every import goes through here.

use base64::Engine;
use std::path::Path;

const MAX_BYTES: u64 = 60 * 1024 * 1024;

fn extensions(kind: &str) -> &'static [&'static str] {
    match kind {
        "audio" => &["mp3", "ogg", "wav", "flac", "m4a"],
        "image" => &["png", "jpg", "jpeg", "webp", "bmp", "gif"],
        "media" => &["gif", "png", "jpg", "jpeg", "webp", "bmp", "mp4", "webm", "mov"],
        "font" => &["ttf", "otf"],
        "json" => &["json"],
        "replace" => &[
            "png", "jpg", "jpeg", "webp", "mp3", "ogg", "wav", "ttf", "otf", "obj", "mesh", "ktx",
            "ktx2", "rbxm", "rbxmx", "json", "mp4", "webm",
        ],
        _ => &[],
    }
}

#[tauri::command]
pub async fn pick_files(kind: String, multiple: bool) -> Vec<String> {
    #[cfg(windows)]
    {
        let dialog = rfd::AsyncFileDialog::new().add_filter("Files", extensions(&kind));
        let picked = if multiple {
            dialog.pick_files().await.unwrap_or_default()
        } else {
            dialog.pick_file().await.into_iter().collect()
        };
        picked
            .iter()
            .map(|file| file.path().to_string_lossy().into_owned())
            .collect()
    }
    #[cfg(not(windows))]
    {
        let _ = (kind, multiple);
        Vec::new()
    }
}

/// Returns a chosen file as base64, for previews and processing.
#[tauri::command]
pub fn read_picked_file(path: String) -> Result<String, String> {
    let path = Path::new(&path);
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let known = ["audio", "image", "media", "font", "json"]
        .iter()
        .any(|kind| extensions(kind).contains(&extension.as_str()));
    if !known {
        return Err("That file type is not supported.".into());
    }
    let size = std::fs::metadata(path)
        .map_err(|_| "The file could not be found.".to_string())?
        .len();
    if size > MAX_BYTES {
        return Err("Choose a file under 60 MB.".into());
    }
    let bytes = std::fs::read(path).map_err(|e| e.to_string())?;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// The Windows "Save as" window. Returns false if it is cancelled.
#[tauri::command]
pub async fn save_text_file(name: String, contents: String) -> Result<bool, String> {
    #[cfg(windows)]
    {
        let Some(file) = rfd::AsyncFileDialog::new()
            .add_filter("JSON", &["json"])
            .set_file_name(name)
            .save_file()
            .await
        else {
            return Ok(false);
        };
        std::fs::write(file.path(), contents).map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(windows))]
    {
        let _ = (name, contents);
        Err("Saving is only supported on Windows.".into())
    }
}
