import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {workflowAction,readWorkflow,sqliteDriver} from '../storage.mjs';
import {evaluateWork,queueProgress,certifiedReadyQueueIds} from '../core.mjs';
import {readReportState,reportFacts,renderReport} from '../report.mjs';
const exec=promisify(execFile);
const scope=(tasks=[])=>({schema:'openworkflow-progress-scope-v1',tasks,owner_inputs:[]});
const row=(id,extra={})=>({id,title:'Задача '+id,status:'READY',priority:'P0',queue_position:1,blocked_by:[],...extra});
const sha='a'.repeat(40), proof={kind:'non_deployment',candidate:sha,review_ref:sha+':review.md',delivery_ref:sha+':result.md',result:'Получен проверенный результат',acceptance:{candidate:sha,verdict:'passed',evidence_ref:sha+':result.md',scenarios:['artifact-check']}};
async function fixture(t){const repo=await fs.mkdtemp(path.join(os.tmpdir(),'workflow-sqlite-'));t.after(()=>fs.rm(repo,{recursive:true,force:true}));return {repo,act:(action,args={})=>workflowAction(repo,{action,...args},{sessionID:'root'})};}
async function add(act,id,extra={}){return act('add',{id,data:{title:'Задача '+id,...extra}});}
async function patch(act,id,data,reason){const r=await act('get',{id});return act('update',{id,revision:r.revision,data,reason});}
async function close(act,id){return patch(act,id,{status:'DONE',delivery:proof},'Reconciled actual delivered result');}
async function legacy(repo,raw,checkpoint='Status: in_progress\nHuman gate: none\nNext execution: runnable'){await fs.mkdir(path.join(repo,'plans'),{recursive:true});await fs.writeFile(path.join(repo,'plans','progress_scope.json'),raw);await fs.writeFile(path.join(repo,'plans','workflow_state.md'),checkpoint);}
test('native driver really opens SQLite; read-only queries do not create state',async t=>{const {repo,act}=await fixture(t);assert.match((await act('diagnose')).driver,/^(node:sqlite|bun:sqlite)$/);assert.equal((await readWorkflow(repo)).scope,null);await assert.rejects(act('list'),/No workflow DB/);assert.deepEqual(await fs.readdir(repo),[]);await act('init');await add(act,'ONE');assert.equal((await fs.readFile(path.join(repo,'plans','workflow.db'))).subarray(0,16).toString(),'SQLite format 3\0');assert.equal(queueProgress((await readWorkflow(repo)).scope).tasks.total,1);assert.deepEqual(await act('integrity').then(x=>x.check.map(r=>Object.values(r)[0])),['ok']);});
test('migration preserves BOM, all IDs, fields, source and historical closure; second init ignores changed old files',async t=>{const {repo,act}=await fixture(t);const old=scope([row('A',{status:'VERIFIED',unknown:{old:1}}),row('B',{blocked_by:['A'],active_work:'old notes',maps:['plans/a.json']})]);old.owner_inputs=[{id:'owner-1',reconciled:true,target_task_ids:['B']}];old.extra={custom:1};const original='\uFEFF'+JSON.stringify(old);await legacy(repo,original);assert.equal((await act('init')).migration.imported,2);const x=await act('export');assert.equal(x.scope.tasks.length,2);assert.deepEqual(x.scope.extra,old.extra);assert.deepEqual(x.scope.tasks.find(r=>r.id==='A').unknown,{old:1});assert.equal(await fs.readFile(path.join(repo,'plans','progress_scope.json'),'utf8'),original);await fs.writeFile(path.join(repo,'plans','progress_scope.json'),'{bad');await fs.writeFile(path.join(repo,'plans','workflow_state.md'),'STALE');assert.equal((await act('init')).tasks,2);assert.equal((await readWorkflow(repo)).workflow.includes('STALE'),false);assert.equal(queueProgress((await readWorkflow(repo)).scope).tasks.done,1);});
test('malformed or duplicate legacy registry is rejected without creating or changing database',async t=>{const {repo,act}=await fixture(t);for(const raw of ['{broken','null',JSON.stringify(scope([row('A'),row('A')]))]){await legacy(repo,raw);await assert.rejects(act('init'));await assert.rejects(fs.stat(path.join(repo,'plans','workflow.db')),e=>e.code==='ENOENT');assert.equal(await fs.readFile(path.join(repo,'plans','progress_scope.json'),'utf8'),raw);}});
test('once database exists corruption cannot fall back to legacy queue',async t=>{const {repo,act}=await fixture(t);await legacy(repo,JSON.stringify(scope([row('A')])));await act('init');await fs.writeFile(path.join(repo,'plans','workflow.db'),'not sqlite');await assert.rejects(readWorkflow(repo));const report=await readReportState(repo);assert.equal(report.scopeAvailable,false);});
test('native transactional claim races across independent processes; no duplicate assignment',async t=>{const {repo,act}=await fixture(t);await act('init');const a=await add(act,'A');const url=new URL('../storage.mjs',import.meta.url).href;const script=`import {workflowAction} from ${JSON.stringify(url)}; try { const r=await workflowAction(process.argv[1],{action:'claim',id:'A',revision:${a.revision},role:'Builder'},{sessionID:process.argv[2]}); console.log(r.assignment.token) } catch(e){ console.log('REJECT:'+e.message) }`;const results=await Promise.all(['r1','r2'].map(id=>exec(process.execPath,['--input-type=module','-e',script,repo,id])));assert.equal(results.filter(r=>r.stdout.startsWith('REJECT:')).length,1);assert.ok((await act('get',{id:'A'})).assignment.token);});
test('exclusive focus admits descendants and prerequisites, rejects unrelated P0, restores full queue only after parent delivery',async t=>{const {repo,act}=await fixture(t);await act('init');await add(act,'EPIC');await add(act,'DEPEND');await add(act,'A',{parent_id:'EPIC',blocked_by:['DEPEND']});await add(act,'B',{parent_id:'EPIC'});const x=await add(act,'OTHER',{priority:'P0'});await act('focus',{id:'EPIC',reason:'Explicit owner instruction'});assert.deepEqual((await act('list')).ready,['DEPEND','B']);await assert.rejects(act('claim',{id:'OTHER',revision:x.revision,role:'Builder'}),/not admitted/);await assert.rejects(close(act,'EPIC'),/unfinished descendants/);await close(act,'DEPEND');assert.deepEqual((await act('list')).ready,['A','B']);await close(act,'A');await close(act,'B');assert.equal((await act('list')).focus.task_id,'EPIC');assert.deepEqual((await act('list')).ready,['EPIC']);await close(act,'EPIC');assert.equal((await act('list')).focus,null);assert.deepEqual((await act('list')).ready,['OTHER']);});
test('blocked focus stays focused; no unrelated wake and pending amendment prevents automatic focus release',async t=>{const {repo,act}=await fixture(t);await act('init');await add(act,'A',{status:'BLOCKED',blocker:{reason:'Missing access',next_action:'Ask owner'}});await add(act,'OTHER');await act('focus',{id:'A',reason:'Owner'});let d=await readWorkflow(repo);assert.deepEqual(certifiedReadyQueueIds(d.scope),[]);assert.equal(evaluateWork(d.scope,d.workflow).ok,false);await act('intake',{data:{id:'amendment',reconciled:false,target_task_ids:['A']}});await close(act,'A');assert.equal((await act('list')).focus.task_id,'A');await act('intake',{data:{id:'amendment',reconciled:true,target_task_ids:['A']}});assert.equal((await act('list')).focus,null);});
test('claim, bind, finish enforce role transitions, stale revisions and duplicate child IDs',async t=>{const {act}=await fixture(t);await act('init');const a=await add(act,'A');const b=await add(act,'B');let r=await act('claim',{id:'A',revision:a.revision,role:'Builder'});await assert.rejects(act('update',{id:'A',revision:a.revision,data:{title:'stale'}}),/Stale/);r=await act('bind',{id:'A',revision:r.revision,token:r.assignment.token,child_session:'child-a'});let b1=await act('claim',{id:'B',revision:b.revision,role:'Builder'});await assert.rejects(act('bind',{id:'B',revision:b1.revision,token:b1.assignment.token,child_session:'child-a'}),/already assigned/);await assert.rejects(act('finish',{id:'A',revision:r.revision,token:r.assignment.token,reason:'result',data:{status:'DONE',delivery:proof}}),/Invalid next stage/);r=await act('finish',{id:'A',revision:r.revision,token:r.assignment.token,reason:'actual candidate',data:{status:'REVIEW'}});assert.equal((await act('list')).tasks.find(x=>x.id==='A').stage,'Reviewer');r=await act('claim',{id:'A',revision:r.revision,role:'Reviewer'});r=await act('finish',{id:'A',revision:r.revision,token:r.assignment.token,reason:'approved',data:{status:'READY_TO_SHIP'}});r=await act('claim',{id:'A',revision:r.revision,role:'DevOps'});await assert.rejects(act('finish',{id:'A',revision:r.revision,token:r.assignment.token,reason:'delivered',data:{status:'DONE'}}),/DONE requires/);r=await act('finish',{id:'A',revision:r.revision,token:r.assignment.token,reason:'delivered',data:{status:'DONE',delivery:proof}});assert.ok(r.completed_at);assert.equal(r.assignment,null);});
test('transaction rollback preserves old data on invalid dependency, parent cycle or stale update',async t=>{const {act}=await fixture(t);await act('init');const a=await add(act,'A');await add(act,'B',{parent_id:'A'});await assert.rejects(patch(act,'B',{blocked_by:['A']}),/cycle/);await add(act,'C',{blocked_by:['A']});await assert.rejects(patch(act,'A',{blocked_by:['C']}),/cycle/);await assert.rejects(patch(act,'A',{parent_id:'B'}),/cycle/);assert.deepEqual((await act('get',{id:'A'})).blocked_by,[]);assert.equal((await act('get',{id:'A'})).revision,a.revision);});
test('Reporter reads real DB, full table and current focus without reading stale JSON or requiring Python',async t=>{const {repo,act}=await fixture(t);await act('init');await add(act,'A',{title:'Исправить поиск'});await add(act,'B',{title:'Доработать интерфейс'});await act('focus',{id:'A',reason:'Owner'});await act('checkpoint',{checkpoint:'Status: in_progress\nHuman gate: none\nNext execution: runnable\nRecent results:\n- Удалены 9 временных файлов.'});const state=await readReportState(repo);const report=renderReport(reportFacts(state,queueProgress(state.scope)));assert.match(report,/Эксклюзивный фокус: A/);assert.match(report,/вне активного фокуса/);assert.match(report,/Удалены 9 временных файлов/);assert.match(report,/0\/2/);assert.equal((await act('export')).scope.tasks.length,2);});

