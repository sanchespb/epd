// Run against a loopback vinext dev server. Network fixtures are isolated to this browser.
import assert from "node:assert/strict";
import {readFile,mkdir} from "node:fs/promises";
import {pathToFileURL} from "node:url";
import * as XLSX from "xlsx";
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE).href : "playwright");
const base=process.env.PORTAL_TEST_URL||"http://127.0.0.1:3012";
assert.match(base,/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_CHANNEL?{channel:process.env.PLAYWRIGHT_CHANNEL}:{})});
const context=await browser.newContext({acceptDownloads:true});
const page=await context.newPage();
const errors=[];page.on("pageerror",error=>errors.push(error.message));
const make=(number,flags={})=>({month:"2026-10",carrier:'ООО "ОЛЮС"',consignee:'ООО "Получатель"',number,containers:["FESU5461204"],deliveryDate:"23.10.2026",documentUrl:`https://example.test/${number}`,title1or2Signed:true,carrierTitle2Signed:false,consigneeTitle3Signed:false,carrierTitle4Signed:false,...flags});
const signed=make("signed",{carrierTitle2Signed:true,consigneeTitle3Signed:true,carrierTitle4Signed:true});
const duplicate=make("duplicate",{archiveReplacements:[2,3,4].map(title=>({title,number:signed.number,documentUrl:signed.documentUrl}))});
const pending=make("pending");
const trips=[{id:"1",month:"2026-10",carrier:pending.carrier,consignee:pending.consignee,client:"Клиент",container:"FESU5461204",actualDeliveryDate:"23.10.2026",etrnNumber:"signed",documentUrl:signed.documentUrl,title2Signed:true},{id:"2",month:"2026-10",carrier:pending.carrier,consignee:pending.consignee,client:"Клиент",container:"CIMU0225554",actualDeliveryDate:"24.10.2026",etrnNumber:null,documentUrl:null,title2Signed:false}];
const edoId="2BM-7734515704-771001001-201411210937449434253";
let releaseEdo;
const edoGate=new Promise(resolve=>{releaseEdo=resolve;});
await page.route("**/api/**",async route=>{
  const url=new URL(route.request().url());let result={};
  if(url.pathname==="/api/kontur/sync-counteragents"){
    await edoGate;
    return route.fulfill({contentType:"application/x-ndjson",body:JSON.stringify({type:"complete",result:{count:1,received:1,preserved:0,updatedAt:new Date().toISOString()}})+"\n"});
  }
  if(url.pathname==="/api/kontur/statistics")result={items:[signed,duplicate,pending],tmsTrips:trips,weekly:{currentWeek:"2026-12-07",previousWeek:"2026-11-30",previous:{capturedAt:"2026-11-30T00:00:00Z",items:[pending],tmsTrips:trips}}};
  else if(url.pathname==="/api/tms-status")result={configured:true,sources:{cargo:{available:true,updatedAt:new Date().toISOString()},auto:{available:true,updatedAt:new Date().toISOString()}}};
  else if(url.pathname==="/api/kontur/status")result={configured:true,connected:true,boxId:"test"};
  else if(url.pathname==="/api/trips/search")result={items:[{container:"FESU5461204",recordId:"1",recordCount:1,cargo:{"Клиент":"Клиент","Место доставки на склад":"Склад клиента"},auto:{"Номер автомашины":"Х934АН198","Номер прицепа":"АВ123478","Исполнитель":pending.carrier,"Грузополучатель":"Получатель","Типы грузовых единиц":"1x40HC","Плановая дата отправления":"2026-10-22T09:00:00Z"},transportMode:"container",truckOwnership:"Аренда",trailerOwnership:"Аренда"}]};
  else if(url.pathname==="/api/edo-options")result={parties:["client","consignee","carrier"].map(role=>({role,key:role,name:role==="client"?"Клиент":role==="carrier"?pending.carrier:"Получатель",selectedId:edoId,selectionSource:"manual",options:[{id:edoId,operator:"Диадок",boxId:"test",history:null}]}))};
  else if(url.pathname==="/api/edo-directory")result={parties:[{name:'ООО "Таглекс"',inn:"7734515704",kpp:"775050001",key:"taglex",selectedId:edoId,selectionSource:"manual",options:[{id:edoId,operator:"Диадок",boxId:"test",history:null}]}]};
  else if(url.pathname==="/api/kontur/signing-control")result={items:[],generatedAt:new Date().toISOString(),connected:true,source:"kontur"};
  else result={items:[],employees:[],parties:[]};
  await route.fulfill({json:result});
});
const output=new URL("../work/portal-ui-check/",import.meta.url);await mkdir(output,{recursive:true});
async function download(button,ext){
  const waiting=page.waitForEvent("download");await button.click();const file=await waiting;
  assert.equal(await file.failure(),null);assert.ok(file.suggestedFilename().endsWith(ext));
  const bytes=await readFile(await file.path());assert.ok(bytes.length>200);
  if(ext===".xlsx"){const book=XLSX.read(bytes,{type:"buffer"});assert.ok(book.SheetNames.length);return book;}
  assert.equal(bytes.subarray(0,5).toString(),"%PDF-");return bytes;
}
try{
  await page.goto(`${base}/statistics`);
  await page.getByText("Сравнение по контрагентам",{exact:false}).waitFor();
  const comparison=page.locator("details").filter({has:page.getByText("Сравнение по контрагентам",{exact:false})});
  assert.equal(await comparison.getAttribute("open"),null);
  await page.getByRole("button",{name:"ОЛЮС",exact:false}).click();
  assert.equal(await page.locator('a[href="https://example.test/pending"]').count(),1);
  assert.equal(await page.locator('a[href="https://example.test/signed"]').count(),1); // only archive replacement link, not an unsigned detail
  const book=await download(page.getByRole("button",{name:"Выгрузить неподписанные Т2",exact:false}),".xlsx");
  assert.equal(XLSX.utils.sheet_to_json(book.Sheets[book.SheetNames[0]]).length,1);
  assert.ok(book.SheetNames.includes("Перенести в архив"));
  await page.getByText("Сравнение по контрагентам",{exact:false}).click();
  await page.getByRole("button",{name:"Грузополучатели · титул 3",exact:true}).click();
  assert.equal(await page.locator("details").filter({has:page.getByText("Сравнение по контрагентам",{exact:false})}).getAttribute("open"),null);
  await page.getByRole("button",{name:"Backlog TMS",exact:true}).click();
  await download(page.getByRole("button",{name:"Выгрузить Excel с контейнерами",exact:true}),".xlsx");
  await download(page.getByRole("button",{name:"Скачать PDF",exact:true}),".pdf");
  await download(page.getByRole("button",{name:"Скачать динамику · Excel",exact:true}),".xlsx");
  await download(page.getByRole("button",{name:"Скачать сравнение · Excel",exact:true}),".xlsx");
  await page.getByText("Показать рейсы без ЭТрН",{exact:false}).click();
  assert.equal(await page.locator('a[href="https://example.test/signed"]').count(),0);
  for(const size of [320,768,1024,1440]){
    await page.setViewportSize({width:size,height:1000});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`Statistics overflow at ${size}`);
  }
  await page.setViewportSize({width:1440,height:1000});
  await page.screenshot({path:new URL("statistics.png",output).pathname.replace(/^\/(\w:)/,"$1"),fullPage:true});
  await page.goto(`${base}/workspace`);
  await page.getByRole("button",{name:"Найти перевозки",exact:false}).waitFor();
  await page.waitForFunction(()=>[...document.querySelectorAll("button")].some(button=>button.textContent.includes("Найти перевозки")&&!button.disabled));
  await page.getByLabel("TMS: Обновлено",{exact:true}).waitFor();
  await page.getByLabel("Контур: Обновлено",{exact:true}).waitFor();
  const settings=page.getByLabel("Настройки",{exact:true});
  assert.equal(await settings.evaluate(button=>getComputedStyle(button).borderRadius),"50%");
  await settings.click();
  assert.ok(await page.locator("#portal-settings").isVisible());
  await page.getByText("Личный вход TMS · если API недоступен",{exact:true}).click();
  await page.getByRole("button",{name:"Использовать личный вход",exact:true}).click();
  await page.getByLabel("Ваш логин TMS",{exact:true}).waitFor();
  for(const size of [320,768,1024,1440]){
    await page.setViewportSize({width:size,height:1000});
    const bounds=await page.locator("#portal-settings").boundingBox();
    assert.ok(bounds.x>=0&&bounds.x+bounds.width<=size+1,`Settings overflow at ${size}`);
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  }
  await page.screenshot({path:new URL("settings.png",output).pathname.replace(/^\/(\w:)/,"$1"),fullPage:true});
  await page.getByRole("button",{name:"Закрыть настройки",exact:true}).click();
  assert.ok(await settings.evaluate(button=>document.activeElement===button));
  await settings.click();
  await page.locator("#tms-login").focus();
  await page.keyboard.press("Escape");
  assert.ok(!(await page.locator("#portal-settings").isVisible()));
  const refreshEdo=page.getByRole("button",{name:"Обновить Контур",exact:true});
  assert.equal(await refreshEdo.evaluate(button=>getComputedStyle(button).borderRadius),"50%");
  await refreshEdo.click();
  await page.getByLabel("Контур: Обновляется",{exact:true}).waitFor();
  assert.ok(await refreshEdo.isDisabled());
  releaseEdo();
  await page.getByLabel("Контур: Обновлено",{exact:true}).waitFor();
  await page.locator("textarea").first().fill("FESU5461204");
  await page.getByRole("button",{name:"Найти перевозки",exact:false}).click();
  await page.getByRole("button",{name:"FESU5461204",exact:true}).waitFor();
  await page.getByLabel("Транспорт и тип владения").waitFor();
  const toast=page.getByLabel("Уведомление",{exact:true});
  await toast.waitFor();
  assert.ok((await toast.innerText()).includes("Найдено перевозок"));
  await toast.waitFor({state:"hidden",timeout:9000});
  await page.getByRole("button",{name:"Найти перевозки",exact:false}).click();
  await toast.waitFor();
  await toast.getByRole("button",{name:"Закрыть уведомление"}).click();
  await toast.waitFor({state:"hidden"});
  assert.ok((await page.getByLabel("Транспорт и тип владения").innerText()).includes("Аренда"));
  const searchBar=page.locator("section:has(> label > textarea)");
  for(const size of [320,768,1024,1440]){
    await page.setViewportSize({width:size,height:1000});
    await page.evaluate(async()=>{window.scrollTo(0,700);await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));});
    const bounds=await searchBar.boundingBox();
    assert.ok(bounds.y>=0&&bounds.y<=1,`Search must stay at the top at ${size}: ${bounds.y}`);
    const buttonBounds=await page.getByRole("button",{name:"Найти перевозки",exact:false}).boundingBox();
    assert.ok(buttonBounds.y>=0&&buttonBounds.y+buttonBounds.height<=1000);
    await page.evaluate(()=>window.scrollTo(0,0));
  }
  for(const size of [320,768,1024,1440]){await page.setViewportSize({width:size,height:1000});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`Trip card overflow at ${size}`);}
  await page.setViewportSize({width:1440,height:1000});
  await page.screenshot({path:new URL("workspace.png",output).pathname.replace(/^\/(\w:)/,"$1"),fullPage:true});
  await page.reload();
  await page.getByRole("button",{name:"FESU5461204",exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>JSON.parse(localStorage.getItem("agr-recent-containers"))),["FESU5461204"]);
  for(const route of ["workspace","forwarding-orders","control","edo-settings"]){
    await page.goto(`${base}/${route}`);await page.locator("main").waitFor();await page.waitForLoadState("networkidle");
    for(const size of [320,768,1024,1440]){await page.setViewportSize({width:size,height:1000});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),`${route} overflow at ${size}`);}
  }
  await page.getByRole("button",{name:"Показать всех",exact:false}).click();
  assert.ok(await page.getByText(edoId,{exact:true}).first().isVisible());
  assert.deepEqual(errors,[]);
  console.log("PASS: real PDF + 4 Excel downloads; unsigned-only details; duplicates; collapsed comparison; persisted searches; five pages at 320/768/1024/1440; full EDO ID; no browser errors.");
}catch(error){console.error((await page.locator("body").innerText()).slice(-3500));console.error("Browser errors:",errors);throw error;}finally{await browser.close();}
