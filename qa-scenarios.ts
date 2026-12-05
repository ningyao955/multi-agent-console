import * as F from "./src/lib/fixtures";
import type { Task } from "./src/lib/domain";
import { applyProjectAction as A, guardDispatch, type CreateProjectInput, type MachineState } from "./src/lib/project-machine";
import { checkBindingSync, clearCredentialSecrets, listCatalog } from "./src/lib/providers";
import { defaultMonitors, serializeProjectData, DEFAULT_CHECK_INTERVAL } from "./src/lib/domain/project";
import { planDropAgent } from "./src/lib/provider-plans";
import { projectDataLeaksSecret, saveApiKey } from "./src/lib/providers";
import { NOTIFY_LEAD, NOTIFY_USER } from "./src/lib/ui-terms";

let failed = 0;
const ok = (c: boolean, m: string) => {
  if (!c) failed += 1;
  console.log(c ? "PASS" : "FAIL", m);
};
const base: MachineState = { users:F.users, agents:F.agents, tasks:F.tasks, auths:F.auths, sessions:F.sessions, messages:F.messages,
  projects:[F.demoProject], alerts:[], events:[], traces:[], watchdogMessages:[], faults:[], ciFailures:[], emittedKeys:[], usage:{}, monitorResume:{}, dispatchError:null, notice:null, selectedSessionId:null };
const now = new Date().toISOString();

ok(listCatalog().every((item) => item.channel === "api_key"), "0 catalog contains HTTP API entries only (no dead CLI entries)");

clearCredentialSecrets();
saveApiKey("anthropic", "sk-ant-qa-scenario-4821");
const readyAnthropic = checkBindingSync({provider:"anthropic",modelId:"claude-sonnet",channel:"api_key"}, now);
const missingCli = checkBindingSync({provider:"codex",modelId:"codex",channel:"cli"}, now);
const oai = checkBindingSync({provider:"openai",modelId:"gpt-4.1",channel:"api_key"}, now);
console.log("readyAnthropic", readyAnthropic.availability, "missingCli", missingCli.availability, "openai", oai.availability);
const mk = (extra: Partial<CreateProjectInput> = {}): CreateProjectInput => ({
  projectId: "p1",
  name: "P",
  goal: "G",
  ownerUserId: "user-duty",
  lead: { name: "L", duty: "负责", model: readyAnthropic },
  workers: [],
  watchdogEnabled: true,
  watchdogModel: readyAnthropic,
  checkInterval: DEFAULT_CHECK_INTERVAL,
  escalation: "both",
  monitors: defaultMonitors(),
  resume: {},
  ...extra,
});

// 3/12: reducer refuses unavailable
let s = A(base, {type:"create-project", input: mk({lead:{name:"L",duty:"",model:missingCli}})});
ok(!s.projects.find(p=>p.id==="p1"), "3 lead missing_cli -> not created");
s = A(base, {type:"create-project", input: mk({watchdogModel:oai})});
ok(!s.projects.find(p=>p.id==="p1"), "12 watchdog missing_key -> not created");
s = A(base, {type:"create-project", input: mk({watchdogEnabled:false, watchdogModel:oai})});
ok(!!s.projects.find(p=>p.id==="p1"), "watchdog off + unavailable model -> created (spec: only 已开启的 Watchdog 卡)");

// 10 + 6th step
s = A(base, {type:"create-project", input: mk()});
const p = s.projects.find(x=>x.id==="p1")!;
ok(p.workerAgentIds.length===0, "10 no workers -> workerAgentIds=[]");
ok(p.status==="active", "step6 status active");
const firstMsg = s.messages.find(m=>m.sessionId===s.selectedSessionId);
const firstBody = firstMsg && firstMsg.kind !== "report" ? firstMsg.body : "";
ok(!!firstMsg && firstMsg.role==="负责人", "step6 lead first message: "+firstBody.slice(0,30));
ok(p.monitors.filter(m=>m.enabled).map(m=>m.type).join()==="progress,drift,auth_pending,outbound,error", "1 defaults five on");

// 4 workers
const s4 = A(base, {type:"create-project", input: mk({projectId:"p4", workers:[{name:"W",duty:"写作",model:readyAnthropic}]})});
const p4 = s4.projects.find(x=>x.id==="p4")!; const w = s4.agents.find(a=>a.id===p4.workerAgentIds[0])!;
ok(w.reportsTo===p4.leadAgentId && w.canTalkToUser===false, "4 worker reportsTo lead & canTalkToUser false");

// 13 each default monitor triggers in a fresh project
for (const t of ["progress","drift","auth_pending","outbound","error"] as const) {
  const before = s.events.filter(e=>e.projectId==="p1"&&e.ruleType===t).length;
  const n = A(s, {type:"construct-monitor", projectId:"p1", monitorType:t});
  ok(n.events.filter(e=>e.projectId==="p1"&&e.ruleType===t).length>before, "13 construct "+t);
}

