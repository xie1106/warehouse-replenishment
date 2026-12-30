'use strict';
const crypto=require('node:crypto');
const INVENTORY='/open/webapi/wmsapi/pack/pagequerypackanditems';
const SKU='/open/sku/query';
const ALLOWED=new Set([INVENTORY,SKU,'/openWeb/auth/refreshToken']);
function sign(params,secret){return crypto.createHash('md5').update(secret+Object.keys(params).filter(k=>k!=='sign'&&params[k]!==undefined&&params[k]!==null&&params[k]!=='').sort().map(k=>k+String(params[k])).join(''),'utf8').digest('hex');}
class JstClient {
  constructor(store,{fetchImpl=fetch,pauseMs=800}={}){this.store=store;this.fetch=fetchImpl;this.pauseMs=pauseMs;this.lastCall=0;this.queue=Promise.resolve();}
  configured(){const c=this.store.credentials();return !!(c.appKey&&c.appSecret&&c.accessToken);}
  async request(path,params,credentials){
    if(!ALLOWED.has(path))throw new Error('只允许已配置的库存读取和令牌刷新接口');
    // A single queue covers stock, SKU and token calls to respect merchant-wide quotas.
    const call=async()=>{
      const delay=this.pauseMs-(Date.now()-this.lastCall);if(delay>0)await new Promise(r=>setTimeout(r,delay));this.lastCall=Date.now();
      const fields={...params};fields.sign=sign(fields,credentials.appSecret);
      let response;
      try{response=await this.fetch('https://openapi.jushuitan.com'+path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded;charset=UTF-8'},body:new URLSearchParams(fields).toString(),signal:AbortSignal.timeout(30000)});}
      catch{throw new Error('连接聚水潭超时或网络不可用，请稍后重试。');}
      if(!response.ok)throw new Error(`聚水潭服务返回 HTTP ${response.status}，原任务保持不变。`);
      let data;try{data=await response.json();}catch{throw new Error('聚水潭返回了非JSON数据，原任务保持不变。');}
      if(Number(data.code)!==0){
        const descriptions={100:'授权已过期，请在设置中更新授权',110:'服务器IP不在聚水潭白名单内',190:'当前应用没有所需接口权限',199:'聚水潭接口并发受限，请稍后再同步',200:'聚水潭接口调用次数受限，请稍后再同步',10:'应用签名校验失败，请核对App Key与App Secret',120:'应用签名校验失败，请核对授权配置',180:'请求时间不被接受，请核对服务器时间'};
        // Do not forward an upstream message which could contain submitted credentials.
        const error=new Error(descriptions[data.code]||`聚水潭接口返回错误码 ${Number.isFinite(Number(data.code))?Number(data.code):'未知'}，请在开放平台检查调用日志。`);error.jstCode=Number(data.code);throw error;
      }
      return data.data;
    };
    const result=this.queue.then(call,call);this.queue=result.catch(()=>{});return result;
  }
  async refresh(){
    const c=this.store.credentials();if(!c.refreshToken)throw new Error('未填写Refresh Token，请更新Access Token。');
    const data=await this.request('/openWeb/auth/refreshToken',{app_key:c.appKey,timestamp:String(Math.floor(Date.now()/1000)),charset:'utf-8',grant_type:'refresh_token',refresh_token:c.refreshToken,scope:'all'},c);
    if(!data?.access_token||!data?.refresh_token)throw new Error('授权刷新结果不完整，原授权未覆盖。');
    this.store.saveCredentials({...c,accessToken:data.access_token,refreshToken:data.refresh_token,expiresAt:data.expires_in?new Date(Date.now()+Number(data.expires_in)*1000).toISOString():null});
    return true;
  }
  async call(path,biz,retried=false){
    const c=this.store.credentials();if(!c.appKey||!c.appSecret||!c.accessToken)throw new Error('请先在管理设置中填写聚水潭授权。');
    try{return await this.request(path,{app_key:c.appKey,access_token:c.accessToken,timestamp:String(Math.floor(Date.now()/1000)),charset:'utf-8',version:'2',biz:JSON.stringify(biz)},c);}
    catch(error){if(error.jstCode===100&&!retried&&c.refreshToken){await this.refresh();return this.call(path,biz,true);}throw error;}
  }
  async test(){const result=await this.call(INVENTORY,{pack_item_id_begin:1,page_size:1});if(!result||!Array.isArray(result.data))throw new Error('库存接口响应结构与公开文档不一致，暂不生成任务。');return {success:true};}
  async allInventory(progress=()=>{}){
    let cursor=1,pages=0;const rows=new Map();
    for(;;){
      if(++pages>2000)throw new Error('库存扫描超过2000页，未发布部分数据，请缩小授权仓库范围。');
      const result=await this.call(INVENTORY,{pack_item_id_begin:cursor,page_size:500});
      if(!result||!Array.isArray(result.data))throw new Error('库存接口返回结构不完整，原任务保持不变。');
      if(!result.data.length)break;
      let maximum=cursor,added=0;
      for(const row of result.data){
        const id=Number(row.pack_item_id);if(!Number.isSafeInteger(id)||id<1)throw new Error('库存响应缺少有效pack_item_id，无法保证完整分页，未发布本次同步。');
        if(!rows.has(id))added++;
        rows.set(id,row);maximum=Math.max(maximum,id);
      }
      progress({stage:'inventory',pages,rows:rows.size});
      if(rows.size>300000)throw new Error('库存记录超过30万条，未发布部分数据，请按商家拆分部署。');
      if(maximum===cursor){if(result.data.every(r=>Number(r.pack_item_id)===cursor))break;throw new Error('库存游标没有推进，已停止同步。');}
      if(!added)throw new Error('库存接口重复返回同一批数据，已停止同步。');
      cursor=maximum;
    }
    return [...rows.values()];
  }
  async products(skuIds,config,progress=()=>{}){
    const products=[];
    for(let start=0;start<skuIds.length;start+=20){
      const batch=skuIds.slice(start,start+20);let page=1;
      for(;;){
        if(page>20)throw new Error('商品资料分页异常，未发布本次同步。');
        const result=await this.call(SKU,{sku_ids:batch.join(','),page_index:page,page_size:100});
        if(!result||!Array.isArray(result.datas))throw new Error('商品资料接口返回结构不完整，请核对商品查询权限。');
        for(const row of result.datas){
          const raw=String(row[config.variantField]??'').trim().replaceAll('；',';');
          const color=String(row[config.colorField]??'').trim(),size=String(row[config.sizeField]??'').trim();
          const variant=raw.includes(';')?raw.split(';').map(s=>s.trim()).join(';'):(color&&size?`${color};${size}`:'');
          if(!row.sku_id||!row.i_id||variant.split(';').length!==2||variant.split(';').some(s=>!s)||!Object.hasOwn(row,'category')||(row.category!==null&&typeof row.category!=='string'))continue;
          products.push({skuId:String(row.sku_id),style:String(row.i_id),variant,category:String(row.category??'').trim()});
        }
        if(result.has_next===false || (result.has_next==null&&page>=Number(result.page_count||1)))break;
        page++;
      }
      progress({stage:'products',loaded:Math.min(start+20,skuIds.length),total:skuIds.length});
    }
    return products;
  }
}
module.exports={JstClient,sign,INVENTORY,SKU};
