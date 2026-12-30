'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {Store,bundleSize,needsReplenishment}=require('../lib/store.cjs');
const {SyncService}=require('../lib/service.cjs');
const {JstClient}=require('../lib/jst.cjs');
const temp=()=>fs.mkdtempSync(path.join(os.tmpdir(),'replenishment-category-'));
const product=(skuId,category)=>({skuId,style:'款'+skuId,variant:'黑色;M',category});
const stock=(skuId,qty,bin='M-01')=>({skuId,qty,bin,area:'M区',whId:'1',wmsCoId:''});
const raw=(skuId,qty)=>({sku_id:skuId,qty,bin:'M-01',wh_id:1,pack_type:'Bin'});

test('10-piece categories and all other 5-piece categories use the correct boundaries',()=>{
  const store=new Store(temp());
  try{
    const products=[],rows=[],expected=[];
    for(const category of ['短袖T','长袖T','背心','外套','裤子','']){
      const divisor=['短袖T','长袖T','背心'].includes(category)?10:5;
      assert.equal(bundleSize(category),divisor);
      for(const qty of [0,5,6,10,15,20,25]){
        const id=category+'-'+qty;products.push(product(id,category));rows.push(stock(id,qty));
        const abnormal=divisor===10?[5,6,15,25].includes(qty):qty===6;
        assert.equal(needsReplenishment(qty,category),abnormal);
        if(abnormal)expected.push(id);
      }
    }
    store.cacheProducts(products);store.applySnapshot(rows,'matrix');
    assert.deepEqual(store.list({limit:100}).tasks.map(t=>t.sku_id).sort(),expected.sort());
    assert.equal(store.list({query:'短袖T'}).count,4);
    assert.equal(bundleSize(' 短袖t '),10);
  }finally{store.close();}
});

test('sync enriches positive stock including old multiples of 5 and legacy cache without a category',async()=>{
  const store=new Store(temp());
  try{
    const ids=['short','long','vest','coat','normal-ten'];
    store.cacheProducts(ids.map(id=>product(id,'外套')));
    store.applySnapshot(ids.map(id=>stock(id,id==='normal-ten'?10:5)),'old-rule');
    store.db.exec('UPDATE sku_cache SET category=NULL');
    let requested=[];
    const categories={short:'短袖T',long:'长袖T',vest:'背心',coat:'外套','normal-ten':'短袖T'};
    const sync=new SyncService(store,{configured:()=>true,allInventory:async()=>ids.map(id=>raw(id,id==='normal-ten'?10:5)),products:async need=>{requested=need;return need.map(id=>product(id,categories[id]));}});
    await sync.start('category-test');
    assert.deepEqual(requested.sort(),ids.sort());
    assert.deepEqual(store.list().tasks.map(t=>t.sku_id).sort(),['long','short','vest']);
    assert.equal(store.list().tasks.find(t=>t.sku_id==='vest').category,'背心');
  }finally{store.close();}
});

test('missing category enrichment leaves task and inventory snapshots unchanged',async()=>{
  const store=new Store(temp());
  try{
    store.cacheProducts([product('existing','外套')]);store.applySnapshot([stock('existing',7)],'before');
    const tasks=store.db.prepare('SELECT * FROM tasks').all(),inventory=store.db.prepare('SELECT * FROM inventory').all();
    const sync=new SyncService(store,{configured:()=>true,allInventory:async()=>[raw('existing',9),raw('new',5)],products:async()=>[{skuId:'new',style:'款new',variant:'黑色;M'}]});
    await assert.rejects(sync.start(),/缺少.*类目/);
    assert.deepEqual(store.db.prepare('SELECT * FROM tasks').all(),tasks);
    assert.deepEqual(store.db.prepare('SELECT * FROM inventory').all(),inventory);
    assert.equal(store.db.prepare('SELECT status FROM sync_runs').get().status,'failed');
  }finally{store.close();}
});

