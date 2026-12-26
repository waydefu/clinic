// 待審清單與確認框：node calendar-confirm.mjs <outdir> <寬> <高> [theme] [zoom]
// 在步驟單分支的工作目錄執行；網頁先用 TEST_ONLY_WEB_ENABLED=true WEB_ROOT=dist TEST_ONLY_WEB_PORT=3232 開好。
import { createRequire } from 'node:module'; import { mkdirSync } from 'node:fs';
const WT=process.cwd();
const { chromium } = createRequire(WT+'/package.json')('@playwright/test');
const [dir,w,h,theme='light',zoom='1'] = process.argv.slice(2); mkdirSync(dir,{recursive:true});
const b=await chromium.launch({executablePath:'/opt/pw-browsers/chromium'});
const base={sourceVersion:1,expectedVersion:0,validationErrors:[],createdAt:'2030-09-01T00:00:00.000Z',appointmentId:null,status:'pending'};
const at=(d,h,n=30)=>({startsAt:`2030-09-${String(d).padStart(2,'0')}T${String(h).padStart(2,'0')}:00:00.000Z`,endsAt:new Date(Date.UTC(2030,8,d,h,n)).toISOString()});
const list=[
 {...base,candidateId:'move',kind:'update_appointment',displayLabel:'診所預約',appointmentPatientName:'王小美',appointmentId:'a1',...at(10,6),before:{displayLabel:'診所預約',...at(9,2)}},
 {...base,candidateId:'long',kind:'update_appointment',displayLabel:'診所預約',appointmentPatientName:'陳大文',appointmentId:'a2',...at(12,6,60),before:{displayLabel:'診所預約',...at(11,2)}},
 {...base,candidateId:'unread',kind:'update_appointment',displayLabel:'診所預約',appointmentPatientName:'林怡君',appointmentId:'a3',...at(13,3),before:null},
 {...base,candidateId:'busy',kind:'create_block',displayLabel:'忙碌：會議',...at(16,3,60),before:null},
 {...base,candidateId:'why',kind:'invalid_format',displayLabel:'格式需修正',validationErrors:['title_format_invalid','busy_reason_unknown'],...at(17,3,30),before:null},
 {...base,candidateId:'why2',kind:'invalid_format',displayLabel:'格式需修正',validationErrors:['appointment_duration_invalid','appointment_outside_hours'],...at(18,3,60),before:null}];
const page=await b.newPage({viewport:{width:+w,height:+h},deviceScaleFactor:2,reducedMotion:'reduce'});
await page.addInitScript((t)=>{sessionStorage.setItem('calPilotCsrf','x');sessionStorage.setItem('calPilotRole','front_desk');localStorage.setItem('beauessence-theme',t);},theme);
await page.route('**/v1/**',async r=>{const u=new URL(r.request().url()).pathname;const j=x=>r.fulfill({json:x});
 if(u.endsWith('/me'))return j({actorId:'s',actorRole:'front_desk'});
 if(u.endsWith('client-config'))return j({apiKey:'k',authDomain:'example.invalid',projectId:'p',appId:'a'});
 if(u.endsWith('/calendar/status'))return j({health:'healthy',activeSource:null,lastSuccessfulSyncAt:new Date(Date.now()-60e3).toISOString(),nextScheduledSyncAt:null,pendingCandidateCount:list.length,conflictCount:0,expiresAt:'2030-09-30T00:00:00.000Z'});
 if(u.endsWith('/calendar/candidates'))return j(list);
 if(u.endsWith('/availability'))return j({generatedAt:'2030-09-01T00:00:00.000Z',sourceVersion:1,blocks:[]});
 if(u.endsWith('synthetic-patients'))return r.fulfill({status:503,json:{}});
 if(/calendar-(delivery|takeover)/.test(u))return j({items:[],truncated:false});
 return r.fulfill({status:404,json:{}});});
await page.goto('http://127.0.0.1:3232/staff?calendarPilot=1');
await page.waitForSelector('[data-candidates] > li'); await page.waitForTimeout(300);
await page.evaluate(([t,z])=>{document.documentElement.dataset.theme=t;if(z!=='1')document.documentElement.style.fontSize=z*100+'%'},[theme,zoom]);
await page.waitForTimeout(200);
await page.screenshot({path:`${dir}/list.png`,fullPage:true});
if(process.env.FC){await page.emulateMedia({forcedColors:'active'});await page.screenshot({path:`${dir}/list-fc.png`,fullPage:true});await page.emulateMedia({forcedColors:null});}
for(const [id,name,out] of [['move','採用 Google 的時間','use'],['move','保留診所的時間','keep'],['long','採用 Google 的時間','use-long'],['unread','採用 Google 的時間','use-unread'],['unread','保留診所的時間','keep-unread'],['busy','不新增忙碌時段','busy-no']]){
 await page.locator(`[data-candidate-id="${id}"]`).getByRole('button',{name}).click(); await page.waitForTimeout(150);
 await page.screenshot({path:`${dir}/${out}.png`}); 
 const d=await page.evaluate(()=>{const d=document.querySelector('dialog[open]');return [d.scrollWidth-d.clientWidth,d.scrollHeight-d.clientHeight]}); console.log(out,d.join());
 await page.keyboard.press('Escape');}
await b.close();
