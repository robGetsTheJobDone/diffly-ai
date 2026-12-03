//! Locates a shared libnode + headers, compiles the C++ shim, and links it.
//!
//! Resolution order for the Node prefix (dir containing `include/node` and `lib/`):
//!   1. $DIFFLY_NODE_PREFIX
//!   2. the prefix of the `node` on PATH (works with Homebrew's node, which is built --shared)

use std::{env, path::PathBuf, process::Command};

fn node_eval(expr: &str) -> String {
    let out = Command::new("node")
        .args(["-p", expr])
        .output()
        .expect("`node` not found on PATH; set DIFFLY_NODE_PREFIX");
    String::from_utf8(out.stdout).unwrap().trim().to_string()
}

fn main() {
    println!("cargo:rerun-if-env-changed=DIFFLY_NODE_PREFIX");
    println!("cargo:rerun-if-changed=cpp/shim.cc");

    let prefix = env::var("DIFFLY_NODE_PREFIX")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(node_eval(
                "require('path').resolve(require('fs').realpathSync(process.execPath), '../..')",
            ))
        });
    let modules = node_eval("process.versions.modules");
    let include = prefix.join("include/node");
    let lib = prefix.join("lib");

    assert!(
        include.join("node.h").exists(),
        "no node.h under {}",
        include.display()
    );

    cc::Build::new()
        .cpp(true)
        .std("c++20")
        .file("cpp/shim.cc")
        .include(&include)
        .flag_if_supported("-Wno-unused-parameter")
        .compile("diffly_node_shim");

    println!("cargo:rustc-link-search=native={}", lib.display());
    // Homebrew ships libnode.<ABI>.dylib (no unversioned symlink); Linux distros ship libnode.so.<ABI>.
    if cfg!(target_os = "macos") {
        println!("cargo:rustc-link-lib=dylib=node.{modules}");
    } else {
        println!("cargo:rustc-link-lib=dylib=node");
    }
    // Let binaries find libnode at runtime without DYLD_LIBRARY_PATH.
    println!("cargo:rustc-link-arg=-Wl,-rpath,{}", lib.display());
}
