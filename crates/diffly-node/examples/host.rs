//! cargo run -p diffly-node --example host -- [file.js ...]
use diffly_node::NodeRuntime;

fn main() {
    let node = NodeRuntime::new().expect("init node");
    println!(
        "[rust] host pid {} — node embedded, no child process",
        std::process::id()
    );

    node.run_script(
        "console.log(`[js]   inline script: node ${process.version}, pid ${process.pid}, v8 ${process.versions.v8}`)",
    )
    .expect("script");

    for file in std::env::args().skip(1) {
        println!("[rust] run_file({file})");
        match node.run_file(&file) {
            Ok(()) => println!("[rust] {file} finished OK"),
            Err(e) => println!("[rust] {file} failed: {e}"),
        }
    }

    // process.exit() inside JS must not kill the host.
    let r = node.run_script("setTimeout(() => process.exit(7), 10)");
    println!("[rust] program called process.exit(7) -> {r:?}; host still alive");
}
