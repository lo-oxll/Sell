const $=s=>document.querySelector(s);
const video=$('#v'), ov=$('#ov');
const cap=document.createElement('canvas');

/* ---------- تتبّع حركة الكاميرا (يُبقي الإطارات ملتصقة بالقطع بين التحليلات) ---------- */
const MW=64, MH=48;
const mc=document.createElement('canvas'); mc.width=MW; mc.height=MH;
const mx=mc.getContext('2d',{willReadFrequently:true});
let refGray=null, curGray=null, sentGray=null;
let cum={x:0,y:0}, stale=false;

function gray(){
  mx.drawImage(video,0,0,MW,MH);
  const d=mx.getImageData(0,0,MW,MH).data, g=new Float32Array(MW*MH);
  for(let i=0;i<g.length;i++) g[i]=(d[i*4]+d[i*4+1]+d[i*4+2])/3;
  return g;
}
// إزاحة المحتوى من a إلى b بالبكسل (على الصورة المصغّرة)
function estShift(a,b){
  const R=4, x0=R, x1=MW-R, y0=R, y1=MH-R, n=(x1-x0)*(y1-y0);
  let best=1e9, bx=0, by=0, c0=0;
  for(let dy=-R;dy<=R;dy++) for(let dx=-R;dx<=R;dx++){
    let s=0;
    for(let y=y0;y<y1;y++){
      const rb=y*MW, ra=(y-dy)*MW-dx;
      for(let x=x0;x<x1;x++) s+=Math.abs(b[rb+x]-a[ra+x]);
    }
    s/=n;
    if(dx===0&&dy===0) c0=s;
    if(s<best){best=s;bx=dx;by=dy;}
  }
  if(best>c0*0.92){bx=0;by=0;}
  return {x:bx,y:by,best,c0};
}
function meanDiff(a,b){ if(!a||!b) return 999; let s=0; for(let i=0;i<a.length;i++) s+=Math.abs(a[i]-b[i]); return s/a.length; }

/* ---------- الحالة ---------- */
let running=true, busy=false, mode='orig', lastSent=0;
let tracks=[], nextId=1; const els=new Map();
let savedIds=new Set(), saved=[];
try{saved=JSON.parse(localStorage.getItem('eye_saved')||'[]')}catch(e){}
const gaps=[1500,3000,6000], gapNames=['سريع','متوسط','بطيء']; let gi=0;
let camStream=null, srcMode='cam';

/* ---------- الإعداد ---------- */
// جدول أسعار سوقك (اختياري): سطر لكل صنف، وسيفضّله النموذج على تقديره. مثال:
//   ثلاجة مستعملة 8 قدم = 250000 - 400000
const PRICES_TABLE = ``;

