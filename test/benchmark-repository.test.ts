import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { harness } from "./helpers.js";
import { repositorySourceMap, prepareRepositoryFixture } from "../src/benchmark-repository.js";
import { benchmarkOptions, gradeFixture } from "../src/benchmark.js";

const exec = promisify(execFile);
test("repository map oracle resolves Python packages, TS aliases and declaration lines without executing source", async (t) => {
  const h = harness(); t.after(() => h.cleanup());
  const sources = {
    "backend/app/__init__.py": "",
    "backend/app/helpers.py": "def helper():\n    return 1\n",
    "backend/app/main.py": [
      "import os",
      "from . import helpers",
      "from app.helpers import helper",
      "if False:",
      "    from app import ignored",
      "@decorator_that_does_not_exist",
      "async def run():",
      "    raise RuntimeError('Must never execute the repository')",
      "",
    ].join("\n"),
    "frontend/src/lib/a.ts": "export class First {}\nexport function second() {}\n",
    "frontend/src/lib/b.tsx": 'import type {First} from "@/lib/a";\nimport "../style.css";\nexport const ignored=()=>0;\nexport async function inspect() {}\n',
    "frontend/src/style.css": "body {}\n",
    "backend/tests/ignored.py": "syntax is deliberately invalid here\n",
    "tribev2/ignored.py": "vendored syntax deliberately invalid\n",
  };
  for (const [path, content] of Object.entries(sources)) {
    await mkdir(dirname(join(h.repo, path)), { recursive: true });
    await writeFile(join(h.repo, path), content);
  }
  const reference = await repositorySourceMap(h.repo, Object.keys(sources));
  assert.deepEqual(reference, { files: [
    { path: "backend/app/__init__.py", dependencies: [], entry: null },
    { path: "backend/app/helpers.py", dependencies: [], entry: { name: "helper", line: 1 } },
    { path: "backend/app/main.py", dependencies: ["backend/app/helpers.py"], entry: { name: "run", line: 7 } },
    { path: "frontend/src/lib/a.ts", dependencies: [], entry: { name: "First", line: 1 } },
    { path: "frontend/src/lib/b.tsx", dependencies: ["frontend/src/lib/a.ts"], entry: { name: "inspect", line: 4 } },
  ] });
  const git = async (...args: string[]) => (await exec("git", ["--no-pager", ...args], { cwd: h.repo })).stdout.trim();
  await git("init");
  await git("add", ".");
  await git("-c", "user.name=Swarm Test", "-c", "user.email=swarm@example.invalid", "commit", "-m", "Fixture");
  const trial = join(h.root, "trial"); await mkdir(trial);
  const prepared = await prepareRepositoryFixture(trial, h.repo);
  assert.equal(prepared.commit, await git("rev-parse", "HEAD"));
  assert.equal(prepared.sourceFiles, 5);
  assert.ok(prepared.referenceCharacters <= 16000);
  assert.match(prepared.goal, /5 files/);
  const answer = join(trial, "answer.json");
  const grade = () => gradeFixture(prepared.base, prepared.oracle, prepared.commit, "repository-map", answer);
  const initial = await gradeFixture(prepared.base, prepared.oracle, prepared.commit, "repository-map");
  assert.equal(initial.passed, 0);
  assert.equal(initial.total, 11);
  await writeFile(answer, JSON.stringify(reference));
  assert.equal((await grade()).correct, true);
  const incorrect = structuredClone(reference);
  incorrect.files[2]!.dependencies = [];
  incorrect.files[4]!.entry!.line = 3;
  await writeFile(answer, JSON.stringify(incorrect));
  assert.equal((await grade()).passed, 9);
  await writeFile(answer, JSON.stringify({ files: reference.files.slice(1) }));
  assert.equal((await grade()).correct, false);
  await writeFile(answer, JSON.stringify(reference));
  await writeFile(join(prepared.base, "backend/app/helpers.py"), "def changed(): pass\n");
  assert.equal((await grade()).correct, false);
  assert.equal(await readFile(join(h.repo, "backend/app/helpers.py"), "utf8"), sources["backend/app/helpers.py"]);
  await writeFile(join(h.repo, "dirty.txt"), "Do not clone an uncommitted source tree");
  await assert.rejects(prepareRepositoryFixture(join(h.root, "unused"), h.repo), /clean committed/);
});

test("repository-map selection requires an explicit source and forbids accidental source use for synthetic tasks", () => {
  assert.throws(() => benchmarkOptions.parse({ fixture: "repository-map" }));
  assert.throws(() => benchmarkOptions.parse({ sourceRepository: "/example" }));
  const options = benchmarkOptions.parse({ fixture: "repository-map", sourceRepository: "/example", execution: "peers" });
  assert.equal(options.sourceRepository, "/example");
  assert.equal(options.maxTokens, 400000);
});
