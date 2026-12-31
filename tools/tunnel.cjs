'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {ensureCloudflared}=require('./download-cloudflared.cjs');
const {publishPhoneEntry}=require('./publish-phone-entry.cjs');
const dir=path.resolve(__dirname,'../data');fs.mkdirSync(dir,{recursive:true});
let activeChild=null,stopping=false;
let publishQueue=Promise.resolve();
const publish=(url,provider)=>{
  const parsed=new URL(url);
  if(parsed.protocol!=='https:'||!/(\.lhr\.life|\.localhost\.run|\.trycloudflare\.com)$/.test(parsed.hostname))return false;
  const file=path.join(dir,'public-url.json');fs.writeFileSync(file+'.tmp',JSON.stringify({url:parsed.origin,provider,createdAt:new Date().toISOString(),temporary:true}));fs.renameSync(file+'.tmp',file);
  console.log('PHONE URL: '+parsed.origin);
  publishQueue=publishQueue.then(()=>publishPhoneEntry(parsed.origin)).then(changed=>{if(changed)console.log('Fixed GitHub phone entry updated.');}).catch(()=>console.error('Fixed phone entry update failed; the local phone URL remains available.'));
  return true;
};
const clearUrl=()=>{try{fs.unlinkSync(path.join(dir,'public-url.json'));}catch{}};
function sshTunnel(){
  return new Promise((resolve,reject)=>{
    const ssh=process.platform==='win32'?path.join(process.env.SystemRoot||'C:/Windows','System32/OpenSSH/ssh.exe'):'ssh';
    const knownHosts=path.join(dir,'localhost-run-known-hosts').replaceAll('\\','/');
    const child=activeChild=spawn(ssh,['-T','-o','BatchMode=yes','-o','ConnectTimeout=15','-o','ServerAliveInterval=30','-o','ServerAliveCountMax=3','-o','ExitOnForwardFailure=yes','-o','StrictHostKeyChecking=accept-new','-o',`UserKnownHostsFile=${knownHosts}`,'-R','80:127.0.0.1:4173','nokey@localhost.run','--','--output','json'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let pending='',registered=false;
    const timeout=setTimeout(()=>{if(!registered){child.kill();reject(new Error('Temporary SSH tunnel registration timed out.'));}},45000);timeout.unref();
    child.stdout.on('data',chunk=>{
      pending+=chunk.toString();const lines=pending.split('\n');pending=lines.pop();
      for(const line of lines){
        const clean=line.trim();if(!clean.startsWith('{'))continue;
        try{const event=JSON.parse(clean);if(event.data?.address&&publish('https://'+event.data.address,'localhost.run')){registered=true;clearTimeout(timeout);}}catch{}
      }
      if(pending.length>500000)pending='';
    });
    child.stderr.on('data',chunk=>{const text=chunk.toString();if(!text.includes('Permanently added'))process.stderr.write(text);});
    child.on('error',error=>{clearTimeout(timeout);reject(error);});
    child.on('close',code=>{clearTimeout(timeout);clearUrl();if(!registered&&!stopping)reject(new Error('Temporary SSH tunnel could not connect.'));else resolve(code);});
  });
}
async function cloudflareTunnel(){
  const executable=path.join(dir,'tools/cloudflared.exe');await ensureCloudflared(executable);
  return new Promise((resolve,reject)=>{
    const child=activeChild=spawn(executable,['tunnel','--url','http://127.0.0.1:4173','--no-autoupdate','--protocol','http2'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    const consume=chunk=>{const text=chunk.toString();process.stdout.write(text);for(const match of text.matchAll(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g))publish(match[0],'Cloudflare');};
    child.stdout.on('data',consume);child.stderr.on('data',consume);child.on('error',reject);child.on('close',code=>{clearUrl();resolve(code);});
  });
}
function stop(){stopping=true;activeChild?.kill();clearUrl();}
process.on('SIGINT',stop);process.on('SIGTERM',stop);
(async()=>{
  fs.writeFileSync(path.join(dir,'tunnel.pid'),String(process.pid));clearUrl();
  const cloudflare=process.argv.includes('--cloudflare');
  console.log('Starting a temporary HTTPS phone entry via '+(cloudflare?'Cloudflare':'localhost.run')+'...');
  while(!stopping){
    try{if(cloudflare)await cloudflareTunnel();else await sshTunnel();}
    catch(error){if(!stopping)console.error(error.message);}
    if(!stopping){console.log('Temporary tunnel unavailable; retrying in 5 seconds...');await new Promise(resolve=>setTimeout(resolve,5000));}
  }
})().catch(error=>{clearUrl();console.error(error.message);process.exitCode=1;});
