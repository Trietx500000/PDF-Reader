use ort::session::Session;
use sha2::{Digest, Sha256};
use std::fs::File;
use std::io::Read;
use std::net::{IpAddr, ToSocketAddrs};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, Url};

const MAX_ENDPOINT_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;
const OCR_SESSION_IDLE_TIMEOUT: Duration = Duration::from_secs(300);

static SHARED_ORT_ENV: Mutex<Option<ort::environment::Environment>> = Mutex::new(None);

pub fn with_ort_env<F, R>(runtime_path: &Path, f: F) -> Result<R, String>
where
    F: FnOnce(&ort::environment::Environment) -> Result<R, String>,
{
    let mut env_guard = SHARED_ORT_ENV.lock().unwrap_or_else(|e| e.into_inner());
    if env_guard.is_none() {
        let env = ort::init_from(runtime_path)
            .map_err(|e| format!("Failed loading ONNX Runtime ({}): {}", runtime_path.display(), e))?
            .with_name("folio-ocr")
            .build()
            .map_err(|e| format!("Failed initializing ONNX Runtime environment: {}", e))?;
        *env_guard = Some(env);
    }
    f(env_guard.as_ref().expect("env initialized"))
}

pub fn build_ort_session(
    env: &ort::environment::Environment,
    model_path: &Path,
) -> Result<Session, String> {
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(4, 8))
        .unwrap_or(4);
    let mut builder = Session::builder(env)
        .map_err(|e| format!("Failed creating ONNX session builder: {}", e))?;
    builder = builder
        .with_optimization_level(ort::session::builder::GraphOptimizationLevel::All)
        .map_err(|e| format!("Failed configuring ONNX graph optimization level: {}", e))?
        .with_intra_threads(threads)
        .map_err(|e| format!("Failed configuring ONNX intra threads: {}", e))?;
    builder
        .commit_from_file(model_path)
        .map_err(|e| format!("Failed loading ONNX model ({}): {}", model_path.display(), e))
}

pub struct IdleSessionSlot<T> {
    pub loaded: Option<T>,
    pub generation: u64,
}

impl<T> Default for IdleSessionSlot<T> {
    fn default() -> Self {
        Self {
            loaded: None,
            generation: 0,
        }
    }
}

#[derive(Default)]
struct IdleWatcherState {
    generation: u64,
    watcher_running: bool,
}

pub struct IdleSessionCache<T: Send + 'static> {
    pub inner: Arc<Mutex<IdleSessionSlot<T>>>,
    idle: Arc<(Mutex<IdleWatcherState>, Condvar)>,
}

impl<T: Send + 'static> Clone for IdleSessionCache<T> {
    fn clone(&self) -> Self {
        Self {
            inner: Arc::clone(&self.inner),
            idle: Arc::clone(&self.idle),
        }
    }
}

impl<T: Send + 'static> Default for IdleSessionCache<T> {
    fn default() -> Self {
        Self {
            inner: Arc::new(Mutex::new(IdleSessionSlot::default())),
            idle: Arc::new((Mutex::new(IdleWatcherState::default()), Condvar::new())),
        }
    }
}

impl<T: Send + 'static> IdleSessionCache<T> {
    pub fn schedule_idle_unload(&self, generation: u64) {
        let (lock, cvar) = &*self.idle;
        let should_spawn = {
            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
            st.generation = generation;
            if st.watcher_running {
                cvar.notify_one();
                false
            } else {
                st.watcher_running = true;
                true
            }
        };
        if !should_spawn {
            return;
        }
        let inner = Arc::clone(&self.inner);
        let idle = Arc::clone(&self.idle);
        std::thread::spawn(move || {
            let (lock, cvar) = &*idle;
            loop {
                let target_gen = {
                    let st = lock.lock().unwrap_or_else(|e| e.into_inner());
                    st.generation
                };
                let timed_out = {
                    let guard = lock.lock().unwrap_or_else(|e| e.into_inner());
                    let (guard, wait_res) = cvar
                        .wait_timeout_while(guard, OCR_SESSION_IDLE_TIMEOUT, |st| {
                            st.generation == target_gen
                        })
                        .unwrap_or_else(|e| e.into_inner());
                    wait_res.timed_out() && guard.generation == target_gen
                };
                if timed_out {
                    if let Ok(mut eng) = inner.try_lock() {
                        if eng.generation == target_gen {
                            eng.loaded = None;
                            let mut st = lock.lock().unwrap_or_else(|e| e.into_inner());
                            if st.generation == target_gen {
                                st.watcher_running = false;
                                break;
                            }
                        }
                    }
                }
            }
        });
    }
}

