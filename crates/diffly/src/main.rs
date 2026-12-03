//! `diffly` — single binary that hosts the Diffly server on an embedded Node.js runtime.
//!
//!   diffly serve [--port N] [--host H] [--data DIR]   run the server (UI + API on one port)
//!   diffly run <file.js|file.mjs>                     run any Node program in-process
//!   diffly --version
//!
//! The server entry is `<DIFFLY_HOME>/packages/server/server.mjs` (DIFFLY_HOME defaults to the
//! current directory).

use std::{env, path::PathBuf, process::ExitCode};

use diffly_node::NodeRuntime;

const USAGE: &str = "usage:
  diffly serve [--port N] [--host H] [--data DIR]
  diffly run <file.js|file.mjs>
  diffly --version";

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") => serve(&args[1..]),
        Some("run") if args.len() == 2 => run_file(PathBuf::from(&args[1])),
        Some("--version" | "-V") => {
            println!("diffly {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        _ => {
            eprintln!("{USAGE}");
            ExitCode::from(2)
        }
    }
}

fn serve(flags: &[String]) -> ExitCode {
    let mut it = flags.iter();
    while let Some(flag) = it.next() {
        let var = match flag.as_str() {
            "--port" => "PORT",
            "--host" => "DIFFLY_HOST",
            "--data" => "DIFFLY_DATA_DIR",
            other => {
                eprintln!("unknown flag {other}\n{USAGE}");
                return ExitCode::from(2);
            }
        };
        let Some(value) = it.next() else {
            eprintln!("{flag} needs a value");
            return ExitCode::from(2);
        };
        // Set before Node starts so the embedded runtime's process.env sees it.
        env::set_var(var, value);
    }
    let home = env::var_os("DIFFLY_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    run_file(home.join("packages/server/server.mjs"))
}

fn run_file(path: PathBuf) -> ExitCode {
    let node = match NodeRuntime::new() {
        Ok(n) => n,
        Err(e) => {
            eprintln!("diffly: {e}");
            return ExitCode::FAILURE;
        }
    };
    match node.run_file(&path) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("diffly: {}: {e}", path.display());
            ExitCode::FAILURE
        }
    }
}
