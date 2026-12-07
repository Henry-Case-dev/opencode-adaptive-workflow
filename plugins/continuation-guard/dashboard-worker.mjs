/** Read-only projection worker. Never touches session APIs or executes engineering actions. */
import {parentPort} from 'node:worker_threads';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {readReportState,progressSnapshot} from './report.mjs';
import {queueProgress} from './core.mjs';
import {projectDashboard} from './dashboard.mjs';
const cache=new Map();
const hash=s=>createHash('sha256').update(s).digest('hex');
async function stamps(repo){return Promise.all(['workflow.db','workflow.db-wal','progress_scope.json','workflow_state.md','current_task.md'].map(async name=>{try{const s=await fs.stat(path.join(repo,'plans',name),{bigint:true});return [name,String(s.size),String(s.mtimeNs),String(s.ctimeNs),String(s.ino)];}catch(e){if(e.code==='ENOENT')return [name,'missing'];throw e;}}));}
async function snapshot({repo,pluginDir,input,known,detailed=false}){
 const key=repo,stamp=JSON.stringify(await stamps(repo));let entry=cache.get(key);const now=Date.now();
 // File metadata is a cache hint only. Revalidate periodically even when a host's timestamp resolution is coarse.
 if(!entry||entry.stamp!==stamp||now-entry.checkedAt>=30000||detailed){
  const state=await readReportState(repo,{withStamps:true,withMapStamps:detailed});
  if(state.backend==='unavailable')throw Error('Реестр временно недоступен');
  const after=JSON.stringify(await stamps(repo));
  const base=queueProgress(state.scope);
  const unchanged=entry?.state.revision===state.revision;
  entry={stamp:stamp===after?after:null,checkedAt:now,state,base,detail:unchanged?entry.detail:null,views:unchanged?entry.views:new Map()};
  cache.delete(key);cache.set(key,entry);while(cache.size>8)cache.delete(cache.keys().next().value);
 }
 const {state,base}=entry;
 let mapState=base.hasMaps?'on-demand':'not-needed',progress=base;
 // Expensive cross-file validation is isolated and only needed while detailed metrics are requested.
 // Do not launch Python repeatedly for identical content or block the base snapshot on it.
 if(base.hasMaps&&detailed){
  if(!entry.detail){const controller=new AbortController();const timeout=setTimeout(()=>controller.abort(),15000);try{const value=await progressSnapshot(repo,pluginDir,controller.signal,state);entry.detail={value,status:value?.requirements_measurable?'available':'unavailable'};}catch{entry.detail={value:base,status:'unavailable'};}finally{clearTimeout(timeout);}}
  progress=entry.detail.value;mapState=entry.detail.status;
 }
 const semantic={sessionID:input.sessionID,answer:input.answer??null,now:0,observed:(input.observed??[]).map(r=>({...r,activityAt:null})),usage:detailed?(input.usage??null):null,diagnostics:detailed?(input.diagnostics??null):null,childDiagnostics:detailed?(input.childDiagnostics??[]):[]};
 const viewKey=JSON.stringify([input.sessionID,detailed]);
 const signature=hash(JSON.stringify([state.revision,mapState,progress?.slices??null,progress?.requirements??null,semantic]));
 let saved=entry.views.get(viewKey);
 if(!saved||saved.revision!==signature){
  const view=projectDashboard(state,progress,{...semantic,now:input.now,mapState});
  saved={revision:signature,available:view.available,text:[view.available?'Состояние проекта':'Реестр недоступен',view.progress?`${view.progress.done}/${view.progress.total} закрыто по реестру`:'Прогресс неизвестен',...view.production,...view.current].join('\n'),dashboard:JSON.stringify(view)};
  entry.views.delete(viewKey);entry.views.set(viewKey,saved);while(entry.views.size>8)entry.views.delete(entry.views.keys().next().value);
 }
 const reply={text:saved.text,usage:'',revision:saved.revision,at:input.now};
 return known===saved.revision&&saved.available?{...reply,unchanged:true}:{...reply,dashboard:saved.dashboard};
}
// Requests are dispatched by the host's shared single-flight queue. No timer or background work here.
parentPort.on('message',async ({id,request})=>{try{parentPort.postMessage({id,result:await snapshot(request)});}catch(e){parentPort.postMessage({id,error:String(e?.message??e).slice(0,300)});}});
