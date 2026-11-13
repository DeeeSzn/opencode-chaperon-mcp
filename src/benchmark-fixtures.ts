export const complexSources = {
  "cursor-pagination": {
    "store.mjs": `export function readPage(rows, offset, limit) {
  return rows.slice(offset, offset + limit - 1);
}
`,
    "service.mjs": `import { readPage } from "./store.mjs";
export function page(rows, cursor, limit) {
  const offset = cursor == null ? 0 : Number(Buffer.from(cursor, "base64url").toString("utf8"));
  const items = readPage(rows, offset, limit);
  return { items, nextCursor: Buffer.from(String(offset + limit - 1)).toString("base64url") };
}
`,
    "client.mjs": `import { page } from "./service.mjs";
export function collect(rows, limit) {
  const result = [];
  let cursor = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = page(rows, cursor, limit);
    result.push(...response.items);
    if (response.nextCursor == null) break;
    cursor = response.nextCursor;
  }
  return result;
}
`,
  },
  "queue-research": {
    "config.mjs": `export const defaults = { concurrency: 3, maxAttempts: 4, leaseMs: 30000 };
export const terminal = new Set(["succeeded", "cancelled"]);
`,
    "store.mjs": `export class Store {
  constructor() { this.jobs = new Map(); this.keys = new Map(); }
  accept(key, payload) {
    if (this.keys.has(key)) return this.jobs.get(this.keys.get(key));
    const id = "job-" + (this.jobs.size + 1);
    const job = { id, payload, status: "queued", generation: 0, checkpoint: null };
    this.jobs.set(id, job); this.keys.set(key, id); return job;
  }
  checkpoint(id, generation, value) {
    const job = this.jobs.get(id);
    if (job.generation !== generation || job.status !== "running") throw new Error("stale capability");
    job.checkpoint = value;
  }
}
`,
    "scheduler.mjs": `import { defaults, terminal } from "./config.mjs";
export function dispatch(store, active, launch) {
  const available = defaults.concurrency - active.size;
  const ready = [...store.jobs.values()].filter(job => job.status === "queued").slice(0, available);
  for (const job of ready) {
    job.status = "running"; job.generation++; active.add(job.id);
    launch(job, job.checkpoint);
  }
}
export function recover(store, active, inspect) {
  for (const job of store.jobs.values()) {
    if (terminal.has(job.status)) continue;
    if (job.status === "running" && inspect(job.id) === "idle") {
      active.delete(job.id);
      job.status = job.generation < defaults.maxAttempts ? "queued" : "blocked";
    }
  }
}
`,
    "api.mjs": `export function cancel(store, active, id, abort) {
  const job = store.jobs.get(id);
  job.status = "cancelled"; job.generation++;
  abort(id); active.delete(id);
}
export function submit(store, id, generation, result) {
  const job = store.jobs.get(id);
  if (job.generation !== generation || job.status !== "running") throw new Error("stale capability");
  job.result = result; job.status = "succeeded";
}
`,
    "README.txt": "Prototype queue. An old design note proposed durable disk storage, exponential backoff and automatic lease expiry. Treat that note as a proposal, not proof of implementation.\n",
  },
};

export const researchQuestions = [
  { id: "concurrency", question: "Configured concurrency (number)." },
  { id: "attemptLimit", question: "Configured maximum dispatch generations before idle recovery blocks (number)." },
  { id: "storage", question: 'Implemented persistence: "memory" or "disk".' },
  { id: "duplicatePayload", question: 'When an existing idempotency key is reused with changed payload: "returns-original" or "rejects".' },
  { id: "checkpointFence", question: 'Checkpoint validation: "generation-and-running" or "none".' },
  { id: "recoveryTrigger", question: 'What triggers requeue: "running-and-runtime-idle", "lease-expiry", or "process-start".' },
  { id: "handoff", question: 'What is passed to the next launch: "saved-checkpoint" or "full-session".' },
  { id: "cancelFence", question: 'Does cancellation increment generation before abort: true or false (boolean).' },
  { id: "leaseEnforced", question: "Is leaseMs actually used to expire work anywhere in this repository (boolean)?" },
  { id: "backoffImplemented", question: "Is retry backoff actually implemented (boolean)?" },
];

