// Agent tool loop: the model edits the app (VFS + DB) with tools, then answers in OpenUI Lang
// whose Query()/Mutation() calls hit the functions it just wrote.

import { openuiLibrary, openuiPromptOptions } from "@openuidev/react-ui/genui-lib";

const MAX_STEPS = 25;

const PREAMBLE = `You are Diffly, an AI that builds and evolves a live application for the user.
The application's code lives in a versioned virtual filesystem (VFS); its data lives in a SQLite database.
Use your tools to create or change backend functions and database tables, test them, and then answer with
UI (openui-lang) that reads and writes live data through Query() and Mutation() calls to those functions.
Your FINAL message of each turn must be valid openui-lang only (no prose, no markdown fences). Before tool
calls, emit no text.`;

const RULES = [
  "VFS layout: functions/<name>.mjs (backend functions), migrations/<NNN>_<name>.sql (schema), lib/*.mjs (shared helpers), components/<Name>.tsx (custom UI components).",
  'A function file exports: `export const kind = "query" | "mutation"`, `export const description = "..."`, `export const input = {JSON Schema of args}`, `export const output = {JSON Schema of the returned value}`, and `export default async function (args, { db, fetch, log }) { ... return json }`. input/output schemas feed the app\'s auto-generated OpenAPI spec, so give properties descriptions and mark required fields.',
  "db API: db.all(sql, ...params) → rows, db.get(sql, ...params) → row|undefined, db.run(sql, ...params) → {changes, lastInsertRowid}. Always use ? placeholders, never string-concatenate values.",
  "Functions are ES modules. Import helpers with relative paths (e.g. '../lib/x.mjs'), Node built-ins with 'node:' specifiers, and npm packages by name after installing them with npm_install (e.g. `import Stripe from \"stripe\"`). Read secrets such as API keys from process.env (never hardcode them); if one is missing, return a clear error telling the user which variable to add to .env.",
  "Custom components: only when no built-in component fits (custom visuals, gauges, kanban, maps...). File components/<Name>.tsx (PascalCase, must not reuse a built-in name) with: `import { defineComponent } from \"@openuidev/react-lang\"; import { z } from \"zod/v4\"; export default defineComponent({ name: \"<Name>\", description: \"...\", props: z.object({ ...each prop with .describe() }), component: ({ props }) => <div>...</div> });`. Props must be JSON data; fetch data with Query() in openui-lang and pass it in as props. Use React (hooks allowed), inline styles, and browser-safe npm packages only. After writing, the component is available in your openui-lang output by name, inside Stack or Card.",
  "Schema changes ONLY via a NEW migration file with the next number (e.g. migrations/002_add_email.sql). Applied migrations are immutable. Never DROP or recreate tables that hold user data; use ALTER TABLE / new tables so existing data survives.",
  "Function names must match /^[A-Za-z_][A-Za-z0-9_]*$/ and be descriptive (listCustomers, addCustomer). Query functions return objects such as { rows: [...] } so the UI can pluck columns.",
  "Batch related files into ONE write_files call with a short commit message. After writing, call_function to verify behavior and fix any reported errors before answering.",
  "Read existing files before changing them. Reuse and extend the existing app instead of starting over; the user's data must never be lost.",
  "If the user only asks a question that needs no app change, answer directly in openui-lang without tools.",
  "The app has a real UI: ui/App.tsx (shell: navigation, routing, docked chat), ui/app.css, ui/Chat.tsx (the chat panel itself; you may modify it when asked), and pages/<slug>.tsx (slug = lowercase-dashes). Pages are listed in the nav automatically. A page file: `export const title = \"Customers\"; export const order = 10; export default function Page() { ... }`.",
  "Pages should usually render data with the host runtime: `import { OpenUI } from \"@diffly/runtime\"; export default () => <OpenUI program={`root = Stack([...])\\n...`} />` using Query()/Mutation() against the backend functions, so pages show live data. Other runtime exports: api.call(name, args), ask(text) (sends a message to the chat), useHead(). Pages and ui files may also use React directly, components from components/*, CSS files (import \"./x.css\"), and installed npm packages.",
  "Navigation: link to pages with href=\"#/<slug>\" in TSX, or Button(\"Open\", @OpenUrl(\"#/<slug>\")) in openui-lang. When you build or change pages, end your chat answer with a short summary and buttons linking to them.",
  "You can rewrite ui/App.tsx and ui/Chat.tsx (layout, theme, chat features). Keep them working: the user's only way to talk to you inside the app is the chat (plus the zz rescue panel, which is outside your control). Read a file before rewriting it.",
];