test('closed historical parent cannot silently gain new unfinished children; explicit reopen required',async t=>{const {act}=await fixture(t);await act('init');await add(act,'P');await close(act,'P');await assert.rejects(add(act,'C',{parent_id:'P'}),/Reopen affected parent/);await patch(act,'P',{status:'READY'},'New owner amendment');await add(act,'C',{parent_id:'P'});assert.deepEqual((await act('list')).ready,['C']);});
test('v6 compact dispatch preserves admitted order and hides full legacy history; exact bind replay is idempotent',async t=>{const {repo,act}=await fixture(t);await act('init');await add(act,'LOW',{priority:'P3'});const high=await add(act,'HIGH',{priority:'P0',description:'historical'.repeat(5000)});let list=await act('dispatch');assert.deepEqual(list.ready.map(x=>x.id),['HIGH','LOW']);assert.ok(!JSON.stringify(list).includes('historicalhistorical'));assert.equal((await act('get',{id:'HIGH'})).description.length,50000);const c=await act('claim',{id:'HIGH',revision:high.revision,role:'Builder'});const args={id:'HIGH',revision:c.revision,token:c.assignment.token,child_session:'child'};const b=await act('bind',args);assert.equal((await act('bind',args)).revision,b.revision);list=await act('dispatch');assert.deepEqual(list.active.map(x=>x.id),['HIGH']);assert.deepEqual(list.ready.map(x=>x.id),['LOW']);await assert.rejects(act('bind',{...args,revision:b.revision,child_session:'other'}),/Cannot replace/);});
test('v6 recover refuses unverified proof, preserves prior assignment and returns failed Builder to ready',async t=>{const {repo,act}=await fixture(t);await act('init');const a=await add(act,'A');const c=await act('claim',{id:'A',revision:a.revision,role:'Builder'});const b=await act('bind',{id:'A',revision:c.revision,token:c.assignment.token,child_session:'failed-child'});const args={action:'recover',id:'A',revision:b.revision,token:b.assignment.token,reason:'Verified failed attempt, result inspected'};await assert.rejects(workflowAction(repo,args),/Recovery needs verified/);await assert.rejects(workflowAction(repo,args,{recovery:{child:'wrong',revision:b.revision,token:b.assignment.token}}),/Recovery needs verified/);const r=await workflowAction(repo,args,{recovery:{child:'failed-child',revision:b.revision,token:b.assignment.token}});assert.equal(r.status,'READY');assert.equal(r.assignment,null);assert.equal(r.previous_assignment.child_session,'failed-child');assert.deepEqual((await act('dispatch')).ready.map(x=>x.id),['A']);});

