import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {sweepClosedScratch} from '../hygiene.mjs';

test('closed scratch maintenance is project-scoped, deduplicates IDs and reports subprocess failure without throwing',async t=>{
 const base=await fs.mkdtemp(path.join(os.tmpdir(),'lean-hygiene-'));t.after(()=>fs.rm(base,{recursive:true,force:true}));
 const repo=path.join(base,'repo'),config=path.join(base,'config'),plugin=path.join(config,'plugins','continuation-guard');await fs.mkdir(repo);await fs.mkdir(plugin,{recursive:true});await fs.mkdir(path.join(config,'tools'));await fs.writeFile(path.join(config,'tools','workflow_housekeeping.py'),'# test');
 const canonical=await fs.realpath(repo),identity=process.platform==='win32'?path.normalize(canonical).toLowerCase():canonical;
 const id=crypto.createHash('sha256').update(identity).digest('hex').slice(0,16);
 let calls=0;const run=async(exe,args,payload,dir)=>{calls++;assert.ok(exe);assert.equal(dir,repo);assert.deepEqual(payload.closed_task_ids,['A','B']);assert.deepEqual(args.slice(-4),['sweep-closed','--repo',repo,'--apply']);return {removed:2,retained:[],legacy_review:[]};};
 assert.equal(await sweepClosedScratch(repo,plugin,['A'],{run}),null);assert.equal(calls,0);
 await fs.mkdir(path.join(config,'WorkspaceData','runs',id),{recursive:true});
 assert.equal((await sweepClosedScratch(repo,plugin,['A','B','A'],{run})).removed,2);assert.equal(calls,1);
 const failure=await sweepClosedScratch(repo,plugin,['A'],{run:async()=>{throw new Error('python failed');}});assert.equal(failure.removed,0);assert.match(failure.error,/python failed/);
});