// 6 auth_pending -> notify user+lead, auth unchanged, trace
const s6 = A(s, {type:"construct-monitor", projectId:"p1", monitorType:"auth_pending"});
const auth = s6.auths.find(a=>a.projectId==="p1" && a.actionType==="other")!;
ok(auth.state==="pending", "6 auth still pending");
ok(s6.traces.some(t=>t.kind==="notify" && t.summary.includes(`${NOTIFY_USER}与${NOTIFY_LEAD}`)), "6 notify trace user+lead");
ok(s6.watchdogMessages.some(m=>m.from==="watchdog"), "6 user notified via watchdog chat");

// 6b event-driven: a natural pending auth past threshold without pressing buttons? (no timer) -> check: does any non-button action scan?
// simulate: add an overdue auth directly then resolve-auth of a different item - reducer outside machine; just record no timer.

// 7 forward
const s7 = A(s, {type:"watchdog-send", projectId:"p1", text:"帮我写个周报"});
ok(s7.traces.some(t=>t.kind==="forward"), "7 forward trace");
ok(!s7.traces.some(t=>t.kind==="dispatch" && t.actorId===p.watchdog.agentId), "7 no watchdog dispatch");
ok(s7.tasks.length===s.tasks.length, "7 no task created");

// 5 watchdog off/on restore
let s5 = A(s, {type:"set-monitor-enabled", projectId:"p1", monitorType:"drift", enabled:false});
s5 = A(s5, {type:"set-watchdog-enabled", projectId:"p1", enabled:false});
let p5 = s5.projects.find(x=>x.id==="p1")!;
ok(p5.monitors.every(m=>!m.enabled), "5 off -> all disabled");
const s5b = A(s5, {type:"set-monitor-enabled", projectId:"p1", monitorType:"progress", enabled:true});
ok(s5b.projects.find(x=>x.id==="p1")!.monitors.every(m=>!m.enabled), "5 cannot enable single");
const ev = s5.events.length;
let s5c = A(s5, {type:"construct-monitor", projectId:"p1", monitorType:"auth_pending"});
s5c = A(s5c, {type:"scan-monitors", projectId:"p1"});
ok(s5c.events.length===ev && s5c.alerts.length===s5.alerts.length, "5/A off -> no events, no alerts (locked doc version)");
s5 = A(s5, {type:"set-watchdog-enabled", projectId:"p1", enabled:true});
p5 = s5.projects.find(x=>x.id==="p1")!;
ok(p5.monitors.filter(m=>m.enabled).map(m=>m.type).join()==="progress,auth_pending,outbound,error", "5 restore prior selection (drift stays off)");

// 9 dispatch to unavailable
const leadId = p.leadAgentId;
const s9 = { ...s, agents: s.agents.map(a=>a.id===leadId && a.model ? {...a, model:{...a.model, availability:"missing_key" as const}}:a) };
const task: Task = { id:"new", goal:"x", role:"执行", ownerId:"user-duty", artifact:"纪要", agentId:leadId, status:"draft", updatedAt:now, parallel:false, projectId:"p1" };
const g = guardDispatch(s9, task);
ok(!g.ok && !!g.state.dispatchError, "9 rejected: "+g.state.dispatchError);

// 11 drop API provider ref -> agent blocked, model preserved, error event emitted
const leadBeforeDrop = s.agents.find(a=>a.id===leadId)!;
const plan = planDropAgent(leadBeforeDrop, s.agents, now)!;
const s11 = A(s, {type:"apply-availability", ...plan});
const lead11 = s11.agents.find(a=>a.id===leadId)!;
ok(lead11.runtime==="blocked", "11 blocked");
ok(lead11.model!.modelId==="claude-sonnet" && lead11.model!.provider==="anthropic", "11 model unchanged");
ok(s11.events.some(e=>e.projectId==="p1"&&e.ruleType==="error"&&e.subjectId===leadId), "11 error event");
// 11 with error monitor off
let s11b = A(s, {type:"set-monitor-enabled", projectId:"p1", monitorType:"error", enabled:false});
const ev11 = s11b.events.length; s11b = A(s11b, {type:"apply-availability", ...plan});
console.log("INFO 11 error monitor off -> events added:", s11b.events.length-ev11);

// 8 secret
saveApiKey("openai","sk-test-SECRET-9999");
const snap = serializeProjectData(p, s.agents);
ok(!projectDataLeaksSecret(snap) && !JSON.stringify(s).includes("sk-test-SECRET-9999") && !JSON.stringify(s).includes("sk-ant-qa-scenario-4821"), "8 no plaintext key in project data/state");

// B drift: rejected twice / 2x estimate?
const s13 = A(s, {type:"construct-monitor", projectId:"p1", monitorType:"drift"});
console.log("INFO drift event:", s13.events.filter(e=>e.ruleType==="drift").map(e=>e.message));
if (failed > 0) {
  console.error(`${failed} scenario(s) failed`);
  process.exit(1);
}
