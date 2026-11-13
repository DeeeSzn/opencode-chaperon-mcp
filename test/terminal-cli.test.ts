import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { harness, plan } from "./helpers.js";
import type { HostAdapter } from "../src/host-adapter.js";

test("attach CLI validates claims and spawns the exact existing session with private environment auth", async (t) => {
  const adapter: HostAdapter = {
    async endpoints() { return []; }, async validate() {}, async receipt() { return false; },
    async deliver(_target, _id, _text, beforeSend) { beforeSend(); return "delivered"; },
  };
  const h = harness(9, adapter); t.after(() => h.cleanup());
  const binding = await h.supervisor.bridge.register({
    instanceId: "editor", session: `ahp-session:/${randomUUID()}`, chat: `ahp-chat:/${randomUUID()}`, repository: h.repo,
  });
  const run = await h.start({ execution: "host", hostBindingId: binding.id, host: { plan: plan(), visibleWorkers: true } });
  await h.supervisor.tick();
  const claim = h.supervisor.claimHostTerminal(binding.id)!;
  const bin = join(h.root, "bin");
  const receipt = join(h.root, "attach.json");
  await mkdir(bin);
  await writeFile(join(bin, "opencode"), `#!/usr/bin/env node
require("node:fs").writeFileSync(process.env.ATTACH_RECEIPT, JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), pwd: process.env.PWD,
  authenticated: process.env.OPENCODE_SERVER_PASSWORD === "test-runtime-password"
}));
`, { mode: 0o700 });
  const configPath = join(h.root, "config.json");
  await writeFile(configPath, JSON.stringify(h.config));
  const env = {
    ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, SWARM_CONFIG: configPath,
    SWARM_HOST_BINDING: binding.id, SWARM_TERMINAL_CLAIM: claim.claim,
    OPENCODE_SERVER_PASSWORD: "test-runtime-password", ATTACH_RECEIPT: receipt,
  };
  const cli = resolve("dist/src/cli.js");
  const exec = promisify(execFile);
  await exec(process.execPath, [cli, "attach", claim.attemptId], { env });
  const actual = JSON.parse(await readFile(receipt, "utf8")) as {
    args: string[]; cwd: string; pwd: string; authenticated: boolean;
  };
  assert.deepEqual(actual.args, ["attach", new URL(h.config.opencode.url).href, "--pure", "--session", claim.sessionId, "--dir", claim.workspace]);
  assert.equal(actual.cwd, claim.workspace);
  assert.equal(actual.pwd, claim.workspace);
  assert.equal(actual.authenticated, true);
  assert.ok(!actual.args.join(" ").includes("password"));
  await assert.rejects(exec(process.execPath, [cli, "attach", claim.attemptId], {
    env: { ...env, SWARM_TERMINAL_CLAIM: randomUUID() },
  }), /no longer authorised/);
  h.supervisor.bridge.revoke(binding.id);
  await assert.rejects(exec(process.execPath, [cli, "attach", claim.attemptId], { env }), /no longer authorised/);
});
