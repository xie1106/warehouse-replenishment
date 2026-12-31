'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store,isExcludedBin,isExcludedStyle,isExcludedCategory,DEFAULTS}=require('../lib/store.cjs');
const {aggregate}=require('../lib/service.cjs');
const {createApp}=require('../server.cjs');
function temp(){return fs.mkdtempSync(path.join(os.tmpdir(),'replenishment-test-'));}
function seed(store){
  store.set('config',{...store.config(),excludedBins:[]});
  store.cacheProducts([{skuId:'SKU1',style:'STYLE1',variant:'黑色;M',category:'外套'}]);
  store.applySnapshot(['A-20-07-1','A-20-07-2','A-20-07-10','A-20-08-1'].map(bin=>({bin,area:'A-20',skuId:'SKU1',whId:'1',wmsCoId:'',qty:7})),'seed');
}
test('exact temporary exclusions keep neighboring bins',()=>{
  const store=new Store(temp());
  try{
    assert.equal(isExcludedBin(' a-20-07-1 '),true);assert.equal(isExcludedBin('A-20-07-2'),true);assert.equal(isExcludedBin('A-20-07-10'),false);
    const rows=aggregate(['A-20-07-1','A-20-07-2','A-20-07-10','A-20-08-1'].map((bin,i)=>({pack_item_id:i+1,bin,pack_type:'Bin',qty:7,sku_id:'SKU1',wh_id:1})),store.config());
    assert.deepEqual(rows.map(row=>row.bin),['A-20-07-10','A-20-08-1']);
  }finally{store.close();}
});
test('history is retained, excluded tasks leave statistics and cannot be completed or undone',()=>{
  const store=new Store(temp());
  try{
    seed(store);const tasks=store.list({status:'all'}).tasks,done=tasks.find(row=>row.bin==='A-20-07-2'),pending=tasks.find(row=>row.bin==='A-20-07-1');
    store.complete(done.id,done.updated_at,'补货人员');
    store.set('config',{...store.config(),excludedBins:['A-20-07-1','A-20-07-2']});
    const visible=store.list({status:'all'});assert.deepEqual({...visible.stats},{total:2,pending:2,done:0});assert.equal(visible.areaCounts[0].total,2);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,4);
    assert.throws(()=>store.complete(pending.id,pending.updated_at,'补货人员'),error=>error.status===409);
    assert.throws(()=>store.undo(done.id,'本机操作',true),error=>error.status===409);
    store.applySnapshot([],'empty-scan');
    assert.equal(store.db.prepare('SELECT qty FROM tasks WHERE id=?').get(pending.id).qty,7);
    store.set('config',{...store.config(),excludedBins:[]});
    assert.deepEqual({...store.list({status:'all'}).stats},{total:2,pending:1,done:1});
  }finally{store.close();}
});
test('ground-stack style exclusions are exact, include all variants, retain history, and stop reissuing',()=>{
  const store=new Store(temp());
  try{
    const styles=[...DEFAULTS.excludedStyles,'108ABC','220'];
    assert.equal(isExcludedStyle('108*'),true);assert.equal(isExcludedStyle('108ABC'),false);assert.equal(isExcludedStyle('220#'),true);assert.equal(isExcludedStyle('220'),false);assert.equal(isExcludedStyle('11ZHOUNIAN'),true);
    store.set('config',{...store.config(),excludedStyles:[]});
    const products=styles.flatMap((style,i)=>['M','L'].map(size=>({skuId:i+'-'+size,style,variant:'黑色;'+size,category:'外套'})));
    store.cacheProducts(products);
    const rows=products.map(product=>({bin:'M-01',area:'M区',skuId:product.skuId,whId:'1',wmsCoId:'',qty:7}));
    store.applySnapshot(rows,'before-exclusion');const original=store.list({status:'all'});assert.equal(original.count,22);
    const task=original.tasks.find(task=>task.style==='108*');
    store.set('config',{...store.config(),excludedStyles:DEFAULTS.excludedStyles});
    assert.equal(store.list({status:'all'}).count,4);assert.deepEqual({...store.list({area:'M区'}).stats},{total:4,pending:4,done:0});
    assert.throws(()=>store.complete(task.id,task.updated_at,'补货人员'),error=>error.status===409);
    store.applySnapshot(rows.map(row=>({...row,qty:9})),'after-exclusion');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,22);assert.equal(store.list({status:'all'}).count,4);
    store.set('config',{...store.config(),excludedStyles:[]});assert.equal(store.list({status:'all'}).count,22);
  }finally{store.close();}
});
test('GitHub Pages can read and confirm tasks while settings stay local',async()=>{
  const app=createApp({dataDir:temp(),pauseMs:0});
  const origin='https://example.github.io';
  seed(app.store);app.store.set('config',{...app.store.config(),excludedBins:['A-20-07-1','A-20-07-2'],frontendOrigin:origin});
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+app.server.address().port;
  try{
    const preflight=await fetch(base+'/api/tasks/task/complete',{method:'OPTIONS',headers:{Origin:origin,'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type,x-requested-with'}});
    assert.equal(preflight.status,204);assert.equal(preflight.headers.get('access-control-allow-origin'),origin);
    const boot=await (await fetch(base+'/api/bootstrap',{headers:{Origin:origin}})).json();assert.equal(boot.user.role,'worker');
    assert.equal((await fetch(base+'/api/admin/config',{headers:{Origin:origin}})).status,403);
    const response=await fetch(base+'/api/tasks',{headers:{Origin:origin}}),data=await response.json();assert.equal(data.stats.total,2);assert.equal(response.headers.get('access-control-allow-origin'),origin);
    const monthly=await fetch(base+'/api/tasks?dateFrom=2026-12-01&dateTo=2026-12-31&status=all',{headers:{Origin:origin}});assert.equal(monthly.status,200);assert.equal((await monthly.json()).stats.total,2);
    assert.equal((await fetch(base+'/api/tasks?dateFrom=2026-02-30&dateTo=2026-03-01',{headers:{Origin:origin}})).status,400);
    assert.equal((await fetch(base+'/api/tasks?dateFrom=2026-02-28',{headers:{Origin:origin}})).status,400);
    const task=data.tasks[0],headers={Origin:origin,'Content-Type':'application/json','X-Requested-With':'replenishment'},body=JSON.stringify({version:task.updated_at});
    assert.equal((await fetch(base+`/api/tasks/${task.id}/complete`,{method:'POST',headers:{...headers,Origin:'https://untrusted.example'},body})).status,403);
    assert.equal((await fetch(base+`/api/tasks/${task.id}/complete`,{method:'POST',headers,body})).status,200);
    const csv=await (await fetch(base+'/api/export',{headers:{Origin:origin}})).text();assert.equal(csv.includes('"A-20-07-1"'),false);assert.equal(csv.includes('"A-20-07-2"'),false);assert.equal(csv.includes('"A-20-07-10"'),true);assert.match(csv,/"类目"/);assert.match(csv,/"外套"/);
    const monthlyCsv=await (await fetch(base+'/api/export?dateFrom=2026-12-01&dateTo=2026-12-31',{headers:{Origin:origin}})).text();assert.match(monthlyCsv,/"A-20-07-10"/);
  }finally{await new Promise(resolve=>app.server.close(resolve));app.store.close();}
});

