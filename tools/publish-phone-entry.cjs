'use strict';
const fs=require('node:fs'),path=require('node:path');
async function publishPhoneEntry(url){
  const configPath=path.resolve(__dirname,'../data/github-pages.json');
  if(!fs.existsSync(configPath))return false;
  const config=JSON.parse(fs.readFileSync(configPath,'utf8'));
  if(!/^[\w.-]+\/[\w.-]+$/.test(config.repo)||!config.tokenFile)throw new Error('Fixed entry configuration is incomplete.');
  const address=new URL(url);if(address.protocol!=='https:'||address.username||address.password||address.pathname!=='/')throw new Error('An HTTPS service origin is required.');
  const token=fs.readFileSync(config.tokenFile,'utf8').trim(),branch=config.branch||'main';
  const headers={Authorization:'Bearer '+token,Accept:'application/vnd.github+json','User-Agent':'Replenishment-Entry','Content-Type':'application/json'};
  const endpoint='https://api.github.com/repos/'+config.repo+'/contents/connection.json';
  for(let attempt=0;attempt<3;attempt++){
    const current=await fetch(endpoint+'?ref='+encodeURIComponent(branch),{headers,signal:AbortSignal.timeout(20000)});
    if(!current.ok&&current.status!==404)throw new Error('Cannot read fixed entry (HTTP '+current.status+').');
    const file=current.ok?await current.json():null;
    if(file){try{if(JSON.parse(Buffer.from(file.content,'base64').toString()).apiBaseUrl===address.origin)return false;}catch{}}
    const next={apiBaseUrl:address.origin,updatedAt:new Date().toISOString()};
    const response=await fetch(endpoint,{method:'PUT',headers,body:JSON.stringify({message:'Update phone service connection',branch,content:Buffer.from(JSON.stringify(next,null,2)+'\n').toString('base64'),...(file?{sha:file.sha}:{})}),signal:AbortSignal.timeout(20000)});
    if(response.ok)return true;
    if(![409,422].includes(response.status))throw new Error('Cannot update fixed entry (HTTP '+response.status+').');
  }
  throw new Error('Fixed entry changed concurrently; will retry on the next connection.');
}
module.exports={publishPhoneEntry};
if(require.main===module)publishPhoneEntry(process.argv[2]).then(changed=>console.log(changed?'Fixed phone entry updated.':'Fixed phone entry unchanged.')).catch(error=>{console.error(error.message);process.exitCode=1;});