const PROMPT = `أنت مُقيّم خبير بأسعار الأغراض المستعملة والقديمة في سوق بغداد، العراق.
انظر إلى الصورة وحدد كل قطعة أو غرض واضح فيها (حتى 12 قطعة)، وقدّر قيمة كل قطعة على حدة بالدينار العراقي (IQD)
كسعر بيع واقعي في سوق المستعمل المحلي، مع مراعاة النوع والماركة والحجم والحالة الظاهرة.

أعد JSON فقط بدون أي نص آخر وبهذا الشكل:
{"items":[{"name":"اسم القطعة بالعربية","brand":"الماركة إن ظهرت أو فارغ","model":"الموديل إن عُرف أو فارغ",
"category":"الفئة","condition":"جديد|جيد|مستعمل|قديم|متضرر",
"box":[x,y,w,h],
"orig_min":رقم,"orig_max":رقم,
"min":رقم,"max":رقم,
"authenticity":"أصلي محتمل|مشكوك|لا يمكن التحديد",
"auth_note":"أهم دلائل الأصالة أو الشك الظاهرة في الصورة وما يجب فحصه",
"ref":رقم القطعة المعروفة إن كانت هي نفسها وإلا null,
"confidence":رقم بين 0 و1,"note":"ملاحظة قصيرة عن سبب السعر"}]}

معنى الأسعار:
- orig_min/orig_max: قيمة القطعة بافتراض أنها أصلية 100% (من الماركة والموديل المحددين) وبحالتها الظاهرة في الصورة، بسعر السوق المستعمل المحلي.
- min/max: القيمة حسب ما يبدو في الصورة فعلاً (إن بدت مقلدة أو مشكوكة فهي سعر المقلد، وإن بدت أصلية فتساوي orig).

قواعد:
- box بإحداثيات من 0 إلى 1000 نسبة لعرض وارتفاع الصورة (x,y الزاوية العليا اليسرى).
- كل الأسعار أعداد صحيحة بالدينار العراقي، والأعلى أكبر من الأدنى أو يساويه.
- لا تجزم بالأصالة من صورة وحدها: اذكر الدلائل الظاهرة فقط (الشعار، الخياطة، الطباعة، الرقم التسلسلي، جودة الخامة) وما يجب فحصه عملياً.
- إن لم تستطع تحديد الماركة أو الموديل فقدّر orig على أساس أقرب فئة معروفة وخفّض confidence.
- إن كان التقدير غير مؤكد فخفّض confidence ولا تخترع ماركة غير ظاهرة.
- إن لم تجد أي قطعة أعد {"items":[]}.`;

function cfgGet(k){try{return localStorage.getItem(k)||''}catch(e){return ''}}
function cfgSet(k,v){try{localStorage.setItem(k,v)}catch(e){}}
// المفتاح يُحفظ في هذا المتصفح فقط ولا يُكتب في الملفات ولا يُرفع إلى GitHub
let API_KEY=cfgGet('eye_key'), MODEL=cfgGet('eye_model')||'claude-haiku-5-5';
const KEY_MODELS=['claude-haiku-5-5','claude-sonnet-5-5'];
function keyMsg(t,k){ const m=$('#keyMsg'); m.textContent=t||''; m.className=k||''; }
function openKey(){
  $('#keyIn').value=API_KEY; $('#keyIn').type='password'; $('#keyEye').textContent='إظهار';
  const sel=$('#modelSel');
  if(!KEY_MODELS.includes(MODEL)&&![...sel.options].some(o=>o.value===MODEL)){ const o=document.createElement('option'); o.value=o.textContent=MODEL; sel.appendChild(o); }
  sel.value=MODEL; keyMsg('');
  $('#keyForce').style.display='none'; $('#keyDel').style.display=API_KEY?'':'none';
  $('#keyDlg').style.display='flex';
}
function closeKey(){ $('#keyDlg').style.display='none'; }
function commitKey(k,m){
  API_KEY=k; MODEL=m; cfgSet('eye_key',k); cfgSet('eye_model',m);
  lastSent=0; sentGray=null; setStatus('تم حفظ الإعداد','ready');
}
const askCfg=openKey;
function buildPrompt(known){
  let t=PROMPT;
  if(PRICES_TABLE.trim()) t+='\nجدول أسعار السوق المرجعي (فضّله على تقديرك عند التطابق):\n'+PRICES_TABLE.trim();
  const k=(known||[]).slice(0,15).map(x=>({ref:+x.id,name:String(x.name).slice(0,60),box:x.box}));
  if(k.length) t+='\n\nهذا بث فيديو مستمر. القطع التالية كانت ظاهرة قبل لحظات (مواضعها تقريبية):\n'+JSON.stringify(k)
    +'\nإن كانت قطعة في الصورة هي نفسها إحداها فضع رقمها في ref وأعد الاسم نفسه حتى لا يتغير بين اللقطات، وإلا فاجعل ref فارغاً (null). لا تُدرج قطعة معروفة لم تعد ظاهرة.';
  return t;
}

const fmt=n=>Math.round(n).toLocaleString('en-US');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=v=>Number.isFinite(+v)?+v:0;
function setStatus(t,k){ $('#st').textContent=t; $('#dot').className='dot '+(k||''); }
function updSaved(){ $('#savedInfo').textContent = saved.length? `المحفوظ: ${saved.length} قطعة`:''; }
updSaved();