test('v7.2 optional human display metadata survives SQLite round trip and is invalidated on source changes without changing delivery gates',async t=>{
 const {act}=await fixture(t);await act('init');
 let r=await add(act,'UI',{title:'Original task',description:'Original goal',result:'Original result',display_title:'Улучшить поиск',display_goal:'Находить нужные записи быстрее',display_result:'Поиск исправлен в тестах'});
 assert.equal(r.display_goal,'Находить нужные записи быстрее');assert.equal(r.description,'Original goal');
 r=await patch(act,'UI',{result:'New technical result'});assert.equal(r.display_result,undefined);assert.equal(r.display_goal,'Находить нужные записи быстрее');
 r=await patch(act,'UI',{description:'Different goal',display_goal:'Новая цель',result:'More evidence',display_result:'Проверка завершена'});assert.equal(r.display_goal,'Новая цель');assert.equal(r.display_result,'Проверка завершена');
 r=await patch(act,'UI',{title:'Changed title'});assert.equal(r.display_title,undefined);assert.equal(r.display_goal,undefined);assert.equal(r.result,'More evidence');
 await assert.rejects(patch(act,'UI',{status:'DONE',display_result:'Всё готово'},'Not proof'),/DONE requires/);
 assert.equal((await act('get',{id:'UI'})).status,'READY');
});

