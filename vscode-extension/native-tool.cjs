const { setTimeout: delay } = require("node:timers/promises");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");

const toolName = "chaperon_native_activity_probe";

function createNativeProbe(vscode, sleep = delay) {
  const active = new Set();
  let disposed = false;
  const guard = () => {
    if (disposed) throw new Error("Chaperon native probe has been disposed");
    if (!vscode.workspace.isTrusted || vscode.env.remoteName) {
      throw new Error("Chaperon native probe requires a trusted local VS Code window");
    }
  };
  const tool = {
    prepareInvocation() {
      guard();
      return { invocationMessage: "Running Chaperon native activity probe (30 seconds; no model)" };
    },
    async invoke(_options, token) {
      guard();
      if (token.isCancellationRequested) throw new vscode.CancellationError();
      const controller = new AbortController();
      active.add(controller);
      const subscription = token.onCancellationRequested(() => controller.abort());
      const id = randomUUID();
      const startedAt = new Date().toISOString();
      try {
        if (token.isCancellationRequested) controller.abort();
        let checks = 0;
        for (let size = 1; size <= 6; size++) {
          await sleep(5000, undefined, { signal: controller.signal });
          guard();
          if (controller.signal.aborted) throw new vscode.CancellationError();
          const input = Array.from({ length: 41 }, (_, index) => index);
          const chunks = [];
          for (let index = 0; index < input.length; index += size) chunks.push(input.slice(index, index + size));
          assert.deepEqual(chunks.flat(), input);
          assert.equal(chunks.length, Math.ceil(input.length / size));
          assert.ok(chunks.every((chunk) => chunk.length > 0 && chunk.length <= size));
          checks += 3;
        }
        return new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(JSON.stringify({
          kind: "chaperon-native-probe", id, status: "completed", startedAt,
          finishedAt: new Date().toISOString(), checks, modelCalls: 0,
          scope: "In-memory deterministic chunk checks. No files, network, OpenCode or child tools.",
          limitation: "One pending native tool invocation, not persistent background work or proof of child-row support.",
        }))]);
      } catch (error) {
        if (controller.signal.aborted || token.isCancellationRequested) throw new vscode.CancellationError();
        throw error;
      } finally {
        subscription.dispose();
        active.delete(controller);
      }
    },
  };
  return {
    tool,
    dispose() {
      disposed = true;
      for (const controller of active) controller.abort();
    },
  };
}

function registerNativeProbe(vscode, context) {
  const probe = createNativeProbe(vscode);
  context.subscriptions.push(probe, vscode.lm.registerTool(toolName, probe.tool));
}

module.exports = { createNativeProbe, registerNativeProbe, toolName };