/* ---------- المصدر: الكاميرا أو ملف فيديو ---------- */
function resetScene(){
  tracks=[]; els.forEach(e=>e.remove()); els.clear();
  refGray=null; sentGray=null; cum={x:0,y:0}; stale=false; lastSent=0;
  renderList();
}
async function startCam(){
  $('#camBtn').style.display='none';
  if(!navigator.mediaDevices||!navigator.mediaDevices.getUserMedia){
    setStatus('الكاميرا تتطلب رابط HTTPS — افتح الرابط الآمن'); return;
  }
  try{
    if(camStream){camStream.getTracks().forEach(t=>t.stop());}
    try{
      camStream=await navigator.mediaDevices.getUserMedia({video:{facingMode:{ideal:'environment'},width:{ideal:1280},height:{ideal:720}},audio:false});
    }catch(e1){
      if(e1&&(e1.name==='NotAllowedError'||e1.name==='SecurityError')) throw e1;
      camStream=await navigator.mediaDevices.getUserMedia({video:true,audio:false}); // احتياط لقيود لا يدعمها الجهاز
    }
    video.removeAttribute('src'); video.loop=false; video.muted=true; video.setAttribute('playsinline','');
    video.srcObject=camStream; await video.play();
    srcMode='cam'; $('#srcBtn').textContent='فيديو من الجهاز'; resetScene();
    setStatus('مباشر — حرّك الكاميرا بهدوء','ready');
  }catch(e){
    const n=e&&e.name;
    setStatus(n==='NotAllowedError'?'الكاميرا مرفوضة — الإعدادات ‹ سفاري ‹ الكاميرا ‹ سماح':
              n==='NotFoundError'?'لا توجد كاميرا في هذا الجهاز':'تعذّر فتح الكاميرا — اضغط الزر للمحاولة');
    $('#camBtn').style.display='block';
  }
}
$('#camBtn').onclick=startCam;
async function startFile(f){
  if(camStream){camStream.getTracks().forEach(t=>t.stop()); camStream=null;}
  video.srcObject=null; video.muted=true; video.setAttribute('playsinline',''); video.src=URL.createObjectURL(f); video.loop=true;
  try{ await video.play(); }catch(e){}
  srcMode='file'; $('#srcBtn').textContent='الكاميرا'; resetScene();
  setStatus('يحلّل ملف الفيديو','ready');
}
$('#srcBtn').onclick=()=>{ if(srcMode==='cam') $('#file').click(); else startCam(); };
$('#file').onchange=e=>{ const f=e.target.files[0]; if(f) startFile(f); e.target.value=''; };

