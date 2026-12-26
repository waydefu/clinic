// node steps.mjs <outdir> <寬> <高> [theme] [zoom] [只拍這些狀態(逗號)]
import { createRequire } from 'node:module'; import { mkdirSync } from 'node:fs';
// 在步驟單分支的工作目錄執行；網頁先用 TEST_ONLY_WEB_ENABLED=true WEB_ROOT=dist TEST_ONLY_WEB_PORT=3232 開好。
const WT=process.cwd();
const { initialState } = await import(WT+'/apps/web/public/modules/state-schema.js');
const { chromium } = createRequire(WT+'/package.json')('@playwright/test');
const [dir,w,h,theme='light',zoom='1',only=''] = process.argv.slice(2); mkdirSync(dir,{recursive:true});
const START='2030-09-04T06:00:00.000Z', END='2030-09-04T06:30:00.000Z', ID='cand_unknown_001';
const U=(x={})=>({candidateId:ID,kind:'invalid_format',status:'pending',displayLabel:'格式需修正',sourceVersion:1,expectedVersion:3,validationErrors:['title_format_invalid'],createdAt:'2030-09-01T00:00:00.000Z',appointmentId:null,startsAt:START,endsAt:END,before:null,...x});
const B=(id,d)=>U({candidateId:id,kind:'create_block',displayLabel:'忙碌：會議',validationErrors:[],startsAt:`2030-09-0${d}T01:00:00.000Z`,endsAt:`2030-09-0${d}T02:00:00.000Z`});
const b=await chromium.launch({executablePath:'/opt/pw-browsers/chromium'});
async function run(name,{cands,blocks=[],patients=false,role='front_desk',fail,book}={},act){
 if(only&&!only.split(',').some(o=>name.startsWith(o)))return;
 const page=await b.newPage({viewport:{width:+w,height:+h},deviceScaleFactor:2,reducedMotion:'reduce',hasTouch:+w<700});
 let list=cands??[B('cand_before',3),U(),B('cand_after',5)];
 await page.addInitScript(([t,r])=>{sessionStorage.setItem('calPilotCsrf','x');sessionStorage.setItem('calPilotRole',r);localStorage.setItem('beauessence-theme',t);},[theme,role]);
 await page.route('**/v1/**',async r=>{const u=new URL(r.request().url()).pathname;const j=x=>r.fulfill({json:x});
  if(u.endsWith('/me'))return j({actorId:'s',actorRole:role});
  if(u.endsWith('client-config'))return j({apiKey:'k',authDomain:'example.invalid',projectId:'p',appId:'a'});
  if(u.endsWith('/calendar/status'))return j({health:'healthy',activeSource:null,lastSuccessfulSyncAt:new Date(Date.now()-60e3).toISOString(),nextScheduledSyncAt:null,pendingCandidateCount:list.length,conflictCount:0,expiresAt:'2030-09-30T00:00:00.000Z'});
  if(u.endsWith('/calendar/candidates'))return j(list);
  if(u.endsWith('/availability'))return j({generatedAt:'2030-09-01T00:00:00.000Z',sourceVersion:1,blocks});
  if(u.endsWith('synthetic-patients'))return patients?j([{patientCode:'A17'}]):r.fulfill({status:503,json:{}});
  if(/calendar-(delivery|takeover)/.test(u))return j({items:[],truncated:false});
  if(/\/(reject|correct)$/.test(u)){ if(fail==='409')list=list.filter(c=>c.candidateId!==ID); if(fail==='hold')return; if(fail==='net')return r.abort(); if(fail)return r.fulfill({status:+fail,json:{}}); list=list.filter(c=>c.candidateId!==ID); return j({candidate:{},projection:null});}
  if(u.endsWith('/schedule'))return j({publishedVersion:1,publishedAt:'2030-01-01T00:00:00.000Z',schedule:initialState().schedule});
  if(u.endsWith('/bookings')&&r.request().method()==='POST'){ if(book==='hold')return; if(book==='unsure')return r.fulfill({status:500,json:{}}); await new Promise(d=>setTimeout(d,1500)); return r.fulfill({status:409,json:{error:{code:'SLOT_TAKEN',message:'這個時段剛被約走。'}}}); }
  if(u.endsWith('/bookings'))return j({appointments:[],range:'today'});
  if(u.endsWith('/slots'))return j({slots:['06:00','07:00'].map((t,i)=>({slotId:'s'+i,kind:'initial',startsAt:`2030-09-04T${t}:00.000Z`,available:true}))});
  return r.fulfill({status:404,json:{}});});
 await page.goto('http://127.0.0.1:3232/staff?calendarPilot=1&internalTestBooking=1');
 await page.waitForSelector(`[data-candidates] > li[data-candidate-id="${ID}"]`); await page.waitForTimeout(300);
 const ok=page.getByRole('button',{name:'我知道了'}); if(await ok.count())await ok.click();
 await page.evaluate(([t,z])=>{document.documentElement.dataset.theme=t;if(z!=='1')document.documentElement.style.fontSize=z*100+'%'},[theme,zoom]);
 const L={page,card:page.locator(`li[data-candidate-id="${ID}"]`),dlg:page.locator('dialog[open]')};
 L.ask=n=>L.card.getByRole('button',{name:n}).click(); L.b=n=>L.dlg.getByRole('button',{name:n,exact:true}).click();
 await L.card.scrollIntoViewIfNeeded(); if(act)await act(L); await page.waitForTimeout(350);
 await page.screenshot({path:`${dir}/${name}.png`});
 const m=await page.evaluate(()=>{const d=document.querySelector('dialog[open]');const o={page:document.documentElement.scrollWidth-innerWidth};if(d){const r=d.getBoundingClientRect();Object.assign(o,{l:r.left,t:r.top,b:innerHeight-r.bottom,w:r.width,spill:d.scrollWidth-d.clientWidth,scroll:d.scrollHeight-d.clientHeight});if(o.spill>0)o.wide=[...d.querySelectorAll('*')].filter(n=>n.getBoundingClientRect().right>r.right+1&&!n.closest('.cp-sr')).map(n=>n.tagName+'.'+n.className).slice(0,5)}return o});
 console.log(name,JSON.stringify(m)); await page.close();
}
const two=async l=>{await l.ask('客人預約');await l.b('已經建好了')};
await run('a-card',{},l=>l.page.evaluate(()=>document.querySelector('li[data-candidate-id=cand_unknown_001]').scrollIntoView({block:'center'})));
await run('b-guest1',{},l=>l.ask('客人預約'));
await run('b-guest1-notime',{cands:[U({startsAt:null,endsAt:null})]},l=>l.ask('客人預約'));
await run('b-guest1-full',{blocks:[{kind:'busy',displayLabel:'忙碌',startsAt:START,endsAt:END}]},l=>l.ask('客人預約'));
await run('b-guest1-synthetic',{patients:true},l=>l.ask('客人預約'));
await run('c-guest2',{},two);
await run('c-guest2-fail',{fail:'500'},async l=>{await two(l);await l.b('不採用這筆事件')});
await run('d-guest3',{},async l=>{await two(l);await l.b('不採用這筆事件')});
await run('d-guest3-409',{fail:'409'},async l=>{await two(l);await l.b('不採用這筆事件')});
await run('e-remind',{},async l=>{await two(l);await l.b('不採用這筆事件');await l.dlg.getByRole('button',{name:'刪好了'}).waitFor();await l.b('關閉');await l.page.locator('[data-remind]').scrollIntoViewIfNeeded()});
await run('e-remind-empty',{cands:[U()]},async l=>{await two(l);await l.b('不採用這筆事件');await l.dlg.getByRole('button',{name:'刪好了'}).waitFor();await l.b('關閉')});
await run('f-busy',{},l=>l.ask('忙碌'));
await run('f-busy-picked-time',{},async l=>{await l.ask('忙碌');await l.dlg.getByText('會議',{exact:true}).click();await l.b('改時間')});
await run('f-busy-notime',{cands:[U({startsAt:null,endsAt:null})]},l=>l.ask('忙碌'));
await run('f-busy-error',{},async l=>{await l.ask('忙碌');await l.b('設成忙碌時段')});
await run('g-none',{},l=>l.ask('都不是'));
await run('g-none-409',{fail:'409'},async l=>{await l.ask('都不是');await l.b('不採用這筆事件')});
await run('g-none-offline',{fail:'net'},async l=>{await l.ask('都不是');await l.b('不採用這筆事件')});
await run('h-correct',{patients:true},async l=>{await l.ask('客人預約');await l.b('補上資料')});
await run('i-workbench',{},async l=>{await l.ask('客人預約');await l.b('去建立預約');await l.page.locator('#booking-suggestion').waitFor();await l.page.waitForTimeout(500)});
// 建立預約送出去、還沒有結果就回來。
const book=async l=>{await l.ask('客人預約');await l.b('去建立預約');await l.page.locator('#booking-suggestion').waitFor();
 await l.page.locator('#booking-name').fill('王小美');await l.page.locator('#booking-phone').fill('0912345678');await l.page.locator('#booking-birth-month').fill('3');await l.page.locator('#booking-birth-day').fill('8');
 await l.page.locator('#booking-nationality [value="domestic"]').check();await l.page.locator('#booking-items [data-booking-item="service_snoring"]').check();await l.page.locator('#booking-notice-channel [value="front_desk"]').check();
 await l.page.locator('#booking-form button[type="submit"]').click();await l.page.waitForTimeout(250)};
const back=async l=>{await book(l);await l.page.goBack();await l.dlg.waitFor()};
await run('b-guest1-sending',{book:'hold'},back);
await run('b-guest1-unsure',{book:'unsure'},back);
await run('b-guest1-taken',{book:'taken'},async l=>{await back(l);await l.dlg.getByRole('button',{name:'去建立預約'}).waitFor()});
await run('c-guest2-sending',{fail:'hold'},async l=>{await two(l);await l.b('不採用這筆事件')});
await run('f-busy-sending',{fail:'hold'},async l=>{await l.ask('忙碌');await l.dlg.getByText('會議',{exact:true}).click();await l.b('設成忙碌時段')});
await run('g-none-sending',{fail:'hold'},async l=>{await l.ask('都不是');await l.b('不採用這筆事件')});
await b.close();
