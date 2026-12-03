//! Embed the real Node.js runtime (V8 + libuv + Node stdlib) in a Rust process.
//!
//! ```no_run
//! let node = diffly_node::NodeRuntime::new()?;
//! node.run_script("console.log('hello from', process.version)")?;
//! node.run_file("./app/index.js")?;
//! # Ok::<(), diffly_node::Error>(())
//! ```
//!
//! Each `run_*` call creates a fresh Node environment (own isolate + event loop),
//! runs it until the event loop drains, and tears it down. Runs are serialized.

use std::{
    ffi::{c_char, c_int, CString},
    fmt,
    path::Path,
    sync::{Mutex, OnceLock},
};

extern "C" {
    fn diffly_node_init() -> c_int;
    fn diffly_node_run_file(path: *const c_char) -> c_int;
    fn diffly_node_run_script(src: *const c_char) -> c_int;
}

#[derive(Debug)]
pub enum Error {
    Init(i32),
    Exit(i32),
    InvalidInput(&'static str),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::Init(c) => write!(f, "node init failed ({c})"),
            Error::Exit(c) => write!(f, "node program exited with code {c}"),
            Error::InvalidInput(m) => write!(f, "{m}"),
        }
    }
}
impl std::error::Error for Error {}

static INIT: OnceLock<i32> = OnceLock::new();
static RUN_LOCK: Mutex<()> = Mutex::new(());

/// Handle to the process-wide embedded Node runtime. Cheap to create; init happens once.
#[derive(Clone, Copy)]
pub struct NodeRuntime(());

impl NodeRuntime {
    pub fn new() -> Result<Self, Error> {
        match *INIT.get_or_init(|| unsafe { diffly_node_init() }) {
            0 => Ok(NodeRuntime(())),
            c => Err(Error::Init(c)),
        }
    }

    /// Like `node <path>`: CommonJS or ESM, resolves node_modules relative to the file.
    pub fn run_file(&self, path: impl AsRef<Path>) -> Result<(), Error> {
        let abs = std::fs::canonicalize(path.as_ref())
            .map_err(|_| Error::InvalidInput("file not found"))?;
        let c = CString::new(abs.to_string_lossy().as_bytes())
            .map_err(|_| Error::InvalidInput("path contains NUL"))?;
        let _g = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        check(unsafe { diffly_node_run_file(c.as_ptr()) })
    }

    /// Evaluate a CommonJS-style script. `require` resolves from the current directory.
    pub fn run_script(&self, source: &str) -> Result<(), Error> {
        let c = CString::new(source).map_err(|_| Error::InvalidInput("source contains NUL"))?;
        let _g = RUN_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        check(unsafe { diffly_node_run_script(c.as_ptr()) })
    }
}

fn check(code: c_int) -> Result<(), Error> {
    if code == 0 {
        Ok(())
    } else {
        Err(Error::Exit(code))
    }
}