/* ---------- الحلقة الحية: تتبّع الحركة + رسم الإطارات بدون توقف ---------- */
function dispBox(t){
  const dx=(cum.x-t.cx)/MW*1000, dy=(cum.y-t.cy)/MH*1000;
  return [t.box[0]+dx,t.box[1]+dy,t.box[2],t.box[3]];
}
let lastTick=0;
function tick(ts){
  requestAnimationFrame(tick);
  if(!video.videoWidth||video.readyState<2||ts-lastTick<50) return;
  lastTick=ts;
  const g=gray(); curGray=g;
  if(!refGray) refGray=g;
  else{
    const r=estShift(refGray,g);
    if(r.best>22){ stale=true; refGray=g; }            // تغيّر المشهد كلياً أو حركة سريعة جداً
    else{
      stale=false;
      if(r.x||r.y){ cum.x+=r.x; cum.y+=r.y; refGray=g; } // نحدّث المرجع فقط عند حركة كاملة بكسل
    }
  }
  // أسقط القطع التي خرجت من الكادر
  const before=tracks.length;
  tracks=tracks.filter(t=>{const b=dispBox(t),cx=b[0]+b[2]/2,cy=b[1]+b[3]/2;return cx>-150&&cx<1150&&cy>-150&&cy<1150;});
  if(tracks.length!==before) renderList();
  render();
}
function render(){
  const cw=ov.clientWidth, ch=ov.clientHeight, vw=video.videoWidth, vh=video.videoHeight;
  if(!vw) return;
  const sc=Math.max(cw/vw,ch/vh), ox=(cw-vw*sc)/2, oy=(ch-vh*sc)/2;
  const live=new Set();
  tracks.forEach(t=>{
    live.add(t.id);
    let el=els.get(t.id);
    if(!el){ el=document.createElement('div'); el.className='box'; el.innerHTML='<span class="tag"></span>'; ov.appendChild(el); els.set(t.id,el); }
    const [x,y,w,h]=dispBox(t);
    el.style.left=(ox+x/1000*vw*sc)+'px'; el.style.top=(oy+y/1000*vh*sc)+'px';
    el.style.width=(w/1000*vw*sc)+'px'; el.style.height=(h/1000*vh*sc)+'px';
    el.classList.toggle('top',!!t.top); el.classList.toggle('stale',stale||t.miss>0);
    const label=(t.top?'👑 ':'')+t.name+' · '+fmt(val(t));
    if(el._l!==label){ el.firstChild.textContent=label; el._l=label; }
  });
  els.forEach((el,id)=>{ if(!live.has(id)){el.remove();els.delete(id);} });
}

/* ---------- القيم ---------- */
function prep(i){
  const min=num(i.min), max=Math.max(num(i.max),min);
  let omin=num(i.orig_min), omax=num(i.orig_max);
  if(!omax&&!omin){omin=min;omax=max;}
  omax=Math.max(omax,omin);
  return {name:String(i.name||'قطعة'),brand:i.brand||'',model:i.model||'',category:i.category||'',condition:i.condition||'',
    authenticity:i.authenticity||'',auth_note:i.auth_note||'',box:i.box.map(num),ref:i.ref,min,max,orig_min:omin,orig_max:omax};
}
const val=t=>mode==='orig'?(t.orig_min+t.orig_max)/2:(t.min+t.max)/2;
const rng=t=>mode==='orig'?[t.orig_min,t.orig_max]:[t.min,t.max];
function authBadge(a){
  if(a==='أصلي محتمل') return '<span class="badge ok">أصلي محتمل</span>';
  if(a==='مشكوك') return '<span class="badge warn">مشكوك</span>';
  return '<span class="badge unk">غير محدد</span>';
}
function rank(){
  const s=[...tracks].sort((a,b)=>val(b)-val(a));
  tracks.forEach(t=>t.top=false); if(s[0]) s[0].top=true;
  return s;
}

