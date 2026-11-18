import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const source = new URL("../vscode-extension/", import.meta.url);
const target = new URL("../dist/vscode-experimental/", import.meta.url);
await mkdir(target, { recursive: true });
for (const path of ["extension.cjs", "dashboard.cjs", "native-tool.cjs", "native-run.cjs", "native-activity.cjs", "media", "README.md"]) {
  await cp(new URL(path, source), new URL(path, target), { recursive: true });
}
const manifest = JSON.parse(await readFile(new URL("package.json", source), "utf8"));
manifest.displayName += " (Experimental Native)";
manifest.engines.vscode = "^1.144.0";
manifest.chaperonExperimentalNative = true;
manifest.enabledApiProposals = ["chatParticipantAdditions", "toolProgress"];
manifest.activationEvents.push("onChatParticipant:chaperon.activity");
manifest.contributes.commands.push({
  command: "opencodeSwarm.followNative", title: "Chaperon: Follow Run in Native Chat (Experimental)",
});
manifest.contributes.chatParticipants = [{
  id: "chaperon.activity", name: "chaperon", fullName: "OpenCode Activity",
  description: "Read-only native timeline of observed Chaperon worker activity. No inference or execution.",
  isSticky: true,
  commands: [{ name: "follow", description: "Follow a run using an absolute private connection-file path (up to 15 minutes)." }],
}];
await writeFile(new URL("package.json", target), JSON.stringify(manifest, null, 2) + "\n");
console.log(`Experimental companion built at ${fileURLToPath(target)}`);
