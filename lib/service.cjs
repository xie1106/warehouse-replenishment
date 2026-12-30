'use strict';
const crypto=require('node:crypto');
const {matchArea,isExcludedBin}=require('./store.cjs');
function aggregate(raw,config){
  const rows=new Map();
  for(const item of raw){
    if(item.pack_type!=='Bin')continue;
    const bin=String(item.bin??'').trim(),area=matchArea(bin,config.areas);if(!area)continue;
    if(isExcludedBin(bin,config.excludedBins))continue;
    const whId=String(item.wh_id??''),wmsCoId=String(item.wms_co_id??'');
    if(config.whIds.length&&!config.whIds.includes(whId))continue;
    if(config.wmsCoIds.length&&!config.wmsCoIds.includes(wmsCoId))continue;
    const skuId=String(item.sku_id??'').trim(),qty=Number(item.qty);
    if(!skuId||!Number.isSafeInteger(qty)||qty<0)throw new Error(`仓位 ${bin} 有缺少商品编码、负数或非整数库存，未发布本次同步。`);
    const key=JSON.stringify([wmsCoId,whId,bin,skuId]);
    if(!rows.has(key))rows.set(key,{bin,area,skuId,whId,wmsCoId,qty:0});
    const row=rows.get(key);row.qty+=qty;
    if(!Number.isSafeInteger(row.qty))throw new Error('库存数量超出整数范围。');
  }
  return [...rows.values()];
}
class SyncService {
  constructor(store,client){this.store=store;this.client=client;this.running=false;this.progress=null;this.promise=null;this.timer=null;}
  status(){return {running:this.running,progress:this.progress,lastRun:this.store.db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC LIMIT 1').get()||null,configured:this.client.configured()};}
  start(actor='系统'){
    if(this.running)return this.promise;
    if(!this.client.configured())throw Object.assign(new Error('请先填写聚水潭授权。'),{status:400});
    this.running=true;const id=crypto.randomUUID();
    this.store.db.prepare('INSERT INTO sync_runs(id,started_at,status) VALUES(?,?,?)').run(id,new Date().toISOString(),'running');
    this.promise=(async()=>{
      try{
        const config=this.store.config(),credentials=this.store.credentials();
        if(credentials.refreshToken&&credentials.expiresAt&&Date.parse(credentials.expiresAt)-Date.now()<6*3600000&&Date.parse(credentials.expiresAt)>Date.now())await this.client.refresh();
        this.progress={stage:'inventory',pages:0,rows:0};
        const raw=await this.client.allInventory(progress=>this.progress=progress);
        const rows=aggregate(raw,config);
        // Category determines the divisor, so even stock previously divisible by 5 needs metadata.
        const need=[...new Set(rows.filter(r=>r.qty>0).map(r=>r.skuId))];
        const stale=need.filter(sku=>{const row=this.store.db.prepare('SELECT category,updated_at FROM sku_cache WHERE sku_id=?').get(sku);return !row||row.category===null||Date.now()-Date.parse(row.updated_at)>86400000;});
        if(stale.length){
          this.progress={stage:'products',loaded:0,total:stale.length};
          const products=await this.client.products(stale,config,progress=>this.progress=progress);
          const loaded=new Set(products.filter(product=>typeof product.category==='string').map(product=>product.skuId));
          const missing=stale.filter(sku=>!loaded.has(sku));
          if(missing.length)throw new Error(`${missing.length} 个商品缺少款号、颜色;码数或类目资料（例如 ${missing.slice(0,3).join('、')}），本次未发布任务更新。`);
          this.store.cacheProducts(products);
        }
        const missing=need.filter(sku=>!this.store.db.prepare('SELECT sku_id FROM sku_cache WHERE sku_id=? AND category IS NOT NULL').get(sku));
        if(missing.length)throw new Error(`${missing.length} 个商品缺少款号、颜色;码数或类目资料（例如 ${missing.slice(0,3).join('、')}），请核对商品接口权限及字段映射；本次未生成任务。`);
        const result=this.store.applySnapshot(rows,id);
        this.store.db.prepare("UPDATE sync_runs SET ended_at=?,status='success',rows_count=?,matched_count=?,created_count=?,message=? WHERE id=?").run(new Date().toISOString(),raw.length,rows.length,result.created,`扫描 ${raw.length} 条，命中 ${rows.length} 项库存，新增 ${result.created} 项任务`,id);
        this.store.audit(null,'sync',actor,{id,...result});
        try{await this.store.backup();}catch{this.store.db.prepare('UPDATE sync_runs SET message=message||? WHERE id=?').run('；当日备份未写入，请检查磁盘空间',id);}return result;
      }catch(error){this.store.db.prepare("UPDATE sync_runs SET ended_at=?,status='failed',message=? WHERE id=?").run(new Date().toISOString(),error.message,id);throw error;}
      finally{this.running=false;this.progress=null;}
    })();
    // The scheduler and HTTP caller both observe the status; avoid an unhandled rejection.
    this.promise.catch(()=>{});return this.promise;
  }
  schedule(){
    clearTimeout(this.timer);
    this.timer=setTimeout(async()=>{
      if(this.client.configured()&&!this.running)try{await this.start('自动同步');}catch{}
      this.schedule();
    },this.store.config().syncMinutes*60000);
    this.timer.unref?.();
  }
  stop(){clearTimeout(this.timer);}
}
module.exports={aggregate,SyncService};