/* ---------- التحليل بالنموذج (متواصل، دون انتظار ثبات الصورة) ---------- */
function iou(a,b){
  const x1=Math.max(a[0],b[0]), y1=Math.max(a[1],b[1]), x2=Math.min(a[0]+a[2],b[0]+b[2]), y2=Math.min(a[1]+a[3],b[1]+b[3]);
  const i=Math.max(0,x2-x1)*Math.max(0,y2-y1), u=a[2]*a[3]+b[2]*b[3]-i;
  return u>0?i/u:0;
}
function crop(b){
  const W=cap.width,H=cap.height;
  const x=Math.max(0,b[0]/1000*W), y=Math.max(0,b[1]/1000*H);
  const w=Math.min(W-x,b[2]/1000*W), h=Math.min(H-y,b[3]/1000*H);
  if(w<4||h<4) return '';
  const c=document.createElement('canvas'); c.width=96; c.height=96;
  const s=Math.max(96/w,96/h); const cx=c.getContext('2d');
  cx.drawImage(cap,x,y,w,h,(96-w*s)/2,(96-h*s)/2,w*s,h*s);
  return c.toDataURL('image/jpeg',.6);
}
async function callClaude(key,model,maxTokens,content){
  let r;
  try{
    r=await fetch('https://api.anthropic.com/v1/messages',{method:'POST',
      headers:{'content-type':'application/json','x-api-key':key,'anthropic-version':'2023-06-01','anthropic-dangerous-direct-browser-access':'true'},
      body:JSON.stringify({model,max_tokens:maxTokens,messages:[{role:'user',content}]})});
  }catch(e){ throw new Error('تعذّر الاتصال بالإنترنت أو بـ Anthropic'); }
  const t=await r.text(); let j=null; try{ j=JSON.parse(t); }catch(e){}
  if(!r.ok||!j){
    const m=j&&j.error&&j.error.message||'';
    if(r.status===401) throw new Error('المفتاح غير صحيح — تأكد أنك نسخته كاملاً');
    if(r.status===403) throw new Error('المفتاح لا يملك صلاحية — أنشئ مفتاحاً جديداً');
    if(r.status===429) throw new Error('تجاوزت الحد المسموح — خفّض السرعة أو انتظر قليلاً');
    if(r.status===529||r.status===503) throw new Error('خدمة Anthropic مشغولة — ستعاد المحاولة');
    if(/credit|balance|billing/i.test(m)) throw new Error('رصيد الحساب غير كافٍ — أضف رصيداً من قسم Billing');
    throw new Error(m||('خطأ '+r.status));
  }
  return (j.content||[]).filter(b=>b.type==='text').map(b=>b.text).join('');
}
async function api({image,known}){
  if(!API_KEY) throw new Error('اضغط ⚙ وأدخل مفتاح Anthropic');
  const text=await callClaude(API_KEY,MODEL,3000,[
    {type:'image',source:{type:'base64',media_type:'image/jpeg',data:image.split(',')[1]}},
    {type:'text',text:buildPrompt(known)}]);
  const m=text.match(/\{[\s\S]*\}/);
  if(!m) return {items:[]};
  try{ return JSON.parse(m[0]); }catch(e){ throw new Error('ردّ النموذج غير مكتمل — ستعاد المحاولة'); }
}
async function scan(){
  if(busy||!video.videoWidth||!curGray) return;
  busy=true; setStatus('تحليل مباشر…','scan');
  const w=Math.min(800,video.videoWidth), h=Math.round(video.videoHeight*w/video.videoWidth);
  cap.width=w; cap.height=h; cap.getContext('2d').drawImage(video,0,0,w,h);
  const image=cap.toDataURL('image/jpeg',.6);
  const sendCum={x:cum.x,y:cum.y};
  const known=tracks.map(t=>({id:t.id,name:t.name,box:dispBox(t).map(Math.round)}));
  sentGray=curGray; lastSent=Date.now();
  try{
    const j=await api({image,known});
    if(j.error) throw new Error(j.error);
    merge(j.items||[],sendCum);
    setStatus(tracks.length?`مباشر — ${tracks.length} قطعة`:'مباشر — لا قطع واضحة','ready');
  }catch(e){ sentGray=null; lastSent=Date.now()+5000; setStatus('خطأ: '+String(e.message).slice(0,110)); } // مهلة 5 ثوانٍ قبل إعادة المحاولة
  busy=false;
}
// دمج نتيجة التحليل مع القطع المتتبَّعة حالياً (حتى لا تتغير الأسعار والأسماء وتومض)
function merge(items,sc){
  const dx=(cum.x-sc.x)/MW*1000, dy=(cum.y-sc.y)/MH*1000; // حركة الكاميرا منذ إرسال الإطار
  const used=new Set(), next=[];
  items.filter(i=>i&&Array.isArray(i.box)&&i.box.length===4).map(prep).forEach(it=>{
    const nowBox=[it.box[0]+dx,it.box[1]+dy,it.box[2],it.box[3]];
    let t=null;
    if(it.ref!=null) t=tracks.find(k=>k.id===+it.ref&&!used.has(k.id))||null;
    if(!t){ let bi=0.25; tracks.forEach(k=>{ if(used.has(k.id)) return; const o=iou(dispBox(k),nowBox); if(o>bi){bi=o;t=k;} }); }
    const th=crop(it.box);
    if(t){
      used.add(t.id);
      const ema=(a,b)=>Math.round(a*0.5+b*0.5);
      t.min=ema(t.min,it.min); t.max=ema(t.max,it.max); t.orig_min=ema(t.orig_min,it.orig_min); t.orig_max=ema(t.orig_max,it.orig_max);
      Object.assign(t,{name:it.name,brand:it.brand,model:it.model,category:it.category,condition:it.condition,
        authenticity:it.authenticity,auth_note:it.auth_note,box:it.box,cx:sc.x,cy:sc.y,miss:0});
      if(th) t.thumb=th;
      next.push(t);
    }else{
      const n={...it,id:nextId++,cx:sc.x,cy:sc.y,miss:0,thumb:th}; used.add(n.id); next.push(n);
    }
  });
  tracks.forEach(k=>{ if(!used.has(k.id)&&k.miss<1){ k.miss++; next.push(k); } }); // تبقى لتحليل واحد ثم تُحذف
  tracks=next; renderList();
}
setInterval(()=>{
  if(!running||busy||!curGray) return;
  if(!API_KEY){ setStatus('اضغط ⚙ وأدخل مفتاح Anthropic لبدء التحليل'); return; }
  const now=Date.now();
  if(now-lastSent<gaps[gi]) return;
  // مشهد لم يتغير: لا نصرف رصيداً، ونُحدّث كل 12 ثانية
  if(sentGray && meanDiff(curGray,sentGray)<4 && now-lastSent<12000) return;
  scan();
},250);

