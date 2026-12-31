'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {DatabaseSync, backup} = require('node:sqlite');

const AREAS = ['A-20','C-17','C-18','D-13','D-14','D-15','M区'];
const DEFAULTS = {areas:AREAS,excludedBins:['A-20-07-1','A-20-07-2'],excludedStyles:['108*','220#','5236W23','5666W26','5256W23','5257W23','5252W23','10123W23','11zhounian'],excludedCategories:['半成品'],frontendOrigin:'',whIds:[],wmsCoIds:[],timezone:'Asia/Shanghai',syncMinutes:5,variantField:'properties_value',colorField:'color',sizeField:'properties_value'};
function isExcludedBin(bin,excludedBins=DEFAULTS.excludedBins){return excludedBins.includes(String(bin).trim().toUpperCase());}
function isExcludedStyle(style,excludedStyles=DEFAULTS.excludedStyles){const value=String(style??'').trim().toUpperCase();return excludedStyles.some(style=>String(style).trim().toUpperCase()===value);}
function isExcludedCategory(category,excludedCategories=DEFAULTS.excludedCategories){const value=String(category??'').trim().toUpperCase();return excludedCategories.some(item=>String(item).trim().toUpperCase()===value);}
function bundleSize(category){return ['短袖T','背心'].includes(String(category??'').trim().toUpperCase())?10:5;}
function needsReplenishment(qty,category){return qty%bundleSize(category)!==0;}
function day(date = new Date(), timezone = 'Asia/Shanghai') {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
  const get = type => parts.find(x=>x.type===type).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}
