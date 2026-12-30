'use strict';
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');
const SIZE=56006800;
const SHA256='6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264';
const ASSET='https://api.github.com/repos/cloudflare/cloudflared/releases/assets/896961150';
const digest=file=>crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
async function ensureCloudflared(executable){
  if(fs.existsSync(executable)&&digest(executable)===SHA256)return executable;
  fs.mkdirSync(path.dirname(executable),{recursive:true});
  console.log('Downloading verified official cloudflared 2026.12.2...');
  const discovery=await fetch(ASSET,{headers:{'user-agent':'storage-replenishment/1.0','accept':'application/octet-stream','range':'bytes=0-0'},signal:AbortSignal.timeout(30000)});
  if(!discovery.ok||!discovery.url.startsWith('https://release-assets.githubusercontent.com/'))throw new Error('Official tunnel download unavailable. Try again later.');
  const url=discovery.url;await discovery.body.cancel();
  const partial=executable+'.download';
  const handle=await fs.promises.open(partial,'w+');await handle.truncate(SIZE);
  let completed=0;
  try{
    const count=16,chunkSize=Math.ceil(SIZE/count);
    const results=await Promise.allSettled(Array.from({length:count},async(_,index)=>{
      const begin=index*chunkSize,end=Math.min(SIZE-1,begin+chunkSize-1);
      if(begin>=SIZE)return;
      let failure;
      for(let attempt=0;attempt<3;attempt++){
        try{
          const response=await fetch(url,{headers:{range:`bytes=${begin}-${end}`},signal:AbortSignal.timeout(180000)});
          if(response.status!==206)throw new Error('Official release server did not honor a range request.');
          if(response.headers.get('content-range')!==`bytes ${begin}-${end}/${SIZE}`)throw new Error('Unexpected release range response.');
          const data=Buffer.from(await response.arrayBuffer());if(data.length!==end-begin+1)throw new Error('Incomplete release download.');
          let offset=0;while(offset<data.length){const written=await handle.write(data,offset,data.length-offset,begin+offset);offset+=written.bytesWritten;}
          console.log(`Official download: ${++completed}/${count} parts`);return;
        }catch(error){failure=error;}
      }
      throw failure;
    }));
    const failed=results.find(result=>result.status==='rejected');if(failed)throw failed.reason;
  }finally{await handle.close();}
  if(digest(partial)!==SHA256)throw new Error('Download checksum mismatch; the tool was not executed.');
  fs.renameSync(partial,executable);console.log('Official cloudflared SHA-256 verified.');return executable;
}
module.exports={ensureCloudflared,SHA256};
if(require.main===module)ensureCloudflared(process.argv[2]).catch(error=>{console.error(error.message);process.exitCode=1;});