test('semi-finished category is hidden from lists, statistics, workspace and exports with history retained',async()=>{
  const app=createApp({dataDir:temp(),pauseMs:0}),store=app.store;
  try{
    assert.equal(isExcludedCategory(' 半成品 '),true);assert.equal(isExcludedCategory('半成品套装'),false);
    store.set('config',{...store.config(),excludedCategories:[]});
    const products=[['semi-pending','半成品'],['semi-done','半成品'],['garment','外套'],['similar-name','半成品套装']].map(([skuId,category])=>({skuId,style:skuId,variant:'黑色;M',category}));
    const rows=products.map(p=>({bin:'M-01',area:'M区',skuId:p.skuId,whId:'1',wmsCoId:'',qty:7}));
    store.cacheProducts(products);store.applySnapshot(rows,'before-category-exclusion');
    const original=store.list().tasks,pending=original.find(t=>t.sku_id==='semi-pending'),done=original.find(t=>t.sku_id==='semi-done');
    store.complete(done.id,done.updated_at,'补货人员');
    store.set('config',{...store.config(),excludedCategories:DEFAULTS.excludedCategories});
    assert.deepEqual({...store.list({status:'all'}).stats},{total:2,pending:2,done:0});
    assert.equal(store.list().areaCounts[0].pending,2);
    assert.throws(()=>store.complete(pending.id,pending.updated_at,'补货人员'),e=>e.status===409);
    assert.throws(()=>store.undo(done.id,'本机操作',true),e=>e.status===409);
    store.applySnapshot(rows,'exclude-semi-finished');
    assert.ok(store.db.prepare('SELECT cancelled_at FROM tasks WHERE id=?').get(pending.id).cancelled_at);
    assert.equal(store.db.prepare('SELECT status FROM tasks WHERE id=?').get(done.id).status,'done');
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action='category_excluded'").get().n,1);
    store.applySnapshot(rows.map(r=>({...r,qty:9})),'still-excluded');
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n,4);
    // Current category also hides history whose stored category predates the category change.
    store.db.prepare("UPDATE tasks SET category='外套' WHERE id=?").run(done.id);
    assert.equal(store.list({status:'all'}).count,2);
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    const base='http://127.0.0.1:'+app.server.address().port;
    const workspace=await (await fetch(base+'/api/workspace')).json();
    assert.deepEqual(workspace.tasks.map(t=>t.sku_id).sort(),['garment','similar-name']);
    const csv=await (await fetch(base+'/api/export')).text();assert.equal(csv.includes('semi-pending'),false);assert.equal(csv.includes('semi-done'),false);assert.equal(csv.includes('garment'),true);
    store.cacheProducts([{...products[0],category:'短袖T'}]);store.applySnapshot(rows.map(r=>r.skuId==='semi-pending'?{...r,qty:5}:r),'changed-to-garment');
    const replacement=store.list().tasks.find(t=>t.sku_id==='semi-pending');assert.ok(replacement);assert.notEqual(replacement.id,pending.id);
  }finally{if(app.server.listening)await new Promise(resolve=>app.server.close(resolve));store.close();}
});
