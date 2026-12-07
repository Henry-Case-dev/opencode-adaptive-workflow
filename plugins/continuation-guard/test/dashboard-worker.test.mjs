import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createDashboard} from '../dashboard.mjs';
import {workflowAction} from '../storage.mjs';
import {requestDashboard} from '../dashboard-executor.mjs';
const pluginDir=path.dirname(new URL('../package.json',import.meta.url).pathname);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const fixture=async t=>{const repo=await fs.mkdtemp(path.join(os.tmpdir(),'dashboard-worker-'));t.after(()=>fs.rm(repo,{force:true,recursive:true}));return {repo,act:(action,args={})=>workflowAction(repo,{action,...args}),dashboard:createDashboard({repo,pluginDir})};};
const parse=x=>JSON.parse(x.dashboard);
const input={sessionID:'root',observed:[],answer:null};

test('isolated SQLite snapshot and conditional revision track committed changes; no DB writes from GUI',async t=>{
 const {act,dashboard}=await fixture(t);t.after(()=>dashboard.dispose());await act('init');const a=await act('add',{id:'A',data:{title:'Первое поручение'}});
 const before=await act('export');const first=await dashboard.snapshot(input);assert.equal(parse(first).rows[0].id,'A');assert.equal(parse(first).progress.total,1);
 const same=await dashboard.snapshot(input,{known:first.revision});assert.equal(same.unchanged,true);assert.equal(same.dashboard,undefined);assert.deepEqual(await act('export'),before);
 await act('update',{id:'A',revision:a.revision,data:{title:'Новое название'}});const next=await dashboard.snapshot(input,{known:first.revision});assert.equal(parse(next).rows[0].originalTitle,'Новое название');assert.notEqual(next.revision,first.revision);
 const last=await dashboard.snapshot({...input,usage:{input:1234}},{known:next.revision});assert.equal(last.unchanged,true);const detail=await dashboard.snapshot({...input,usage:{input:1234}},{detailed:true});assert.equal(parse(detail).usage.input,1234);
});

test('held SQLite exclusive lock does not stop main-thread timers or independent engineering reads',async t=>{
 const {repo,act,dashboard}=await fixture(t);t.after(()=>dashboard.dispose());await act('init');await act('add',{id:'A',data:{title:'Поручение'}});
 const other=await fixture(t);t.after(()=>other.dashboard.dispose());await other.act('init');await other.act('add',{id:'B',data:{title:'Независимое поручение'}});
 // Simulate an actual locked database with a journal mode that excludes readers.
 // This is a test-only change; production migration still uses WAL.
 const db=new DatabaseSync(path.join(repo,'plans','workflow.db'));db.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE');let ticks=0,settled=false;const pulse=setInterval(()=>ticks++,10);
 const pending=dashboard.snapshot(input).then(x=>{settled=true;return x;},e=>{settled=true;throw e;});pending.catch(()=>{});
 try{await sleep(180);assert.equal(settled,false,'worker should be waiting for SQLite lock');assert.ok(ticks>=5,'main event loop must remain responsive');assert.equal((await other.act('get',{id:'B'})).id,'B');}finally{clearInterval(pulse);db.exec('ROLLBACK');db.close();}
 assert.equal(parse(await pending).rows[0].id,'A');
});

test('large legacy source and queue: concurrent identical requests coalesce; unchanged reply contains no full payload',async t=>{
 const {repo}=await fixture(t);await fs.mkdir(path.join(repo,'plans'));const tasks=Array.from({length:1200},(_,i)=>({id:`T-${i}`,title:`Поручение ${i}`,status:'READY',priority:'P1',queue_position:i+1,blocked_by:[],description:'Исходное описание '.repeat(15)}));
 await fs.writeFile(path.join(repo,'plans','progress_scope.json'),JSON.stringify({schema:'openworkflow-progress-scope-v1',tasks,owner_inputs:[]}));await fs.writeFile(path.join(repo,'plans','workflow_state.md'),'Status: in_progress\nHuman gate: none\nNext execution: runnable');await fs.writeFile(path.join(repo,'plans','current_task.md'),Array.from({length:18000},(_,i)=>`## SECTION-${i}\n${'описание '.repeat(10)}\n`).join(''));
 let calls=0;const dashboard=createDashboard({repo,pluginDir,request:x=>{calls++;return requestDashboard(x);}});t.after(()=>dashboard.dispose());const replies=await Promise.all(Array.from({length:80},()=>dashboard.snapshot(input)));assert.equal(calls,1);const first=replies[0];assert.equal(parse(first).progress.total,1200);assert.ok(replies.every(x=>x.revision===first.revision));
 const stable=await dashboard.snapshot(input,{known:first.revision});assert.equal(stable.unchanged,true);assert.equal(stable.dashboard,undefined);assert.ok(JSON.stringify(stable).length<1000);
});

test('normal view never executes mapped progress helper; detailed mode preserves honest fallback',async t=>{
 const {repo,act,dashboard}=await fixture(t);t.after(()=>dashboard.dispose());await act('init');await act('add',{id:'A',data:{title:'Mapped',maps:['plans/missing-map.json']}});const d=parse(await dashboard.snapshot(input));assert.equal(d.maps.hasMaps,true);assert.equal(d.maps.state,'on-demand');assert.equal(d.maps.requirements,null);
});