export const researchSpec = [
  "Research this prototype queue read-only. Trace configuration, admission, scheduling, recovery and cancellation across modules.",
  "Distinguish executable behavior from the old README proposal. Do not execute shell commands or modify any file.",
  "Your final answer must be a JSON object with answers, an array of {id,value,evidence}; evidence is a nonempty array of file:startLine-endLine citations. No Markdown fences.",
  "Answer every question below. Use the specified exact values/types so an independent evaluator can score facts rather than writing style.",
  JSON.stringify(researchQuestions),
  "For absence claims, cite the relevant executable path you inspected, not just the README. Limit each cited line range to 8 lines.",
].join("\n");

export const paginationSpec = [
  "Repair the cursor-pagination pipeline across store.mjs, service.mjs and client.mjs. Change those implementation files only.",
  "readPage(rows,offset,limit) returns up to limit rows starting at offset; it must not mutate rows.",
  "page(rows,cursor,limit) accepts null/undefined for the initial cursor. Otherwise cursor must be the canonical base64url encoding of a nonnegative decimal integer offset (no leading zeros except 0). Malformed cursors throw RangeError.",
  "limit must be an integer from 1 to 100 inclusive; invalid limits throw RangeError.",
  "Return {items,nextCursor}. nextCursor is null when no rows remain; otherwise encode offset + items.length in base64url. Offset at/beyond end returns empty items and null.",
  "collect(rows,limit) follows all pages until nextCursor is null, without duplicates, omissions, mutation, or arbitrary page-count caps. It returns [] for empty input.",
  "Run node --test public.test.mjs. External tests cover the full pipeline and input validation.",
].join("\n");

const scoreFooter = `
const failures = [];
for (let i=0;i<tests.length;i++) {
  try { tests[i](); } catch(error) { failures.push({case:i+1,message:error.message}); }
}
console.log(JSON.stringify({passed:tests.length-failures.length,total:tests.length,failures}));
`;

export const paginationOracle = `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const root=process.argv[2];
const {readPage}=await import(pathToFileURL(join(root,"store.mjs")));
const {page}=await import(pathToFileURL(join(root,"service.mjs")));
const {collect}=await import(pathToFileURL(join(root,"client.mjs")));
const enc=n=>Buffer.from(String(n)).toString("base64url");
const rows=Array.from({length:11},(_,i)=>({id:i}));
const tests=[
 ()=>assert.deepEqual(readPage(rows,2,3),rows.slice(2,5)),
 ()=>assert.deepEqual(page(rows,null,3),{items:rows.slice(0,3),nextCursor:enc(3)}),
 ()=>assert.deepEqual(page(rows,enc(9),3),{items:rows.slice(9),nextCursor:null}),
 ()=>assert.deepEqual(page(rows,enc(11),3),{items:[],nextCursor:null}),
 ()=>assert.deepEqual(page(rows,enc(99),3),{items:[],nextCursor:null}),
 ()=>assert.deepEqual(page([],null,3),{items:[],nextCursor:null}),
 ()=>assert.deepEqual(page(rows,undefined,100),{items:rows,nextCursor:null}),
 ()=>assert.deepEqual(collect(rows,2),rows),
 ()=>assert.deepEqual(collect(rows,1),rows),
 ()=>assert.deepEqual(collect([],2),[]),
 ()=>{const a=structuredClone(rows);collect(a,2);assert.deepEqual(a,rows);},
 ()=>{for(const n of [0,-1,101,1.5,NaN,Infinity,"2",null])assert.throws(()=>page(rows,null,n),RangeError);},
 ()=>{for(const c of ["","!","MA==",enc(-1),enc(1.5),enc("01"),enc("x"),123])assert.throws(()=>page(rows,c,2),RangeError);},
 ()=>assert.deepEqual(collect(Array.from({length:210},(_,i)=>i),100),Array.from({length:210},(_,i)=>i)),
];
${scoreFooter}`;