const TOOLS = [
  { name: "list_files", description: "List all paths in the VFS at the current version.", parameters: { type: "object", properties: {} } },
  {
    name: "read_file",
    description: "Read one file from the VFS.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "write_files",
    description:
      "Create, overwrite, or delete (content: null) files in ONE new VFS version. New migrations run against the database before commit; if one fails, nothing is committed. Returns the new version and any function load errors.",
    parameters: {
      type: "object",
      properties: {
        message: { type: "string", description: "Short commit message" },
        files: {
          type: "array",
          items: {
            type: "object",
            properties: { path: { type: "string" }, content: { type: ["string", "null"] } },
            required: ["path", "content"],
          },
        },
      },
      required: ["message", "files"],
    },
  },
  {
    name: "call_function",
    description: "Execute a backend function at the current version with JSON args; returns its result and logs. Mutations really write data.",
    parameters: { type: "object", properties: { name: { type: "string" }, args: { type: "object" } }, required: ["name"] },
  },
  {
    name: "sql_query",
    description: "Run a READ-ONLY SQL query against the app database (SELECT/PRAGMA).",
    parameters: { type: "object", properties: { sql: { type: "string" } }, required: ["sql"] },
  },
  { name: "get_schema", description: "Show database tables (CREATE statements) and applied migrations.", parameters: { type: "object", properties: {} } },
  {
    name: "npm_install",
    description: "Install npm packages (e.g. [\"stripe\", \"date-fns@4\"]) for use by backend functions and components. Returns installed packages.",
    parameters: { type: "object", properties: { packages: { type: "array", items: { type: "string" } } }, required: ["packages"] },
  },
].map((t) => ({ type: "function", strict: false, ...t }));

/** OpenUI ToolSpecs for the functions currently in the app, so the UI prompt knows what Query() can call. */
export async function functionSpecs(rt) {
  return (await rt.listFunctions())
    .filter((f) => !f.error)
    .map((f) => ({
      name: f.name,
      description: `[${f.kind}] ${f.description}`,
      inputSchema: f.input,
      outputSchema: { type: "object" },
      annotations: { readOnlyHint: f.kind === "query", destructiveHint: false },
    }));
}

const RESERVED = new Set(Object.keys(openuiLibrary.components ?? {}));

/** Built-in library + the app's generated components. Must match the browser's extension (Chat.tsx). */
export async function appLibrary(rt, version) {
  const { components, errors } = await rt.listComponents(version, RESERVED);
  const library = components.length
    ? openuiLibrary.extend({ components: { add: components.map((component) => ({ component, slots: ["Card.children"] })) } })
    : openuiLibrary;
  return { library, components: components.map((c) => c.name), errors };
}

export async function buildInstructions(rt, vfs) {
  const specs = await functionSpecs(rt);
  const files = vfs.list();
  const { library, errors: componentErrors } = await appLibrary(rt);
  const packages = Object.entries(rt.packages()).map(([n, v]) => `${n}@${v}`);
  const prompt = library.prompt({
    ...openuiPromptOptions,
    preamble: PREAMBLE,
    additionalRules: [...(openuiPromptOptions.additionalRules ?? []), ...RULES],
    ...(specs.length ? { tools: specs, toolCalls: true, bindings: true } : {}),
  });
  const uiErrors = rt.clientErrors();
  return `${prompt}\n\n## Current app state\nVFS version: v${vfs.head()}` +
    (uiErrors.length ? `\nRECENT ERRORS REPORTED BY THE BROWSER (fix if caused by your code): ${JSON.stringify(uiErrors)}` : "") + `\nFiles:\n${files.map((f) => `- ${f}`).join("\n") || "(empty)"}\nInstalled npm packages: ${packages.join(", ") || "(none)"}` +
    (componentErrors.length ? `\nBROKEN components (fix these): ${JSON.stringify(componentErrors)}` : "");
}

function clip(value, n = 4000) {
  const s = typeof value === "string" ? value : JSON.stringify(value);
  return s.length > n ? s.slice(0, n) + `… [${s.length - n} more chars]` : s;
}

