/** Read-only GUI projection. No model, task writes, or publication contract. */
import {queueProgress,closed,deliveryRecorded,acceptanceState,taskIndex,certifiedReadyQueueIds,focusScope} from './core.mjs';
import {reportFacts} from './report.mjs';
import {requestDashboard} from './dashboard-executor.mjs';
const roles={builder:'Разработчик',reviewer:'Проверяющий',devops:'Выпуск',architect:'Архитектор',pm:'Планировщик',arbiter:'Арбитр',memory:'Память'};
const statuses={READY:'Готово к назначению',PENDING:'В очереди',PLANNED:'Запланировано',PREPARING:'Подготовка',TODO:'В очереди',TO_DO:'В очереди',BUILDING:'Разработка',IN_PROGRESS:'Разработка',REVIEW:'Проверка',REVIEWING:'Проверка',READY_TO_SHIP:'Готово к выпуску',READY_FOR_LIVE:'Живая проверка',DEPLOYING:'Развёртывание',DELIVERY:'Доставка',NEEDS_FIXES:'Нужны исправления',BLOCKED:'Заблокировано',FAILED:'Ошибка',WAITING_EXTERNAL:'Внешнее ожидание',WAITING_OWNER:'Нужно решение владельца',BLOCKED_REAL_HUMAN_GATE:'Нужно решение владельца',DONE:'Закрыто',VERIFIED:'Исторически закрыто',COMPLETED:'Исторически закрыто',CANCELLED:'Отменено'};
const states={running:'Исполняется',observed:'Обнаружен, выполнение не подтверждено','terminal-unreconciled':'Ход завершён, результат не принят','silence-unverified':'Нет свежих событий, зависание не доказано','permission-wait':'Ожидает разрешения','permission-unknown':'Разрешения не проверены',succeeded:'Ход завершён',failed:'Ошибка исполнения',interrupted:'Прерван',quiescent:'Не исполняется',missing:'Не найден'};
const safeText=(v)=>typeof v==='string'?v.replace(/(?:Bearer\s+\S+|(?:api[_ -]?key|token|password|secret)\s*[:=]\s*\S+)/gi,'[скрыто]').trim():'';
// Selected registry fields only; do not dump arbitrary payload, logs, or assignment token.
function resultText(v){if(typeof v==='string')return safeText(v);if(!v||typeof v!=='object')return '';return ['summary','result','outcome','description','message','verdict'].map(k=>safeText(v[k])).filter(Boolean).join('\n');}
const time=v=>typeof v==='number'&&Number.isFinite(v)?v:typeof v==='string'&&Number.isFinite(Date.parse(v))?Date.parse(v):null;
const cleanAnswer=t=>{
  const text=safeText(t);if(!text)return '';
  // Old canonical Reporter copy is not the owner's requested answer. Preserve any preceding actual response.
  const at=text.search(/(?:^|\n)\*\*\d{4}-\d{2}-\d{2}[^\n]*— состояние проекта\*\*/);
  return at>=0&&/Оставшаяся очередь|Публикация:|Ревизия отчёта:/.test(text.slice(at))?text.slice(0,at).trim():text;
};
function remember(map,id,value){map.set(id,value);while(map.size>128)map.delete(map.keys().next().value);return value;}
export function observeAssistantText(map,id,p,at){
  if(p.synthetic===true||p.internal===true||typeof p.assistantMessageID!=='string'||!Number.isSafeInteger(p.ordinal)||typeof p.text!=='string')return false;
  const row=map.get(id)??{loaded:false,messages:new Map(),answer:null};
  let msg=row.messages.get(p.assistantMessageID);if(!msg){msg={parts:new Map(),at};row.messages.set(p.assistantMessageID,msg);}
  if(msg.parts.get(p.ordinal)===p.text)return false;
  msg.parts.set(p.ordinal,p.text);while(row.messages.size>8)row.messages.delete(row.messages.keys().next().value);
  const text=cleanAnswer([...msg.parts.entries()].sort((a,b)=>a[0]-b[0]).map(x=>x[1]).join('\n'));
  if(text&&(!row.answer||msg.at>=row.answer.at))row.answer={text,at:msg.at,source:'native-event'};
  remember(map,id,row);return !!text;
}
// Diagnostics are event evidence, not inferred from unrelated numeric counters. Never persist raw provider payloads.
const scalar=v=>typeof v==='string'||typeof v==='number'?String(v):'';
function errorParts(p){const e=p.error??p.reason??p.message??p;const d=typeof e==='object'&&e?e:{};return [scalar(e),scalar(d.type),scalar(d.name),scalar(d.code),scalar(d.status),scalar(d.statusCode),scalar(d.message),scalar(d.data?.statusCode),scalar(d.data?.message),scalar(p.statusCode),scalar(p.code),scalar(p.message)].filter(Boolean);}
export function errorCategory(p){const text=errorParts(p).join(' ');if(/insufficient.balance|billing[ _-]?error|payment.required|\b402\b/i.test(text))return 'billing';if(/execution.interrupt|tool.execution.interrupt|\babort(?:ed|error)?\b|\binterrupted\b/i.test(text))return 'interrupted';if(/transport.*(?:network|error)|ECONNRESET|ECONNREFUSED|socket hang up|stream disconnected|network error|fetch failed/i.test(text))return 'transport';if(/(?:\b429\b|rate[ _-]?limit|too many requests|resource_exhausted)/i.test(text))return 'rate-limit';if(/WORKFLOW_TOOL_STALE|disposed/i.test(text))return 'stale-plugin-instance';if(/WORKFLOW_DRY_RUN|dry.run/i.test(text))return 'dry-run';if(/stale task revision/i.test(text))return 'stale-task-revision';if(/SQLITE_BUSY|database is locked/i.test(text))return 'sqlite-busy';if(/permission|denied|forbidden/i.test(text))return 'permission';if(/timeout|timed out/i.test(text))return 'timeout';if(/invalid|schema|validation/i.test(text))return 'validation';return 'unclassified';}
export function nativeDiagnostic(type,p,at,routeMap=new Map(),sessionID=''){
  const isTool=['session.tool.called','session.tool.success','session.tool.failed'].includes(type),retry=type==='session.retry.scheduled',failure=['session.execution.failed','session.execution.interrupted','session.step.failed','session.error'].includes(type);
  if(!isTool&&!retry&&!failure)return null;
  const id=p.toolCallID??p.toolCallId??p.callID??p.tool?.id??p.id;
  const key=id?`${sessionID}:${p.assistantMessageID??''}:${id}`:null;
  const candidate=p.toolName??p.tool?.name??(typeof p.tool==='string'?p.tool:null)??p.name;
  let tool=typeof candidate==='string'&&/^[\w.:-]{1,80}$/.test(candidate)?candidate:null;
  if(type==='session.tool.called'&&key&&tool){routeMap.set(key,tool);while(routeMap.size>4096)routeMap.delete(routeMap.keys().next().value);}
  if(key&&type!=='session.tool.called'){tool??=routeMap.get(key);routeMap.delete(key);}
  const execute=tool==='execute';
  if(type==='session.tool.called')return execute?{executeCalls:1,last:{at,event:type,tool,category:'native-execute-observed'}}:null;
  if(type==='session.tool.success')return execute?{executeSuccess:1,last:{at,event:type,tool,category:'native-execute-success'}}:null;
  const category=type==='session.execution.interrupted'?'interrupted':errorCategory(p),rate=category==='rate-limit';
  return {executeFailures:execute?1:0,retries:retry?1:0,rateLimits:rate?1:0,billingErrors:category==='billing'?1:0,interruptions:category==='interrupted'?1:0,transportErrors:category==='transport'?1:0,last:{at,event:type,tool:tool??null,category}};
}
function metric(v){return Number.isSafeInteger(v?.done)&&Number.isSafeInteger(v?.total)&&v.total>0&&v.done>=0&&v.done<=v.total?{done:v.done,total:v.total}:null;}
export function projectDashboard(state,progress,{sessionID,observed=[],answer=null,usage=null,diagnostics=null,childDiagnostics=[],now=Date.now(),mapState='not-needed'}={}){
  const scope=state.scope??{tasks:[]},index=taskIndex(scope),facts=reportFacts({...state,scope,observed},progress);
  const ready=new Set(certifiedReadyQueueIds(scope)),allowed=focusScope(scope),byChild=new Map(observed.map(a=>[a.id,a]));
  const recent=[];const rows=[];const active=[];
  const existing=new Map(facts.tasks.map(r=>[r.id,r]));
  for(const raw of index.values()){
    const f=existing.get(raw.id);const status=String(raw.status??'').toUpperCase(),assignment=raw.assignment;
    const row={id:raw.id,prefix:state.sourcePrefixes?.get(raw.id)??null,title:safeText(raw.display_title??raw.title??raw.name??raw.label)||raw.id,originalTitle:safeText(raw.title??raw.name??raw.label),displayGoal:safeText(raw.display_goal),displayResult:safeText(raw.display_result),priority:typeof raw.priority==='number'?'P'+raw.priority:safeText(raw.priority)||'—',position:raw.queue_position??null,status:status,statusText:statuses[status]??`Статус: ${status||'неизвестен'}`,closed:closed(raw),acceptance:acceptanceState(raw),outsideFocus:!!allowed&&!allowed.has(raw.id),ready:ready.has(raw.id),parent:raw.parent_id??null,blockedBy:(f?.blocked_by??[]),blocker:safeText(raw.blocker?.reason??raw.blocker_reason??raw.wait_reason),blockerNext:safeText(raw.blocker?.next_action),description:safeText(raw.summary??raw.description??raw.source_note),result:resultText(raw.result)||resultText(raw.delivery?.result),completedAt:time(raw.completed_at),external:!!f?.externalEvidence,reconcile:!!f?.deliveryReconcile,optional:!!f?.optionalObservation};
    if(status==='DONE'&&!row.closed)row.statusText='Закрытие не подтверждено';
    if(row.acceptance==='pending')row.statusText='Обязательная приёмка не подтверждена';
    if(status==='DONE'&&row.acceptance==='historical-unverified')row.statusText='Закрыто ранее; приёмка отдельно не записана';
    if(assignment){const o=byChild.get(assignment.child_session);row.worker={id:assignment.child_session??null,role:(roles[String(assignment.role??'').toLowerCase()]??safeText(assignment.role))||'Исполнитель',state:o?.state??(assignment.child_session?'unobserved':'unbound'),stateText:states[o?.state]??(assignment.child_session?'Назначен, нет наблюдения':'Назначение ещё не привязано к сессии'),startedAt:o?.startedAt??time(assignment.started_at??assignment.claimed_at),activityAt:o?.activityAt??null};active.push(row);}
    else if(!row.closed&&['BUILDING','IN_PROGRESS','REVIEWING','DELIVERY','DEPLOYING'].includes(status))active.push(row);
    if(row.closed&&row.completedAt!==null)recent.push(row);
    if(!row.closed&&!['CANCELLED','USER_EXCLUDED','N/A_WITH_REASON'].includes(status)||row.external||row.reconcile||row.optional)rows.push(row);
  }
  const sort=(a,b)=>(Number.isFinite(a.position)?a.position:Infinity)-(Number.isFinite(b.position)?b.position:Infinity)||a.id.localeCompare(b.id);rows.sort(sort);active.sort(sort);recent.sort((a,b)=>b.completedAt-a.completedAt||sort(a,b));
  const fields=facts.fields;const field=k=>(fields[k]??[]).filter(Boolean).map(safeText);
  const focus=scope.focus?{id:scope.focus.task_id,title:safeText(index.get(scope.focus.task_id)?.display_title??index.get(scope.focus.task_id)?.title)||scope.focus.task_id,reason:safeText(scope.focus.reason)}:null;
  const assigned=new Set(active.map(r=>r.worker?.id).filter(Boolean));
  const orphan=observed.filter(a=>!assigned.has(a.id)&&!['quiescent','succeeded'].includes(a.state)).map(a=>({...a,role:roles[String(a.role??'').toLowerCase()]??a.role,stateText:states[a.state]??'Не подтверждено'}));
  return {schema:1,sessionID,at:now,revision:state.revision,backend:state.backend,available:!facts.unavailable,checkpointAvailable:!facts.checkpointUnavailable,progress:progress?.measurable?metric(progress.tasks):null,registrationComplete:facts.queueCertified,delivery:{recorded:facts.newRecorded,historical:facts.legacyClosed,delivered:[...index.values()].filter(deliveryRecorded).length,accepted:[...index.values()].filter(r=>acceptanceState(r)==='recorded'&&closed(r)).length,legacyUnverified:[...index.values()].filter(r=>closed(r)&&acceptanceState(r)==='historical-unverified').length},maps:{state:mapState,hasMaps:facts.hasMaps,partial:facts.mapPartial,stages:progress?.requirements_measurable?metric(progress.slices):null,requirements:progress?.requirements_measurable?metric(progress.requirements):null},focus,answer,production:field('production'),deployment:field('deployment'),current:field('active feature'),lanes:field('active lanes'),task:field('task'),lastCompleted:field('last completed'),recentResults:field('recent results'),next:field('next unlocks'),nextExecution:field('next execution'),barriers:field('join barriers'),human:field('human gate'),active,rows,readyCount:facts.readyCandidates,recent,orphans:orphan,pending:facts.pending,conflictingIds:facts.conflictingIds,malformedCount:facts.malformedCount,usage,diagnostics,childDiagnostics};
}
export function createDashboard({repo,pluginDir,now=Date.now,request=requestDashboard}={}){
  let disposed=false;
  // Coalesce identical concurrent requests, not unrelated sessions or revisions.
  const pending=new Map();
  return {async snapshot(input,options={}){
    if(disposed)throw Error('Dashboard unavailable');
    const {known=null,detailed=false}=options;
    const key=JSON.stringify([input.sessionID,known,detailed]);
    if(pending.has(key)){const result=await pending.get(key);if(disposed)throw Error('Dashboard unavailable');return result;}
    const p=request({repo,pluginDir,input:{...input,now:now()},known,detailed});
    pending.set(key,p);
    try{const result=await p;if(disposed)throw Error('Dashboard unavailable');return result;}finally{if(pending.get(key)===p)pending.delete(key);}
  },dispose(){disposed=true;pending.clear();}};
}