test('v7.2 real claim may carry display goal but cannot bypass scheduling or replace original fields',async t=>{const {act}=await fixture(t);await act('init');const a=await add(act,'CLAIM',{title:'Original',description:'Source'});const r=await act('claim',{id:a.id,revision:a.revision,role:'Builder',data:{display_title:'Понятная цель',display_goal:'Улучшить поиск',status:'DONE',title:'Overwrite',description:'Overwrite'}});assert.equal(r.display_goal,'Улучшить поиск');assert.equal(r.display_title,'Понятная цель');assert.equal(r.status,'IN_PROGRESS');assert.equal(r.title,'Original');assert.equal(r.description,'Source');assert.ok(r.assignment.token);});

test('v7.3 explicit legacy presentation batch preserves assignments, closure, checkpoint and original fields',async t=>{
 const {repo,act}=await fixture(t);await legacy(repo,JSON.stringify(scope([row('OLD',{status:'VERIFIED',title:'Old title',description:'Old specification',result:'Old result'}),row('A',{title:'Original',description:'Original description'}),row('B'),row('C')])));await act('init');
 const a=await act('get',{id:'A'}),old=await act('get',{id:'OLD'}),b=await act('get',{id:'B'}),c=await act('get',{id:'C'});
 const active=await act('claim',{id:'B',revision:b.revision,role:'Builder'});await patch(act,'C',{description:'Changed'});
 const before=await readWorkflow(repo);
 const result=await act('presentation',{data:{rows:[{id:'A',revision:a.revision,display_goal:'Пользователь сможет искать записи.'},{id:'OLD',revision:old.revision,display_result:'Проверенный результат сохранён.'},{id:'B',revision:active.revision,display_goal:'Не менять активное назначение.'},{id:'C',revision:c.revision,display_goal:'Устаревшее описание.'},{id:'MISSING',revision:1,display_goal:'Не создавать запись.'}]}});
 assert.equal(result.updated.length,2);assert.deepEqual(result.skipped.map(x=>x.reason),['assigned','stale','unknown']);
 const after=await readWorkflow(repo);assert.equal(before.stamp,after.stamp);assert.equal(before.workflow,after.workflow);assert.deepEqual(queueProgress(before.scope),queueProgress(after.scope));
 assert.deepEqual(await act('get',{id:'B'}),active);assert.equal((await act('get',{id:'A'})).description,a.description);assert.equal((await act('get',{id:'OLD'})).status,'VERIFIED');assert.equal((await act('get',{id:'OLD'})).result,'Old result');
 const listed=await act('list');assert.equal(listed.tasks.find(x=>x.id==='A').presentation.goal,true);
 const ar=await act('get',{id:'A'});await assert.rejects(act('presentation',{data:{rows:[{id:'A',revision:ar.revision,display_goal:'Новая цель'},{id:'OLD',revision:old.revision,status:'DONE',display_title:'Нельзя менять состояние'}]}}),/Invalid presentation row/);assert.deepEqual(await act('get',{id:'A'}),ar);
 const repeated=await act('presentation',{data:{rows:[{id:'A',revision:ar.revision,display_goal:ar.display_goal}]}});assert.equal(repeated.skipped[0].reason,'unchanged');assert.deepEqual(await act('get',{id:'A'}),ar);
});

