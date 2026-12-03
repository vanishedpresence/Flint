use std::fs;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

/// Animated skybox frame selector based on elapsed wall-clock time and configured FPS.
#[derive(Clone)]
pub struct SkyAnimator {
    frames: Arc<Vec<Vec<u8>>>,
    fps: u32,
    started_at: Instant,
}

impl SkyAnimator {
    pub fn load(base_dir: &Path, local_files: &[String], fps: u32) -> Self {
        let mut loaded = Vec::new();
        for rel in local_files {
            let full = base_dir.join(rel);
            if let Ok(bytes) = fs::read(&full) {
                loaded.push(bytes);
            }
        }
        Self {
            frames: Arc::new(loaded),
            fps: fps.max(1),
            started_at: Instant::now(),
        }
    }

    pub fn frame_count(&self) -> usize {
        self.frames.len()
    }

    pub fn current_frame_bytes(&self) -> Option<&[u8]> {
        if self.frames.is_empty() {
            return None;
        }
        let elapsed = self.started_at.elapsed().as_secs_f64();
        let idx = ((elapsed * self.fps as f64).floor() as usize) % self.frames.len();
        Some(&self.frames[idx])
    }
}
