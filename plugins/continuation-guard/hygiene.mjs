import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import crypto from 'node:crypto';
import os from 'node:os';
const pending=new Map();
const exists=async p=>{try{return (await fs.stat(p)).isDirectory();}catch{return false;}};
function execute(python,args,payload,repo){return new Promise((resolve,reject)=>{
  const child=spawn(python,args,{cwd:repo,windowsHide:true,stdio:['pipe','pipe','pipe'],env:{...process.env,PYTHONIOENCODING:'utf-8'}});
  let out='',err='';child.stdout.setEncoding('utf8');child.stderr.setEncoding('utf8');
  child.stdout.on('data',s=>out+=s);child.stderr.on('data',s=>err+=s);
  child.on('error',reject);child.stdin.on('error',()=>{});
  child.on('close',code=>{if(code!==0){reject(new Error(err.trim()||`housekeeping exit ${code}`));return;}try{resolve(JSON.parse(out));}catch(e){reject(e);}});
  child.stdin.end(JSON.stringify(payload));
});}
// Cleanup is a post-commit best-effort operation, not a workflow transition.
// Calls for one project serialize only disposable scratch maintenance, never engineering.
export async function sweepClosedScratch(repo,pluginDir,closedIds,{run=execute}={}){
  const ids=[...new Set(closedIds)];if(!ids.length)return null;
  const configRoot=path.resolve(pluginDir,'../..');const script=path.join(configRoot,'tools','workflow_housekeeping.py');
  const override=process.env.OPENCODE_WORKSPACE_DATA;
  const workspace=override?path.resolve(override.replace(/^~(?=[/\\]|$)/,os.homedir())):path.join(configRoot,'WorkspaceData');
  const canonical=await fs.realpath(repo);const identity=process.platform==='win32'?path.normalize(canonical).toLowerCase():canonical;
  const project=crypto.createHash('sha256').update(identity).digest('hex').slice(0,16);
  if(!await exists(path.join(workspace,'runs',project))&&!await exists(path.join(workspace,'temp',project)))return null;
  try{await fs.access(script);}catch{return null;}
  const job=(pending.get(repo)??Promise.resolve()).catch(()=>{}).then(async()=>{
    const args=[script,'sweep-closed','--repo',repo,'--apply'],payload={closed_task_ids:ids};
    try{return await run('python',args,payload,repo);}catch(e){
      if(e?.code==='ENOENT'&&process.platform==='win32')return run('py',['-3',...args],payload,repo);
      if(e?.code==='ENOENT'&&process.platform!=='win32')return run('python3',args,payload,repo);
      throw e;
    }
  });pending.set(repo,job);
  try{return await job;}catch(e){return {error:String(e?.message??e).slice(0,300),removed:0};}
  finally{if(pending.get(repo)===job)pending.delete(repo);}
}
