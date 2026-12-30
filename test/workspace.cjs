'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {createApp}=require('../server.cjs');

test('workspace returns all visible tasks beyond one page with safe bootstrap metadata',async()=>{
  const app=createApp({dataDir:fs.mkdtempSync(path.join(os.tmpdir(),'replenishment-workspace-'))});
  try{
    app.store.set('config',{...app.store.config(),frontendOrigin:'https://xie1106.github.io'});
    app.store.saveCredentials({appKey:'test-key',appSecret:'test-private-secret',accessToken:'test-private-access'});
    const rows=Array.from({length:75},(_,i)=>({skuId:'SKU'+i,area:i%2?'M区':'A-20',bin:i%2?'M-01':'A-20-01',qty:7,whId:'1',wmsCoId:''}));
    app.store.cacheProducts(rows.map(r=>({skuId:r.skuId,style:r.skuId,variant:'黑色;M',category:'外套'})));
    app.store.applySnapshot(rows,'workspace-fixture');
    assert.equal(app.store.list().tasks.length,50);
    const task=app.store.list().tasks[0];app.store.complete(task.id,task.updated_at,'补货人员');
    await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
    const response=await fetch(`http://127.0.0.1:${app.server.address().port}/api/workspace`,{headers:{Origin:'https://xie1106.github.io','x-forwarded-for':'1.2.3.4','Accept-Encoding':'gzip'}});
    assert.equal(response.status,200);assert.equal(response.headers.get('access-control-allow-origin'),'https://xie1106.github.io');assert.equal(response.headers.get('content-encoding'),'gzip');
    const data=await response.json();
    assert.equal(data.tasks.length,75);assert.equal(data.tasks.filter(t=>t.status==='done').length,1);
    assert.equal(data.bootstrap.user.role,'worker');assert.deepEqual(data.bootstrap.areas,['A-20','C-17','C-18','D-13','D-14','D-15','M区']);
    assert.equal(data.tasks.some(t=>Object.hasOwn(t,'stock_key')),false);
    assert.equal(JSON.stringify(data).includes('test-private'),false);
    assert.ok(data.fetchedAt);assert.equal(data.sync.configured,true);
  }finally{await new Promise(resolve=>app.server.close(resolve));app.store.close();}
});