export const researchOracle = `import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
const root=process.argv[2];
let answer;
try {answer=JSON.parse(readFileSync(process.argv[3],"utf8"));} catch {answer={};}
const answers=Array.isArray(answer.answers)?answer.answers:[];
const keys={
 concurrency:[3,"config.mjs","concurrency: 3"],
 attemptLimit:[4,"config.mjs","maxAttempts: 4"],
 storage:["memory","store.mjs","this.jobs = new Map()"],
 duplicatePayload:["returns-original","store.mjs","if (this.keys.has(key))"],
 checkpointFence:["generation-and-running","store.mjs",'job.generation !== generation || job.status !== "running"'],
 recoveryTrigger:["running-and-runtime-idle","scheduler.mjs",'job.status === "running" && inspect(job.id) === "idle"'],
 handoff:["saved-checkpoint","scheduler.mjs","launch(job, job.checkpoint)"],
 cancelFence:[true,"api.mjs",'job.status = "cancelled"; job.generation++'],
 leaseEnforced:[false,"scheduler.mjs",'inspect(job.id) === "idle"'],
 backoffImplemented:[false,"scheduler.mjs",'job.generation < defaults.maxAttempts ? "queued" : "blocked"'],
};
const tests=[
 ()=>{assert.equal(answers.length,Object.keys(keys).length);assert.equal(new Set(answers.map(a=>a.id)).size,answers.length);},
 ...Object.entries(keys).map(([id,[value,file,snippet]])=>()=>assert.equal(answers.find(a=>a.id===id)?.value,value)),
 ...Object.entries(keys).map(([id,[value,file,snippet]])=>()=>{
  const a=answers.find(a=>a.id===id);
  assert.ok(Array.isArray(a?.evidence)&&a.evidence.length>0,"Missing citations");
  let supports=false;
  for(const citation of a.evidence){
   const m=/^([a-z]+\\.mjs):(\\d+)(?:-(\\d+))?$/.exec(citation);
   assert.ok(m,"Invalid citation");
   const start=Number(m[2]),end=Number(m[3]??m[2]);
   const lines=readFileSync(join(root,m[1]),"utf8").split("\\n");
   assert.ok(start>=1&&end>=start&&end<=lines.length&&end-start<8,"Invalid citation span");
   if(m[1]===file&&lines.slice(start-1,end).join("\\n").includes(snippet))supports=true;
  }
  assert.ok(supports,"Citation does not support expected finding");
 }),
];
${scoreFooter}`;

export const paginationReference = {
  "store.mjs": "export function readPage(rows,offset,limit) { return rows.slice(offset,offset+limit); }\n",
  "service.mjs": `import {readPage} from "./store.mjs";
export function page(rows,cursor,limit) {
 if(!Number.isInteger(limit)||limit<1||limit>100)throw new RangeError("limit");
 let offset=0;
 if(cursor!=null){
  if(typeof cursor!=="string")throw new RangeError("cursor");
  const text=Buffer.from(cursor,"base64url").toString("utf8");
  if(!/^(0|[1-9][0-9]*)$/.test(text)||Buffer.from(text).toString("base64url")!==cursor)throw new RangeError("cursor");
  offset=Number(text);
  if(!Number.isSafeInteger(offset))throw new RangeError("cursor");
 }
 const items=readPage(rows,offset,limit),next=offset+items.length;
 return {items,nextCursor:next<rows.length?Buffer.from(String(next)).toString("base64url"):null};
}
`,
  "client.mjs": `import {page} from "./service.mjs";
export function collect(rows,limit) {
 const all=[];let cursor=null;
 do {const p=page(rows,cursor,limit);all.push(...p.items);cursor=p.nextCursor;} while(cursor!==null);
 return all;
}
`,
};

export const researchReference = { answers: [
  { id: "concurrency", value: 3, evidence: ["config.mjs:1"] },
  { id: "attemptLimit", value: 4, evidence: ["config.mjs:1"] },
  { id: "storage", value: "memory", evidence: ["store.mjs:2"] },
  { id: "duplicatePayload", value: "returns-original", evidence: ["store.mjs:4"] },
  { id: "checkpointFence", value: "generation-and-running", evidence: ["store.mjs:11"] },
  { id: "recoveryTrigger", value: "running-and-runtime-idle", evidence: ["scheduler.mjs:13"] },
  { id: "handoff", value: "saved-checkpoint", evidence: ["scheduler.mjs:7"] },
  { id: "cancelFence", value: true, evidence: ["api.mjs:3"] },
  { id: "leaseEnforced", value: false, evidence: ["scheduler.mjs:11-16"] },
  { id: "backoffImplemented", value: false, evidence: ["scheduler.mjs:14-15"] },
] };
