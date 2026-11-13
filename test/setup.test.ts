import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, copyFile, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const exec = promisify(execFile);

test("setup installs and builds once per invocation while preserving configuration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "swarm-setup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "bin"));
  await copyFile(resolve("scripts/setup.sh"), join(root, "scripts/setup.sh"));
  const log = join(root, "commands");
  const config = join(root, "custom config.json");
  await writeFile(join(root, "bin/node"), `#!/bin/bash
set -eu
if [[ "$1" == "-p" ]]; then
  echo "\${TEST_NODE_MAJOR:-25}"
else
  printf 'init\\n' >> "$TEST_LOG"
  printf 'private config\\n' > "$SWARM_CONFIG"
fi
`, { mode: 0o700 });
  await writeFile(join(root, "bin/npm"), `#!/bin/bash
set -eu
printf 'npm %s\\n' "$*" >> "$TEST_LOG"
if [[ "\${TEST_FAIL_NPM:-0}" == "1" ]]; then exit 7; fi
`, { mode: 0o700 });
  await writeFile(join(root, "bin/opencode"), `#!/bin/bash
echo "\${TEST_OPENCODE_VERSION:-1.18.34}"
`, { mode: 0o700 });
  const env = {
    ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`,
    SWARM_CONFIG: config, TEST_LOG: log,
  };
  const run = (overrides: NodeJS.ProcessEnv = {}) =>
    exec("/bin/bash", [join(root, "scripts/setup.sh")], { cwd: tmpdir(), env: { ...env, ...overrides } });
  const first = await run();
  assert.match(first.stdout, /Setup complete/);
  assert.equal(await readFile(log, "utf8"), "npm ci --include=dev\nnpm run build\ninit\n");
  await writeFile(config, "keep my settings\n");
  const second = await run();
  assert.match(second.stdout, /Keeping existing configuration/);
  assert.equal(await readFile(config, "utf8"), "keep my settings\n");
  assert.equal(await readFile(log, "utf8"),
    "npm ci --include=dev\nnpm run build\ninit\nnpm ci --include=dev\nnpm run build\n");
  const before = await readFile(log, "utf8");
  await assert.rejects(run({ TEST_NODE_MAJOR: "22" }), /Node.js 24 or later/);
  await assert.rejects(run({ TEST_OPENCODE_VERSION: "2.0.0" }), /will not downgrade/);
  assert.equal(await readFile(log, "utf8"), before);
  await assert.rejects(run({ TEST_FAIL_NPM: "1" }), /Setup failed/);
  assert.equal(await readFile(config, "utf8"), "keep my settings\n");
  assert.equal(await readFile(log, "utf8"), `${before}npm ci --include=dev\n`);
});