test('legacy database migration preserves completed history and refreshes category-dependent task versions',async()=>{
  const dir=temp();let store=new Store(dir);
  try{
    store.cacheProducts([product('pending','外套'),product('done','外套')]);
    store.applySnapshot([stock('pending',7),stock('done',7)],'before');
    const pending=store.list().tasks.find(t=>t.sku_id==='pending'),done=store.list().tasks.find(t=>t.sku_id==='done');
    store.complete(done.id,done.updated_at,'测试人员');
    store.db.exec('ALTER TABLE sku_cache DROP COLUMN category; ALTER TABLE tasks DROP COLUMN category');
    store.close();store=new Store(dir);
    assert.deepEqual({...store.list({status:'all'}).stats},{total:2,pending:1,done:1});
    assert.equal(store.list().tasks[0].category,null);
    const sync=new SyncService(store,{configured:()=>true,allInventory:async()=>[raw('pending',7),raw('done',7)],products:async ids=>ids.map(id=>product(id,'短袖T'))});
    await sync.start('migration');
    const migrated=store.list({status:'all'});
    assert.deepEqual({...migrated.stats},{total:2,pending:1,done:1});
    assert.ok(migrated.tasks.every(t=>t.category==='短袖T'));
    assert.equal(migrated.tasks.find(t=>t.id===done.id).completed_by,'测试人员');
    assert.throws(()=>store.complete(pending.id,pending.updated_at,'测试人员'),e=>e.status===409);
  }finally{store.close();}
});

test('category changes trigger new tasks while manual completions and exclusion rules are respected',()=>{
  const store=new Store(temp());
  try{
    store.cacheProducts([product('SKU','外套')]);store.applySnapshot([stock('SKU',5)],'normal');assert.equal(store.list().count,0);
    store.cacheProducts([product('SKU','背心')]);store.applySnapshot([stock('SKU',5)],'new-category');
    const task=store.list().tasks[0];assert.equal(task.category,'背心');store.complete(task.id,task.updated_at,'测试人员');
    store.applySnapshot([stock('SKU',5)],'same');assert.deepEqual({...store.list().stats},{total:1,pending:0,done:1});
    store.applySnapshot([stock('SKU',15)],'changed');assert.equal(store.list().count,1);
    store.applySnapshot([stock('SKU',20)],'normal-again');assert.equal(store.list().count,1);assert.equal(store.list().tasks[0].qty,20);
    store.cacheProducts([{skuId:'ground',style:'108*',variant:'黑色;M',category:'背心'}]);
    store.applySnapshot([stock('SKU',20),stock('ground',5),stock('SKU',5,'A-20-07-1'),stock('SKU',5,'A-20-07-2')],'excluded');
    assert.equal(store.list({status:'all'}).count,2);
  }finally{store.close();}
});

test('official SKU category is used as supplied; missing or malformed fields are never guessed',async()=>{
  const client=new JstClient({});
  client.call=async()=>({datas:[
    {sku_id:'short',i_id:'款1',properties_value:'黑色;M',category:'短袖T'},
    {sku_id:'empty',i_id:'款2',properties_value:'黑色;M',category:null},
    {sku_id:'missing',i_id:'款3',properties_value:'黑色;M'},
    {sku_id:'malformed',i_id:'款4',properties_value:'黑色;M',category:{name:'背心'}}
  ],has_next:false});
  assert.deepEqual((await client.products(['short','empty','missing','malformed'],{variantField:'properties_value'})).map(p=>[p.skuId,p.category]),[['short','短袖T'],['empty','']]);
});

test('monthly date boundaries scope tasks, completion statistics, and area counts',()=>{
  const store=new Store(temp());
  try{
    store.cacheProducts([product('JAN','外套'),product('FEB','外套'),product('MAR','外套')]);
    store.applySnapshot([{...stock('JAN',7,'A-20-01'),area:'A-20'},{...stock('FEB',8,'C-17-01'),area:'C-17'},stock('MAR',9,'M-01')],'dates');
    store.db.prepare('UPDATE tasks SET created_date=? WHERE sku_id=?').run('2026-01-31','JAN');
    store.db.prepare('UPDATE tasks SET created_date=? WHERE sku_id=?').run('2026-02-01','FEB');
    store.db.prepare('UPDATE tasks SET created_date=? WHERE sku_id=?').run('2026-02-28','MAR');
    const feb=store.list({dateFrom:'2026-02-01',dateTo:'2026-02-28',status:'all'});
    assert.equal(feb.count,2);assert.deepEqual({...feb.stats},{total:2,pending:2,done:0});
    assert.deepEqual(feb.areaCounts.map(r=>r.area).sort(),['C-17','M区']);
    store.complete(feb.tasks[0].id,feb.tasks[0].updated_at,'测试人员');
    const refreshed=store.list({dateFrom:'2026-02-01',dateTo:'2026-02-28',status:'all'});
    assert.deepEqual({...refreshed.stats},{total:2,pending:1,done:1});
    assert.equal(refreshed.tasks.length,2);
  }finally{store.close();}
});
