'use strict';
const http=require('node:http');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const zlib=require('node:zlib');
const {Store,AREAS,day}=require('./lib/store.cjs');
const {JstClient}=require('./lib/jst.cjs');
const {SyncService}=require('./lib/service.cjs');

function createApp({dataDir=process.env.REPLENISHMENT_DATA_DIR||path.join(__dirname,'data'),fetchImpl=fetch,pauseMs=800}={}){
  const store=new Store(dataDir),client=new JstClient(store,{fetchImpl,pauseMs}),sync=new SyncService(store,client);
  const publicDir=path.join(__dirname,'public');
  const fail=(message,status=400)=>Object.assign(new Error(message),{status});
  const validDate=value=>{if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return false;const parsed=new Date(value+'T00:00:00.000Z');return Number.isFinite(parsed.valueOf())&&parsed.toISOString().slice(0,10)===value;};
  const local=req=>['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)&&/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host||'')&&!req.headers['cf-connecting-ip']&&!req.headers.forwarded&&!req.headers['x-forwarded-for']&&(!req.headers.origin||req.headers.origin==='http://'+req.headers.host);
  function json(res,status,data){
    let payload=Buffer.from(JSON.stringify(data));
    const gzip=String(res.req?.headers['accept-encoding']||'').split(',').some(value=>{const [coding,...options]=value.trim().split(';');const q=options.find(option=>option.trim().startsWith('q='));return coding==='gzip'&&(!q||Number(q.trim().slice(2))>0);});
    const headers={'Content-Type':'application/json; charset=utf-8'};
    if(payload.length>1024&&gzip){payload=zlib.gzipSync(payload);headers['Content-Encoding']='gzip';}
    const vary=new Set(String(res.getHeader('Vary')||'').split(',').map(value=>value.trim()).filter(Boolean));vary.add('Accept-Encoding');headers.Vary=[...vary].join(', ');
    headers['Content-Length']=payload.length;res.writeHead(status,headers);res.end(payload);
  }
  async function body(req){
    if(!(req.headers['content-type']||'').startsWith('application/json'))throw fail('请使用JSON请求',415);
    if(req.headers['x-requested-with']!=='replenishment')throw fail('请求校验未通过，请刷新页面',403);
    if(req.headers.origin){let origin;try{origin=new URL(req.headers.origin);}catch{throw fail('请求来源无效',403);}if(origin.host!==req.headers.host&&origin.origin!==store.config().frontendOrigin)throw fail('不允许跨站提交',403);}
    const chunks=[];let size=0;
    for await(const chunk of req){size+=chunk.length;if(size>256*1024)throw fail('请求内容过大',413);chunks.push(chunk);}
    try{return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}');}catch{throw fail('请求内容不是有效JSON');}
  }
  function auth(req,admin=false){
    const isLocal=local(req);
    if(admin&&!isLocal)throw fail('授权设置仅可在运行系统的电脑上打开。',403);
    return {role:isLocal?'admin':'worker',name:isLocal?'本机操作':'补货人员'};
  }
  function safeConfig(){const c=store.config(),credentials=store.credentials();return {...c,appKey:credentials.appKey||'',hasSecret:!!credentials.appSecret,hasAccessToken:!!credentials.accessToken,hasRefreshToken:!!credentials.refreshToken,expiresAt:credentials.expiresAt||null};}
  function publicAddress(){
    try{const config=JSON.parse(fs.readFileSync(path.join(dataDir,'github-pages.json'),'utf8'));if(/^[\w.-]+\/[\w.-]+$/.test(config.repo)){const [owner,name]=config.repo.split('/');return `https://${owner}.github.io/${name}/`;}}catch{}
    try{return JSON.parse(fs.readFileSync(path.join(dataDir,'public-url.json'),'utf8')).url||null;}catch{return null;}
  }
  function status(session){const info=sync.status();if(session.role!=='admin'&&info.lastRun){info.lastRun={...info.lastRun,message:info.lastRun.status==='failed'?'库存同步失败，请联系管理员检查授权或接口权限。':info.lastRun.message};}return info;}
  const handler=async(req,res)=>{
    res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'self'");
    try{
      const url=new URL(req.url,'http://localhost'),route=url.pathname;
      if(route.startsWith('/api/')&&req.headers.origin&&req.headers.origin===store.config().frontendOrigin&&!route.startsWith('/api/admin/')){
        res.setHeader('Access-Control-Allow-Origin',req.headers.origin);res.setHeader('Vary','Origin');
        if(req.method==='OPTIONS'){
          res.writeHead(204,{'Access-Control-Allow-Methods':'GET, POST, OPTIONS','Access-Control-Allow-Headers':'Content-Type, X-Requested-With','Access-Control-Max-Age':'600'});res.end();return;
        }
      }
      if(req.method==='GET'&&route==='/api/bootstrap'){
        const session=auth(req);
        return json(res,200,{user:session,areas:AREAS,today:day(new Date(),store.config().timezone),timezone:store.config().timezone,status:status(session),publicUrl:session.role==='admin'?publicAddress():null});
      }
      if(route.startsWith('/api/')){
        const session=auth(req);
        if(req.method==='GET'&&route==='/api/workspace'){
          // Return every visible task together so filters never need a network round trip.
          const snapshot=store.list({status:'all',limit:Number.MAX_SAFE_INTEGER}),info=status(session);
          const tasks=snapshot.tasks.map(({stock_key,wms_co_id,...task})=>task);
          return json(res,200,{tasks,sync:info,bootstrap:{user:session,areas:AREAS,today:day(new Date(),store.config().timezone),timezone:store.config().timezone},fetchedAt:new Date().toISOString()});
        }
        if(req.method==='GET'&&route==='/api/tasks'){
          const date=url.searchParams.get('date')||'',dateFrom=url.searchParams.get('dateFrom')||'',dateTo=url.searchParams.get('dateTo')||'',area=url.searchParams.get('area')||'',query=(url.searchParams.get('q')||'').trim().replaceAll('；',';');
          if(date&&!validDate(date))throw fail('日期格式不正确');
          if(!!dateFrom!==!!dateTo||date&&(dateFrom||dateTo)||dateFrom&&(!validDate(dateFrom)||!validDate(dateTo)||dateFrom>dateTo))throw fail('月份日期范围不正确');
          if(area&&!AREAS.includes(area))throw fail('存放区不存在');
          if(query.length>100)throw fail('搜索内容过长');
          const page=Math.max(1,Math.floor(Number(url.searchParams.get('page'))||1));
          return json(res,200,{...store.list({date,dateFrom,dateTo,area,query,page,status:url.searchParams.get('status')||'pending'}),sync:status(session)});
        }
        const completion=route.match(/^\/api\/tasks\/([\w-]+)\/(complete|undo)$/);
        if(req.method==='POST'&&completion){const data=await body(req);const task=completion[2]==='complete'?store.complete(completion[1],data.version,session.name):store.undo(completion[1],session.name,session.role==='admin');return json(res,200,{task});}
        if(req.method==='GET'&&route==='/api/export'){
          const date=url.searchParams.get('date')||'',dateFrom=url.searchParams.get('dateFrom')||'',dateTo=url.searchParams.get('dateTo')||'',area=url.searchParams.get('area')||'';
          if(date&&!validDate(date))throw fail('日期格式不正确');
          if(!!dateFrom!==!!dateTo||date&&(dateFrom||dateTo)||dateFrom&&(!validDate(dateFrom)||!validDate(dateTo)||dateFrom>dateTo))throw fail('月份日期范围不正确');
          if(area&&!AREAS.includes(area))throw fail('存放区不存在');
          const rows=store.list({date,dateFrom,dateTo,area,status:'all',limit:100000}).tasks;
          const cell=value=>{let text=String(value??'');if(/^[\s]*[=+@-]/.test(text))text="'"+text;return '"'+text.replaceAll('"','""')+'"';};
          const csv='\uFEFF'+[['存放区','存放仓位','款号','类目','颜色;码数','当前件数','状态','创建日期','完成人','完成时间'],...rows.map(t=>[t.area,t.bin,t.style,t.category===null?'待同步':t.category||'未分类',t.variant,t.qty,t.status==='done'?'已完成':'待补货',t.created_date,t.completed_by||'',t.completed_at||''])].map(row=>row.map(cell).join(',')).join('\r\n');
          res.writeHead(200,{'Content-Type':'text/csv; charset=utf-8','Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent('补货任务.csv')});res.end(csv);return;
        }
        if(req.method==='GET'&&route==='/api/status')return json(res,200,status(session));
        if(route.startsWith('/api/admin/')){
          auth(req,true);
          if(req.method==='GET'&&route==='/api/admin/config')return json(res,200,{config:safeConfig(),status:sync.status(),logs:store.db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 15').all(),publicUrl:publicAddress()});
          if(req.method==='POST'&&route==='/api/admin/config'){
            if(sync.running)throw fail('正在同步库存，请等待同步结束后修改设置。',409);
            const data=await body(req),old=store.config(),c=store.credentials();
            const minutes=Number(data.syncMinutes??old.syncMinutes);if(!Number.isInteger(minutes)||minutes<1||minutes>60)throw fail('同步间隔应为1至60分钟。');
            const parseIds=value=>{if(typeof value!=='string')throw fail('仓库编码格式不正确');const ids=value.split(/[,，\s]+/).filter(Boolean);if(ids.some(v=>!/^\d+$/.test(v)))throw fail('仓库和分仓编码只支持数字，多个以逗号分隔。');return [...new Set(ids)];};
            const timezone=String(data.timezone||old.timezone);try{day(new Date(),timezone);}catch{throw fail('时区名称无效。');}
            const next={...old,areas:AREAS,syncMinutes:minutes,whIds:data.whIds===undefined?old.whIds:parseIds(data.whIds),wmsCoIds:data.wmsCoIds===undefined?old.wmsCoIds:parseIds(data.wmsCoIds),timezone};
            if(data.excludedBins!==undefined){
              if(typeof data.excludedBins!=='string'||data.excludedBins.length>5000)throw fail('排除仓位应为文本，多个以逗号分隔。');
              next.excludedBins=[...new Set(data.excludedBins.split(/[,，\s]+/).filter(Boolean).map(value=>value.toUpperCase()))];
              if(next.excludedBins.some(value=>!/^[-\w./]{1,80}$/.test(value)))throw fail('排除仓位只支持英文、数字、横线、下划线、点和斜线。');
            }
            if(data.excludedStyles!==undefined){
              if(typeof data.excludedStyles!=='string'||data.excludedStyles.length>10000)throw fail('地堆款号应为文本，多个以逗号分隔。');
              const values=data.excludedStyles.split(/[,，\r\n]+/).map(value=>value.trim()).filter(Boolean),seen=new Set();
              next.excludedStyles=values.filter(value=>{const key=value.toUpperCase();if(seen.has(key))return false;seen.add(key);return true;});
              if(next.excludedStyles.some(value=>value.length>100||/[\x00-\x1f]/.test(value)))throw fail('地堆款号长度或格式无效。');
            }
            if(data.frontendOrigin!==undefined){
              if(typeof data.frontendOrigin!=='string')throw fail('网页来源应为HTTPS网址。');
              if(data.frontendOrigin){let parsed;try{parsed=new URL(data.frontendOrigin);}catch{throw fail('网页来源无效。');}if(parsed.protocol!=='https:'||parsed.username||parsed.password||parsed.pathname!=='/'||parsed.search||parsed.hash)throw fail('网页来源请只填写HTTPS域名，不带路径。');next.frontendOrigin=parsed.origin;}
              else next.frontendOrigin='';
            }
            for(const field of ['variantField','colorField','sizeField']){if(data[field]!==undefined){if(typeof data[field]!=='string'||!/^\w{1,60}$/.test(data[field]))throw fail('商品字段名只支持英文、数字和下划线。');next[field]=data[field];}}
            for(const field of ['appKey','appSecret','accessToken','refreshToken'])if(data[field]){if(typeof data[field]!=='string'||data[field].length>4096)throw fail('授权信息格式无效');c[field]=data[field].trim();}
            if(data.expiresAt!==undefined){if(data.expiresAt&&!Number.isFinite(Date.parse(data.expiresAt)))throw fail('授权到期时间无效');c.expiresAt=data.expiresAt?new Date(data.expiresAt).toISOString():null;}
            if(!c.appKey||!c.appSecret||!c.accessToken)throw fail('请填写App Key、App Secret和Access Token。');
            store.transaction(()=>{
              store.set('config',next);store.saveCredentials(c);
              if(['variantField','colorField','sizeField'].some(k=>next[k]!==old[k]))store.db.exec('DELETE FROM sku_cache');
              store.audit(null,'configuration',session.name,{areas:AREAS,excludedBins:next.excludedBins,excludedStyles:next.excludedStyles,frontendOrigin:next.frontendOrigin,syncMinutes:minutes});
            });
            sync.schedule();return json(res,200,{ok:true,config:safeConfig()});
          }
          if(req.method==='POST'&&route==='/api/admin/test'){await body(req);try{await client.test();}catch(error){throw fail(error.message,502);}return json(res,200,{ok:true,message:'仓位库存接口连接成功。完整同步时还会校验商品资料查询权限。'});}
          if(req.method==='POST'&&route==='/api/admin/sync'){await body(req);sync.start(session.name);return json(res,202,{ok:true,...sync.status()});}
          if(req.method==='POST'&&route==='/api/admin/refresh-token'){await body(req);if(sync.running)throw fail('正在同步，请稍后刷新授权。',409);try{await client.refresh();}catch(error){throw fail(error.message,502);}return json(res,200,{ok:true,config:safeConfig()});}
          if(req.method==='GET'&&route==='/api/admin/audit'){const id=url.searchParams.get('task')||'';return json(res,200,{records:store.db.prepare('SELECT * FROM audit WHERE task_id=? ORDER BY id DESC LIMIT 100').all(id)});}
        }
        throw fail('接口不存在',404);
      }
      if(req.method!=='GET'&&req.method!=='HEAD')throw fail('不支持此请求方式',405);
      const files={'/':'index.html','/index.html':'index.html','/app.js':'app.js','/styles.css':'styles.css','/favicon.svg':'favicon.svg','/connection.json':'connection.json'};
      if(!files[route])throw fail('页面不存在',404);
      const file=path.join(publicDir,files[route]);
      const mime=file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':file.endsWith('.svg')?'image/svg+xml':'text/html';
      res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'});if(req.method==='HEAD')res.end();else fs.createReadStream(file).pipe(res);
    }catch(error){if(!res.headersSent)json(res,error.status||500,{error:error.status?error.message:'服务处理失败，请稍后重试；原记录已保留。'});else res.end();}
  };
  const server=http.createServer(handler);server.requestTimeout=45000;server.headersTimeout=15000;
  server.on('close',()=>{sync.stop();});
  return {server,store,client,sync};
}

if(require.main===module){
  const app=createApp(),port=Number(process.env.REPLENISHMENT_PORT||4173),host=process.env.REPLENISHMENT_HOST||'127.0.0.1';
  app.server.listen(port,host,()=>{
    console.log(`补货系统已启动：http://127.0.0.1:${port}`);
    console.log('打开即可查看待补货任务；聚水潭授权设置仅限本机。');
    if(host==='0.0.0.0')for(const entries of Object.values(os.networkInterfaces()))for(const entry of entries||[])if(entry.family==='IPv4'&&!entry.internal)console.log(`局域网地址：http://${entry.address}:${port}`);
    app.sync.schedule();
    if(app.client.configured())app.sync.start('启动同步').catch(()=>{});
  });
  app.server.on('error',error=>{console.error(error.code==='EADDRINUSE'?`端口${port}已被占用，请先关闭原来的系统窗口。`:'系统未能启动，请检查数据目录和端口设置。');process.exitCode=1;});
  let closing=false;const close=()=>{if(closing)return;closing=true;app.sync.stop();app.server.close(()=>{app.store.close();process.exit(0);});setTimeout(()=>process.exit(0),5000).unref();};
  process.on('SIGINT',close);process.on('SIGTERM',close);
}
module.exports={createApp};