function matchArea(bin, areas=AREAS) {
  const value = String(bin).trim().toUpperCase();
  return areas.find(area=>{
    if(area==='M区')return value.startsWith('M');
    const prefix=area.toUpperCase();
    return value===prefix || (value.startsWith(prefix)&&/[-_.\/\s]/.test(value[prefix.length]||''));
  }) || null;
}
function stockKey(row){return JSON.stringify([String(row.wmsCoId??''),String(row.whId??''),row.bin,row.skuId]);}
class Store {
  constructor(dir){
    this.dir=dir;fs.mkdirSync(dir,{recursive:true});
    const keyPath=path.join(dir,'.credential-key');
    if(!fs.existsSync(keyPath)){
      if(fs.existsSync(path.join(dir,'replenishment.sqlite')))throw new Error('凭据密钥文件缺失，请从备份恢复 .credential-key；系统未修改现有数据库。');
      fs.writeFileSync(keyPath,crypto.randomBytes(32),{mode:0o600,flag:'wx'});
    }
    this.key=fs.readFileSync(keyPath);if(this.key.length!==32)throw new Error('凭据密钥文件无效。');
    this.db=new DatabaseSync(path.join(dir,'replenishment.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY,role TEXT NOT NULL,name TEXT NOT NULL,expires_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inventory(stock_key TEXT PRIMARY KEY,wms_co_id TEXT,wh_id TEXT,bin TEXT NOT NULL,sku_id TEXT NOT NULL,area TEXT NOT NULL,qty INTEGER NOT NULL,normal_seen INTEGER NOT NULL DEFAULT 0,suppressed_qty INTEGER,updated_at TEXT NOT NULL,seen_sync TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sku_cache(sku_id TEXT PRIMARY KEY,style TEXT NOT NULL,variant TEXT NOT NULL,category TEXT,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,stock_key TEXT NOT NULL,wms_co_id TEXT,wh_id TEXT,area TEXT NOT NULL,bin TEXT NOT NULL,sku_id TEXT NOT NULL,style TEXT NOT NULL,variant TEXT NOT NULL,category TEXT,qty INTEGER NOT NULL,created_date TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,status TEXT NOT NULL CHECK(status IN ('pending','done')),completed_at TEXT,completed_by TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS unique_pending_stock ON tasks(stock_key) WHERE status='pending';
      CREATE INDEX IF NOT EXISTS tasks_scope ON tasks(status,area,created_date);
      CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,task_id TEXT,action TEXT NOT NULL,actor TEXT NOT NULL,at TEXT NOT NULL,detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sync_runs(id TEXT PRIMARY KEY,started_at TEXT NOT NULL,ended_at TEXT,status TEXT NOT NULL,rows_count INTEGER NOT NULL DEFAULT 0,matched_count INTEGER NOT NULL DEFAULT 0,created_count INTEGER NOT NULL DEFAULT 0,message TEXT NOT NULL DEFAULT '');`);
    // NULL means legacy metadata has not been read; an upstream empty category is ''.
    for(const table of ['sku_cache','tasks'])if(!this.db.prepare(`PRAGMA table_info(${table})`).all().some(column=>column.name==='category'))this.db.exec(`ALTER TABLE ${table} ADD COLUMN category TEXT`);
    if(!this.db.prepare('PRAGMA table_info(tasks)').all().some(column=>column.name==='cancelled_at')){
      this.db.exec("ALTER TABLE tasks ADD COLUMN cancelled_at TEXT; DROP INDEX unique_pending_stock; CREATE UNIQUE INDEX unique_pending_stock ON tasks(stock_key) WHERE status='pending' AND cancelled_at IS NULL");
    }
    if(!this.get('config'))this.set('config',DEFAULTS);
    // An interrupted full sync never publishes a partial inventory snapshot.
    this.db.prepare("UPDATE sync_runs SET status='failed',ended_at=?,message='服务重启，上次未完成的同步已中止，原任务保持不变' WHERE status='running'").run(new Date().toISOString());
  }
  get(key){const row=this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);return row?JSON.parse(row.value):null;}
  set(key,value){this.db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value));}
  config(){return {...DEFAULTS,...this.get('config')};}
  encrypt(value){const iv=crypto.randomBytes(12);const cipher=crypto.createCipheriv('aes-256-gcm',this.key,iv);const encrypted=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),value:encrypted.toString('base64')};}
  decrypt(value){const decipher=crypto.createDecipheriv('aes-256-gcm',this.key,Buffer.from(value.iv,'base64'));decipher.setAuthTag(Buffer.from(value.tag,'base64'));return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.value,'base64')),decipher.final()]).toString('utf8'));}
  credentials(){const value=this.get('credentials');return value?this.decrypt(value):{};}
  saveCredentials(value){this.set('credentials',this.encrypt(value));}
  transaction(fn){this.db.exec('BEGIN IMMEDIATE');try{const result=fn();this.db.exec('COMMIT');return result;}catch(error){this.db.exec('ROLLBACK');throw error;}}
  audit(taskId,action,actor,detail={}){this.db.prepare('INSERT INTO audit(task_id,action,actor,at,detail) VALUES(?,?,?,?,?)').run(taskId,action,actor,new Date().toISOString(),JSON.stringify(detail));}
  cacheProducts(products){const put=this.db.prepare('INSERT INTO sku_cache(sku_id,style,variant,category,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(sku_id) DO UPDATE SET style=excluded.style,variant=excluded.variant,category=excluded.category,updated_at=excluded.updated_at');this.transaction(()=>{for(const product of products)put.run(product.skuId,product.style,product.variant,product.category??null,new Date().toISOString());});}
  applySnapshot(rows,runId){
    const now=new Date().toISOString(),date=day(new Date(),this.config().timezone);
    const config=this.config();
    let created=0,updated=0;
    const getInventory=this.db.prepare('SELECT * FROM inventory WHERE stock_key=?');
    const getPending=this.db.prepare("SELECT * FROM tasks WHERE stock_key=? AND status='pending' AND cancelled_at IS NULL");
    const getProduct=this.db.prepare('SELECT * FROM sku_cache WHERE sku_id=?');
    const putInventory=this.db.prepare('INSERT INTO inventory(stock_key,wms_co_id,wh_id,bin,sku_id,area,qty,normal_seen,suppressed_qty,updated_at,seen_sync) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(stock_key) DO UPDATE SET qty=excluded.qty,normal_seen=excluded.normal_seen,suppressed_qty=excluded.suppressed_qty,updated_at=excluded.updated_at,seen_sync=excluded.seen_sync,area=excluded.area');
    return this.transaction(()=>{
      for(const row of rows){
        if(isExcludedBin(row.bin,config.excludedBins))continue;
        const key=stockKey(row),previous=getInventory.get(key),pending=getPending.get(key);
        const product=getProduct.get(row.skuId),excluded=isExcludedStyle(product?.style||pending?.style,config.excludedStyles),excludedCategory=isExcludedCategory(product?.category??pending?.category,config.excludedCategories);
        if(row.qty>0&&!excluded&&(!product||product.category===null))throw new Error(`商品 ${row.skuId} 缺少款号、颜色码数或类目资料，未发布本次同步。`);
        const normal=!needsReplenishment(row.qty,product?.category);
        let normalSeen=previous?.normal_seen||0,suppressedQty=previous?.suppressed_qty??null;
        if(normal){normalSeen=1;suppressedQty=null;}
        if(pending&&!excluded){
          if(pending.qty!==row.qty || (product&&(pending.style!==product.style||pending.variant!==product.variant||pending.category!==product.category))){
            this.db.prepare('UPDATE tasks SET qty=?,style=?,variant=?,category=?,updated_at=? WHERE id=?').run(row.qty,product?.style||pending.style,product?.variant||pending.variant,product?.category??pending.category,`${now}-${crypto.randomUUID()}`,pending.id);updated++;
          }
        }else if(!excluded&&!excludedCategory&&!pending&&!normal && (!previous || normalSeen || suppressedQty===null || suppressedQty!==row.qty)){
          if(!product)throw new Error(`商品 ${row.skuId} 缺少款号及颜色码数资料，未发布本次同步。`);
          const id=crypto.randomUUID();
          this.db.prepare('INSERT INTO tasks(id,stock_key,wms_co_id,wh_id,area,bin,sku_id,style,variant,category,qty,created_date,created_at,updated_at,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,key,row.wmsCoId,row.whId,row.area,row.bin,row.skuId,product.style,product.variant,product.category,row.qty,date,now,now,'pending');
          this.audit(id,'created','系统',{qty:row.qty,category:product.category,bundleSize:bundleSize(product.category),sync:runId});created++;normalSeen=0;
        }
        putInventory.run(key,row.wmsCoId,row.whId,row.bin,row.skuId,row.area,row.qty,normalSeen,suppressedQty,now,runId);
      }
      // JST removes zero stock rows. Only a fully successful scan can turn missing rows into zero.
      const vanished=this.db.prepare('SELECT * FROM inventory WHERE seen_sync<>? AND qty<>0').all(runId);
      for(const row of vanished){
        if(isExcludedBin(row.bin,config.excludedBins)||isExcludedStyle(getProduct.get(row.sku_id)?.style,config.excludedStyles))continue;
        this.db.prepare('UPDATE inventory SET qty=0,normal_seen=1,suppressed_qty=NULL,updated_at=?,seen_sync=? WHERE stock_key=?').run(now,runId,row.stock_key);
        this.db.prepare("UPDATE tasks SET qty=0,updated_at=? WHERE stock_key=? AND status='pending' AND cancelled_at IS NULL").run(`${now}-${crypto.randomUUID()}`,row.stock_key);
      }
      // Backfill legacy history only when authoritative metadata is available.
      this.db.prepare("UPDATE tasks SET category=(SELECT category FROM sku_cache WHERE sku_id=tasks.sku_id),updated_at=CASE WHEN status='pending' THEN ? ELSE updated_at END WHERE category IS NULL AND EXISTS(SELECT 1 FROM sku_cache WHERE sku_id=tasks.sku_id AND category IS NOT NULL)").run(`${now}-${crypto.randomUUID()}`);
      // Every complete scan reconciles all pending tasks, including legacy records already at zero.
      const pendingTasks=this.db.prepare("SELECT * FROM tasks WHERE status='pending' AND cancelled_at IS NULL").all();
      for(const task of pendingTasks){
        const categoryExcluded=isExcludedCategory(task.category,config.excludedCategories);
        if(isExcludedBin(task.bin,config.excludedBins)||isExcludedStyle(task.style,config.excludedStyles))continue;
        if(!categoryExcluded&&task.qty!==0&&(task.category===null||needsReplenishment(task.qty,task.category)))continue;
        this.db.prepare('UPDATE tasks SET cancelled_at=?,updated_at=? WHERE id=?').run(now,`${now}-${crypto.randomUUID()}`,task.id);
        this.audit(task.id,categoryExcluded?'category_excluded':'stock_normalized','系统',{reason:categoryExcluded?'类目为半成品，不显示补货任务':task.qty===0?'当前库存为0，无需补货':'当前库存已符合整捆规则，无需补货',qty:task.qty,category:task.category,bundleSize:bundleSize(task.category),sync:runId});updated++;
      }
      return {created,updated,matched:rows.length};
    });
  }
  complete(id,version,actor){return this.transaction(()=>{
    const task=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if(!task)throw Object.assign(new Error('任务不存在'),{status:404});
    if(task.cancelled_at)throw Object.assign(new Error('该任务已无需补货，请刷新列表。'),{status:409});
    if(isExcludedBin(task.bin,this.config().excludedBins))throw Object.assign(new Error('该仓位暂时作为拣货区，已排除补货任务。'),{status:409});
    if(isExcludedStyle(task.style,this.config().excludedStyles))throw Object.assign(new Error('该商品为地堆商品，不计入补货任务。'),{status:409});
    if(isExcludedCategory(this.db.prepare('SELECT category FROM sku_cache WHERE sku_id=?').get(task.sku_id)?.category??task.category,this.config().excludedCategories))throw Object.assign(new Error('该商品为半成品，不计入补货任务。'),{status:409});
    if(task.status==='done')return task;
    if(task.qty===0||task.category!==null&&!needsReplenishment(task.qty,task.category))throw Object.assign(new Error('当前库存为0或已是整捆，无需确认补货，请刷新列表。'),{status:409});
    if(version!==task.updated_at)throw Object.assign(new Error('库存或商品资料已更新，请刷新后重新核对再确认完成。'),{status:409});
    const now=new Date().toISOString();
    this.db.prepare("UPDATE tasks SET status='done',completed_at=?,completed_by=?,updated_at=? WHERE id=? AND status='pending'").run(now,actor,now,id);
    this.db.prepare('UPDATE inventory SET suppressed_qty=?,normal_seen=0 WHERE stock_key=?').run(task.qty,task.stock_key);
    this.audit(id,'completed',actor,{qty:task.qty});
    return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  });}
  undo(id,actor,admin=false){return this.transaction(()=>{
    const task=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
    if(!task)throw Object.assign(new Error('任务不存在'),{status:404});
    if(task.cancelled_at)throw Object.assign(new Error('该任务已无需补货，请刷新列表。'),{status:409});
    if(isExcludedBin(task.bin,this.config().excludedBins))throw Object.assign(new Error('该仓位暂时作为拣货区，已排除补货任务。'),{status:409});
    if(isExcludedStyle(task.style,this.config().excludedStyles))throw Object.assign(new Error('该商品为地堆商品，不计入补货任务。'),{status:409});
    const product=this.db.prepare('SELECT * FROM sku_cache WHERE sku_id=?').get(task.sku_id),category=product?.category??task.category;
    if(isExcludedCategory(category,this.config().excludedCategories))throw Object.assign(new Error('该商品为半成品，不计入补货任务。'),{status:409});
    if(task.status==='pending')return task;
    if(!admin&&(task.completed_by!==actor||Date.now()-Date.parse(task.completed_at)>5*60000))throw Object.assign(new Error('只能在5分钟内撤销自己完成的任务，请联系管理员。'),{status:403});
    if(this.db.prepare("SELECT id FROM tasks WHERE stock_key=? AND status='pending' AND cancelled_at IS NULL").get(task.stock_key))throw Object.assign(new Error('该商品已有新的待补货任务，不能撤销历史任务。'),{status:409});
    const qty=this.db.prepare('SELECT qty FROM inventory WHERE stock_key=?').get(task.stock_key)?.qty??task.qty;
    if(qty===0||category!==null&&!needsReplenishment(qty,category))throw Object.assign(new Error('当前库存为0或已是整捆，无需恢复待补货。'),{status:409});
    this.db.prepare("UPDATE tasks SET status='pending',completed_at=NULL,completed_by=NULL,qty=?,category=?,updated_at=? WHERE id=?").run(qty,category,`${new Date().toISOString()}-${crypto.randomUUID()}`,id);
    this.audit(id,'undo',actor);return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
  });}
  list({date='',dateFrom='',dateTo='',area='',status='pending',query='',page=1,limit=50}={}){
    const config=this.config(),excluded=config.excludedBins,styles=config.excludedStyles.map(style=>String(style).trim().toUpperCase()),categories=(config.excludedCategories||[]).map(category=>String(category).trim().toUpperCase());
    const visible=['cancelled_at IS NULL',excluded.length?`UPPER(TRIM(bin)) NOT IN (${excluded.map(()=>'?').join(',')})`:'1=1',styles.length?`UPPER(TRIM(style)) NOT IN (${styles.map(()=>'?').join(',')})`:'1=1',categories.length?`COALESCE(UPPER(TRIM(COALESCE((SELECT category FROM sku_cache WHERE sku_id=tasks.sku_id),category))),'') NOT IN (${categories.map(()=>'?').join(',')})`:'1=1'].join(' AND ');
    const scopeArgs=[...excluded,...styles,...categories],where=[visible],args=[...scopeArgs];
    if(date){where.push('created_date=?');args.push(date);}
    if(dateFrom){where.push('created_date>=?');args.push(dateFrom);}
    if(dateTo){where.push('created_date<=?');args.push(dateTo);}
    if(area){where.push('area=?');args.push(area);}
    const base=where.length?' WHERE '+where.join(' AND '):'';
    const stats=this.db.prepare(`SELECT COUNT(*) AS total,COALESCE(SUM(status='pending'),0) AS pending,COALESCE(SUM(status='done'),0) AS done FROM tasks${base}`).get(...args);
    const areaWhere=[visible],areaArgs=[...scopeArgs];
    if(date){areaWhere.push('created_date=?');areaArgs.push(date);}
    if(dateFrom){areaWhere.push('created_date>=?');areaArgs.push(dateFrom);}
    if(dateTo){areaWhere.push('created_date<=?');areaArgs.push(dateTo);}
    const areaCounts=this.db.prepare(`SELECT area,COUNT(*) AS total,COALESCE(SUM(status='pending'),0) AS pending FROM tasks WHERE ${areaWhere.join(' AND ')} GROUP BY area`).all(...areaArgs);
    if(['pending','done'].includes(status)){where.push('status=?');args.push(status);}
    if(query){where.push("(instr(lower(bin),lower(?))>0 OR instr(lower(style),lower(?))>0 OR instr(lower(variant),lower(?))>0 OR instr(lower(sku_id),lower(?))>0 OR instr(lower(category),lower(?))>0)");args.push(query,query,query,query,query);}
    const filtered=where.length?' WHERE '+where.join(' AND '):'';
    const count=this.db.prepare('SELECT COUNT(*) AS count FROM tasks'+filtered).get(...args).count;
    page=Math.max(1,Math.min(page,Math.ceil(count/limit)||1));
    const tasks=this.db.prepare(`SELECT * FROM tasks${filtered} ORDER BY CASE WHEN status='pending' THEN 0 ELSE 1 END,bin COLLATE NOCASE,created_at DESC LIMIT ? OFFSET ?`).all(...args,limit,(page-1)*limit);
    return {tasks,stats,areaCounts,count,page,limit,pages:Math.ceil(count/limit)||1};
  }
  async backup(){const dir=path.join(this.dir,'backups');fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,`replenishment-${day(new Date(),this.config().timezone)}.sqlite`);if(!fs.existsSync(file))await backup(this.db,file);}
  close(){this.db.close();}
}
module.exports={Store,AREAS,DEFAULTS,day,matchArea,isExcludedBin,isExcludedStyle,isExcludedCategory,stockKey,bundleSize,needsReplenishment};
