import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import { OpenCodeRuntime } from "../src/runtime.js";
import { harness } from "./helpers.js";

test("automatic routing honors configured provider, refuses ambiguous billing, and validates explicit models", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  let model: string | undefined = "opencode-go/strong/model";
  let connected = ["opencode-go", "openrouter"];
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url?.startsWith("/config") ? { model } : {
      all: [{ id: "opencode-go", models: { "strong/model": {} } }, { id: "openrouter", models: { other: {} } }],
      connected, default: { "opencode-go": "strong/model", openrouter: "other" },
    }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const runtime = new OpenCodeRuntime({ ...h.config.opencode, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  const autoModel = { providerID: "auto", modelID: "auto" };
  const auto = { commander: autoModel, worker: autoModel, verifier: autoModel, strong: autoModel };
  assert.equal((await runtime.resolveModels(auto, h.repo)).commander.providerID, "opencode-go");
  assert.equal((await runtime.resolveModels(auto, h.repo)).worker.modelID, "strong/model");
  model = undefined;
  await assert.rejects(runtime.resolveModels(auto, h.repo), /ambiguous.*no billing provider/);
  connected = ["opencode-go"];
  assert.equal((await runtime.resolveModels(auto, h.repo)).strong.providerID, "opencode-go");
  model = "openrouter/other";
  await assert.rejects(runtime.resolveModels(auto, h.repo), /not connected/);
  model = "opencode-go/unknown";
  await assert.rejects(runtime.resolveModels(auto, h.repo), /not in the runtime catalog/);
  model = "invalid";
  await assert.rejects(runtime.resolveModels(auto, h.repo), /provider\/model format/);
  await assert.rejects(runtime.resolveModels(h.config.models, h.repo), /not connected/);
  connected = [];
  model = undefined;
  await assert.rejects(runtime.resolveModels(auto, h.repo), /ambiguous/);
});