/* ---------- القائمة ---------- */
function renderList(){
  const L=$('#list'), s=rank();
  if(!s.length){
    L.innerHTML='<div class="empty">حرّك الكاميرا ببطء فوق الأغراض ولا حاجة لإيقافها.<br>تُتابَع القطع أثناء الحركة، والأغلى بإطار ذهبي 👑</div>';
    $('#tot').textContent='0 د.ع'; $('#cnt').textContent='لا توجد قطع بعد'; return;
  }
  L.innerHTML=s.map((t,i)=>{
    const [a,b]=rng(t), other=mode==='orig'?`الظاهر: ${fmt(t.min)} – ${fmt(t.max)}`:`لو أصلية: ${fmt(t.orig_min)} – ${fmt(t.orig_max)}`;
    const bm=[t.brand,t.model].filter(Boolean).join(' ');
    return `<div class="row${i===0?' top':''}">
      ${t.thumb?`<img src="${t.thumb}">`:'<img>'}
      <div class="n"><div>${i===0?'👑 ':''}${esc(t.name)}${bm?' · '+esc(bm):''}${authBadge(t.authenticity)}</div>
        <div>${esc(t.condition)} · ${esc(t.category)}</div>
        ${t.auth_note?`<div class="an">${esc(t.auth_note)}</div>`:''}</div>
      <div class="p"><span class="${mode==='orig'?'o':''}">${fmt(a)} – ${fmt(b)}</span><small>${other}</small></div>
    </div>`}).join('');
  $('#tot').textContent=fmt(s.reduce((x,t)=>x+val(t),0))+' د.ع';
  $('#cnt').textContent=`${s.length} قطعة — ${mode==='orig'?'القيمة لو كانت كلها أصلية':'القيمة حسب ما يبدو'}`;
}

