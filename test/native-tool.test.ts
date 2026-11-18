import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";

const require = createRequire(import.meta.url);
interface Token {
  isCancellationRequested: boolean;
  onCancellationRequested(callback: () => void): { dispose(): void };
}
type Sleep = (ms: number, value: undefined, options: { signal: AbortSignal }) => Promise<void>;
const { createNativeProbe, toolName } = require("../../vscode-extension/native-tool.cjs") as {
  toolName: string;
  createNativeProbe(vscode: unknown, sleep?: Sleep): {
    tool: { prepareInvocation(): { invocationMessage: string }; invoke(options: object, token: Token): Promise<{ content: { value: string }[] }> };
    dispose(): void;
  };
};
class CancellationError extends Error {}
const vscode = {
  workspace: { isTrusted: true }, env: {},
  CancellationError,
  LanguageModelToolResult: class { constructor(public content: unknown[]) {} },
  LanguageModelTextPart: class { constructor(public value: string) {} },
};
function cancellation() {
  const listeners = new Set<() => void>();
  const token: Token = {
    isCancellationRequested: false,
    onCancellationRequested(callback) { listeners.add(callback); return { dispose() { listeners.delete(callback); } }; },
  };
  return { token, listeners, cancel() { token.isCancellationRequested = true; for (const callback of listeners) callback(); } };
}

test("native probe manifest matches implementation and packages its runtime", async () => {
  const manifest = JSON.parse(await readFile(new URL("../../vscode-extension/package.json", import.meta.url), "utf8"));
  const definition = manifest.contributes.languageModelTools.find((tool: { name: string }) => tool.name === toolName);
  assert.equal(definition.canBeReferencedInPrompt, true);
  assert.equal(definition.toolReferenceName, "chaperonNativeActivityProbe");
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.ok(manifest.files.includes("native-tool.cjs"));
  assert.ok(manifest.activationEvents.includes(`onLanguageModelTool:${toolName}`));
});

test("native probe preparation is side-effect-free and deterministic execution holds for 30 seconds", async () => {
  const waits: number[] = [];
  const probe = createNativeProbe(vscode, async (ms) => { waits.push(ms); });
  assert.match(probe.tool.prepareInvocation().invocationMessage, /30 seconds; no model/);
  assert.deepEqual(waits, []);
  const source = cancellation();
  const result = await probe.tool.invoke({}, source.token);
  assert.deepEqual(waits, Array(6).fill(5000));
  const receipt = JSON.parse(result.content[0]!.value);
  assert.equal(receipt.checks, 18);
  assert.equal(receipt.modelCalls, 0);
  assert.equal(receipt.status, "completed");
  assert.match(receipt.id, /^[a-f0-9-]{36}$/);
  assert.equal(source.listeners.size, 0);
  probe.dispose();
  assert.throws(() => probe.tool.prepareInvocation(), /disposed/);
});

test("native probe rejects pre-cancellation, cancels in-flight work and aborts on disposal", async () => {
  for (const mode of ["before", "during", "dispose"]) {
    const source = cancellation();
    let waits = 0;
    let signal: AbortSignal | undefined;
    const probe = createNativeProbe(vscode, async (_ms, _value, options) => {
      waits++;
      signal = options.signal;
      await new Promise<void>((_resolve, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    });
    if (mode === "before") source.cancel();
    const result = probe.tool.invoke({}, source.token);
    if (mode === "during") source.cancel();
    if (mode === "dispose") probe.dispose();
    await assert.rejects(result, CancellationError);
    assert.equal(waits, mode === "before" ? 0 : 1);
    if (signal) assert.equal(signal.aborted, true);
    assert.equal(source.listeners.size, 0);
  }
});

test("native probe surfaces failures and blocks untrusted or remote execution", async () => {
  const source = cancellation();
  const failure = new Error("fixture delay failed");
  const probe = createNativeProbe(vscode, async () => { throw failure; });
  await assert.rejects(probe.tool.invoke({}, source.token), (error) => error === failure);
  assert.equal(source.listeners.size, 0);
  for (const host of [
    { ...vscode, workspace: { isTrusted: false } },
    { ...vscode, env: { remoteName: "ssh-remote" } },
  ]) {
    const blocked = createNativeProbe(host, async () => { assert.fail("must not start"); });
    assert.throws(() => blocked.tool.prepareInvocation(), /trusted local/);
    await assert.rejects(blocked.tool.invoke({}, source.token), /trusted local/);
  }
});
