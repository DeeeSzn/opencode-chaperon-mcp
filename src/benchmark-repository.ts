import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import ts from "typescript";
import { z } from "zod";

const exec = promisify(execFile);
const entrySchema = z.object({ name: z.string(), line: z.number().int().positive() }).nullable();
export const sourceMapSchema = z.object({
  files: z.array(z.object({ path: z.string(), dependencies: z.array(z.string()), entry: entrySchema }).strict()),
}).strict();

const pythonInventory = `
import ast, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
result = {}
for name in sys.argv[2:]:
    module = ast.parse((root / name).read_text(encoding="utf-8"), filename=name)
    entry = next((node for node in module.body if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))), None)
    imports = []
    for node in module.body:
        if isinstance(node, ast.Import):
            imports.extend({"module": item.name, "level": 0, "names": []} for item in node.names)
        elif isinstance(node, ast.ImportFrom):
            imports.append({"module": node.module or "", "level": node.level, "names": [item.name for item in node.names]})
    result[name] = {"entry": {"name": entry.name, "line": entry.lineno} if entry else None, "imports": imports}
print(json.dumps(result))
`;

export async function repositorySourceMap(base: string, paths: string[]) {
  const corpus = paths.filter((path) => /\.(py|tsx?|m?js)$/.test(path) &&
    !path.startsWith("tribev2/") && !path.includes("/tests/") && !path.startsWith("tests/")).sort();
  const all = new Set(paths);
  const resolveModule = (stem: string, python: boolean): string | undefined => {
    const candidates = python ? [`${stem}.py`, `${stem}/__init__.py`]
      : [stem, ...[".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"].map((suffix) => stem + suffix)];
    return candidates.find((candidate) => /\.(py|tsx?|m?js)$/.test(candidate) && all.has(candidate));
  };
  const pyFiles = corpus.filter((path) => path.endsWith(".py"));
  const { stdout } = await exec("python3", ["-c", pythonInventory, base, ...pyFiles], { maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
  const python = z.record(z.string(), z.object({
    entry: entrySchema, imports: z.array(z.object({ module: z.string(), level: z.number(), names: z.array(z.string()) })),
  })).parse(JSON.parse(stdout));
  const files: z.infer<typeof sourceMapSchema>["files"] = [];
  for (const path of corpus) {
    const dependencies = new Set<string>();
    let entry: z.infer<typeof entrySchema> = null;
    if (path.endsWith(".py")) {
      const info = python[path]!;
      entry = info.entry;
      for (const statement of info.imports) {
        const roots = statement.level
          ? [posix.normalize(posix.join(posix.dirname(path), ...Array.from({ length: statement.level - 1 }, () => "..")))]
          : ["backend", ""];
        for (const root of roots) {
          const stem = posix.join(root, statement.module.replaceAll(".", "/"));
          const children = statement.names.map((name) => resolveModule(posix.join(stem, name), true)).filter((p) => p !== undefined);
          const target = resolveModule(stem, true);
          if (children.length) children.forEach((p) => dependencies.add(p));
          // A from-import of symbols depends on its module, not an imaginary symbol file.
          if (target && (children.length < statement.names.length || !children.length)) dependencies.add(target);
          if (target || children.length) break;
        }
      }
    } else {
      const source = ts.createSourceFile(path, await readFile(join(base, path), "utf8"), ts.ScriptTarget.Latest, true);
      for (const statement of source.statements) {
        if (!entry && (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
          entry = { name: statement.name.text, line: source.getLineAndCharacterOfPosition(statement.getStart(source)).line + 1 };
        }
        if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
        const specifier = statement.moduleSpecifier.text;
        const stem = specifier.startsWith(".") ? posix.normalize(posix.join(posix.dirname(path), specifier))
          : specifier.startsWith("@/") ? `frontend/src/${specifier.slice(2)}` : null;
        const target = stem === null ? undefined : resolveModule(stem, false);
        if (target) dependencies.add(target);
      }
    }
    files.push({ path, dependencies: [...dependencies].sort(), entry });
  }
  return sourceMapSchema.parse({ files });
}

export function repositoryMapSpec(paths: string[]): string {
  return [
    "Audit the entire listed first-party source corpus of this repository READ-ONLY. Do not execute code, shell commands, browse the web, or change files.",
    "Produce an exhaustive local dependency map and source entry index. Inspect each listed file; do not infer contents solely from filenames or README.",
    'Return exactly {"files":[{"path":"relative/path","dependencies":["resolved/relative/path"],"entry":{"name":"firstDeclaration","line":1}}]}. entry is null if absent. Compact JSON, no Markdown, no prose; output must fit 16000 characters.',
    "Include every listed file exactly once; no others. dependencies must list unique resolved tracked source paths, ignoring external packages. Arrays may be in any order.",
    "Python: inspect only import/from statements directly in the module body (not inside functions, classes, try or if blocks). Resolve absolute imports from backend/ then repository root; relative imports from the current package. Prefer an imported submodule if that source exists, otherwise the from-module. Resolve packages to __init__.py. Omit unresolvable/external imports.",
    "JS/TS/TSX: inspect only static import declarations directly in the module body. Resolve relative paths and @/ to frontend/src/. Include type-only imports. Ignore require, dynamic imports, re-exports, external packages and JSON/CSS/assets.",
    "entry: first directly top-level NAMED function or class declaration in source order, including private/unexported/async declarations. Ignore variable-bound arrow functions, interfaces, types, assignments and anonymous default exports. Python line is the def/class line, not decorators; JS/TS line is the declaration's first token including export/async. Lines are 1-based.",
    `Required corpus (${paths.length} files): ${JSON.stringify(paths)}`,
    "The final delivered result must contain the COMPLETE compact JSON answer, not an acknowledgment or partial map. A swarm may use its declared contribution/assembly workflow; independent verification must check the full map against source.",
    "Do not spawn agents, start services, load inference models or access other trial directories. Shared peer messages should contain useful partial maps and evidence, not status chatter.",
  ].join("\n");
}

export async function prepareRepositoryFixture(root: string, sourceRepository: string) {
  const git = async (cwd: string, ...args: string[]) => (await exec("git", ["--no-pager", ...args], { cwd, timeout: 30000, maxBuffer: 8 * 1024 * 1024 })).stdout.trim();
  if ((await git(sourceRepository, "status", "--porcelain")).length) throw new Error("Repository benchmark requires a clean committed source checkout");
  const sourceCommit = await git(sourceRepository, "rev-parse", "HEAD");
  const base = join(root, "base");
  await git(root, "clone", "--no-hardlinks", "--no-checkout", sourceRepository, base);
  await git(base, "checkout", "--detach", sourceCommit);
  const paths = (await git(base, "ls-files")).split("\n");
  const reference = await repositorySourceMap(base, paths);
  const referenceText = JSON.stringify(reference);
  if (referenceText.length > 16000) throw new Error("Reference source map exceeds the result summary contract");
  const goal = repositoryMapSpec(reference.files.map((file) => file.path));
  const oracle = join(root, "oracle.mjs");
  await writeFile(oracle, `import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
const expected=${referenceText};
let answer;
try { answer=JSON.parse(process.argv[3] ? await readFile(process.argv[3],"utf8") : "{}"); }
catch { answer={}; }
const files=Array.isArray(answer.files)?answer.files:[];
const tests=[
 ()=>{ assert.deepEqual(Object.keys(answer),["files"]); assert.deepEqual(files.map(f=>f.path).sort(),expected.files.map(f=>f.path).sort()); }
];
for(const wanted of expected.files){
 tests.push(()=>{const actual=files.find(f=>f.path===wanted.path);assert.ok(actual,"Missing "+wanted.path);assert.deepEqual(Object.keys(actual).sort(),["dependencies","entry","path"]);assert.deepEqual([...actual.dependencies].sort(),wanted.dependencies);});
 tests.push(()=>{const actual=files.find(f=>f.path===wanted.path);assert.deepEqual(actual?.entry,wanted.entry,"Wrong entry for "+wanted.path);});
}
const failures=[];
for(let i=0;i<tests.length;i++){try{tests[i]();}catch(e){failures.push({case:i+1,message:e.message});}}
console.log(JSON.stringify({passed:tests.length-failures.length,total:tests.length,failures}));
`, { flag: "wx", mode: 0o600 });
  return { base, oracle, commit: sourceCommit, sourceCommit, goal, sourceFiles: reference.files.length,
    referenceCharacters: referenceText.length, keys: reference.files.map((file) => file.path) };
}
