(() => {
  'use strict';
  const $=id=>document.getElementById(id);
  const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const icon=name=>`<svg aria-hidden="true"><use href="#i-${name}"/></svg>`;
  let boot=null,filter='pending',area='',page=1,result=null,selectedTask=null,detailTask=null,undoId=null,pollTimer,toastTimer,searchTimer,lastRows='';
  let snapshot=null,refreshPromise=null,mutationVersion=0,connectionPromise=null,connectionWarning='';
  const cacheScope=location.pathname.replace(/[^/]*$/,'');
  const CACHE_KEY='replenishment-workspace-v1:'+cacheScope,CONNECTION_KEY='replenishment-connection-v1:'+cacheScope;
  const hosted=/\.github\.io$/i.test(location.hostname);
  let apiBase='',connectionReadAt=0;
  function serviceOrigin(value){const url=new URL(value);if(url.protocol!=='https:'||url.username||url.password||url.pathname!=='/'||url.search||url.hash)throw new Error('无效服务地址');return url.origin;}
  if(hosted)try{const cached=JSON.parse(localStorage.getItem(CONNECTION_KEY));if(cached&&Date.now()-cached.savedAt<86400000){apiBase=serviceOrigin(cached.url);connectionReadAt=Date.now();}}catch{}
  async function loadConnection(force=false){
    if(!hosted||!force&&apiBase&&Date.now()-connectionReadAt<60000)return;
    if(connectionPromise)return connectionPromise;
    connectionPromise=readConnection().finally(()=>{connectionPromise=null;});return connectionPromise;
  }
  async function readConnection(){
    const account=location.hostname.split('.')[0],repo=location.pathname.split('/').filter(Boolean)[0]||account+'.github.io';
    const sources=[new URL('./connection.json',location.href).href,`https://raw.githubusercontent.com/${account}/${repo}/main/connection.json`];
    for(const source of sources){
      try{
        const response=await fetch(source+'?t='+Math.floor(Date.now()/10000),{cache:'no-store',credentials:'omit',signal:AbortSignal.timeout(10000)});
        if(!response.ok)continue;
        const data=await response.json();apiBase=serviceOrigin(data.apiBaseUrl);connectionReadAt=Date.now();
        try{localStorage.setItem(CONNECTION_KEY,JSON.stringify({url:apiBase,savedAt:Date.now()}));}catch{}
        return;
      }catch{}
    }
    if(!apiBase)throw new Error('暂时无法连接补货服务，请确认运行系统的电脑已开机，稍后刷新。');
  }
  const formatTime=value=>value?new Intl.DateTimeFormat('zh-CN',{timeZone:boot?.timezone||'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(value)):'—';
  const message=(id,text,success=false)=>{const element=$(id);element.textContent=text;element.hidden=!text;element.classList.toggle('form-success',success);};
  function toast(text,undo=false){clearTimeout(toastTimer);$('toast-text').textContent=text;$('undo-button').hidden=!undo;$('toast').classList.add('show');toastTimer=setTimeout(()=>$('toast').classList.remove('show'),undo?10000:6000);}
  function clearTasks(){result={tasks:[],stats:{total:0,pending:0,done:0},areaCounts:[],count:0,page:1,pages:1};render(result);}
  function modal(id){if(!$(id).open)$(id).showModal();}
  async function api(path,{method='GET',data}={},retried=false){
    await loadConnection();
    let response;
    try{response=await fetch(apiBase+path,{method,headers:method==='GET'?{}:{'Content-Type':'application/json','X-Requested-With':'replenishment'},credentials:hosted?'omit':'same-origin',signal:AbortSignal.timeout(60000),...(data!==undefined?{body:JSON.stringify(data)}:{})});}
    catch{
      if(hosted&&method==='GET'&&!retried){const old=apiBase;await loadConnection(true);if(apiBase!==old)return api(path,{method,data},true);}
      throw new Error('网络连接中断，操作尚未确认成功。请恢复网络后刷新查看。');
    }
    if(hosted&&method==='GET'&&!retried&&[404,502,503,504].includes(response.status)){const old=apiBase;await loadConnection(true);if(apiBase!==old)return api(path,{method,data},true);}
    let value;try{value=await response.json();}catch{throw new Error('服务响应异常，请刷新后重试。');}
    if(!response.ok){
      const error=new Error(value.error||'操作失败，请重试');error.status=response.status;throw error;
    }
    return value;
  }
  async function busy(button,work){if(button.disabled)return;button.disabled=true;try{return await work();}finally{button.disabled=false;}}
  function selectedDate(){const scope=$('date-scope').value;return scope==='today'?boot?.today||'':scope==='custom'?$('task-date').value:'';}
  function scopeQuery(){const query=new URLSearchParams(),scope=$('date-scope').value,date=selectedDate();if(date)query.set('date',date);if(scope==='month'&&$('task-month').value){const [year,month]=$('task-month').value.split('-').map(Number);query.set('dateFrom',`${year}-${String(month).padStart(2,'0')}-01`);query.set('dateTo',`${year}-${String(month).padStart(2,'0')}-${String(new Date(year,month,0).getDate()).padStart(2,'0')}`);}if(area)query.set('area',area);return query;}
  function showConnectionWarning(text){connectionWarning=text;const badge=$('mode-label').closest('.demo-badge');$('mode-label').textContent=text==='正在后台获取最新任务。'?'正在更新 · 显示缓存':'正在重连 · 显示缓存';badge.dataset.state='warning';badge.title=`当前显示上次加载的任务。${text}`;if(snapshot)$('user-label').textContent=`任务更新于 ${formatTime(snapshot.fetchedAt)} · 正在获取最新数据`;}
  function schedulePoll(running=false){clearTimeout(pollTimer);if(boot?.user)pollTimer=setTimeout(()=>refreshWorkspace().catch(error=>{showConnectionWarning(error.message);schedulePoll();}),running?5000:10000);}
  function updateUser(){
    const user=boot?.user,admin=user?.role==='admin';
    $('open-settings').hidden=!admin;$('sync-now').hidden=!admin;$('export-tasks').hidden=!user;
    $('user-label').textContent='手机电脑共享任务 · 每10秒更新进度';
    $('status-action').hidden=!admin;
  }
  function renderStatus(info){
    if(!info)return;
    const strip=$('status-strip'),badge=$('mode-label').closest('.demo-badge');
    strip.hidden=!!info.configured;strip.classList.remove('warning','error');badge.dataset.state='normal';
    if(!info.configured){$('mode-label').textContent='待连接聚水潭';$('sync-message').textContent=boot?.user?.role==='admin'?'请在系统设置中填写聚水潭授权，测试连接后同步库存。':'系统尚未连接聚水潭，请联系管理员。';strip.classList.add('warning');}
    else if(info.running){
      $('mode-label').textContent='正在同步库存';const p=info.progress;
      $('sync-message').textContent=p?.stage==='products'?`正在读取商品资料：${p.loaded} / ${p.total} 个商品…`:`正在读取仓位库存${p?.rows?`，已读取 ${p.rows} 条`:''}…`;
    }else if(info.lastRun?.status==='failed'){$('mode-label').textContent='库存更新延迟';$('sync-message').textContent=`正在显示上次成功同步的任务，系统将自动重试。${info.lastRun.message}`;badge.dataset.state='warning';}
    else if(info.lastRun?.status==='success'){$('mode-label').textContent='聚水潭库存已连接';$('sync-message').textContent=`最近同步 ${formatTime(info.lastRun.ended_at)} · ${info.lastRun.message}`;}
    else{$('mode-label').textContent='授权已保存 · 等待同步';$('sync-message').textContent='授权已保存，请先测试连接，再点击「同步库存」生成任务。';strip.classList.add('warning');}
    badge.title=$('sync-message').textContent;
    $('sync-now').disabled=!!info.running;
    $('sync-now').innerHTML=info.running?'<span class="sync-spinner"></span>同步中…':`${icon('upload')}同步库存`;
    if(connectionWarning)showConnectionWarning(connectionWarning);
  }
  function render(data){
    const stats=data.stats,rate=stats.total?Math.round(stats.done/stats.total*1000)/10:0;
    for(const [id,value]of [['total-count',stats.total],['pending-count',stats.pending],['done-count',stats.done],['tab-all-count',stats.total],['tab-pending-count',stats.pending],['tab-done-count',stats.done]])$(id).textContent=value;
    $('completion-rate').textContent=stats.total?`${rate}%`:'—';$('completion-note').textContent=stats.total?`${stats.done} / ${stats.total} 项已完成`:'暂无任务';$('progress-fill').style.width=rate+'%';$('progress').setAttribute('aria-valuenow',String(rate));
    const counts=new Map(data.areaCounts.map(c=>[c.area,c]));
    $('areas').innerHTML=[['','全部区域'],...(boot?.areas||[]).map(a=>[a,a])].map(([value,label])=>`<button class="area-chip ${area===value?'active':''}" data-area="${esc(value)}" aria-pressed="${area===value}">${esc(label)}${value?`<small>${counts.get(value)?.pending||0}</small>`:''}</button>`).join('');
    const signature=JSON.stringify(data.tasks);
    if(signature!==lastRows){
      lastRows=signature;
      $('task-body').innerHTML=data.tasks.map(t=>`<tr class="${t.status==='done'?'is-done':''}"><td class="location-cell"><div class="location-inner"><span class="location-icon">${icon('shelf')}</span><div><span class="bin-code">${esc(t.bin)}</span><div class="task-meta">${esc(t.area)}${t.wh_id?' · 仓库 '+esc(t.wh_id):''}</div></div></div></td><td class="sku-cell" data-label="款号"><span class="sku">${esc(t.style)}</span></td><td class="category-cell" data-label="类目"><span class="category">${esc(t.category===null?'待同步':t.category||'未分类')}</span></td><td class="variant-cell" data-label="颜色;码数"><span class="variant">${esc(t.variant)}</span></td><td class="quantity-cell" data-label="当前件数"><span class="quantity">${t.qty}<small>件</small></span></td><td class="status-cell">${t.status==='pending'?`<button class="status status-pending" data-complete="${esc(t.id)}" aria-label="${esc(t.bin+' '+t.style+' '+t.variant+'，待补货，点击确认完成')}">${icon('clock')}待补货</button>`:`<button class="status status-done" data-detail="${esc(t.id)}" aria-label="${esc(t.bin+' '+t.style+'，已完成，查看详情')}">${icon('check-circle')}已完成</button>`}</td></tr>`).join('');
    }
    $('task-table').hidden=!data.tasks.length;$('empty').style.display=data.tasks.length?'none':'block';
    if(!data.tasks.length){
      if($('search').value.trim()){$('empty-title').textContent='没有找到匹配的任务';$('empty-text').textContent='试试其他仓位、款号、类目或颜色;码数。';}
      else if(!stats.total){$('empty-title').textContent=data.sync?.configured?'当前范围暂无任务':'等待连接聚水潭';$('empty-text').textContent=data.sync?.configured?'短袖T、长袖T、背心件数不是10的倍数，或其他类目件数不是5的倍数时，会自动生成任务。':'管理员填写授权并同步库存后，这里将显示真实补货任务。';}
      else if(filter==='pending'){$('empty-title').textContent='当前范围的补货任务已全部完成';$('empty-text').textContent='可切换到「已完成」查看完成记录。';}
      else{$('empty-title').textContent='暂无已完成任务';$('empty-text').textContent='补货后点击「待补货」确认，即可更新进度。';}
    }
    $('result-count').textContent=`${data.count} 项`;$('page-number').textContent=`${data.page} / ${data.pages}`;$('previous-page').disabled=data.page<=1;$('next-page').disabled=data.page>=data.pages;page=data.page;
    document.querySelectorAll('.tab').forEach(b=>{const active=b.dataset.filter===filter;b.setAttribute('aria-selected',String(active));b.tabIndex=active?0:-1;});$('task-panel').setAttribute('aria-labelledby',`tab-${filter}`);
    if(data.sync)renderStatus(data.sync);
  }
  function saveSnapshot(){try{localStorage.setItem(CACHE_KEY,JSON.stringify(snapshot));}catch{}}
  function renderSnapshot(){
    if(!snapshot||!boot?.user)return;
    const query=scopeQuery(),date=query.get('date'),from=query.get('dateFrom'),to=query.get('dateTo');
    const dated=snapshot.tasks.filter(t=>(!date||t.created_date===date)&&(!from||t.created_date>=from)&&(!to||t.created_date<=to));
    const counts=new Map();
    for(const task of dated){if(!counts.has(task.area))counts.set(task.area,{area:task.area,total:0,pending:0});const count=counts.get(task.area);count.total++;if(task.status==='pending')count.pending++;}
    const scoped=dated.filter(t=>!area||t.area===area),done=scoped.filter(t=>t.status==='done').length;
    const search=$('search').value.trim().replaceAll('；',';').toLowerCase();
    const filtered=scoped.filter(t=>(filter==='all'||t.status===filter)&&(!search||[t.bin,t.style,t.variant,t.sku_id,t.category].some(value=>String(value??'').toLowerCase().includes(search))));
    const pages=Math.ceil(filtered.length/50)||1;page=Math.max(1,Math.min(page,pages));
    result={tasks:filtered.slice((page-1)*50,page*50),stats:{total:scoped.length,pending:scoped.length-done,done},areaCounts:[...counts.values()],count:filtered.length,page,pages,sync:snapshot.sync};render(result);
  }
  function applyTask(task){
    mutationVersion++;
    if(!snapshot)return;
    const index=snapshot.tasks.findIndex(t=>t.id===task.id);
    if(index>=0)snapshot.tasks[index]=task;else snapshot.tasks.push(task);
    snapshot.tasks.sort((a,b)=>{const status=(a.status==='done')-(b.status==='done');if(status)return status;const left=a.bin.toLowerCase(),right=b.bin.toLowerCase();return left<right?-1:left>right?1:b.created_at.localeCompare(a.created_at);});
    saveSnapshot();renderSnapshot();
  }
  function loadTasks(){renderSnapshot();return snapshot?Promise.resolve():refreshWorkspace();}
  async function refreshWorkspace(){
    if(refreshPromise)return refreshPromise;
    const version=mutationVersion;
    refreshPromise=(async()=>{
      const data=await api('/api/workspace');
      // A read started before a confirmed completion must never restore its old state.
      if(version!==mutationVersion){schedulePoll();return;}
      snapshot=data;boot=data.bootstrap;connectionWarning='';updateUser();renderSnapshot();saveSnapshot();schedulePoll(data.sync?.running);
    })().finally(()=>{refreshPromise=null;});return refreshPromise;
  }
  async function initialize(){
    if(!snapshot)try{const cached=JSON.parse(localStorage.getItem(CACHE_KEY));if(cached?.bootstrap?.user&&Array.isArray(cached.tasks)&&cached.sync){snapshot=cached;boot=cached.bootstrap;connectionWarning='正在后台获取最新任务。';updateUser();renderSnapshot();}}catch{}
    try{await refreshWorkspace();}
    catch(error){
      if(snapshot){showConnectionWarning(error.message);schedulePoll();return;}
      $('mode-label').textContent='正在重连系统';$('mode-label').closest('.demo-badge').dataset.state='warning';$('sync-message').textContent=error.message;$('status-strip').hidden=false;$('status-strip').classList.add('error');clearTimeout(pollTimer);pollTimer=setTimeout(initialize,10000);
    }
  }
  document.querySelectorAll('.tab').forEach((button,index,buttons)=>{
    button.addEventListener('click',()=>{filter=button.dataset.filter;page=1;loadTasks().catch(error=>toast(error.message));});
    button.addEventListener('keydown',event=>{let next;if(event.key==='ArrowRight')next=(index+1)%buttons.length;else if(event.key==='ArrowLeft')next=(index+buttons.length-1)%buttons.length;else if(event.key==='Home')next=0;else if(event.key==='End')next=buttons.length-1;else return;event.preventDefault();buttons[next].click();buttons[next].focus();});
  });
  $('areas').addEventListener('click',event=>{const button=event.target.closest('[data-area]');if(!button)return;area=button.dataset.area;page=1;loadTasks().catch(error=>toast(error.message));});
  $('search').addEventListener('input',()=>{clearTimeout(searchTimer);searchTimer=setTimeout(()=>{page=1;loadTasks().catch(error=>toast(error.message));},80);});
  $('date-scope').addEventListener('change',()=>{const scope=$('date-scope').value;$('task-date').hidden=scope!=='custom';$('task-month').hidden=scope!=='month';if(scope==='custom'&&!$('task-date').value)$('task-date').value=boot?.today||'';if(scope==='month'&&!$('task-month').value)$('task-month').value=(boot?.today||new Date().toISOString().slice(0,10)).slice(0,7);page=1;loadTasks().catch(error=>toast(error.message));});
  $('task-date').addEventListener('change',()=>{page=1;loadTasks().catch(error=>toast(error.message));});
  $('task-month').addEventListener('change',()=>{page=1;loadTasks().catch(error=>toast(error.message));});
  $('previous-page').addEventListener('click',()=>{page--;loadTasks().catch(error=>toast(error.message));});$('next-page').addEventListener('click',()=>{page++;loadTasks().catch(error=>toast(error.message));});
  $('task-body').addEventListener('click',event=>{
    const pending=event.target.closest('[data-complete]'),done=event.target.closest('[data-detail]');
    if(pending){
      selectedTask=result.tasks.find(t=>t.id===pending.dataset.complete);if(!selectedTask)return;
      $('confirm-bin').textContent=selectedTask.bin;$('confirm-sku').textContent=selectedTask.style;$('confirm-category').textContent=selectedTask.category===null?'待同步':selectedTask.category||'未分类';$('confirm-variant').textContent=selectedTask.variant;message('complete-error','');modal('complete-dialog');
    }else if(done){
      detailTask=result.tasks.find(t=>t.id===done.dataset.detail);if(!detailTask)return;
      $('detail-content').innerHTML=[['存放仓位',detailTask.bin],['款号',detailTask.style],['类目',detailTask.category===null?'待同步':detailTask.category||'未分类'],['颜色;码数',detailTask.variant],['完成时件数',detailTask.qty+' 件'],['完成人',detailTask.completed_by],['完成时间',formatTime(detailTask.completed_at)]].map(([key,value])=>`<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('');
      $('detail-undo').hidden=!(boot.user.role==='admin'||detailTask.completed_by===boot.user.name&&Date.now()-Date.parse(detailTask.completed_at)<300000);modal('detail-dialog');
    }
  });
  $('complete-form').addEventListener('submit',event=>{
    event.preventDefault();if(!selectedTask)return;
    busy(event.submitter,async()=>{
      try{const {task}=await api(`/api/tasks/${selectedTask.id}/complete`,{method:'POST',data:{version:selectedTask.updated_at}});undoId=task.id;$('complete-dialog').close();applyTask(task);toast(`${task.bin} · ${task.variant} 已完成`,true);selectedTask=null;document.querySelector('.tab[aria-selected="true"]').focus({preventScroll:true});}
      catch(error){message('complete-error',error.message);if(error.status===409){await refreshWorkspace();selectedTask=result.tasks.find(t=>t.id===selectedTask?.id)||null;}}
    });
  });
  $('cancel-complete').addEventListener('click',()=>$('complete-dialog').close());
  $('close-detail').addEventListener('click',()=>$('detail-dialog').close());
  async function undo(id){try{const {task}=await api(`/api/tasks/${id}/undo`,{method:'POST',data:{}});applyTask(task);toast('已撤销完成，恢复为待补货');}catch(error){toast(error.message);}}
  $('undo-button').addEventListener('click',()=>busy($('undo-button'),()=>undo(undoId)));
  $('detail-undo').addEventListener('click',()=>busy($('detail-undo'),async()=>{const id=detailTask?.id;$('detail-dialog').close();if(id)await undo(id);}));
  $('close-toast').addEventListener('click',()=>$('toast').classList.remove('show'));
  $('export-tasks').addEventListener('click',()=>{const link=document.createElement('a');link.href=apiBase+'/api/export?'+scopeQuery();link.download='补货任务.csv';document.body.appendChild(link);link.click();link.remove();});
  function fillConfig(c){
    for(const field of ['appKey','syncMinutes','timezone','variantField','colorField','sizeField'])$('setting-'+field).value=c[field]??'';
    $('setting-whIds').value=c.whIds.join(',');$('setting-wmsCoIds').value=c.wmsCoIds.join(',');
    $('setting-excludedBins').value=(c.excludedBins||[]).join(',');$('setting-frontendOrigin').value=c.frontendOrigin||'';
    $('setting-excludedStyles').value=(c.excludedStyles||[]).join(',');
    for(const [field,saved]of [['appSecret',c.hasSecret],['accessToken',c.hasAccessToken],['refreshToken',c.hasRefreshToken]]){$('setting-'+field).value='';$('setting-'+field).placeholder=saved?'已保存，留空即可保留':'请填写'+field;}
    const expiry=c.expiresAt?new Date(c.expiresAt):null;
    $('setting-expiresAt').value=expiry?`${expiry.getFullYear()}-${String(expiry.getMonth()+1).padStart(2,'0')}-${String(expiry.getDate()).padStart(2,'0')}T${String(expiry.getHours()).padStart(2,'0')}:${String(expiry.getMinutes()).padStart(2,'0')}`:'';
  }
  function renderLogs(logs){$('sync-logs').innerHTML=logs.length?logs.map(log=>`<div class="settings-log"><span class="${log.status==='success'?'log-success':log.status==='failed'?'log-failed':''}">${esc(log.status==='success'?'同步成功':log.status==='failed'?'同步失败':'同步中')}</span> · ${esc(formatTime(log.started_at))}<div>${esc(log.message||'正在读取库存…')}</div></div>`).join(''):'暂无同步记录。';}
  function renderPhone(url){
    const visible=!!url;$('phone-link').hidden=!visible;
    if(visible){try{const parsed=new URL(url);if(parsed.protocol!=='https:')return;$('phone-url').href=parsed.href;$('phone-url').textContent=parsed.href;}catch{$('phone-link').hidden=true;return;}}
    $('phone-note').textContent=visible?(/\.github\.io$/.test(new URL(url).hostname)?'固定手机入口，运行系统的电脑须保持开启。服务地址变化时会自动更新连接，每10秒刷新任务进度。':'运行系统的电脑须保持开启；重启外网入口后网址可能变化。手机打开即可使用，每10秒更新任务进度。'):'外网入口配置后将在此显示。手机打开即可使用，每10秒更新任务进度。';
  }
  async function openSettings(){
    message('settings-message','');
    try{const data=await api('/api/admin/config');fillConfig(data.config);renderLogs(data.logs);renderPhone(data.publicUrl);modal('settings-dialog');}
    catch(error){toast(error.message);}
  }
  $('open-settings').addEventListener('click',openSettings);$('status-action').addEventListener('click',openSettings);$('close-settings').addEventListener('click',()=>$('settings-dialog').close());
  $('settings-dialog').addEventListener('close',()=>{for(const field of ['appSecret','accessToken','refreshToken'])$('setting-'+field).value='';});
  $('settings-form').addEventListener('submit',event=>{
    event.preventDefault();busy(event.submitter,async()=>{
      message('settings-message','');
      try{
        const data={};for(const field of ['appKey','appSecret','accessToken','refreshToken','syncMinutes','whIds','wmsCoIds','excludedBins','excludedStyles','frontendOrigin','timezone','variantField','colorField','sizeField'])data[field]=$('setting-'+field).value;
        data.expiresAt=$('setting-expiresAt').value?new Date($('setting-expiresAt').value).toISOString():null;
        const response=await api('/api/admin/config',{method:'POST',data});fillConfig(response.config);message('settings-message','设置已保存。请点击「测试连接」，成功后关闭设置并点击「同步库存」。',true);await refreshWorkspace();
      }catch(error){message('settings-message',error.message);}
    });
  });
  $('test-connection').addEventListener('click',()=>busy($('test-connection'),async()=>{message('settings-message','正在测试库存查询权限…',true);try{const result=await api('/api/admin/test',{method:'POST',data:{}});message('settings-message',result.message,true);}catch(error){message('settings-message',error.message);}}));
  $('refresh-token').addEventListener('click',()=>busy($('refresh-token'),async()=>{try{const data=await api('/api/admin/refresh-token',{method:'POST',data:{}});fillConfig(data.config);message('settings-message','聚水潭授权已刷新并保存。',true);}catch(error){message('settings-message',error.message);}}));
  $('copy-phone-url').addEventListener('click',async()=>{const url=$('phone-url').href;try{await navigator.clipboard.writeText(url);toast('手机访问网址已复制');}catch{toast('请长按或选中上方网址复制');}});
  $('sync-now').addEventListener('click',async()=>{if($('sync-now').disabled)return;$('sync-now').disabled=true;try{const info=await api('/api/admin/sync',{method:'POST',data:{}});if(snapshot)snapshot.sync=info;renderStatus(info);schedulePoll(true);toast('已开始同步聚水潭库存');}catch(error){$('sync-now').disabled=false;toast(error.message);}});
  window.addEventListener('focus',()=>{if(boot?.user)refreshWorkspace().catch(error=>showConnectionWarning(error.message));});
  document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='visible'&&boot?.user)refreshWorkspace().catch(error=>showConnectionWarning(error.message));});
  if(location.protocol==='file:'){$('mode-label').textContent='请先启动系统';$('sync-message').textContent='此版本需要服务端。请运行项目中的「启动系统.cmd」，再用显示的网址打开。';clearTasks();}
  else initialize();
})();
