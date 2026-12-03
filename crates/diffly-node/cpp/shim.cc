// Thin C ABI over Node's C++ embedder API (doc/api/embedding.md).
#include <node.h>

#include <cstdio>
#include <memory>
#include <string>
#include <vector>

using node::CommonEnvironmentSetup;
using node::Environment;
using node::MultiIsolatePlatform;
using v8::Context;
using v8::HandleScope;
using v8::Isolate;
using v8::Locker;
using v8::MaybeLocal;
using v8::V8;
using v8::Value;

static std::unique_ptr<MultiIsolatePlatform> g_platform;
static std::vector<std::string> g_exec_args;

extern "C" int diffly_node_init() {
  if (g_platform) return 0;
  std::vector<std::string> args = {"diffly"};
  auto result = node::InitializeOncePerProcess(
      args, {node::ProcessInitializationFlags::kNoInitializeV8,
             node::ProcessInitializationFlags::kNoInitializeNodeV8Platform});
  for (const std::string& e : result->errors()) fprintf(stderr, "diffly-node: %s\n", e.c_str());
  if (result->early_return() != 0) return result->exit_code();
  g_exec_args = result->exec_args();

  g_platform = MultiIsolatePlatform::Create(4);
  V8::InitializePlatform(g_platform.get());
  V8::Initialize();
  return 0;
}

// Runs one isolated Node environment to completion (event loop drained).
// main_file != nullptr: behave exactly like `node <main_file>` (CJS/ESM, node_modules, ...).
// otherwise: evaluate `source` as the main script, with a userland `require` rooted at cwd.
static int run(const char* main_file, const char* source) {
  if (!g_platform) return -1;
  std::vector<std::string> args = {"diffly"};
  if (main_file) args.emplace_back(main_file);

  std::vector<std::string> errors;
  std::unique_ptr<CommonEnvironmentSetup> setup =
      CommonEnvironmentSetup::Create(g_platform.get(), &errors, args, g_exec_args);
  if (!setup) {
    for (const std::string& e : errors) fprintf(stderr, "diffly-node: %s\n", e.c_str());
    return 1;
  }

  Isolate* isolate = setup->isolate();
  Environment* env = setup->env();
  int exit_code = 0;
  {
    Locker locker(isolate);
    Isolate::Scope isolate_scope(isolate);
    HandleScope handle_scope(isolate);
    Context::Scope context_scope(setup->context());

    // process.exit() must stop this environment, not kill the host process.
    static thread_local int t_exit = 0;
    t_exit = -1;
    node::SetProcessExitHandler(env, [](Environment* e, int code) {
      t_exit = code;
      node::Stop(e);
    });

    MaybeLocal<Value> ret;
    if (main_file) {
      ret = node::LoadEnvironment(env, node::StartExecutionCallback{});
    } else {
      std::string code =
          "globalThis.require = require('node:module').createRequire(process.cwd() + '/');\n";
      code += source;
      ret = node::LoadEnvironment(env, code.c_str());
    }
    if (ret.IsEmpty()) return 1;  // threw during startup

    exit_code = node::SpinEventLoop(env).FromMaybe(1);
    if (t_exit >= 0) exit_code = t_exit;
    node::Stop(env);
  }
  return exit_code;
}

extern "C" int diffly_node_run_file(const char* path) { return run(path, nullptr); }
extern "C" int diffly_node_run_script(const char* src) { return run(nullptr, src); }
