"use strict";

// Who gets the messages about a worker: its starter. A worker that a fragment started has
// "startedBy". Every other worker has the line planner as its starter.

// The fields that an instance of a fragment chain passes on to the instances that it creates.
// "fragmentNode" is not in the list: each instance has its own node.
const FRAGMENT_FIELDS = ["fragmentRun", "fragmentScope", "fragmentEntry", "startedBy"];

// Returns { kind: "line" }, { kind: "line", orphan: true }, { kind: "run", run } or { kind: "instance", instance }.
function starterOf(line, worker) {
  if (!worker || !worker.startedBy) return { kind: "line" };
  const starter = line.workers.get(worker.startedBy);
  if (!starter) return { kind: "line", orphan: true };
  if (starter.runner === "fragment") return { kind: "run", run: starter };
  return { kind: "instance", instance: starter };
}

// Copies the fragment fields that `from` has to `to`. Returns `to`.
function inheritFragmentFields(from, to) {
  if (!from || !to) return to;
  for (const key of FRAGMENT_FIELDS) if (from[key] !== undefined) to[key] = from[key];
  return to;
}

// The member fields of a worker that have a value: they are saved, restored and shown by the dashboard.
// "fragmentNode" belongs to the list because each member keeps its own node.
function memberFieldsOf(worker) {
  const out = {};
  for (const key of [...FRAGMENT_FIELDS, "fragmentNode"]) {
    if (typeof worker[key] === "string") out[key] = worker[key];
  }
  return out;
}

module.exports = { starterOf, FRAGMENT_FIELDS, inheritFragmentFields, memberFieldsOf };
