"use strict";

// Code mode: agents make their protocol calls by running a short TypeScript
// script on the router instead of one curl per call. The script runs in tsbox
// (github.com/bbaga/tsbox-node), a sandbox where the only reachable functions
// are the interactions the calling node may use, as typed functions on `api`:
//
//   await api.start_backend_impl({ task: input.task, repo: 'web' })
//
// Each function makes the same call as POST .../interactions/<name>, through
// the same checks (runInteraction). The caller is identified the same way: by
// the path the script is sent to (the line, or a fragment planner's instance).
//
// Code mode is optional. It is on when the tsbox package is installed and the
// engine is configured (TSBOX_ENGINE_PATH and TSBOX_ENGINE_SHA256); otherwise
// prompts keep the curl calls and the code routes answer 503.

const { scopeOf } = require("./line-graph");
const { introspect } = require("./call-fields");

let tsbox = null;
try {
  tsbox = require("@bbaga/tsbox");
} catch {
  tsbox = null;
}

// Whether code mode is on: the package is there and the engine is configured.
function codeModeEnabled(env = process.env) {
  if (env.ROUTER_CODE_MODE === "0") return false;
  return Boolean(tsbox && env.TSBOX_ENGINE_PATH && env.TSBOX_ENGINE_SHA256);
}

const INPUT_DECLARATION = "/** JSON input of this run (null if none). Deeply frozen. */\ndeclare const input: any;\n";

// The function name of a call: the interaction, then the target node for
// calls that name one. Node ids may contain '-', which becomes '_'.
const functionName = (interaction, node) => (node ? `${interaction}_${node}` : interaction).replace(/-/g, "_");

// callerApi lists the calls the caller node may make, one entry per
// interaction and target node, as protocolSection lists them.
//   [{ fn, interaction, node, target, toStarter, doc, fields: [{ name, optional, doc }] }]
function callerApi(graph, nodeId, { instanceId } = {}) {
  // The same listing as protocolSection in prompt-builder.js.
  const scope = instanceId ? scopeOf(graph, nodeId) : null;
  const resolved = graph;
  const out = [];
  for (const interaction of introspect(resolved, nodeId, scope).interactions) {
    for (const target of interaction.to) {
      const toStarter = Boolean(instanceId) && interaction.target === "starter";
      const targetType = resolved.types[resolved.nodes[target.node].type];
      const doc = [interaction.description];
      if (!toStarter && targetType && targetType.description) doc.push(`Node '${target.node}': ${targetType.description}`);
      if (interaction.target === "chosen") doc.push(`Only for an instance of node '${target.node}': put its id in "instance".`);
      const fields = Object.entries(target.fields).map(([name, info]) => {
        const optional = /optional$/.test(info.expected);
        const kind = info.expected.replace(/, (optional|required)$/, "");
        return { name, optional, doc: `${info.description} (${kind})` };
      });
      out.push({
        fn: functionName(interaction.name, toStarter ? null : target.node),
        interaction: interaction.name,
        node: target.node,
        target: interaction.target,
        toStarter,
        doc: doc.join(" "),
        fields,
      });
    }
  }
  return out;
}

// buildRegistry registers one tsbox function per call. invoke(rawBody, name)
// makes the call and returns { status, body } like runInteraction.
function buildRegistry(calls, invoke) {
  const { t } = tsbox;
  const reg = tsbox.newRegistry();
  for (const call of calls) {
    const fields = {};
    for (const f of call.fields) fields[f.name] = { type: t.string(), optional: f.optional, doc: f.doc };
    tsbox.register(reg, {
      name: call.fn,
      doc: call.doc,
      requires: `interactions:${call.interaction}`,
      input: t.object(fields),
      output: t.any(),
    }, async (ctx, input) => {
      const body = {};
      if (call.target !== "chosen" && !call.toStarter) body.to = call.node;
      // The router treats a blank value as missing; leaving it out keeps its defaults.
      for (const [k, v] of Object.entries(input)) if (v !== "") body[k] = v;
      const out = await invoke(body, call.interaction);
      if (out.status >= 400) {
        throw new Error(`the router answered ${out.status}: ${JSON.stringify(out.body)}`);
      }
      return out.body;
    });
  }
  return reg;
}

// declarations returns the TypeScript of the caller's api, as GET .../code/api.d.ts serves it.
function declarations(calls) {
  const reg = buildRegistry(calls, async () => ({ status: 500, body: {} }));
  return reg.declarations(reg.allowed(new tsbox.PermissionSet(["*"]))) + INPUT_DECLARATION;
}