test('v7.7 delivery without mandatory acceptance cannot close, candidate and scenarios must match',async t=>{
 const {act}=await fixture(t);await act('init');await add(act,'PRODUCT',{acceptance_required:['save','reload']});
 const {acceptance,...oldProof}=proof;const d={...oldProof,kind:'deployment',deployed_commit:sha};
 await patch(act,'PRODUCT',{status:'READY_TO_SHIP',delivery:d});
 for(const a of [undefined,{...acceptance,candidate:'b'.repeat(40),scenarios:['save','reload']},{...acceptance,scenarios:['save']},{...acceptance,verdict:'failed',scenarios:['save','reload']}]){
  await assert.rejects(patch(act,'PRODUCT',{status:'DONE',delivery:{...d,...(a?{acceptance:a}:{})}},'Delivered'),/DONE requires matching candidate acceptance/);
 }
 await assert.rejects(patch(act,'PRODUCT',{status:'DONE',delivery:{...d,deferred_req_ids:['reload'],acceptance:{...acceptance,scenarios:['save','reload']}}},'Deferred mandatory'),/DONE requires matching candidate acceptance/);
 assert.equal((await act('get',{id:'PRODUCT'})).status,'READY_TO_SHIP');
 const closed=await patch(act,'PRODUCT',{status:'DONE',delivery:{...d,acceptance:{...acceptance,scenarios:['save','reload']}}},'Actual checks passed');assert.equal(closed.status,'DONE');
});
test('v7.7 historic closure without acceptance survives migration and display edits; no invented retroactive evidence',async t=>{
 const {repo,act}=await fixture(t);const {acceptance,...oldProof}=proof;await legacy(repo,JSON.stringify(scope([row('OLD',{status:'DONE',delivery:oldProof})])));await act('init');
 assert.equal((await act('dispatch')).closed,1);await patch(act,'OLD',{display_title:'Исторический результат'});assert.equal((await act('get',{id:'OLD'})).delivery.acceptance,undefined);
 await assert.rejects(patch(act,'OLD',{delivery:{...oldProof,result:'Changed closure'}}),/DONE requires matching candidate acceptance/);
});

test('v7.7 cannot shrink mandatory scenarios at closure or declare a passed scenario deferred',async t=>{
 const {act}=await fixture(t);await act('init');await add(act,'MANDATORY',{acceptance_required:['artifact-check','reload']});
 await assert.rejects(patch(act,'MANDATORY',{status:'DONE',acceptance_required:['artifact-check'],delivery:proof},'Attempt shrink'),/cannot remove registered mandatory/);
 await assert.rejects(patch(act,'MANDATORY',{status:'DONE',delivery:{...proof,deferred_req_ids:['optional'],acceptance:{...proof.acceptance,scenarios:['artifact-check','reload','optional']}}},'Contradiction'),/DONE requires matching candidate acceptance/);
 const row=await patch(act,'MANDATORY',{status:'READY_TO_SHIP',delivery:{...proof,acceptance:{...proof.acceptance,verdict:'pending'}}});
 const d=(await act('dispatch')).ready.find(x=>x.id===row.id);assert.equal(d.delivery_recorded,true);assert.equal(d.acceptance_state,'pending');
});

