// OpenAPI 3.1 spec generated from the app's backend functions at a VFS version.
// Every function is POST /api/fn/<name> with a JSON body (its `input` schema) and a JSON result (`output`).

const ERROR = {
  description: "The function threw (validation error, missing data, ...)",
  content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" } }, required: ["error"] } } },
};

export async function buildOpenApi(rt, vfs, { version = vfs.head(), title = "Diffly app API" } = {}) {
  const fns = await rt.listFunctions(version);
  const paths = {};
  for (const f of fns) {
    if (f.error) continue;
    paths[`/api/fn/${f.name}`] = {
      post: {
        operationId: f.name,
        summary: f.description.split(/(?<=\.)\s/)[0] || f.name,
        description: f.description,
        tags: [f.kind === "mutation" ? "mutations" : "queries"],
        requestBody: { required: true, content: { "application/json": { schema: f.input } } },
        responses: {
          200: { description: "Result", content: { "application/json": { schema: f.output ?? { description: "Not declared (function has no `output` export)" } } } },
          400: ERROR,
        },
      },
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title,
      version: `v${version}`,
      description: `Generated from functions/*.mjs in the app's VFS at v${version}. Broken functions are omitted: ${
        fns.filter((f) => f.error).map((f) => f.name).join(", ") || "none"
      }.`,
    },
    servers: [{ url: "/" }],
    tags: [
      { name: "queries", description: "Read data (used by Query() in the UI)" },
      { name: "mutations", description: "Change data (used by Mutation() in the UI)" },
    ],
    paths,
  };
}