/* ---------- الأزرار ---------- */
$('#cfgBtn').onclick=askCfg;
$('#keyX').onclick=closeKey;
$('#keyDlg').onclick=e=>{ if(e.target.id==='keyDlg') closeKey(); };
$('#keyEye').onclick=()=>{ const i=$('#keyIn'), show=i.type==='password'; i.type=show?'text':'password'; $('#keyEye').textContent=show?'إخفاء':'إظهار'; };
$('#keyPaste').onclick=async()=>{
  try{ $('#keyIn').value=(await navigator.clipboard.readText()).trim(); keyMsg(''); }
  catch(e){ keyMsg('تعذّر اللصق التلقائي — اضغط مطولاً داخل الحقل واختر "لصق"','err'); }
};
$('#keySave').onclick=async()=>{
  const k=$('#keyIn').value.trim(), m=$('#modelSel').value, btn=$('#keySave');
  if(!k){ keyMsg('الصق المفتاح أولاً','err'); return; }
  if(/\s/.test(k)){ keyMsg('المفتاح يحتوي مسافات — انسخه من جديد','err'); return; }
  btn.disabled=true; $('#keyForce').style.display='none'; keyMsg('جاري اختبار المفتاح…');
  try{
    await callClaude(k,m,16,[{type:'text',text:'أجب بكلمة واحدة: تم'}]);
    commitKey(k,m); keyMsg('✓ المفتاح يعمل وتم حفظه','ok'); setTimeout(closeKey,900);
  }catch(e){
    keyMsg(e.message+(k.startsWith('sk-ant-')?'':' (المفتاح عادةً يبدأ بـ sk-ant-)'),'err');
    $('#keyForce').style.display='';
  }
  btn.disabled=false;
};
$('#keyForce').onclick=()=>{ commitKey($('#keyIn').value.trim(),$('#modelSel').value); closeKey(); };
$('#keyDel').onclick=()=>{ if(!confirm('حذف المفتاح من هذا الجهاز؟')) return; commitKey('',MODEL); closeKey(); setStatus('حُذف المفتاح'); };
if(!API_KEY) setTimeout(openKey,500);   // أول مرة: تُفتح النافذة بخطوات الحصول على المفتاح
$('#scanBtn').onclick=()=>{ lastSent=0; sentGray=null; scan(); };
$('#liveBtn').onclick=e=>{ running=!running; e.target.classList.toggle('on',running); e.target.textContent=running?'● مباشر':'⏸ متوقف'; };
$('#speedBtn').onclick=e=>{ gi=(gi+1)%gaps.length; e.target.textContent='السرعة: '+gapNames[gi]; };
$('#modeBtn').onclick=e=>{
  mode=mode==='orig'?'seen':'orig';
  e.target.classList.toggle('on',mode==='orig');
  e.target.textContent=mode==='orig'?'لو كانت أصلية':'حسب الظاهر';
  renderList();
};
$('#save').onclick=()=>{
  const t=new Date().toISOString();
  rank().forEach(i=>{
    if(savedIds.has(i.id)) return; savedIds.add(i.id);
    saved.push({name:i.name,brand:i.brand,model:i.model,category:i.category,condition:i.condition,min:i.min,max:i.max,
      orig_min:i.orig_min,orig_max:i.orig_max,authenticity:i.authenticity,auth_note:i.auth_note,thumb:i.thumb,time:t});
  });
  try{localStorage.setItem('eye_saved',JSON.stringify(saved))}catch(e){ saved.forEach(s=>s.thumb=''); }
  updSaved(); setStatus('تم الحفظ','ready');
};
$('#csv').onclick=()=>{
  const rows=saved.length?saved:rank();
  if(!rows.length) return;
  const q=v=>`"${String(v??'').replace(/"/g,'""')}"`;
  const head=['الاسم','الماركة','الموديل','الفئة','الحالة','الأصالة','دلائل الأصالة','لو أصلية (أدنى)','لو أصلية (أعلى)','الظاهر (أدنى)','الظاهر (أعلى)','الوقت'];
  const body=rows.map(r=>[r.name,r.brand,r.model,r.category,r.condition,r.authenticity,r.auth_note,r.orig_min??r.min,r.orig_max??r.max,r.min,r.max,r.time||''].map(q).join(','));
  const blob=new Blob(['\ufeff'+[head.map(q).join(','),...body].join('\n')],{type:'text/csv;charset=utf-8'});
  const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='royal-eye.csv'; a.click();
};

renderList();
requestAnimationFrame(tick);
startCam();
