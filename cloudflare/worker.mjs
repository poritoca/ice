// Cloudflare handles admission. Only the official game running in Actions can award points.
const api = 'https://api.github.com/repos/poritoca/ice';
const workflow = 'frostbound-ranking.yml';
const base = '/api/ranking/';
const allowedOrigin = 'https://poritoca.github.io';
const hex = /^[a-f0-9]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const encoder = new TextEncoder();
const build = 433;
const rankingDay = () => new Date(Date.now()+9*3600_000).toISOString().slice(0,10);
const dailyLimit = 160;
const leaseMs = 12 * 60_000;

class Rejection extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
function json(value, status = 200) {
  return Response.json(value, {status, headers: {'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8'}});
}
function reject(status, message, code) { throw new Rejection(status, message, code); }
async function hash(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}
async function git(env, path, options = {}) {
  const headers = {'User-Agent': 'Frostbound-Guest-Desk', Authorization: 'Bearer '+env.GH_TOKEN,
    Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...options.headers};
  let response;
  try {
    response = await fetch(api+path, {...options, headers, redirect:'manual', signal:AbortSignal.timeout(10000)});
  } catch {
    reject(503, '受付からGitHubに接続できません。少し待ってから再確認してください。', 'GITHUB_CONNECTION');
  }
  // The deployed compatibility date supports manual redirects. Never forward the bearer token.
  if ([301,302,303,307,308].includes(response.status))
    reject(502, 'GitHubから転送が返りました。管理者はリポジトリの所有者と名前を確認してください。', 'GITHUB_REDIRECT');
  return response;
}
function checkHealthResponse(response) {
  if (response.ok) return;
  const status = response.status;
  if (status === 401) reject(503,'GitHubがGH_TOKENでの認証を拒否しました。トークンの値と有効状態を確認してください。','GITHUB_401');
  if (status === 403 || status === 429) reject(503,'GitHubがアクセスを制限しました。受付トークンの権限とAPI利用制限を確認してください。','GITHUB_'+status);
  if (status === 404) reject(503,'GitHubで受付用ワークフローを参照できません。poritoca/iceのmainのファイルとトークンの対象リポジトリを確認してください。','GITHUB_404');
  reject(503,'GitHubからHTTP '+status+' が返りました。少し待ってから再確認してください。','GITHUB_'+status);
}
async function publicFile(env, path) {
  const r = await git(env, '/contents/ranking/'+path+'?ref=main', {headers:{Accept:'application/vnd.github.raw+json'}});
  if (r.status === 404) return null;
  if (!r.ok) reject(503, '順位表を読み込めません。受付の接続かGitHubの利用制限を確認してください。');
  return r.json();
}
async function result(env, actor, ticket) {
  const r = await publicFile(env, 'guest-receipts/'+actor+'/'+ticket+'.json');
  if (!r) return null;
  if (r.actor !== actor || r.ticket !== ticket) reject(502,'受付票の内容を照合できません。');
  if (r.error) reject(r.status || 400, r.error);
  if (['register','dailySetup','daily','watchSetup'].includes(r.op)) {
    if (!r.result || typeof r.result !== 'object') reject(502,'受付票の結果を確認できません。');
    return r.result;
  }
  if (!['match','watchPlay'].includes(r.op)) reject(502,'受付票の種別を確認できません。');
  if (!/^matches\/[a-f0-9]{64}\.json$/.test(r.match)) reject(502, '試合記録を確認できません。');
  const m = await publicFile(env, r.match);
  if (!m || (r.op==='watchPlay'?(m.viewer!==actor&&!m.publicShow)||m.kind!=='watch':m.ids?.[0]!==actor) || !Array.isArray(m.revisions) || m.revisions.length !== 2 || !m.revisions.every(k=>typeof k==='string' && hex.test(k))) reject(502,'試合記録の確認に失敗しました。');
  const profiles = await Promise.all(m.revisions.map(k=>publicFile(env,'fighters/'+k+'.json')));
  if (profiles.some(p=>!p)) reject(503, '対戦者の記録を取得できません。');
  return {...m,profiles};
}
async function readBody(request) {
  if (!(request.headers.get('Content-Type')||'').toLowerCase().startsWith('application/json')) reject(415,'JSON形式で申し込んでください。');
  const limit = 56_000;
  if (Number(request.headers.get('Content-Length')) > limit || !request.body) reject(413,'申込のサイズを確認してください。');
  const reader = request.body.getReader(), bytes = new Uint8Array(limit);
  let length = 0;
  for (;;) {
    const {done,value} = await reader.read();
    if (done) break;
    if (length+value.length>limit) {await reader.cancel();reject(413,'公開データが受付上限を超えています。');}
    bytes.set(value,length);length+=value.length;
  }
  try {return JSON.parse(new TextDecoder().decode(bytes.subarray(0,length)));}
  catch {reject(400,'申込データを読み込めません。');}
}
function exact(obj, names) {
  return obj && typeof obj==='object' && !Array.isArray(obj) && Object.keys(obj).length===names.length && names.every(n=>Object.hasOwn(obj,n));
}
// Each spent pick names the credited opponent and the 60 Hz tick of their fall.
// The next draft consumes tickets in order. Legacy fighters have no ledger.
function koPickCount(rows,round){
 if(rows===undefined)return 0;
 if(!Array.isArray(rows)||!rows.length||rows.length>=round)return -1;
 let total=0,previousRound=0;
 for(const row of rows){
  if(!Array.isArray(row)||row.length!==2)return -1;
  const [source,events]=row;
  if(!Number.isSafeInteger(source)||source<=previousRound||source>=round||!Array.isArray(events)||!events.length)return -1;
  const last=[-100,-100,-100,-100];let previousTick=-1;
  for(const event of events){
   if(!Number.isSafeInteger(event)||event<1||event>5460*4+3)return -1;
   const victim=event%4,tick=Math.floor(event/4);
   if(!victim||tick<previousTick||tick-last[victim]<50)return -1;
   previousTick=last[victim]=tick;
  }
  previousRound=source;total+=events.length;
 }
 return total;
}
function profile(p, rules) {
  const fields = ['schema','name','round','wins','model','double','points','cards','equipped'];
  if(p&&Object.hasOwn(p,'combatArt')){if(rules<422||!['iaido','vaultBlade','pierceLance','arcBow','quakeHammer','twinStep'].includes(p.combatArt))reject(400,'セット奥義には公式422以降が必要です。');fields.push('combatArt');}
  const int = (n,a,b)=>Number.isSafeInteger(n)&&n>=a&&n<=b;
  const id = s=>typeof s==='string' && s.length>0 && s.length<=256;
  function validLook(l){
    const plain=exact(l,['v','seed'])&&l.v===1&&rules>=387;
    const lit=exact(l,['v','seed','shape'])&&l.v===2&&rules>=388&&['classic','crest'].includes(l.shape);
    return (plain||lit)&&int(l.seed,1,4294967295);
  }
  for(const [slot,minimum] of [['buckler',393],['girdle',394]]){
    const key=slot+'Form';if(!p||!Object.hasOwn(p,key))continue;
    if(rules<minimum||!p.fieldGear?.[slot]||!int(p[key],0,3))reject(400,'装具の意匠を確認してください。');
    fields.push(key);
  }
  for(const [slot,minimum] of [['chest',391],['legs',392],['buckler',393],['girdle',394]]){
    const key=slot+'Skin';if(!p||!Object.hasOwn(p,key))continue;
    const skin=p[key],shaped=skin&&Object.hasOwn(skin,'form');
    const gear=slot==='buckler'||slot==='girdle'?p.fieldGear:p.armor;
    if(rules<minimum||!gear?.[slot]||!exact(skin,shaped?['seed','form']:['seed'])||
       !int(skin.seed,1,12884901887)||skin.seed%4294967296===0||shaped&&!int(skin.form,0,3))
      reject(400,'防具の着替え情報を確認してください。');
    fields.push(key);
  }
  if(p&&Object.hasOwn(p,'helmSkin')){
    const skin=p.helmSkin,design=skin&&Object.hasOwn(skin,'look');
    if(rules<389||!p.armor?.helm||!exact(skin,design?['seed','look']:['seed'])||
       !int(skin.seed,1,12884901887)||skin.seed%4294967296===0||design&&!validLook(skin.look))
      reject(400,'兜の着替え情報を確認してください。');
    fields.push('helmSkin');
  }
  if(p&&Object.hasOwn(p,'fieldGear')){
    const kit=p.fieldGear,slots=['gauntlet','boots','buckler','pauldron','girdle','mantle'];
    if(rules>=396)slots.push('ring','pendant','earring');
    if(rules<384||!kit||typeof kit!=='object'||Array.isArray(kit)||!Object.keys(kit).length||
       !Object.entries(kit).every(([key,n])=>slots.includes(key)&&int(n,1,12884901887)&&n%4294967296!==0))
      reject(400,'新装具の部位・品質を確認してください。');
    fields.push('fieldGear');
  }
  const bonus=koPickCount(p?.koPicks,p?.round);
  if(bonus<0||bonus&&rules<383)reject(400,'撃破報酬の記録を確認してください。');
  if(bonus)fields.push('koPicks');
  if(p?.fieldGear&&Object.keys(p.fieldGear).length+['helm','chest','legs'].filter(k=>p.armor?.[k]).length>
      bonus+p.round+(p.model===2?Math.min(p.round,5):0))reject(400,'防具の部位数が育成の選択枠を超えています。');
  if (p && Object.hasOwn(p,'armor')) {
    const a=p.armor, slots=['helm','chest','legs'];
    const design=a&&Object.hasOwn(a,'helmLook');
    if(design){
     if(!(a.helm>0)||!validLook(a.helmLook))reject(400,'兜の意匠を確認してください。');
    }
    const keys=['v',...slots];if(design)keys.push('helmLook');
    for(const [slot,minimum] of [['chest',390],['legs',392]]){
     const key=slot+'Form';if(!a||!Object.hasOwn(a,key))continue;
     if(rules<minimum||!a[slot]||!int(a[key],0,3))reject(400,'防具の意匠を確認してください。');
     keys.push(key);
    }
    if (!exact(a,keys) || a.v!==(slots.some(k=>a[k]>=4294967296)?2:1) || a.v===2&&rules<363 || !slots.every(k=>int(a[k],0,12884901887)&&(a[k]===0||a[k]%4294967296!==0)) || !slots.some(k=>a[k]>0)) reject(400,'外装のデータを確認してください。');
    fields.push('armor');
  }
  if (!exact(p,fields) || p.schema!==1 || typeof p.name!=='string' || !p.name.trim() || p.name.length>32 || /[<>&"'\x00-\x1f]/.test(p.name)
    || !int(p.round,1,100000)||!int(p.wins,0,p.round)||![1,2].includes(p.model)||typeof p.double!=='boolean'
    || !Array.isArray(p.points)||p.points.length!==6||!p.points.every(n=>int(n,0,1e9))
    || !Array.isArray(p.cards)||p.cards.length>bonus+p.round+(p.model===2?Math.min(p.round,5):0)||!p.cards.every(id)
    || !Array.isArray(p.equipped)||p.equipped.length!==2
    || !p.equipped.every(w=>exact(w,['id','level','chamber'])&&id(w.id)&&!['ratTrail','skyAwl','hiveSalvo','hushDart','mimicFuse','buoyBell'].includes(w.id)&&int(w.level,1,3)&&int(w.chamber,0,2))
    || p.equipped[0].id===p.equipped[1].id) reject(400,'この戦士データの能力・装備・カードを確認してください。');
  if(rules<411&&p.cards.includes('spareShield'))reject(400,'置き盾には公式411以降が必要です。');
  if(rules<409&&p.cards.includes('soundingRim'))reject(400,'打音の盾縁には公式409以降が必要です。');
  if(rules<407&&p.cards.includes('iceShoulder'))reject(400,'氷割りの肩当てには公式407以降が必要です。');
  if(rules<406&&p.cards.includes('stairPulley'))reject(400,'踊り場の滑車には公式406以降が必要です。');
  if(rules<405&&p.cards.some(id=>id==='landingIce'||id==='catchTray'))reject(400,'帰路の霜・受け皿には公式405以降が必要です。');
  if(rules<404&&p.cards.includes('heelChisel'))reject(400,'氷砕きの踵には公式404以降が必要です。');
  if(rules<403&&p.cards.includes('eaveBell'))reject(400,'雪庇の落氷には公式403以降が必要です。');
  if(rules<402&&p.cards.some(c=>c==='landingAnchor'||c==='coverBreath'))reject(400,'この育成カードには公式402以降が必要です。');
  if(rules<401&&p.cards.includes('ferryFrost'))reject(400,'渡り氷には公式401以降が必要です。');
  const data = Object.fromEntries(fields.map(k=>[k,p[k]]));
  data.equipped=p.equipped.map(({id,level,chamber})=>({id,level,chamber}));
  return data;
}
function manualRecord(m) {
  if (!exact(m,['day','revisions','attempts']) || typeof m.day!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(m.day)
    || !Array.isArray(m.revisions) || m.revisions.length!==2 || !m.revisions.every(k=>typeof k==='string' && hex.test(k))
    || !Array.isArray(m.attempts) || m.attempts.length<3 || m.attempts.length>24
    || !m.attempts.every(t=>typeof t==='string' && t.length>0 && t.length<=12000 && t.length%4===0 && /^[A-Za-z0-9+/]+$/.test(t))
    || m.attempts.reduce((n,t)=>n+t.length,0)>48000) reject(400,'手動戦の操作記録を確認してください。');
  return {day:m.day,revisions:m.revisions,attempts:m.attempts};
}
async function route(request,env) {
  const url=new URL(request.url), path=url.pathname;
  if (request.method==='GET' && path==='/') return json({api:url.origin+base});
  if (!path.startsWith(base)) reject(404,'受付先が見つかりません。');
  const action=path.slice(base.length);
  if (request.method==='OPTIONS') return new Response(null,{status:204});
  if (!env.GATE) reject(503,'CloudflareのProductionにDurable ObjectのGATEを設定してください。','MISSING_GATE');
  if (!env.GH_TOKEN) reject(503,'CloudflareのProductionにSecret GH_TOKENを設定してください。','MISSING_GH_TOKEN');
  if (request.method==='GET' && action==='health') {
    const w=await git(env,'/actions/workflows/'+workflow);
    checkHealthResponse(w);
    let details;
    try {details=await w.json();} catch {reject(502,'GitHubのワークフロー情報を読み取れません。','GITHUB_RESPONSE');}
    if (details?.state!=='active') reject(503,'GitHub ActionsでFROSTBOUND rankingワークフローを有効にしてください。','WORKFLOW_INACTIVE');
    const y=await git(env,'/contents/.github/workflows/'+workflow+'?ref=main',{headers:{Accept:'application/vnd.github.raw+json'}});
    checkHealthResponse(y);
    if (!(await y.text()).includes('guest_job:')) reject(503,'mainにゲスト受付対応のfrostbound-ranking.ymlを配置してください。','WORKFLOW_INPUT_MISSING');
    return json({service:'frostbound-ranking',transport:'guest-actions-v1',ready:true,workerRevision:build});
  }
  if (request.method==='GET' && action==='board') return json(await publicFile(env,'index.json')||{schema:1,entries:{}});
  if (request.method==='GET' && action==='daily-board') {
    const day=rankingDay();
    const board=await publicFile(env,'daily/'+day+'/board.json');
    return json({day,entries:board?.entries || {}});
  }
  const archivedPath=action.match(/^(fighters|matches)\/([a-f0-9]{64})$/);
  if (request.method==='GET' && archivedPath) {
    const saved=await publicFile(env,archivedPath[1]+'/'+archivedPath[2]+'.json');
    if (!saved) reject(404,'公開記録が見つかりません。');
    return json(saved);
  }
  if (request.method==='GET' && action.startsWith('preview/')) reject(410,'最新のゲームでランキング戦を開いてください。');
  const token=(request.headers.get('Authorization')||'').match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) reject(401,'元の戦士JSONを読み込んでください。');
  const actor=await hash('entry:'+token);
  if (request.method==='GET' && /^receipts\/[a-f0-9]{64}$/.test(action)) {
    const ticket=action.slice(9);
    const saved=await result(env,actor,ticket);
    return saved?json(saved):json({ticket,pending:true},202);
  }
  if (request.method!=='POST' || !['fighters','matches','daily-setup','daily','watch-setup','watch-play'].includes(action)) reject(404,'受付先が見つかりません。');
  const data=await readBody(request);
  if (!Number.isSafeInteger(data?.build) || data.build<293 || data.build>build) reject(409,'ゲームのページを再読み込みして最新版を開いてください。');
  let job;
  if (action==='fighters' && exact(data,['build','profile'])) {
    job={op:'register',actor,build:data.build,profile:profile(data.profile,data.build)};
  } else if (action!=='fighters' && typeof data.request==='string' && uuid.test(data.request)) {
    if (action==='matches' && data.build<299) {
      // A pre-upgrade client can recover its immutable receipt, but cannot open another rated series.
      if (exact(data,['build','opponent','request']) || exact(data,['build','opponent','request','manual'])) {
        if (typeof data.opponent!=='string' || !hex.test(data.opponent) || data.opponent===actor) reject(400,'対戦相手を確認してください。');
        const old={op:'match',actor,build:data.build,opponent:data.opponent,request:data.request};
        if (Object.hasOwn(data,'manual')) {manualRecord(data.manual);old.manual=data.manual;}
        const saved=await result(env,actor,await hash(JSON.stringify(old)));
        if (saved) return json(saved);
      }
      reject(409,'最新のゲームから自動マッチングを開始してください。');
    }
    // Keep v299, v301, v303, v339 and v340 tickets byte-identical. The official server checks stored reservations and the day's course.
    if (![299, 301, 303, 339, 340, 341, 342, 343, 344, 345, 346, 347, 348, 349, 350, 351, 352, 353, 354, 355, 356, 357, 358, 359, 360, 361, 362, 363, 364, 365, 366, 367, 368, 369, 370, 371, 372, 373, 374, 375, 376, 377, 378, 379, 380, 381, 382, 383, 384, 385, 386, 387, 388, 389, 390, 391, 392, 393, 394, 395, 396, 397, 398, 399, 400, 401, 402, 403, 404, 405, 406, 407, 408, 409, 410, 411, 412, 413, 414, 415, 416, 417, 418, 419, 420, 421, 422, 423, 424, 425, 426, 427, 428, 429, 430, 431, 432, build].includes(data.build)) reject(409,'最新のゲームから申し込んでください。');
    if (action==='matches' && exact(data,['build','request'])) job={op:'match',actor,build:data.build,request:data.request};
    if (action==='matches' && data.build>=413 && data.arena==='platform' && exact(data,['build','request','arena'])) job={op:'match',actor,build:data.build,request:data.request,arena:data.arena};
    if (action==='matches' && data.build>=414 && Number.isInteger(data.stocks) && data.stocks>=0 && data.stocks<=(data.build>=416?10:9)
        && (exact(data,['build','request','stocks']) || (data.arena==='platform' && exact(data,['build','request','stocks','arena'])))) {
      job={op:'match',actor,build:data.build,request:data.request,...(data.arena?{arena:data.arena}:{}),stocks:data.stocks};
    }
    if (action==='watch-setup' && data.build>=362 && exact(data,['build','request'])) job={op:'watchSetup',actor,build:data.build,request:data.request};
    if (action==='watch-play' && data.build>=362 && exact(data,['build','request','fixture','side','stake'])
        && typeof data.fixture==='string' && hex.test(data.fixture) && [0,1].includes(data.side) && [0,5,10,20].includes(data.stake))
      job={op:'watchPlay',actor,build:data.build,request:data.request,fixture:data.fixture,side:data.side,stake:data.stake};
    if (action==='daily-setup' && exact(data,['build','request'])) job={op:'dailySetup',actor,build:data.build,request:data.request};
    if (action==='daily' && exact(data,['build','request','manual'])) job={op:'daily',actor,build:data.build,request:data.request,manual:manualRecord(data.manual)};
  }
  if (!job) reject(400,'申込の形式を確認してください。');
  const ticket=await hash(JSON.stringify(job));
  const completed=await result(env,actor,ticket);
  if (completed) return json(completed);
  const ip=request.headers.get('CF-Connecting-IP')||'unknown';
  const day=new Date().toISOString().slice(0,10);
  const peer=await hash(env.GH_TOKEN+'|'+day+'|'+ip);
  const gate=env.GATE.get(env.GATE.idFromName('poritoca-ice'));
  return gate.fetch('https://internal/submit',{method:'POST',body:JSON.stringify({job:{...job,ticket},peer})});
}
export default {
  async fetch(request,env) {
    const origin=request.headers.get('Origin');
    if (origin && origin!==allowedOrigin) return json({error:'この配信元からの受付はできません。'},403);
    let response;
    try {response=await route(request,env);}
    catch (e) {
      response=e instanceof Rejection ? json({error:e.message,code:e.code},e.status)
        : json({error:'受付で通信を完了できません。少し待ってから再確認してください。',code:'WORKER_ERROR'},503);
    }
    const headers=new Headers(response.headers);
    headers.set('Vary','Origin'); headers.set('Cache-Control','no-store');
    if (origin===allowedOrigin) headers.set('Access-Control-Allow-Origin',origin);
    headers.set('Access-Control-Allow-Methods','GET, POST, OPTIONS');headers.set('Access-Control-Allow-Headers','Authorization, Content-Type');
    return new Response(response.body,{status:response.status,headers});
  }
};
// A single shared SQLite gate serializes reservations before making any GitHub request.
export class SubmissionGate {
  constructor(state,env) {
    this.env=env;this.storage=state.storage;this.sql=state.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS entries (k TEXT PRIMARY KEY, n INTEGER NOT NULL, expires INTEGER NOT NULL)');
    this.sql.exec('CREATE INDEX IF NOT EXISTS expiry ON entries(expires)');
  }
  async fetch(request) {
    const {job,peer}=await request.json(),now=Date.now(),ticket=job.ticket;
    const bounded=this.storage.transactionSync(()=>{
      this.sql.exec('DELETE FROM entries WHERE expires<=?',now);
      const count=k=>this.sql.exec('SELECT n FROM entries WHERE k=?',k).toArray()[0]?.n||0;
      if (count(ticket)) return 'pending';
      const minute=Math.floor(now/60_000),day=Math.floor((now+9*3600_000)/86400_000);
      const window='minute:'+minute+':'+peer, daily='day:'+day;
      if (count(window)>=8 || count(daily)>=dailyLimit) return 'limit';
      const add=(k,end)=>this.sql.exec('INSERT INTO entries(k,n,expires) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET n=n+1',k,end);
      add(window,(minute+1)*60_000);add(daily,(day+1)*86400_000-9*3600_000);add(ticket,now+leaseMs);
      return 'new';
    });
    if (bounded==='limit') return json({error:'受付が混み合っています。数分後または日本時間の翌日に再度お試しください。'},429);
    if (bounded==='new') {
      let r;
      try {r=await git(this.env,'/actions/workflows/'+workflow+'/dispatches',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({ref:'main',inputs:{guest_job:JSON.stringify(job)}})});}
      catch {
        // Dispatch may have reached Actions. Preserve the lease and return a pollable ticket.
        return json({pending:true,ticket},202);
      }
      if (r.status>=500) return json({pending:true,ticket},202);
      if (!r.ok) {
        this.sql.exec('DELETE FROM entries WHERE k=?',ticket);
        return json({error:'GitHubで判定を開始できません（HTTP '+r.status+'）。管理者は受付用ワークフローとGH_TOKENの権限・有効期限を確認してください。'},503);
      }
    }
    return json({pending:true,ticket},202);
  }
}