test('v8 begin returns dispatch without resetting imported or existing assignments; read-only dispatch never creates DB',async t=>{
 const {repo,act}=await fixture(t);await assert.rejects(act('dispatch'),/No workflow DB/);
 await legacy(repo,JSON.stringify(scope([row('A'),row('B',{blocked_by:['A']})])));
 const start=await act('begin');assert.deepEqual(start.ready.map(x=>x.id),['A']);
 const a=start.ready[0];const c=await act('claim',{id:a.id,revision:a.revision,role:'Builder'});
 const before=await act('export');const again=await act('begin');assert.equal(again.active[0].assignment.token,c.assignment.token);assert.deepEqual(await act('export'),before);
});
test('v8 with_next returns transactional post-mutation dispatch and keeps stale revision/acceptance rejection atomic',async t=>{
 const {act}=await fixture(t);await act('begin');const added=await act('add',{id:'A',data:{title:'A',acceptance_required:['artifact-check']},with_next:true});
 assert.equal(added.next.ready[0].id,'A');const c=await act('claim',{id:'A',revision:added.task.revision,role:'Builder'});
 const b=await act('bind',{id:'A',revision:c.revision,token:c.assignment.token,child_session:'child'});
 const done=await act('finish',{id:'A',revision:b.revision,token:c.assignment.token,reason:'actual handoff',data:{status:'REVIEW'},with_next:true});
 assert.equal(done.task.status,'REVIEW');assert.equal(done.next.ready[0].stage,'Reviewer');assert.equal(done.next.active.length,0);
 await assert.rejects(act('finish',{id:'A',revision:b.revision,token:c.assignment.token,reason:'replay',data:{status:'REVIEW'},with_next:true}),/Stale task revision/);
 await assert.rejects(act('update',{id:'A',revision:done.task.revision,reason:'not accepted',data:{status:'DONE'},with_next:true}),/DONE requires/);
 assert.equal((await act('get',{id:'A'})).status,'REVIEW');
});

test('v8 mandatory scenarios survive intermediate states; linked real owner supersession remains possible',async t=>{
 const {act}=await fixture(t);await act('begin');const a=await add(act,'SEAMS',{acceptance_required:['catalog','execution','combined']});
 await assert.rejects(act('update',{id:a.id,revision:a.revision,data:{status:'REVIEW',acceptance_required:['catalog']}}),/cannot remove registered mandatory/);
 await assert.rejects(act('update',{id:a.id,revision:a.revision,owner_amendment_id:'missing',reason:'change',data:{acceptance_required:['catalog']}}),/requires an actual reconciled owner input/);
 await act('intake',{data:{id:'OWNER-CHANGE',reconciled:true,target_task_ids:['SEAMS'],source_ref:'plans/current_task.md#owner-amendment'}});
 const amended=await act('update',{id:a.id,revision:a.revision,owner_amendment_id:'OWNER-CHANGE',reason:'Owner superseded execution scope',data:{acceptance_required:['catalog','combined']}});
 assert.equal(amended.acceptance_superseded_by,'OWNER-CHANGE');assert.deepEqual(amended.acceptance_required,['catalog','combined']);
});
test('v8 cleanup plan is produced only at authorized begin and a real DONE transition, without a second DB read',async t=>{
 const {repo,act}=await fixture(t);const first={};await workflowAction(repo,{action:'begin'},{maintenance:first});assert.deepEqual(first.closedTaskIds,[]);const a=await add(act,'A');
 const m={};const c=await workflowAction(repo,{action:'update',id:'A',revision:a.revision,reason:'Actual artifact verified',data:{status:'DONE',delivery:proof}},{maintenance:m});assert.deepEqual(m.closedTaskIds,['A']);
 const cosmetic={};await workflowAction(repo,{action:'update',id:'A',revision:c.revision,data:{display_title:'Готовая работа'}},{maintenance:cosmetic});assert.equal(cosmetic.closedTaskIds,undefined);
 const next={};await workflowAction(repo,{action:'begin'},{maintenance:next});assert.deepEqual(next.closedTaskIds,['A']);
});
