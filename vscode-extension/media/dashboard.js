(() => {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  let state;
  let mode = "conversation";
  let priorCount = 0;
  let priorRun;
  let unread = 0;
  const text = (node, value) => { node.textContent = value; };
  const send = (action, extra = {}) => vscode.postMessage({ action, ...extra });
  for (const action of ["connect", "disconnect", "terminal", "import", "export"]) {
    $(action).addEventListener("click", () => send(action));
  }
  $("runs").addEventListener("change", () => send("select", { runId: $("runs").value }));
  for (const tab of ["conversation", "activity"]) $(tab).addEventListener("click", () => {
    mode = tab;
    priorRun = undefined;
    $(tab).setAttribute("aria-pressed", "true");
    $(tab === "conversation" ? "activity" : "conversation").setAttribute("aria-pressed", "false");
    render();
  });
  $("raw").addEventListener("change", () => render());
  $("latest").addEventListener("click", () => {
    $("timeline").scrollTop = $("timeline").scrollHeight;
    unread = 0;
    text($("unread"), "");
  });
  const rawKinds = new Set(["session-text", "dispatch-intent", "callback-queued"]);
  function render() {
    if (!state) return;
    text($("connection"), state.connection);
    $("disconnect").disabled = state.connection !== "Connected";
    const run = state.runs.find((item) => item.id === state.selectedId);
    $("runs").replaceChildren(...state.runs.map((item) => {
      const option = document.createElement("option");
      option.value = item.id;
      text(option, `${item.status} / ${item.goal || item.id.slice(0, 8)}`);
      option.selected = item.id === state.selectedId;
      return option;
    }));
    $("runs").disabled = !state.runs.length || state.offline;
    text($("goal"), run?.goal || (run ? `Run ${run.id.slice(0, 8)}` : "No assignment selected"));
    const activeWorker = run?.workers?.find((worker) => ["preparing", "dispatching", "running", "awaiting_host", "stopping"].includes(worker.status));
    const stage = run?.status === "running" ? run.discussion?.find((item) => item.attemptId === activeWorker?.id)?.stage : undefined;
    text($("phase"), run ? `${run.status} / ${stage || run.phase || "recorded"}` : "Awaiting connection");
    text($("metrics"), run && !state.offline ?
      `${run.activeAgents} active worker(s) · ${run.pendingQuestions} pending question(s)\n${run.usage.tokens.toLocaleString()} reported tokens · $${run.usage.costUsd.toFixed(6)} provider-reported` :
      "Saved record / read-only");
    text($("reason"), run?.reason || "");
    $("tasks").replaceChildren(...(run?.tasks || []).map((task) => {
      const node = document.createElement("div");
      node.className = "task";
      text(node, task.title);
      const label = document.createElement("span");
      text(label, task.status);
      node.append(label);
      return node;
    }));
    $("terminal").disabled = state.offline || !run?.workers?.some((worker) => worker.terminalState === "opened");
    $("export").disabled = !run || state.syncing;
    $("raw-label").hidden = mode !== "conversation";
    const timeline = $("timeline");
    const atBottom = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < 40;
    const scroll = timeline.scrollTop;
    const reset = priorRun !== state.selectedId;
    const expanded = new Set([...timeline.querySelectorAll("article[data-id]")].filter((node) => node.querySelector("details")?.open).map((node) => node.dataset.id));
    const records = mode === "conversation" ? state.interactions.filter((item) =>
      item.kind !== "tool-activity" && ($("raw").checked || !rawKinds.has(item.kind))) :
      [...state.interactions.filter((item) => item.kind === "tool-activity"),
        ...state.events.map((event) => ({ id: `event:${event.seq}`, sender: "supervisor", kind: "lifecycle", at: event.at, text: event.type }))].sort((a, b) => a.at - b.at);
    timeline.replaceChildren(...records.map((item) => {
      const node = document.createElement("article");
      node.dataset.id = item.id;
      node.className = ["host", "worker", "supervisor"].includes(item.sender) ? item.sender : "supervisor";
      if (["authorization", "review", "assessment"].includes(item.kind)) node.classList.add("authority");
      const label = document.createElement("div");
      label.className = "record-label";
      text(label, `${item.sender === "host" ? "Host / Copilot" : item.sender === "worker" ? "Worker / OpenCode" : "Supervisor"} - ${item.kind}`);
      const time = document.createElement("time");
      text(time, new Date(item.at).toLocaleString());
      const content = document.createElement("div");
      content.className = "record-text";
      text(content, item.text.slice(0, 1800));
      node.append(label, time, content);
      if (item.text.length > 1800) {
        const details = document.createElement("details");
        details.open = !reset && expanded.has(item.id);
        const summary = document.createElement("summary");
        text(summary, "Read remaining text");
        const remainder = document.createElement("div");
        remainder.className = "record-text";
        text(remainder, item.text.slice(1800));
        details.append(summary, remainder);
        node.append(details);
      }
      return node;
    }));
    if (!records.length) {
      const empty = document.createElement("p");
      empty.className = "empty";
      text(empty, state.syncing ? "Loading recorded interactions..." : "No recorded entries in this view yet.");
      timeline.append(empty);
    }
    if (reset || atBottom) {
      timeline.scrollTop = timeline.scrollHeight;
      unread = 0;
      text($("unread"), "");
    }
    else {
      timeline.scrollTop = scroll;
      if (records.length > priorCount) {
        unread += records.length - priorCount;
        text($("unread"), `+${unread}`);
      }
    }
    priorRun = state.selectedId;
    priorCount = records.length;
  }
  window.addEventListener("message", (event) => {
    if (event.data?.type !== "state") return;
    state = event.data;
    render();
  });
  send("ready");
})();