// codeSection is the "Calls" part of a prompt in code mode: how to run a
// script, and the declarations of the caller's api.
function codeSection(graph, nodeId, codeBase, { instanceId } = {}) {
  const calls = callerApi(graph, nodeId, { instanceId });
  const out = ["## Calls"];
  if (calls.length === 0) {
    out.push("No call is allowed for this node. Do not start or change other nodes.");
    return out.join("\n");
  }
  const example = calls[0];
  const args = example.fields.filter((f) => !f.optional).map((f) => `${f.name}: input.${f.name}`).join(", ");
  const input = Object.fromEntries(example.fields.filter((f) => !f.optional).map((f) => [f.name, `<${f.name}>`]));
  const exampleBody = JSON.stringify({ code: `return await api.${example.fn}({ ${args} })`, input });
  out.push([
    "Make calls by running a short TypeScript script on the router. The script can use only the functions on `api` declared below.",
    "Each function takes one object and returns a promise. Fill every required field. Add an optional field only when you need it.",
    "Run a script like this:",
    `curl -s -X POST ${codeBase}/execute -H 'Content-Type: application/json' --data-binary @- <<'JSON'`,
    exampleBody,
    "JSON",
    "Put long text, such as a task, in \"input\" and read it as input.<name>. Use single quotes for strings in the code.",
    "The answer is JSON: \"result\" is what the script returned, \"error\" says what failed.",
    "A failed call throws an error with the router's answer and its lists \"missing\", \"invalid\" and \"unexpected\". Fix the call and run the script again.",
    ...(instanceId ? [] : ["If a call fails with 409 \"plan not approved\", stop and wait for PLAN APPROVED."]),
    "Several calls can go in one script. Use Promise.all for calls that do not depend on each other.",
    `The declarations are also at GET ${codeBase}/api.d.ts.`,
  ].join("\n"));
  out.push("```ts\n" + declarations(calls) + "```");
  return out.join("\n\n");
}

// CodeEndpoints serves the tsbox routes of each caller. A sandbox is made per
// caller on first use and made again when the line's pipeline changes.
//   invokeFor(line, caller) -> (rawBody, name) => { status, body }
class CodeEndpoints {
  constructor({ invokeFor, config = {} } = {}) {
    this.invokeFor = invokeFor;
    this.config = config;
    this.handlers = new Map(); // key -> { graph, promise of handler }
  }

  // handle answers a request under base (e.g. /api/protocol/lines/l1/code)
  // for the caller. caller: { line, nodeId, worker, instanceId, check() }
  // where check() returns null or { status, error } and runs before every call.
  async handle(req, res, base, caller) {
    if (!codeModeEnabled()) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "code mode is off: install @bbaga/tsbox and set TSBOX_ENGINE_PATH and TSBOX_ENGINE_SHA256" }) + "\n");
      return;
    }
    caller.base = base;
    const key = `${caller.line.id}|${caller.instanceId || ""}`;
    let entry = this.handlers.get(key);
    if (!entry || entry.graph !== caller.line.graph) {
      if (entry) entry.promise.then((h) => h.sandbox.close(), () => {});
      entry = { graph: caller.line.graph, promise: this.create(caller) };
      this.handlers.set(key, entry);
    }
    let handler;
    try {
      handler = await entry.promise;
    } catch (err) {
      this.handlers.delete(key);
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: `code mode unavailable: ${err.message}` }) + "\n");
      return;
    }
    if (!handler.routes(req, res)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "no such route" }) + "\n");
    }
  }

  async create(caller) {
    const calls = callerApi(caller.line.graph, caller.nodeId, { instanceId: caller.instanceId });
    const invoke = this.invokeFor(caller);
    const registry = buildRegistry(calls, async (body, name) => {
      const refused = caller.check ? caller.check() : null;
      if (refused) return { status: refused.status, body: { error: refused.error } };
      return invoke(body, name);
    });
    const principal = { id: caller.instanceId || caller.nodeId, roles: ["caller"] };
    // Agents call rarely: no idle engine threads are kept (poolSize 0).
    const sandbox = await tsbox.newSandbox(registry, { caller: ["*"] }, { poolSize: 0, ...this.config });
    const http = tsbox.httpapi.newHandler(sandbox, {
      authenticate: () => {
        const refused = caller.check ? caller.check() : null;
        if (refused) throw Object.assign(new Error(refused.error), { statusCode: refused.status });
        return principal;
      },
    });
    return { sandbox, routes: http.mount(caller.base) };
  }

  // forget closes the sandboxes of a line (e.g. when the line is deleted).
  forget(lineId) {
    for (const [key, entry] of this.handlers) {
      if (key.startsWith(`${lineId}|`)) {
        this.handlers.delete(key);
        entry.promise.then((h) => h.sandbox.close(), () => {});
      }
    }
  }

  async close() {
    const all = [...this.handlers.values()];
    this.handlers.clear();
    await Promise.allSettled(all.map((e) => e.promise.then((h) => h.sandbox.close())));
  }
}

// Whether the tsbox package is installed (code mode needs it even when forced on).
const tsboxInstalled = () => tsbox !== null;

module.exports = { codeModeEnabled, tsboxInstalled, callerApi, declarations, codeSection, functionName, CodeEndpoints };