pub fn runtime_lib_filename() -> &'static str {
    if cfg!(target_os = "windows") {
        "onnxruntime.dll"
    } else if cfg!(target_os = "macos") {
        "libonnxruntime.dylib"
    } else {
        "libonnxruntime.so"
    }
}

pub fn runtime_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("models")
        .join("runtime"))
}

pub fn resolve_runtime_library(app: &AppHandle, custom_runtime: Option<&str>) -> Option<PathBuf> {
    if let Some(raw) = custom_runtime.map(str::trim).filter(|s| !s.is_empty()) {
        let p = PathBuf::from(raw);
        let lossy = p.to_string_lossy();
        let has_parent_dir = p.components().any(|c| matches!(c, Component::ParentDir));
        if !lossy.starts_with("\\\\") && !lossy.starts_with("//") && !has_parent_dir && p.is_file() {
            return Some(p);
        }
    }

    let file_name = runtime_lib_filename();
    if let Ok(rdir) = runtime_dir(app) {
        let managed = rdir.join(file_name);
        if managed.is_file() {
            return Some(managed);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            let sibling = parent.join(file_name);
            if sibling.is_file() {
                return Some(sibling);
            }
        }
    }

    if let Ok(env_path) = std::env::var("ORT_DYLIB_PATH") {
        let p = PathBuf::from(env_path);
        if p.is_file() {
            return Some(p);
        }
    }

    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let cand = dir.join(file_name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }

    None
}

pub fn compute_file_sha256_hex(path: &Path) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 65_536];
    loop {
        let n = file.read(&mut buf).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{:02x}", b);
    }
    Ok(hex)
}

pub fn decode_base64_str(input: &str) -> Result<Vec<u8>, String> {
    let mut out = Vec::with_capacity((input.len() * 3) / 4);
    let mut val = 0u32;
    let mut bits = -8i32;

    for &b in input.as_bytes() {
        if b.is_ascii_whitespace() {
            continue;
        }
        if b == b'=' {
            break;
        }
        let digit = match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            b'/' => 63,
            _ => return Err("Invalid base64 byte".to_string()),
        };
        val = (val << 6) | digit;
        bits += 6;
        if bits >= 0 {
            out.push(((val >> bits) & 0xff) as u8);
            bits -= 8;
        }
    }
    Ok(out)
}

fn is_blocked_endpoint_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_unspecified() || v4.is_link_local() || v4.is_multicast(),
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return mapped.is_unspecified()
                    || mapped.is_link_local()
                    || mapped.is_multicast();
            }
            let seg0 = v6.segments()[0];
            let is_link_local = (seg0 & 0xffc0) == 0xfe80;
            v6.is_unspecified() || v6.is_multicast() || is_link_local
        }
    }
}

pub fn validate_endpoint_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let parsed = Url::parse(trimmed).map_err(|_| "Invalid OCR endpoint URL".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Endpoint URL must start with http:// or https://".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Endpoint URL cannot contain embedded credentials".to_string());
    }
    let Some(host_raw) = parsed.host_str() else {
        return Err("Endpoint URL must include a host".to_string());
    };
    let host_lower = host_raw.trim_matches(['[', ']']).to_ascii_lowercase();
    if host_lower.is_empty()
        || host_lower == "metadata.google.internal"
        || host_lower == "metadata.goog"
        || host_lower.ends_with(".metadata.google.internal")
    {
        return Err("Endpoint host is blocked for security".to_string());
    }
    if let Ok(ip) = host_lower.parse::<IpAddr>() {
        if is_blocked_endpoint_ip(ip) {
            return Err(
                "Endpoint IP address is blocked (link-local/unspecified/multicast)".to_string(),
            );
        }
    } else if let Some(port) = parsed.port_or_known_default() {
        if let Ok(addrs) = (host_lower.as_str(), port).to_socket_addrs() {
            for addr in addrs {
                if is_blocked_endpoint_ip(addr.ip()) {
                    return Err("Endpoint resolves to a blocked IP address".to_string());
                }
            }
        }
    }
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

pub fn build_http_agent(connect_secs: u64, read_secs: u64, redirects: u32) -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(connect_secs))
        .timeout_read(Duration::from_secs(read_secs))
        .redirects(redirects)
        .build()
}

pub fn read_bounded_response_string(resp: ureq::Response) -> Result<String, String> {
    let mut limited = resp.into_reader().take(MAX_ENDPOINT_RESPONSE_BYTES + 1);
    let mut bytes = Vec::new();
    limited
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Failed reading endpoint response: {}", e))?;
    if bytes.len() as u64 > MAX_ENDPOINT_RESPONSE_BYTES {
        return Err("OCR endpoint response exceeded 2 MB safety limit".to_string());
    }
    String::from_utf8(bytes).map_err(|_| "OCR endpoint returned non-UTF-8 response".to_string())
}
