/** Canonical project state. Built-in SQLite only, no service, no install. */
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {closed,deliveryRecorded,acceptanceRecorded,acceptanceState,certifiedReadyQueueIds,focusScope,readMachineHeader} from './core.mjs';
const SCHEMA='openworkflow-progress-scope-v1';
const text=x=>typeof x==='string'&&x.trim().length>0;
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x);
const parse=s=>JSON.parse(s.replace(/^\uFEFF/,''));
const clone=x=>JSON.parse(JSON.stringify(x));
const now=()=>new Date().toISOString();
const file=repo=>path.join(repo,'plans','workflow.db');
async function exists(p){try{await fs.stat(p);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function readOptional(p){try{return (await fs.readFile(p,'utf8')).replace(/^\uFEFF/,'');}catch(e){if(e.code==='ENOENT')return '';throw e;}}
let driver;
export async function sqliteDriver(){
  if(!driver)driver=(async()=>{
    try{const {DatabaseSync}=await import('node:sqlite');const d=new DatabaseSync(':memory:');d.close();return {name:'node:sqlite',open:(p,readOnly=false)=>new DatabaseSync(p,{readOnly})};}catch{}
    try{const {Database}=await import('bun:sqlite');const d=new Database(':memory:');d.close();return {name:'bun:sqlite',open:(p,readOnly=false)=>new Database(p,{readonly:readOnly})};}catch{}
    throw Error('SQLite unavailable in OpenCode runtime: requires built-in node:sqlite or bun:sqlite; no files migrated.');
  })();return driver;
}
function stmt(db,sql){return db.prepare(sql);}
function meta(db,k,fallback=null){const r=stmt(db,'SELECT value FROM meta WHERE key=?').get(k);return r?JSON.parse(r.value):fallback;}
function put(db,k,v){stmt(db,'INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k,JSON.stringify(v));}
function txn(db,fn,write=true){db.exec(write?'BEGIN IMMEDIATE':'BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}}
function rows(db){return stmt(db,'SELECT id,payload,revision FROM tasks ORDER BY position,id').all().map(r=>({...JSON.parse(r.payload),revision:r.revision}));}
function snapshot(db){
  const tasks=rows(db), extras=meta(db,'scope_extras',{}), focus=meta(db,'focus');
  // Historical parent status is not proof of its outstanding children.
  const map=new Map(tasks.map(r=>[r.id,r]));
  for(const row of tasks){if(resolvedChild(row))continue;let p=row.parent_id;const seen=new Set([row.id]);while(p&&map.has(p)&&!seen.has(p)){seen.add(p);const parent=map.get(p);parent.scope_pending_children=true;p=parent.parent_id;}}
  return {scope:{...extras,schema:SCHEMA,storage_backend:'sqlite',tasks,owner_inputs:meta(db,'owner_inputs',[]),focus},workflow:meta(db,'checkpoint',''),stamp:meta(db,'updated_ms',0),backend:'sqlite'};
}
function touch(db){put(db,'updated_ms',Date.now());}
function rowById(db,id){const r=stmt(db,'SELECT payload,revision FROM tasks WHERE id=?').get(id);if(!r)throw Error('Unknown task: '+id);return {...JSON.parse(r.payload),revision:r.revision};}
function persist(db,row,insert=false){const {revision,scope_pending_children,...data}=row;const pos=Number.isSafeInteger(data.queue_position)&&data.queue_position>0?data.queue_position:2147483647;
  if(insert)stmt(db,'INSERT INTO tasks(id,payload,position,revision) VALUES(?,?,?,1)').run(data.id,JSON.stringify(data),pos);
  else stmt(db,'UPDATE tasks SET payload=?,position=?,revision=revision+1 WHERE id=?').run(JSON.stringify(data),pos,data.id);
}
const allowed=new Set(['READY','IN_PROGRESS','REVIEW','READY_TO_SHIP','DONE','NEEDS_FIXES','BLOCKED','CANCELLED']);
const resolvedChild=r=>closed(r)||(r?.status==='CANCELLED'&&text(r.cancellation_reason));
const stages={READY:'Builder',PENDING:'Builder',PLANNED:'Builder',PREPARING:'Builder',TODO:'Builder',TO_DO:'Builder',NEEDS_FIXES:'Builder',REVIEW:'Reviewer',READY_TO_SHIP:'DevOps'};
function validate(row,scope,{legacy=false,allowAcceptanceSupersession=false}={}){
  if(!obj(row)||!text(row.id)||row.id!==row.id.trim())throw Error('Task requires stable ID');
  if(legacy)return;
  if(!text(row.title)||!text(row.status)||!allowed.has(row.status)||!(typeof row.priority==='string'&&/^P[0-9]$/.test(row.priority))||!Number.isSafeInteger(row.queue_position)||row.queue_position<1)throw Error('Task requires title, supported status, P0..P9 and positive queue_position');
  if(!Array.isArray(row.blocked_by)||new Set(row.blocked_by).size!==row.blocked_by.length||row.blocked_by.some(x=>!text(x)||x===row.id))throw Error('Invalid dependencies');
  const all=new Map(scope.tasks.map(r=>[r.id,r]));all.set(row.id,row);
  if(row.parent_id!=null&&(!text(row.parent_id)||!all.has(row.parent_id)||row.parent_id===row.id))throw Error('Unknown or invalid parent');
  const visited=new Set(),active=new Set();function walk(id){if(active.has(id))throw Error('Dependency/parent cycle');if(visited.has(id))return;visited.add(id);active.add(id);const r=all.get(id);if(!r)throw Error('Unknown dependency: '+id);for(const d of r.blocked_by??[])walk(d);for(const child of all.values())if(child.parent_id===id)walk(child.id);active.delete(id);}walk(row.id);
  let p=row.parent_id;const parents=new Set([row.id]);while(p){if(parents.has(p))throw Error('Parent cycle');parents.add(p);walk(p);p=all.get(p)?.parent_id;}
  if(row.parent_id&&!resolvedChild(row)&&closed({...all.get(row.parent_id),scope_pending_children:false}))throw Error('Reopen affected parent explicitly before adding unfinished child');
  if(row.status==='DONE'&&row.blocked_by.some(id=>!closed(all.get(id))))throw Error('DONE requires completed prerequisites');
  if(row.status==='DONE'&&!deliveryRecorded(row))throw Error('DONE requires actual candidate, independent review and delivery evidence');
  if(Object.hasOwn(row,'acceptance_required')&&(!Array.isArray(row.acceptance_required)||!row.acceptance_required.every(text)||new Set(row.acceptance_required).size!==row.acceptance_required.length))throw Error('Invalid acceptance_required scenario IDs');
  const prior=scope.tasks.find(r=>r.id===row.id);
  if(Array.isArray(prior?.acceptance_required)&&prior.acceptance_required.some(id=>!row.acceptance_required?.includes(id))&&!allowAcceptanceSupersession)throw Error('Task cannot remove registered mandatory acceptance scenarios without linked explicit owner amendment');
  if(row.status==='DONE'){
    // Do not mass reopen historical records, but every new or changed closure requires actual product/artifact acceptance.
    const unchangedLegacy=prior?.status==='DONE'&&!prior.delivery?.acceptance&&!prior.acceptance_required?.length&&JSON.stringify(prior.delivery)===JSON.stringify(row.delivery)&&JSON.stringify(prior.acceptance_required)===JSON.stringify(row.acceptance_required);
    if(!unchangedLegacy&&!acceptanceRecorded(row))throw Error('DONE requires matching candidate acceptance evidence and all mandatory scenarios; keep delivered but unaccepted work open');
  }
  if(row.status==='DONE'&&scope.tasks.some(r=>r.id!==row.id&&isDescendant(r,row.id,all)&&!resolvedChild(r)))throw Error('Parent cannot close with unfinished descendants');
  if(row.status==='BLOCKED'&&(!text(row.blocker?.reason)||!text(row.blocker?.next_action)))throw Error('BLOCKED requires actual reason and next action');
}
function isDescendant(r,id,all){const seen=new Set([r.id]);let p=r.parent_id;while(p&&!seen.has(p)){if(p===id)return true;seen.add(p);p=all.get(p)?.parent_id;}return false;}
function defaultCheckpoint(){return 'Status: in_progress\nHuman gate: none\nNext execution: runnable';}
function finishFocus(db){const s=snapshot(db).scope;if(!s.focus)return;const root=s.tasks.find(t=>t.id===s.focus.task_id);const focused=focusScope(s);if(s.owner_inputs.some(i=>i?.reconciled===false&&(!Array.isArray(i.target_task_ids)||!i.target_task_ids.length||i.target_task_ids.some(id=>focused?.has(id)))))return;if(root&&closed(root)&&!s.tasks.some(r=>isDescendant(r,root.id,new Map(s.tasks.map(x=>[x.id,x])))&&!resolvedChild(r)))put(db,'focus',null);}
function checkRevision(row,args){if(args.revision!==row.revision)throw Error('Stale task revision; read this task again before updating');}
function safePatch(patch){if(!obj(patch))throw Error('data must be an object');for(const k of ['id','revision','assignment','scope_pending_children','created_at','completed_at','started_at','acceptance_superseded_by'])if(Object.hasOwn(patch,k))throw Error('Reserved field: '+k);return clone(patch);}
// Presentation metadata is optional. It never authorizes or blocks work.
// A changed source invalidates an old paraphrase unless a fresh one accompanies it.
function withDisplayPatch(row,patch){
  const next={...row,...patch};
  const changed=keys=>keys.some(k=>Object.hasOwn(patch,k)&&JSON.stringify(patch[k])!==JSON.stringify(row[k]));
  if(!Object.hasOwn(patch,'display_goal')&&changed(['title','summary','description','source_note','spec_ref','source_ref']))delete next.display_goal;
  if(!Object.hasOwn(patch,'display_result')&&changed(['result','delivery','status']))delete next.display_result;
  if(!Object.hasOwn(patch,'display_title')&&changed(['title']))delete next.display_title;
  return next;
}
function stageReady(scope,row,ready=null){
  const stage=stages[String(row.status).toUpperCase()];if(!stage||row.assignment||closed(row))return null;
  // same admission as Guard, including focus and prerequisites, for each stage.
  if(!(ready??new Set(certifiedReadyQueueIds(scope))).has(row.id))return null;
  return stage;
}
function summary(row,scope,ready){return {id:row.id,title:row.title??row.name??row.id,status:row.status,priority:row.priority,queue_position:row.queue_position,parent_id:row.parent_id??null,blocked_by:row.blocked_by??[],revision:row.revision,assignment:row.assignment??null,stage:stageReady(scope,row,ready),spec_ref:row.spec_ref??row.source_ref??null,created_at:row.created_at??null,started_at:row.started_at??null,completed_at:row.completed_at??null,delivery_recorded:deliveryRecorded(row),acceptance_state:acceptanceState(row),...(deliveryRecorded(row)?{delivered_candidate:row.delivery.candidate}:{})};}
function dispatchView(scope){
      const readyIds=certifiedReadyQueueIds(scope),ready=new Set(readyIds),byId=new Map(scope.tasks.map(r=>[r.id,r]));
      const compact=r=>({...summary(r,scope,ready),result:typeof r.result==='string'?r.result.slice(0,600):undefined});
      return {focus:scope.focus,ready:readyIds.map(id=>byId.get(id)).filter(r=>r&&stageReady(scope,r,ready)).map(compact),active:scope.tasks.filter(r=>r.assignment).map(compact),total:scope.tasks.length,closed:scope.tasks.filter(closed).length,pending_owner_inputs:scope.owner_inputs.filter(x=>x?.reconciled===false).map(x=>({id:x.id,target_task_ids:x.target_task_ids}))};
}
async function open(repo,{initialize=false,readOnly=false}={}){
  const p=file(repo);const present=await exists(p);if(!present&&!initialize)return null;
  const d=await sqliteDriver();let legacy=null,checkpoint='';
  if(initialize&&!present){const raw=await readOptional(path.join(repo,'plans','progress_scope.json'));checkpoint=await readOptional(path.join(repo,'plans','workflow_state.md'));
    if(raw||await exists(path.join(repo,'plans','progress_scope.json'))){try{legacy=parse(raw);if(!obj(legacy))throw Error('invalid root');}catch(e){throw Error('Legacy JSON invalid; preserve and repair before migration');}}
    if(!present&&legacy){if(legacy.schema!==SCHEMA||!Array.isArray(legacy.tasks)||!Array.isArray(legacy.owner_inputs??[]))throw Error('Legacy queue has invalid schema; migration not started');const ids=new Set();for(const r of legacy.tasks){validate(r,null,{legacy:true});if(ids.has(r.id))throw Error('Duplicate legacy task ID: '+r.id+'; repair before migration');ids.add(r.id);}}
    await fs.mkdir(path.dirname(p),{recursive:true});
  }
  const db=d.open(p,readOnly&&!initialize);try{
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    if(readOnly&&!initialize)db.exec('PRAGMA query_only=ON;');else db.exec('PRAGMA synchronous=FULL;');
    if(initialize){db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');txn(db,()=>{
      db.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL CHECK(json_valid(value))); CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,payload TEXT NOT NULL CHECK(json_valid(payload) AND json_extract(payload,\'$.id\')=id),position INTEGER NOT NULL,revision INTEGER NOT NULL CHECK(revision>0), title TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.title\')) VIRTUAL, status TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.status\')) VIRTUAL, priority TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.priority\')) VIRTUAL, parent_id TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.parent_id\')) VIRTUAL, spec_ref TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.spec_ref\')) VIRTUAL, created_at TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.created_at\')) VIRTUAL, started_at TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.started_at\')) VIRTUAL, completed_at TEXT GENERATED ALWAYS AS (json_extract(payload,\'$.completed_at\')) VIRTUAL); CREATE INDEX IF NOT EXISTS tasks_order ON tasks(position,id); CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status,priority,position); CREATE INDEX IF NOT EXISTS tasks_parent ON tasks(parent_id);');
      const version=meta(db,'version');if(version!==null&&version!==1)throw Error('Unsupported workflow DB schema');
      if(version===null){if(present)throw Error('Existing workflow.db has no committed schema marker; do not overwrite; recover explicitly');
        const source=legacy??{tasks:[],owner_inputs:[]};const {tasks,owner_inputs,focus,schema,...extras}=source;
        for(const row of tasks)persist(db,Object.hasOwn(row,'revision')?{...row,legacy_revision:row.revision}:row,true);put(db,'scope_extras',extras);put(db,'owner_inputs',owner_inputs??[]);put(db,'focus',focus??null);put(db,'checkpoint',checkpoint||defaultCheckpoint());put(db,'migration',{imported:tasks.length,legacy:!!legacy,at:now()});put(db,'version',1);touch(db);
      }
    });}else if(meta(db,'version')!==1)throw Error('Workflow DB not initialized or unsupported');
    return {db,driver:d.name};
  }catch(e){db.close();throw e;}
}
/** Read-only compatibility until explicit first engineering init. Once DB exists,
 * never fall back to stale JSON even if SQLite fails. No creation by a report. */
export async function readWorkflow(repo){
  const h=await open(repo,{readOnly:true});if(h){try{return txn(h.db,()=>snapshot(h.db),false);}finally{h.db.close();}}
  const scopeRaw=await readOptional(path.join(repo,'plans','progress_scope.json'));let scope=null;try{scope=parse(scopeRaw);}catch{}
  const wf=path.join(repo,'plans','workflow_state.md');const workflow=await readOptional(wf);const stamp=await fs.stat(wf).then(x=>x.mtimeMs).catch(()=>0);
  return {scope,workflow,stamp,backend:'legacy'};
}
export async function workflowAction(repo,args,{sessionID='local-test',recovery=null,nativeParent=null,maintenance=null}={}){
  const op=args.action;if(op==='diagnose'){const d=await sqliteDriver(),db=d.open(':memory:');try{return {driver:d.name,sqlite_version:stmt(db,'SELECT sqlite_version() AS version').get().version,exists:await exists(file(repo))};}finally{db.close();}}
  if(args.owner_amendment_id!==undefined&&(op!=='update'||!text(args.owner_amendment_id)))throw Error('owner_amendment_id is only for explicit owner-sourced update');
  if(args.with_next!==undefined&&(!['add','update','finish','recover'].includes(op)||typeof args.with_next!=='boolean'))throw Error('with_next is supported only for add/update/finish/recover');
  const h=await open(repo,{initialize:op==='init'||op==='begin',readOnly:['list','get','dispatch','export','integrity'].includes(op)});if(!h)throw Error('No workflow DB. Call workflow_tasks action init for authorized engineering first.');const {db}=h;
  try{return txn(db,()=>{
    let maintenanceScope=null,priorStatus=null;
    const result=(()=>{
    const id=args.id;if(op==='get')return rowById(db,id);
    let {scope,workflow}=snapshot(db);maintenanceScope=scope;
    if(op==='init')return {driver:h.driver,storage:'plans/workflow.db',migration:meta(db,'migration'),tasks:scope.tasks.length,focus:scope.focus};
    if(op==='list'){const ready=certifiedReadyQueueIds(scope),admitted=new Set(ready);return {focus:scope.focus,checkpoint:workflow,ready,tasks:scope.tasks.map(r=>({...summary(r,scope,admitted),presentation:{title:!!text(r.display_title),goal:!!text(r.display_goal),result:!!text(r.display_result)}})),pending_owner_inputs:scope.owner_inputs.filter(x=>x?.reconciled===false)};}
    if(op==='dispatch'||op==='begin')return dispatchView(scope);
    if(op==='export')return {scope,checkpoint:workflow,migration:meta(db,'migration')};
    if(op==='integrity')return {check:stmt(db,'PRAGMA quick_check').all(),tasks:scope.tasks.length,driver:h.driver};
    if(op==='presentation'){
      // Explicit owner-requested legacy description cleanup only. Never change engineering state,
      // touch the checkpoint freshness stamp, or invalidate an active worker's revision.
      const entries=args.data?.rows;if(!Array.isArray(entries))throw Error('presentation requires data.rows array');
      const keys=['display_title','display_goal','display_result'],seen=new Set(),updated=[],skipped=[];
      for(const entry of entries){
        if(!obj(entry)||!text(entry.id)||!Number.isSafeInteger(entry.revision)||seen.has(entry.id)||Object.keys(entry).some(k=>!['id','revision',...keys].includes(k))||!keys.some(k=>Object.hasOwn(entry,k))||keys.some(k=>Object.hasOwn(entry,k)&&(!text(entry[k])||!/[А-Яа-яЁё]/.test(entry[k]))))throw Error('Invalid presentation row; only ID, revision and Russian display fields are allowed');
        seen.add(entry.id);
      }
      for(const entry of entries){
        const existing=stmt(db,'SELECT payload,revision FROM tasks WHERE id=?').get(entry.id);
        if(!existing){skipped.push({id:entry.id,reason:'unknown'});continue;}
        const row={...JSON.parse(existing.payload),revision:existing.revision};
        if(row.assignment){skipped.push({id:entry.id,reason:'assigned'});continue;}
        if(row.revision!==entry.revision){skipped.push({id:entry.id,reason:'stale'});continue;}
        const patch=Object.fromEntries(keys.filter(k=>Object.hasOwn(entry,k)&&entry[k]!==row[k]).map(k=>[k,entry[k]]));
        if(!Object.keys(patch).length){skipped.push({id:entry.id,reason:'unchanged'});continue;}
        persist(db,{...row,...patch});updated.push({id:entry.id,revision:row.revision+1});
      }
      return {updated,skipped};
    }
    if(op==='checkpoint'){
      if(!text(args.checkpoint)||!readMachineHeader(args.checkpoint).ok||readMachineHeader(args.checkpoint).inconsistent)throw Error('Provide exactly one valid Status, Human gate and Next execution');
      put(db,'checkpoint',args.checkpoint);touch(db);return {ok:true};
    }
    if(op==='intake'){
      const entry=args.data;if(!obj(entry)||!text(entry.id)||typeof entry.reconciled!=='boolean'||!Array.isArray(entry.target_task_ids)||entry.target_task_ids.some(x=>!text(x)))throw Error('Invalid owner input');
      const inputs=scope.owner_inputs.slice(),i=inputs.findIndex(x=>x.id===entry.id);if(i<0)inputs.push(entry);else inputs[i]={...inputs[i],...entry};put(db,'owner_inputs',inputs);finishFocus(db);touch(db);return {ok:true};
    }
    if(op==='focus'){
      if(!text(args.reason))throw Error('Record explicit owner decision for setting/changing exclusive focus');
      if(id===null||id===''){put(db,'focus',null);touch(db);return {focus:null};}
      const root=rowById(db,id);if(closed(root))throw Error('Focus requires unfinished task; reopen a historically closed parent if actual scope remains');
      put(db,'focus',{task_id:id,reason:args.reason,at:now()});touch(db);return {focus:meta(db,'focus'),ready:certifiedReadyQueueIds(snapshot(db).scope)};
    }
    if(op==='add'){
      if(!text(id))throw Error('id required');const data=safePatch(args.data??{});const row={id,title:data.title,status:'READY',priority:'P2',queue_position:scope.tasks.reduce((n,r)=>Math.max(n,Number.isSafeInteger(r.queue_position)?r.queue_position:0),0)+1,blocked_by:[],...data,created_at:now()};
      if(row.status!=='READY'&&row.status!=='BLOCKED')throw Error('New tasks start READY or BLOCKED; reconcile actual historical state separately');validate(row,scope);persist(db,row,true);if(readMachineHeader(workflow).status==='done')put(db,'checkpoint',workflow.replace(/^Status:.*$/mi,'Status: in_progress').replace(/^Next execution:.*$/mi,'Next execution: runnable'));touch(db);return rowById(db,id);
    }
    let row=rowById(db,id);priorStatus=row.status;
    // Exact replay is safe even if the previous response was lost. Never replace a live child.
    if(op==='bind'&&row.assignment?.token===args.token&&text(args.child_session)&&row.assignment.child_session===args.child_session)return row;
    checkRevision(row,args);
    if(op==='recover'){
      if(!recovery||recovery.child!==row.assignment?.child_session||recovery.revision!==row.revision||recovery.token!==row.assignment?.token||args.token!==row.assignment?.token||!text(args.reason))throw Error('Recovery needs verified terminal child, current revision/token and a reason; retain any usable result');
      const next={Builder:'READY',Reviewer:'REVIEW',DevOps:'READY_TO_SHIP'}[row.assignment.role];if(!next)throw Error('Unknown assignment role');
      row={...row,previous_assignment:row.assignment,recovery_reason:args.reason,assignment:null,status:next,execution_state:null};validate(row,scope);persist(db,row);touch(db);return rowById(db,id);
    }
    if(op==='claim'||op==='adopt'){
      if(op==='claim'&&args.child_session)throw Error('Claim before starting child; bind the actual session afterwards');
      if(row.assignment&&(op!=='adopt'||text(row.assignment.token)))throw Error('Already assigned; recover existing assignment, do not duplicate');
      if(args.child_session&&scope.tasks.some(r=>r.id!==id&&r.assignment?.child_session===args.child_session))throw Error('Child already assigned to another task');
      const role=op==='claim'?stageReady(scope,row):args.role;
      if(!role||!['Builder','Reviewer','DevOps'].includes(role)||role!==args.role)throw Error('Task not admitted at requested stage (focus, dependency, assignment, or status)');
      if(op==='adopt'&&(!text(args.child_session)||!text(args.reason)||closed(row)))throw Error('Adopt only known live/unreconciled existing work with actual child and reason');
      if(row.assignment)row.legacy_assignment=row.assignment;row.assignment={token:randomUUID(),role,root_session:sessionID,child_session:args.child_session??null,...(nativeParent?{native_parent_session:nativeParent}:{}),worktree:args.worktree??null,scope:args.write_scope??null,claimed_at:now()};
      if(role==='Builder'){row.status='IN_PROGRESS';row.started_at??=now();}else row.status=role==='Reviewer'?'REVIEW':'READY_TO_SHIP';row.execution_state='assigned';
      // Optional explanations can accompany a real claim; never accept other task mutations here.
      if(op==='claim'&&obj(args.data))for(const k of ['display_title','display_goal'])if(text(args.data[k]))row[k]=args.data[k];
      persist(db,row);touch(db);return rowById(db,id);
    }
    if(op==='bind'||op==='finish'){
      if(!row.assignment||row.assignment.token!==args.token)throw Error('Assignment token mismatch; recover current assignment');
      if(op==='bind'){if(scope.tasks.some(r=>r.id!==id&&r.assignment?.child_session===args.child_session))throw Error('Child already assigned to another task');if(!text(args.child_session)||row.assignment.child_session&&row.assignment.child_session!==args.child_session)throw Error('Cannot replace existing child; reconcile first');row.assignment={...row.assignment,child_session:args.child_session,...(nativeParent?{native_parent_session:nativeParent}:{})};}
      else {if(!text(args.reason))throw Error('Finish requires actual child result or verified failed dispatch; never clear by silence');const patch=safePatch(args.data??{});if(patch.status==='CANCELLED'&&!text(args.reason))throw Error('Cancellation requires explicit owner reason');if(!text(patch.status))throw Error('Finish requires actual next status');const allowedNext={Builder:['READY','NEEDS_FIXES','REVIEW','BLOCKED'],Reviewer:['REVIEW','NEEDS_FIXES','READY_TO_SHIP','BLOCKED'],DevOps:['READY_TO_SHIP','NEEDS_FIXES','REVIEW','DONE','BLOCKED']}[row.assignment.role];if(!allowedNext?.includes(patch.status))throw Error('Invalid next stage for assigned role');row={...withDisplayPatch(row,patch),assignment:null,execution_state:patch.execution_state??null};validate(row,scope);}
    }else if(op==='update'){
      const patch=safePatch(args.data??{});if(row.assignment){if(text(row.assignment.token)||!text(args.reason)||patch.execution_state!==null||!text(patch.status))throw Error('Assigned task: use bind/finish; legacy orphan only after verified reconciliation');row={...row,legacy_assignment:row.assignment,assignment:null};}if(patch.status==='CANCELLED'&&!text(args.reason))throw Error('Cancellation requires explicit owner reason');if(patch.status==='DONE'&&row.status!=='DONE'&&!text(args.reason))throw Error('Direct closure only for reconciled actual delivery; give evidence reason');if(patch.status==='CANCELLED')patch.cancellation_reason=args.reason;if(closed(row)&&patch.status&&patch.status!=='DONE'&&patch.status!==row.status&&!text(args.reason))throw Error('Reopening historical completion requires concrete evidence');const removes=Array.isArray(row.acceptance_required)&&Object.hasOwn(patch,'acceptance_required')&&row.acceptance_required.some(id=>!patch.acceptance_required?.includes?.(id));let supersedes=false;
      if(args.owner_amendment_id!==undefined){const amendment=scope.owner_inputs.find(x=>x?.id===args.owner_amendment_id&&x.reconciled===true&&x.target_task_ids?.includes(row.id)&&(text(x.source_ref)||text(x.source_note)||text(x.source)));if(!removes||!amendment||!text(args.reason))throw Error('Acceptance supersession requires an actual reconciled owner input linked to this task, source and reason');supersedes=true;}
      row=withDisplayPatch(row,patch);if(supersedes)row.acceptance_superseded_by=args.owner_amendment_id;if(!allowed.has(row.status)&&patch.status===undefined){validate({...row,status:'READY'},scope,{allowAcceptanceSupersession:supersedes});}else validate(row,scope,{allowAcceptanceSupersession:supersedes});
    }else throw Error('Unknown workflow action');
    if(row.status==='DONE')row.completed_at??=now();else if(!closed(row))row.completed_at=null;
    persist(db,row);finishFocus(db);touch(db);return rowById(db,id);
    })();
    if(maintenance&&maintenanceScope&&(op==='begin'||(['finish','update'].includes(op)&&priorStatus!=='DONE'&&result.status==='DONE'&&!result.assignment))){
      const closedIds=maintenanceScope.tasks.filter(r=>r.status==='DONE'&&!r.assignment&&r.id!==result.id).map(r=>r.id);
      if(op!=='begin')closedIds.push(result.id);
      maintenance.closedTaskIds=closedIds;
    }
    return args.with_next?{task:result,next:dispatchView(snapshot(db).scope)}:result;
  },!['list','get','dispatch','export','integrity'].includes(op));}finally{db.close();}
}