async function runTool(name, args, { vfs, rt }) {
  switch (name) {
    case "list_files":
      return { version: vfs.head(), files: vfs.list() };
    case "read_file": {
      const content = vfs.read(args.path);
      if (content === null) throw new Error(`no such file: ${args.path}`);
      return { path: args.path, version: vfs.head(), content };
    }
    case "write_files": {
      if (!Array.isArray(args.files) || args.files.length === 0) throw new Error("files must be a non-empty array");
      const changes = Object.fromEntries(args.files.map((f) => [f.path, f.content ?? null]));
      const migrations = await rt.applyMigrations(changes, vfs.head() + 1);
      const { version, changed } = vfs.commit(changes, { message: args.message, author: "agent" });
      const functionErrors = (await rt.listFunctions(version)).filter((f) => f.error);
      const { components, errors: componentErrors } = await appLibrary(rt, version);
      const uiErrors = rt.syntaxCheck(changes);
      rt.clearClientErrors();
      return { version, changed, migrations_applied: migrations, function_errors: functionErrors, components, component_errors: componentErrors, ui_syntax_errors: uiErrors };
    }
    case "call_function":
      return await rt.call(args.name, args.args ?? {});
    case "sql_query":
      return { rows: rt.query(String(args.sql)).slice(0, 200) };
    case "get_schema":
      return { tables: rt.schema(), migrations: rt.migrations() };
    case "npm_install":
      return await rt.npmInstall(args.packages);
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

function summarize(name, args, result) {
  switch (name) {
    case "write_files":
      return `v${result.version}: ${args.message} (${result.changed.map((c) => (c.deleted ? "−" : "") + c.path).join(", ") || "no changes"})` +
        (result.migrations_applied.length ? ` · migrated ${result.migrations_applied.join(", ")}` : "") +
        (result.function_errors.length + result.component_errors.length + result.ui_syntax_errors.length
          ? ` · ${result.function_errors.length + result.component_errors.length + result.ui_syntax_errors.length} error(s)`
          : "");
    case "npm_install":
      return `npm install ${args.packages.join(" ")}`;
    case "read_file":
      return `read ${args.path}`;
    case "call_function":
      return `ran ${args.name}(${clip(args.args ?? {}, 80)})`;
    case "sql_query":
      return `sql: ${clip(args.sql, 80)} → ${result.rows.length} row(s)`;
    default:
      return name.replace("_", " ");
  }
}

/**
 * Run one user turn with the OpenAI Responses API.
 * send(): ndjson event sink. Events: delta | reset | tool | version | done
 */
export async function runAgentTurn({ client, model, messages, vfs, rt, send, signal }) {
  let input = messages;
  let previous;
  const usage = { input: 0, output: 0, cache_read: 0 };

  for (let step = 0; step < MAX_STEPS; step++) {
    const stream = await client.responses.create(
      {
        model,
        instructions: await buildInstructions(rt, vfs),
        input,
        tools: TOOLS,
        stream: true,
        ...(previous ? { previous_response_id: previous } : {}),
      },
      { signal },
    );

    let completed;
    let streamedText = false;
    for await (const ev of stream) {
      if (ev.type === "response.output_text.delta") {
        streamedText = true;
        send({ type: "delta", text: ev.delta });
      } else if (ev.type === "response.completed" || ev.type === "response.incomplete") {
        completed = ev.response;
      } else if (ev.type === "response.failed") {
        throw new Error(ev.response.error?.message ?? "response failed");
      } else if (ev.type === "error") {
        throw new Error(ev.message ?? "stream error");
      }
    }
    if (!completed) throw new Error("stream ended without a completed response");

    const u = completed.usage;
    usage.input += u?.input_tokens ?? 0;
    usage.output += u?.output_tokens ?? 0;
    usage.cache_read += u?.input_tokens_details?.cached_tokens ?? 0;

    const calls = completed.output.filter((item) => item.type === "function_call");
    if (calls.length === 0) {
      return {
        stop_reason: completed.status === "incomplete" ? (completed.incomplete_details?.reason ?? "incomplete") : "end_turn",
        model: completed.model,
        usage,
        version: vfs.head(),
      };
    }
    // Text before tool calls is not part of the final UI.
    if (streamedText) send({ type: "reset" });

    const outputs = [];
    for (const call of calls) {
      let args = {};
      let result;
      let ok = true;
      try {
        args = call.arguments ? JSON.parse(call.arguments) : {};
        result = await runTool(call.name, args, { vfs, rt });
      } catch (e) {
        ok = false;
        result = { error: e instanceof Error ? e.message : String(e) };
      }
      send({ type: "tool", name: call.name, ok, summary: ok ? summarize(call.name, args, result) : `${call.name} failed: ${result.error}` });
      if (ok && call.name === "write_files") send({ type: "version", version: result.version });
      outputs.push({ type: "function_call_output", call_id: call.call_id, output: clip(result, 12000) });
    }
    input = outputs;
    previous = completed.id;
  }
  throw new Error(`agent stopped after ${MAX_STEPS} steps without a final answer`);
}
