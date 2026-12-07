/** Deterministic decisions. No user-message parsing, project allowlists or hardcoded paths. */
export const TERMINAL = new Set(['VERIFIED', 'DONE', 'COMPLETED', 'CANCELLED', 'USER_EXCLUDED', 'N/A_WITH_REASON']);
export const PASSIVE = new Set(['WAITING_EXTERNAL', 'BLOCKED_REAL_HUMAN_GATE', 'BLOCKED', 'WAITING_OWNER']);

export function normalizePath(value) {
  const raw = String(value ?? '').trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return /^[a-zA-Z]:\//.test(raw) ? raw.toLowerCase() : raw;
}
/** Machine fields are taken from the current compact header, never append-only history. */
export function readMachineHeader(workflowText) {
  if (typeof workflowText !== 'string') return {ok:false,reason:'checkpoint-unavailable'};
  // The compact header precedes the first second-level section; historical
  // notes below it are not machine state. An older flat checkpoint still works.
  const header=workflowText.split(/\r?\n(?=##\s)/,1)[0];
  const fields={};
  for (const line of header.split(/\r?\n/)) {
    const match=line.match(/^(Status|Human gate|Next execution):[ \t]*([^\r\n]*)$/i);
    if(!match)continue;
    const key=match[1].toLowerCase();
    (fields[key]??=[]).push(match[2].trim());
  }
  const machineValue = raw => {
    if (typeof raw !== 'string') return null;
    const match=raw.match(/^([a-z][a-z0-9_-]*)(?:[ \t]*\([^()\r\n]*\))?$/i);
    return match?match[1].toLowerCase():null;
  };
  // A second Human gate is never safe to reconcile automatically; even if
  // both say 'none', competing writers violated the checkpoint contract.
  if((fields['human gate']?.length??0)!==1)
    return {ok:false,reason:(fields['human gate']?.length??0)>1?'human-gate-duplicate':'human-gate'};
  const human=machineValue(fields['human gate'][0]);
  const scoped=fields['human gate'][0].match(/^task\s*\(([^()\r\n]+)\)$/i);
  if(human!=='none'&&!scoped)return {ok:false,reason:'human-gate'};
  const statuses=(fields.status??[]).map(machineValue);
  const executions=(fields['next execution']??[]).map(machineValue);
  const knownStatuses=new Set(['in_progress','done','waiting_external','blocked']);
  const knownExecutions=new Set(['runnable','awaiting_children','none']);
  // A valid ready task cannot authorize guesses about missing or malformed
  // machine fields. Duplicate *known* values are a repairable old snapshot.
  if(!statuses.length||statuses.some(x=>!knownStatuses.has(x)))
    return {ok:false,reason:'workflow-not-active'};
  if(!executions.length||executions.some(x=>!knownExecutions.has(x)))
    return {ok:false,reason:'next-execution-missing-or-invalid'};
  return {ok:true,human,gateTask:scoped?.[1].trim()??null,status:statuses.length===1?statuses[0]:null,
    nextExecution:executions.length===1?executions[0]:null,
    inconsistent:statuses.length!==1||executions.length!==1,
    duplicates:{status:statuses.length,execution:executions.length}};
}

const ACTIONABLE=new Set(['PENDING','PLANNED','READY','PREPARING','BUILDING','IN_PROGRESS',
  'REVIEW','REVIEWING','DELIVERY','DEPLOYING','READY_FOR_LIVE','READY_TO_SHIP','FAILED',
  'NEEDS_FIXES','TO_DO','TODO']);
const NEW_READY=new Set(['PENDING','PLANNED','READY','PREPARING','READY_TO_SHIP','NEEDS_FIXES','TO_DO','TODO']);
const LEGACY_CLOSED=new Set(['VERIFIED','COMPLETED']);
const excluded=new Set(['CANCELLED','USER_EXCLUDED','N/A_WITH_REASON']);
const statusOf=r=>String(r?.status??'').trim().toUpperCase();
const nonempty=v=>typeof v==='string'&&!!v.trim();
// Compact closure is a recorded historical delivery, not a current runtime probe.
// Evidence is validated at close; neither current HEAD nor mutable plan hashes are inputs.
export function deliveryRecorded(row){
  const d=row?.delivery;
  if(!d||typeof d!=='object'||Array.isArray(d)||!['deployment','non_deployment'].includes(d.kind))return false;
  if(typeof d.candidate!=='string'||!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(d.candidate))return false;
  const ref=x=>typeof x==='string'&&/^(?:[0-9a-f]{40}|[0-9a-f]{64}):[^\r\n]+$/i.test(x);
  if(!ref(d.review_ref)||!ref(d.delivery_ref)||!nonempty(d.result))return false;
  if(d.kind==='deployment' ? d.deployed_commit!==d.candidate : d.deployed_commit!=null)return false;
  const deferred=Object.hasOwn(d,'deferred_req_ids')?d.deferred_req_ids:[];
  return Array.isArray(deferred)&&deferred.every(nonempty)&&new Set(deferred).size===deferred.length;
}
// Acceptance is a separate recorded fact, never inferred from delivery or test counts.
export function acceptanceRecorded(row){
  const a=row?.delivery?.acceptance;
  if(!deliveryRecorded(row)||!a||a.candidate!==row.delivery.candidate||a.verdict!=='passed'||typeof a.evidence_ref!=='string'||!(/^(?:[0-9a-f]{40}|[0-9a-f]{64}):[^\r\n]+$/i.test(a.evidence_ref)))return false;
  if(!Array.isArray(a.scenarios)||!a.scenarios.length||!a.scenarios.every(nonempty)||new Set(a.scenarios).size!==a.scenarios.length)return false;
  if(a.scenarios.some(x=>(row.delivery.deferred_req_ids??[]).includes(x)))return false;
  const required=row.acceptance_required??[];
  return Array.isArray(required)&&required.every(x=>nonempty(x)&&a.scenarios.includes(x)&&!(row.delivery.deferred_req_ids??[]).includes(x));
}
export function acceptanceState(row){
  if(acceptanceRecorded(row))return 'recorded';
  if(row?.delivery?.acceptance||row?.acceptance_required?.length&&(deliveryRecorded(row)||statusOf(row)==='DONE'))return 'pending';
  if(deliveryRecorded(row))return statusOf(row)==='DONE'?'historical-unverified':'pending';
  return 'not-recorded';
}
export function closed(row){return !row?.scope_pending_children&&(LEGACY_CLOSED.has(statusOf(row))||(statusOf(row)==='DONE'&&deliveryRecorded(row)&&acceptanceState(row)!=='pending'));}
const priorityOf=v=>typeof v==='string'&&/^P[0-9]$/i.test(v)?Number(v[1]):Number.isInteger(v)&&v>=0&&v<=9?v:null;
const posOf=v=>Number.isSafeInteger(v)&&v>0?v:Number.MAX_SAFE_INTEGER;
export function taskIndex(scope){
  const ids=new Map(),duplicates=new Set();
  for(const row of Array.isArray(scope?.tasks)?scope.tasks:[]){
    if(!row||!nonempty(row.id))continue;
    if(ids.has(row.id))duplicates.add(row.id);else ids.set(row.id,row);
  }
  for(const id of duplicates)ids.delete(id);
  return ids;
}
/** Read-only task projection used by Reporter and the execution queue. No Python,
 * Git, maps or historical proof audit needed to count registered obligations. */
export function queueProgress(scope){
  if(scope?.schema!=='openworkflow-progress-scope-v1'||!Array.isArray(scope.tasks))return {measurable:false};
  const ids=taskIndex(scope),conflicts=new Set(),positions=new Set();
  let malformed=0,issues=false;
  for(const r of scope.tasks){if(!r||!nonempty(r.id))malformed++;else if(!ids.has(r.id))conflicts.add(r.id);}
  issues=!!(malformed||conflicts.size||!Array.isArray(Object.hasOwn(scope,'owner_inputs')?scope.owner_inputs:[]));
  const historical=[],recorded=[],external=[],reconcile=[],unmapped=[];
  let total=malformed+conflicts.size,hasMaps=false;
  for(const row of ids.values()){
    const st=statusOf(row);if(excluded.has(st))continue;
    total++;
    if(Array.isArray(row.maps)&&row.maps.length)hasMaps=true;else unmapped.push(row.id);
    if(closed(row)){
      if(LEGACY_CLOSED.has(st))historical.push(row.id);
      else {recorded.push(row.id);if(row.delivery.deferred_req_ids?.length)external.push(row.id);}
      continue;
    }
    if(st==='DONE'||!ACTIONABLE.has(st)&&!PASSIVE.has(st)){reconcile.push(row.id);issues=true;}
    if(st==='WAITING_EXTERNAL'&&row.execution_state==='delivered_awaiting_evidence')reconcile.push(row.id);
    const pos=posOf(row.queue_position);if(pos!==Number.MAX_SAFE_INTEGER){if(positions.has(pos))issues=true;positions.add(pos);}
    if(priorityOf(row.priority)===null||!Array.isArray(row.blocked_by)||!row.blocked_by.every(nonempty))issues=true;
  }
  const pending=(Array.isArray(scope.owner_inputs)?scope.owner_inputs:[]).some(x=>x?.reconciled===false);
  const done=historical.length+recorded.length;
  return {projection:'v4',measurable:total>0,requirements_measurable:false,tasks:{done,total},
    engineering_delivery:{done,total,certified_task_ids:recorded,legacy_closed_task_ids:historical,external_evidence_task_ids:external,reconcile_task_ids:reconcile,optional_observation_task_ids:[],recorded_count:recorded.length,historical_count:historical.length},
    queue_registration_complete:!issues,hasMaps,unmapped_tasks:hasMaps?unmapped:[],map_diagnostics:[],
    ...(issues||pending?{reason:'Есть неподтверждённые записи или новые поручения; показан зарегистрированный объём.'}:{})};
}
function intakeTargets(scope){
  const inputs=Array.isArray(scope?.owner_inputs)?scope.owner_inputs:[];
  return new Set(inputs.filter(x=>x?.reconciled===false&&Array.isArray(x.target_task_ids)).flatMap(x=>x.target_task_ids));
}
/** Exclusive owner-directed focus: include the entire subtree and its real
 * prerequisites (including their children). No priority-based inference. */
export function focusScope(scope){
  if(!scope?.focus)return null;
  const ids=taskIndex(scope),root=ids.get(scope.focus.task_id),included=new Set();
  if(!root)return included;
  const visit=id=>{if(included.has(id)||!ids.has(id))return;included.add(id);const row=ids.get(id);
    for(const child of ids.values())if(child.parent_id===id)visit(child.id);
    for(const dep of Array.isArray(row.blocked_by)?row.blocked_by:[])if(!closed(ids.get(dep)))visit(dep);
  };visit(root.id);return included;
}
/** Local quarantine: malformed records/edges never license dispatch of that task.
 * Position is ordering metadata, not a permission or global execution gate. */
export function certifiedReadyQueueIds(scope){
  if(scope?.schema!=='openworkflow-progress-scope-v1'||!Array.isArray(scope.tasks))return [];
  const ids=taskIndex(scope),pending=intakeTargets(scope),ready=[],focus=focusScope(scope);
  for(const row of ids.values()){
    const status=statusOf(row),priority=priorityOf(row.priority);
    if((!NEW_READY.has(status)&&!(scope.storage_backend==='sqlite'&&status==='REVIEW'))||priority===null||pending.has(row.id)||focus&&!focus.has(row.id)||row.assignment||row.scope_pending_children)continue;
    if(!Array.isArray(row.blocked_by)||new Set(row.blocked_by).size!==row.blocked_by.length)continue;
    if(row.blocked_by.some(id=>!nonempty(id)||pending.has(id)||!closed(ids.get(id))))continue;
    if(['delivered_awaiting_evidence','waiting_external','blocked','running','assigned'].includes(String(row.execution_state??'').toLowerCase()))continue;
    ready.push({id:row.id,priority,position:posOf(row.queue_position)});
  }
  ready.sort((a,b)=>a.priority-b.priority||a.position-b.position||(a.id<b.id?-1:a.id>b.id?1:0));
  return ready.map(x=>x.id);
}
export function evaluateWork(scope, workflowText) {
  if (!scope || scope.schema !== 'openworkflow-progress-scope-v1' || !Array.isArray(scope.tasks))
    return {ok:false,reason:'missing-or-empty-workflow-scope'};
  const header=readMachineHeader(workflowText);
  if(!header.ok)return {ok:false,reason:header.reason};
  const ids=taskIndex(scope),certifiedReady=certifiedReadyQueueIds(scope);
  const pending=(Array.isArray(scope.owner_inputs)?scope.owner_inputs:[]).some(x=>x?.reconciled===false&&nonempty(x.id));
  if(header.gateTask){
    const gateRow=ids.get(header.gateTask);
    if(!gateRow||!PASSIVE.has(statusOf(gateRow))||certifiedReady.includes(header.gateTask))return {ok:false,reason:'human-gate'};
    if(!certifiedReady.length&&![...ids.values()].some(r=>r.id!==header.gateTask&&r.assignment))return {ok:false,reason:'human-gate'};
  }
  const rescueHandoff=(certifiedReady.length>0||pending&&!header.gateTask||!!header.gateTask&&[...ids.values()].some(r=>r.id!==header.gateTask&&r.assignment))&&
    (header.inconsistent||header.status!=='in_progress'||header.nextExecution!=='runnable'||!!header.gateTask);
  if(header.inconsistent&&!rescueHandoff)return {ok:false,reason:'checkpoint-ambiguous-no-certified-ready-work'};
  if(header.status==='done'&&!rescueHandoff)return {ok:false,reason:'workflow-not-active'};
  if(header.nextExecution==='none'&&!rescueHandoff)return {ok:false,reason:'no-runnable-transition'};
  const focus=focusScope(scope);
  const count=[...ids.values()].filter(r=>{
    if(focus&&!focus.has(r.id)&&!r.assignment)return false;
    if(r.scope_pending_children&&!r.assignment)return false;
    const st=statusOf(r);
    // A ready-labelled row with an explicit unsatisfied dependency is not
    // executable. Recover assigned/in-progress work separately; do not loop
    // merely because another task is waiting for its prerequisite.
    if(NEW_READY.has(st)&&Array.isArray(r.blocked_by)&&r.blocked_by.some(id=>!nonempty(id)||!closed(ids.get(id))))return false;
    return !!r.assignment||ACTIONABLE.has(st)||st==='DONE'&&!closed(r);
  }).length;
  if(!count&&!pending)return {ok:false,reason:'no-actionable-work'};
  return {ok:true,reason:rescueHandoff?'queue-handoff-needed':'actionable-work',count,
    mode:rescueHandoff?'runnable':header.nextExecution,
    ...(rescueHandoff?{certifiedReady}:{}),...(header.gateTask?{gateTask:header.gateTask}:{}),
    ...(header.inconsistent?{checkpointInconsistent:true}:{})};
}
export function sessionMatches(info,id,repo,agentId) {
  if (!info || info.id !== id || info.parentID) return false;
  if (typeof info.agent === 'string' && info.agent.toLowerCase() !== agentId.toLowerCase()) return false;
  const loc = info.directory ?? info.location?.directory;
  return !loc || normalizePath(loc) === normalizePath(repo);
}
export function eventSessionId(event) {
  const p = event?.properties ?? event?.data ?? {};
  return p.sessionID ?? p.sessionId ?? p.info?.id ?? event?.sessionID ?? null;
}
export function eventReason(event) {
  const p = event?.properties ?? event?.data ?? {};
  return p.reason ?? p.error?.type ?? null;
}
export function safePermissionCount(data) {
  if (Array.isArray(data)) return data.length;
  if (Array.isArray(data?.data)) return data.data.length;
  if (Array.isArray(data?.items)) return data.items.length;
  return null;
}
export function fingerprint(scope) {
  // Deliberately exclude workflow_state.md, Git HEAD, timestamps and reports:
  // prose checkpoints and documentation commits are NOT proof that real work
  // advanced. Only actual task/intake transitions reset the retry budget.
  const tasks = [...taskIndex(scope).values()].map(t => [t.id,statusOf(t),closed(t),t.execution_state??null,t.delivery?.candidate??null,t.candidate_commit??null,Array.isArray(t.blocked_by)?[...t.blocked_by].sort():null]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  const admitted = certifiedReadyQueueIds(scope).sort();
  const inputs = (Array.isArray(scope.owner_inputs) ? scope.owner_inputs : [])
    .map(i => `${i?.id || ''}:${i?.reconciled === true ? 'reconciled' : 'open'}`).sort();
  return JSON.stringify([tasks,inputs,admitted,scope?.focus?.task_id??null,...(scope?.storage_backend==='sqlite'?[...taskIndex(scope).values()].map(r=>[r.id,r.assignment?.token??null,r.assignment?.child_session??null]).sort():[])]);
}
export function assessAttempt(state, sig, cfg, now) {
  if (!state?.armedSessionId || state.suspended || !state.lastSucceededAt || !state.lastStartedAt)
    return {ok:false, reason:'unarmed-or-not-succeeded'};
  if (state.lastSucceededAt < state.lastStartedAt) return {ok:false,reason:'execution-running'};
  if (state.lastSucceededAt > now+5000 || now-state.lastSucceededAt > cfg.maxIdleAgeMs)
    return {ok:false,reason:'stale-idle'};
  if (now-state.lastSucceededAt < cfg.minIdleMs) return {ok:false,reason:'idle-grace'};
  if (state.lastAttemptForEnd === state.lastSucceededAt) return {ok:false,reason:'same-completion-already-resumed'};
  if (now-(state.lastAttemptAt||0) < cfg.cooldownMs) return {ok:false,reason:'cooldown'};
  const repeat = state.signature === sig ? Number(state.attempts)||0 : 0;
  if (repeat >= cfg.maxAttemptsWithoutProgress) return {ok:false,reason:'no-progress-cap'};
  return {ok:true,repeat};
}
export function positiveInt(value, fallback,min,max) {
  return Number.isFinite(Number(value)) ? Math.max(min, Math.min(max,Math.round(Number(value)))) : fallback;
}
