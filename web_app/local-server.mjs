import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as XLSX from "xlsx";
import { syncTms, refreshTmsContainers, contractRowsToCatalog, generateTmsCaptcha, TmsCaptchaError } from "./tms-sync.mjs";
import { needsTmsRefresh } from "./tms-refresh-policy.mjs";
import { isTmsApiConfigured, resolveTmsCredentials } from "./tms-credentials.mjs";
import { konturDocumentUrl, logisticsIdFromCustomData, verifiedForwardingUrl } from "./kontur-document-links.mjs";
import { assertDraftTransferAllowed, draftMessageToPost, savedDraftDocument } from "./kontur-draft.mjs";
import { loadMonthlyDocuments } from "./statistics-pagination.mjs";
import {deliveredTrips,backlogTrips} from "./trip-statistics.mjs";
import { hasWeeklySnapshot, mondayKey, recordWeeklyStatistics } from "./statistics-weekly.mjs";
import { isCarrierTitle4Signed } from "./statistics-title4.mjs";
import { forwardingDirection } from "./kontur-document-direction.mjs";
import { isGeneratorStartupMessage } from "./generator-worker-protocol.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const appPackage = JSON.parse(fs.readFileSync(path.join(root,"package.json"),"utf8"));
const appBuild = process.env.APP_BUILD || process.env.GIT_COMMIT || spawnSync("git",["rev-parse","--short","HEAD"],{cwd:path.join(root,".."),encoding:"utf8"}).stdout?.trim() || "";
const localEnvFile = path.join(root,"..",".env");
if (fs.existsSync(localEnvFile) && typeof process.loadEnvFile === "function") process.loadEnvFile(localEnvFile);
const clientRoot = path.join(root, "dist", "client");
const vinextCli = path.join(root, "node_modules", "vinext", "dist", "cli.js");
const appPort = Number(process.env.APP_PORT || 3001);
const publicPort = Number(process.env.PORT || 3000);
const captchaDataUrl = image => {
  if(typeof image!=="string"||image.length>200_000||!/^<svg\b/i.test(image))throw new Error("TMS вернула неверное изображение капчи");
  return "data:image/svg+xml;base64,"+Buffer.from(image,"utf8").toString("base64");
};
const cacheRoot = path.join(root,"work","source-cache");
const tmsContainerChecksFile=path.join(cacheRoot,"container-refresh-checks.json");
let savedTmsContainerChecks={};
try {savedTmsContainerChecks=JSON.parse(fs.readFileSync(tmsContainerChecksFile,"utf8"));} catch {}
const tmsContainerChecks = new Map(Object.entries(savedTmsContainerChecks));
function markTmsContainersChecked(containers) {
  for(const container of containers)tmsContainerChecks.set(container,Date.now());
  fs.writeFileSync(tmsContainerChecksFile,JSON.stringify(Object.fromEntries(tmsContainerChecks)));
}
let tmsAutoIndex = {mtime:0,rows:new Map()};
function cachedAutoRows() {
  const file=path.join(cacheRoot,"auto.json");
  if(!fs.existsSync(file))return new Map();
  const mtime=fs.statSync(file).mtimeMs;
  if(mtime===tmsAutoIndex.mtime)return tmsAutoIndex.rows;
  const index=new Map();
  for(const row of JSON.parse(fs.readFileSync(file,"utf8"))){
    for(const container of String(row["Номера грузовых единиц"]||"").toUpperCase().match(/[A-Z]{4}\d{7}/g)||[]){
      if(!index.has(container))index.set(container,[]);
      index.get(container).push(row);
    }
  }
  tmsAutoIndex={mtime,rows:index};
  return index;
}
async function ensureCurrentTms(containers,{strict=false}={}) {
  const index=cachedAutoRows();
  const requested=[...new Set((containers||[]).map(value=>String(value||"").trim().toUpperCase()).filter(value=>/^[A-Z]{4}\d{7}$/.test(value)))];
  const stale=requested.filter(container=>(index.get(container)||[]).some(row=>needsTmsRefresh(row,tmsContainerChecks.get(container))));
  const checkedAt=()=>Object.fromEntries(requested.filter(container=>tmsContainerChecks.has(container)).map(container=>[container,new Date(tmsContainerChecks.get(container)).toISOString()]));
  if(!stale.length)return {refreshed:[],checkedAt:checkedAt()};
  try {
    const credentials=resolveTmsCredentials({mode:"api"});
    const result=await refreshTmsContainers({...credentials,cacheDir:cacheRoot,containers:stale});
    if(stale.some(container=>!result.refreshedContainers?.includes(container)))throw new Error("TMS не вернула все запрошенные записи ТТН/CMR");
    markTmsContainersChecked(stale);
    restartGeneratorWorker();
    return {refreshed:stale,checkedAt:checkedAt()};
  } catch(error) {
    const message=`Не удалось проверить актуальность ТТН/CMR для ${stale.join(", ")}: ${error.message}`;
    if(strict)throw new Error(message);
    return {refreshed:[],checkedAt:checkedAt(),warning:message};
  }
}
const konturTokenFile = path.join(root,"work","kontur-tokens.json");
const referenceRoot = process.env.AGR_REFERENCES_DIR || path.join(root,"..","data","references");
const forwardingLinks = JSON.parse(fs.readFileSync(path.join(root,"forwarding-logistics-links.json"),"utf8"));
const manualCorrectionsFile = path.join(referenceRoot,"manual-document-corrections.json");
const manualCorrectionKeys = new Set(["contract_number","contract_date","owner_inn","phone","driver_name","driver_phone","driver_license","loading","delivery","name","inn"]);
const loadManualCorrections=()=>{try{const data=JSON.parse(fs.readFileSync(manualCorrectionsFile,"utf8"));return data&&typeof data==="object"&&!Array.isArray(data)?data:{};}catch{return {};}};
const saveManualCorrections=(entries)=>{
  if(!Array.isArray(entries)||!entries.length)return;
  const data=loadManualCorrections();
  for(const entry of entries){
    const scope=String(entry.scope||"").trim(),key=String(entry.key||"").trim(),value=String(entry.value||"").trim();
    if(!/^(?:vehicle|party|driver|container):[^\r\n]{1,150}$/.test(scope)||!manualCorrectionKeys.has(key)||!value||value.length>1000)continue;
    if(!Object.hasOwn(data,scope))data[scope]={};
    data[scope][key]=value;
  }
  fs.mkdirSync(referenceRoot,{recursive:true});
  const temporary=`${manualCorrectionsFile}.${randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(temporary,JSON.stringify(data,null,2)+"\n",{encoding:"utf8",mode:0o600});
  fs.renameSync(temporary,manualCorrectionsFile);
};
const konturIdentityUrl = "https://identity.kontur.ru";
const diadocApiUrl = process.env.KONTUR_DIADOC_API_URL || "https://diadoc-api.kontur.ru";
const konturScopes = process.env.KONTUR_SCOPES || "openid profile email offline_access kl.public.api kl.transportations.orders.public.api Diadoc.PublicAPI";

const konturConfig = () => ({
  clientId: process.env.KONTUR_CLIENT_ID || "",
  clientSecret: process.env.KONTUR_CLIENT_SECRET || "",
  redirectUri: process.env.KONTUR_REDIRECT_URI || "",
  boxId: process.env.KONTUR_LOGISTICS_BOX_ID || "",
});
const requestCookies = (request) => Object.fromEntries(String(request.headers.cookie||"").split(";").map(item=>item.trim().split(/=(.*)/s)).filter(([key])=>key).map(([key,value])=>[key,decodeURIComponent(value||"")]));
const konturStateCookie = (state,maxAge=600) => {
  const secure=konturConfig().redirectUri.startsWith("https://")?"; Secure":"";
  return `kontur_oauth_state=${encodeURIComponent(state)}; Path=/api/kontur; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
};
function loadKonturTokens() {
  if (!fs.existsSync(konturTokenFile)) return null;
  try { return JSON.parse(fs.readFileSync(konturTokenFile,"utf8")); } catch { return null; }
}
function konturUserInfo(tokens) {
  try {
    const payload=String(tokens?.id_token||"").split(".")[1];
    if(!payload)return null;
    const normalized=payload.replaceAll("-","+").replaceAll("_","/").padEnd(Math.ceil(payload.length/4)*4,"=");
    const claims=JSON.parse(Buffer.from(normalized,"base64").toString("utf8"));
    return {name:claims.name||[claims.family_name,claims.given_name,claims.middle_name].filter(Boolean).join(" ")||claims.preferred_username||"Пользователь Контур",email:claims.email||"",username:claims.preferred_username||""};
  } catch { return null; }
}
const konturPermissionLabels=()=>{
  const scopes=new Set(konturScopes.split(/\s+/).filter(Boolean));
  return [
    scopes.has("Diadoc.PublicAPI")&&"Диадок API",
    scopes.has("kl.public.api")&&"Контур.Логистика",
    scopes.has("kl.transportations.orders.public.api")&&"Заявки перевозчику",
  ].filter(Boolean);
};
const konturReturnCookie=(returnTo,maxAge=600)=>{const secure=konturConfig().redirectUri.startsWith("https://")?"; Secure":"";return `kontur_return_to=${encodeURIComponent(returnTo)}; Path=/api/kontur; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;};
function saveKonturTokens(tokens) {
  fs.mkdirSync(path.dirname(konturTokenFile),{recursive:true});
  fs.writeFileSync(konturTokenFile,JSON.stringify(tokens),{encoding:"utf8",mode:0o600});
  try { fs.chmodSync(konturTokenFile,0o600); } catch { /* Windows does not support POSIX modes */ }
}
async function exchangeKonturToken(parameters,{persist=true}={}) {
  const config=konturConfig();
  const response=await fetch(`${konturIdentityUrl}/connect/token`,{
    method:"POST",
    headers:{"Content-Type":"application/x-www-form-urlencoded","Accept":"application/json"},
    body:new URLSearchParams({...parameters,client_id:config.clientId,client_secret:config.clientSecret}),
    signal:AbortSignal.timeout(30_000),
  });
  const text=await response.text();
  let result; try { result=JSON.parse(text); } catch { result={error_description:text}; }
  if(!response.ok||!result.access_token) throw new Error(result.error_description||result.error||`Контур вернул HTTP ${response.status}`);
  // Preserve a rotated refresh token only while refreshing the same session.
  // A new user login must never inherit credentials from the previous account.
  const previous=parameters.grant_type==="refresh_token"?(loadKonturTokens()||{}):{};
  const tokens={...previous,...result,expires_at:Date.now()+Number(result.expires_in||3600)*1000};
  if(persist)saveKonturTokens(tokens);
  return tokens;
}
async function getKonturAccessToken() {
  const tokens=loadKonturTokens();
  if(!tokens?.access_token) throw new Error("Сначала подключите учётную запись Контур");
  if(Number(tokens.expires_at||0)>Date.now()+60_000) return tokens.access_token;
  if(!tokens.refresh_token) throw new Error("Сеанс Контур истёк. Выполните вход повторно");
  const refreshed=await exchangeKonturToken({grant_type:"refresh_token",refresh_token:tokens.refresh_token});
  return refreshed.access_token;
}
async function verifyKonturBox(accessToken) {
  const config=konturConfig();
  const response=await fetch(`${diadocApiUrl}/GetMyOrganizations`,{headers:{Authorization:`Bearer ${accessToken}`,"Accept":"application/json"},signal:AbortSignal.timeout(30_000)});
  const text=await response.text(); let result; try{result=JSON.parse(text);}catch{result={};}
  if(!response.ok) throw new Error(result.message||`Не удалось проверить ящик Контур: HTTP ${response.status}`);
  const boxes=(result.Organizations||[]).flatMap(organization=>organization.Boxes||[]);
  const expected=config.boxId.toLowerCase().replace(/@diadoc\.ru$/,"").replaceAll("-","");
  const hasAccess=boxes.some(box=>[box.BoxIdGuid,box.BoxId].some(value=>String(value||"").toLowerCase().replace(/@diadoc\.ru$/,"").replaceAll("-","")===expected));
  if(!hasAccess) throw new Error("У пользователя нет доступа к указанному ящику Таглекс");
}
const konturDocumentFormat = (kind) => kind === "order"
  ? {TypeNamedId:"LogisticsOrderRequest",Function:"default",Version:"zakzvper_05_01_01"}
  : kind === "forwarding"
  ? {TypeNamedId:"LogisticsForwardingOrder",Function:"default",Version:"kl_porek_wt3_05_02_01"}
  : {TypeNamedId:"LogisticsWaybill",Function:"reception",Version:"kl_trn_mt_05_01"};
const konturDraftJobs=new Map();
const setKonturDraftJob=(id,patch)=>konturDraftJobs.set(id,{...konturDraftJobs.get(id),...patch,updatedAt:Date.now()});
async function createKonturDraft(jobId,payload){
  try {
    const config=konturConfig(); const format=konturDocumentFormat(payload.kind);
    setKonturDraftJob(jobId,{state:"working",phase:"authorization",message:"Получаем действующий токен Контур"});
    const accessToken=await getKonturAccessToken();
    const operationId=randomBytes(16).toString("hex");
    const requestBody=JSON.stringify(draftMessageToPost({fromBoxId:config.boxId,recipientBoxId:payload.recipientBoxId,kind:payload.kind,content:payload.content,format}));
    const deadline=Date.now()+90_000; let apiResponse; let result={}; let attempt=0;
    while(Date.now()<deadline){
      attempt++;
      setKonturDraftJob(jobId,{phase:"post-message",message:attempt===1?"XML передан в Диадок. Ожидаем создание черновика":`Диадок продолжает обработку. Проверка № ${attempt}`});
      try {
        apiResponse=await fetch(`${diadocApiUrl}/V3/PostMessage?operationId=${operationId}`,{
          method:"POST",headers:{Authorization:`Bearer ${accessToken}`,"Content-Type":"application/json; charset=utf-8","Accept":"application/json"},
          body:requestBody,signal:AbortSignal.timeout(Math.min(30_000,Math.max(1_000,deadline-Date.now())))
        });
      } catch(error) {
        if(error?.name!=="TimeoutError"||Date.now()>=deadline) throw error;
        setKonturDraftJob(jobId,{message:"Диадок пока не ответил. Повторяем безопасно с тем же номером операции"});
        continue;
      }
      if(apiResponse.status===204){
        const retryAfter=Math.max(1,Number.parseInt(apiResponse.headers.get("retry-after")||"2",10)||2);
        setKonturDraftJob(jobId,{message:`Диадок обрабатывает документ. Следующая проверка через ${retryAfter} сек.`});
        await new Promise(resolve=>setTimeout(resolve,Math.min(retryAfter*1_000,Math.max(0,deadline-Date.now()))));
        continue;
      }
      const text=await apiResponse.text(); try{result=JSON.parse(text);}catch{result={message:text};}
      if(!apiResponse.ok) throw new Error(result.message||result.error_description||result.error||`Диадок вернул HTTP ${apiResponse.status}`);
      break;
    }
    if(!apiResponse||apiResponse.status===204) throw new Error("Диадок продолжает обрабатывать черновик дольше 90 секунд. Повторите передачу позднее.");
    const document=savedDraftDocument(result,payload.kind==="forwarding"?payload.recipientBoxId:"");
    setKonturDraftJob(jobId,{state:"saved",phase:"complete",message:"Черновик создан",messageId:result.MessageId||null,entityId:document?.EntityId||null});
  } catch(error) {
    const message=error?.name==="TimeoutError"?"Контур не ответил за 90 секунд. Проверьте доступность API и повторите передачу":error.message||"Не удалось создать черновик в Контуре";
    setKonturDraftJob(jobId,{state:"error",phase:"failed",message});
  }
}

const xmlDecode=value=>String(value||"").replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&amp;/g,"&");
const xmlEscape=value=>String(value??"").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&apos;");
const xmlAttribute=(xml,name)=>{const match=String(xml||"").match(new RegExp(`${name}=["']([^"']*)["']`,"i"));return xmlDecode(match?.[1]||"").trim();};
const xmlSection=(xml,tag)=>{const match=String(xml||"").match(new RegExp(`<${tag}(?=\\s|/?>)[^>]*>[\\s\\S]*?<\\/${tag}>|<${tag}(?=\\s|/?>)[^>]*/>`,"i"));return match?.[0]||"";};
const xmlParty=(xml,tag)=>xmlAttribute(xmlSection(xml,tag),"НаимОрг")||"Не указано";
const forwardingServiceCost=xml=>{
  const source=String(xml||"");
  const names=["ОбщСтУсл","TotalServiceCost","СтоимУслуг","СтУслуг","СтУслЭксп","СуммаУслуг","ServiceCost","ServicePrice","Cost"];
  for(const name of names){const value=xmlAttribute(source,name);if(value)return value;}
  const labeled=source.match(/(?:Стоимость|стоимость)[^<>="']{0,80}[=:]\s*["']?([\d\s]+(?:[.,]\d{1,2})?)/u);
  return labeled?.[1]?.trim()||"";
};
const ticksToDate=ticks=>{if(!ticks)return null;const value=Number(ticks);return Number.isFinite(value)?new Date(value/10_000-62135596800000):null;};
const documentDate=value=>{const match=String(value||"").match(/^(\d{2})\.(\d{2})\.(\d{4})$/);return match?new Date(`${match[3]}-${match[2]}-${match[1]}T00:00:00+03:00`):null;};
const epdDateTime=value=>{const source=String(value||"");const match=source.match(/^(\d{2})\.(\d{2})\.(\d{4})(T.*)$/);return new Date(match?`${match[3]}-${match[2]}-${match[1]}${match[4]}`:source);};
const addHours=(date,hours)=>date?new Date(date.getTime()+hours*3_600_000):null;
const describeDelay=date=>{if(!date)return {status:"waiting",text:"Контрольная дата не определена"};const hours=(Date.now()-date.getTime())/3_600_000;if(hours>0)return {status:"overdue",text:hours>=48?`Просрочено на ${Math.floor(hours/24)} дн.`:`Просрочено на ${Math.max(1,Math.floor(hours))} ч.`};if(hours>-24)return {status:"dueSoon",text:"Срок в течение суток"};return {status:"waiting",text:`Осталось ${Math.max(1,Math.ceil(-hours/24))} дн.`};};
const mapLimit=async(items,limit,handler)=>{const result=new Array(items.length);let cursor=0;await Promise.all(Array.from({length:Math.min(limit,items.length)},async()=>{while(cursor<items.length){const index=cursor++;result[index]=await handler(items[index],index);}}));return result;};
async function diadocJson(pathname,accessToken,options={}){
  const response=await fetch(`${diadocApiUrl}${pathname}`,{...options,headers:{Authorization:`Bearer ${accessToken}`,Accept:"application/json; charset=utf-8",...(options.body?{"Content-Type":"application/json; charset=utf-8"}:{}),...options.headers},signal:AbortSignal.timeout(45_000)});
  const text=await response.text();let result={};try{result=JSON.parse(text);}catch{result={message:text};}
  if(!response.ok)throw new Error(result.message||result.error_description||result.error||`Диадок вернул HTTP ${response.status}`);return result;
}
const isCompleteGarAddress=(address,result)=>{
  if(!result?.FiasId||!result?.RegionCode)return false;
  const needsHouse=/(?:^|[\s,])(?:д(?:ом)?|вл(?:адение)?|стр(?:оение)?)\.?\s*(?:№\s*)?\d/iu.test(address);
  const needsStreet=/(?:^|[\s,])(?:ул(?:ица)?|ш(?:оссе)?|пр-кт|проспект|проезд|пер(?:еулок)?)\.?\s/iu.test(address);
  const hasHouse=Boolean(result.Garhouse?.Number);
  const hasStreet=Boolean(result.Street?.Name||result.PlanningStructure?.Name);
  return (!needsHouse||hasHouse)&&(!needsStreet||hasStreet);
};
async function resolveGarAddress(address){
  const key=normalizeAddressKey(address);if(!key)return null;
  const cache=loadGarAddressCache();
  if(Object.hasOwn(cache,key)){
    if(isCompleteGarAddress(address,cache[key]))return cache[key];
    delete cache[key];
  }
  try{
    const accessToken=await getKonturAccessToken();
    const result=await diadocJson(`/V1/ParseGarAddress?address=${encodeURIComponent(address)}&isAdministrativeDivision=false`,accessToken);
    const resolved=isCompleteGarAddress(address,result)?result:null;
    cache[key]=resolved;saveGarAddressCache();return resolved;
  }catch{return null;}
}
async function diadocEntityText(accessToken,boxId,messageId,entityId){
  const response=await fetch(`${diadocApiUrl}/V4/GetEntityContent?boxId=${encodeURIComponent(boxId)}&messageId=${encodeURIComponent(messageId)}&entityId=${encodeURIComponent(entityId)}`,{headers:{Authorization:`Bearer ${accessToken}`},signal:AbortSignal.timeout(45_000)});
  if(!response.ok)throw new Error(`Не удалось прочитать титул: HTTP ${response.status}`);const bytes=Buffer.from(await response.arrayBuffer());
  const head=bytes.subarray(0,200).toString("ascii").toLowerCase();const encoding=head.includes("windows-1251")?"windows-1251":"utf-8";return new TextDecoder(encoding).decode(bytes);
}
const diadocId=value=>{const text=String(value||"");if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text))throw new Error("Некорректный идентификатор документа");return text;};
async function diadocEntityBytes(accessToken,boxId,messageId,entityId){
  const result=await fetch(`${diadocApiUrl}/V4/GetEntityContent?boxId=${encodeURIComponent(boxId)}&messageId=${encodeURIComponent(messageId)}&entityId=${encodeURIComponent(entityId)}`,{headers:{Authorization:`Bearer ${accessToken}`},signal:AbortSignal.timeout(45_000)});
  if(!result.ok)throw new Error(`Не удалось получить титул для подписи: HTTP ${result.status}`);
  const bytes=Buffer.from(await result.arrayBuffer());if(!bytes.length||bytes.length>2_000_000)throw new Error("Некорректный размер титула для подписи");return bytes;
}
async function signableTitle(accessToken,boxId,messageId,entityId){
  const [actions,flowResult]=await Promise.all([
    diadocJson(`/GetDocumentActions?boxId=${encodeURIComponent(boxId)}&messageId=${encodeURIComponent(messageId)}&entityId=${encodeURIComponent(entityId)}`,accessToken),
    diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:[{DocumentId:{MessageId:messageId,EntityId:entityId}}]})}),
  ]);
  const flow=flowResult.Documents?.[0];if(!flow||flow.DocumentInfo?.IsDeleted)throw new Error("Документ больше недоступен в Контуре");
  const action=(actions.Actions||[]).find(item=>(item.Type===61||item.Type==="SignParticipantTitle")&&Number.isInteger(Number(item.Payload?.SignParticipantTitle?.TitleIndex)));
  if(!action)return null;
  const titleIndex=Number(action.Payload.SignParticipantTitle.TitleIndex);
  const title=(flow.Docflow?.Titles||[]).find(item=>Number(item.TitleIndex)===titleIndex);
  const titleEntityId=title?.Version?.EntityId;
  if(!titleEntityId||title.AuthorSigning?.IsFinished===true)throw new Error("Титул для подписи не найден или уже подписан");
  return {titleIndex,titleEntityId,documentType:flow.DocumentInfo?.DocumentType?.TypeNamedId||""};
}
const csvCell=value=>{const text=String(value??"");return /[;"\r\n]/.test(text)?`"${text.replaceAll('"','""')}"`:text;};
const parseSemicolonCsv=text=>{const records=[];let record=[],cell="",quoted=false;const source=String(text||"").replace(/^\uFEFF/,"");for(let index=0;index<source.length;index++){const char=source[index];if(quoted){if(char==='"'&&source[index+1]==='"'){cell+='"';index++;}else if(char==='"')quoted=false;else cell+=char;}else if(char==='"')quoted=true;else if(char===';'){record.push(cell);cell="";}else if(char==='\n'){record.push(cell.replace(/\r$/, ""));records.push(record);record=[];cell="";}else cell+=char;}if(cell||record.length){record.push(cell.replace(/\r$/, ""));records.push(record);}const headers=records.shift()||[];return records.filter(row=>row.some(Boolean)).map(row=>Object.fromEntries(headers.map((header,index)=>[header,row[index]||""])));};
async function syncKonturCounteragents(onProgress=()=>{}){
  onProgress({phase:"authorization",progress:5,message:"Проверяем подключение к Диадоку"});
  const accessToken=await getKonturAccessToken();const {boxId}=konturConfig();const counteragents=[];let afterIndexKey="";
  for(let page=0;page<100;page++){
    const suffix=afterIndexKey?`&afterIndexKey=${encodeURIComponent(afterIndexKey)}`:"";
    const result=await diadocJson(`/V3/GetCounteragents?myBoxId=${encodeURIComponent(boxId)}${suffix}`,accessToken);
    const portion=result.Counteragents||[];counteragents.push(...portion);const total=Math.max(counteragents.length,Number(result.TotalCount||0));onProgress({phase:"loading",progress:total?Math.min(90,10+Math.round(counteragents.length/total*80)):10,message:`Получено ${counteragents.length.toLocaleString("ru-RU")} из ${total.toLocaleString("ru-RU")} контрагентов`,count:counteragents.length,total});
    if(portion.length<100)break;afterIndexKey=portion.at(-1)?.IndexKey||"";if(!afterIndexKey)break;
  }
  const headers=["Название организации","ИНН","КПП","Идентификатор участника ЭДО","Статус","Дата изменения статуса","Группа","Дата ликвидации контрагента","Организация работает в тестовом режиме","ID организации","ID ящика"];
  const apiRows=counteragents.map(item=>{const organization=item.Organization||{};return [organization.FullName||organization.ShortName,organization.Inn,organization.Kpp,organization.FnsParticipantId,item.CounteragentStatus||item.Status,item.LastEventTimestamp,item.CounteragentGroupId,organization.IsActive&&!organization.LiquidationDate?"Действующая организация":organization.LiquidationDate||"Ликвидирована",organization.IsTest?"Да":"Нет",organization.OrgIdGuid||organization.OrgId,organization.Boxes?.[0]?.BoxIdGuid||organization.Boxes?.[0]?.BoxId];});
  if(!apiRows.length)throw new Error("Диадок вернул пустой список контрагентов");
  const target=sourceFiles.edo();const merged=new Map();
  if(fs.existsSync(target)){for(const item of parseSemicolonCsv(fs.readFileSync(target,"utf8"))){const row=headers.map(header=>item[header]||"");const key=item["Идентификатор участника ЭДО"]||`${item["ИНН"]}|${item["КПП"]}|${item["ID ящика"]}`;if(key)merged.set(key,row);}}
  for(const row of apiRows){const key=row[3]||`${row[1]}|${row[2]}|${row[10]}`;if(key)merged.set(key,row);}
  const rows=[...merged.values()];onProgress({phase:"saving",progress:95,message:"Сохраняем и применяем обновлённый справочник"});fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,"\uFEFF"+[headers,...rows].map(row=>row.map(csvCell).join(";")).join("\r\n"),"utf8");restartGeneratorWorker();onProgress({phase:"complete",progress:100,message:`Справочник обновлён: ${rows.length.toLocaleString("ru-RU")} строк`});
  return {count:rows.length,received:apiRows.length,preserved:rows.length-apiRows.length,updatedAt:new Date().toISOString()};
}
let counteragentSyncPromise=null;
const runCounteragentSync=onProgress=>{if(!counteragentSyncPromise)counteragentSyncPromise=syncKonturCounteragents(onProgress).finally(()=>{counteragentSyncPromise=null;});return counteragentSyncPromise;};
let signingControlCache={expiresAt:0,value:null};
let forwardingOrdersCache={expiresAt:0,value:null};
const statisticsCache=new Map();
import {timingEvidence,buildTimings} from "./timings.mjs";
import {moscowStamp,completedSigningDates,signedTitles,evidenceForSigning} from "./signing-dates.mjs";
const signingFile=path.join(cacheRoot,"signing-completed-v2.json");
const statisticsLatestFile=path.join(cacheRoot,"statistics-latest.json");
const weeklyStatisticsFile=path.join(cacheRoot,"statistics-weekly.json");
let statisticsLatest=null,statisticsRefreshPromise=null,statisticsRefreshError="",statisticsRefreshAttempt=0;
try{const saved=JSON.parse(fs.readFileSync(statisticsLatestFile,"utf8"));if(saved.statisticsVersion===12&&Array.isArray(saved.items)&&Array.isArray(saved.tmsTrips)&&saved.items.every(item=>typeof item.carrierTitle4Signed==="boolean"))statisticsLatest=saved;}catch{}
const startStatisticsRefresh=()=>{
  if(statisticsRefreshPromise)return;
  statisticsRefreshAttempt=Date.now();statisticsRefreshError="";
  statisticsRefreshPromise=loadDocumentStatistics("all",true).then(value=>{
    fs.mkdirSync(cacheRoot,{recursive:true});
    const {signing,...snapshot}=value;
    if(signing){
      fs.writeFileSync(signingFile+".tmp",JSON.stringify({rows:signing,updated:value.generatedAt,tmsTrips:value.tmsTrips,tmsUpdated:value.generatedAt}));
      fs.renameSync(signingFile+".tmp",signingFile);
      value=snapshot;
    }
    fs.writeFileSync(`${statisticsLatestFile}.tmp`,JSON.stringify(value));
    fs.renameSync(`${statisticsLatestFile}.tmp`,statisticsLatestFile);
    statisticsLatest=value;
  }).catch(error=>{statisticsRefreshError=error.message||"Не удалось обновить статистику";console.error("Statistics refresh:",statisticsRefreshError);}).finally(()=>{statisticsRefreshPromise=null;});
};
const ensureMondayStatisticsSnapshot=()=>{
  if(hasWeeklySnapshot(weeklyStatisticsFile)||statisticsRefreshPromise||Date.now()-statisticsRefreshAttempt<5*60_000)return;
  startStatisticsRefresh();
};
const loadTmsRows=()=>{
  const source=path.join(cacheRoot,"auto.json");
  if(!fs.existsSync(source))throw new Error("Обновите данные ТТН/CMR TMS");
  return JSON.parse(fs.readFileSync(source,"utf8"));
};
async function loadDocumentStatistics(month,force=false){
  const currentMonth=new Intl.DateTimeFormat("sv-SE",{year:"numeric",month:"2-digit",timeZone:"Europe/Moscow"}).format(new Date());
  if(month!=="all"&&(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month<"2026-09"||month>currentMonth))throw new Error("Некорректный отчётный месяц");
  const cacheKey=`etrn-monthly-v8:${mondayKey()}:${month}`;const cached=statisticsCache.get(cacheKey);if(!force&&cached?.expiresAt>Date.now())return cached.value;
  const config=konturConfig(),accessToken=await getKonturAccessToken();
  const documents=await loadMonthlyDocuments("2026-09",currentMonth,({fromDocumentDate,toDocumentDate,afterIndexKey})=>{
    const body={DocumentTypeNamedIds:["LogisticsWaybill"],DocumentCategory:"Any",FromDocumentDate:fromDocumentDate,ToDocumentDate:toDocumentDate,SortDirection:"Descending",Count:100,...(afterIndexKey?{AfterIndexKey:afterIndexKey}:{})};
    return diadocJson(`/V4/GetDocuments?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify(body)});
  });
  const unique=[];const seen=new Set();for(const document of documents){const key=`${document.MessageId}:${document.EntityId}`;if(!document.IsDeleted&&!seen.has(key)){seen.add(key);unique.push(document);}}
  const docflows=[],boxesById=new Map();for(let offset=0;offset<unique.length;offset+=100){const part=unique.slice(offset,offset+100);const response=await diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:part.map(item=>({DocumentId:{MessageId:item.MessageId,EntityId:item.EntityId}}))})});docflows.push(...(response.Documents||[]));for(const box of response.ReferenceData?.Boxes||[]){const name=box.OrganizationFullName||box.OrganizationShortName||box.BoxTitle;if(box.BoxId&&name)boxesById.set(String(box.BoxId).toLowerCase(),name);}}
  const flowById=new Map(docflows.map(item=>[`${item.DocumentId?.MessageId}:${item.DocumentId?.EntityId}`,item]));
  const participantBoxIds=new Set(unique.map(item=>item.CounteragentBoxId).filter(Boolean));for(const flow of docflows)for(const title of flow.Docflow?.Titles||[])if(title.Author?.BoxId&&!title.Author.IsCurrentBox)participantBoxIds.add(title.Author.BoxId);for(const f of docflows)for(const p of f.Docflow?.Titles?.[0]?.ParticipantDocflows||[])if(p.Participant?.BoxId)participantBoxIds.add(p.Participant.BoxId);
  await mapLimit([...participantBoxIds],8,async boxId=>{const key=String(boxId).toLowerCase();if(boxesById.has(key))return;try{const box=await diadocJson(`/GetBox?boxId=${encodeURIComponent(boxId)}`,accessToken);const name=box.Organization?.FullName||box.Organization?.ShortName||box.Title;if(name)boxesById.set(key,name);}catch{}});
  const items=await mapLimit(unique,8,async document=>{const flow=flowById.get(`${document.MessageId}:${document.EntityId}`);if(flow?.DocumentInfo?.IsDeleted)return null;const customData=Object.fromEntries((document.CustomData||[]).map(item=>[item.Key,item.Value]));let xml="";try{xml=await diadocEntityText(accessToken,config.boxId,document.MessageId,document.EntityId);}catch{}const deliveryDate=epdDateTime(xmlAttribute(xml,"ДатВрДостГр")||xmlAttribute(xml,"DeliveryDateTime")),deliveryTimestamp=deliveryDate.getTime();const titles=flow?.Docflow?.Titles||[],title1=titles.find(title=>Number(title.TitleIndex)===0),title2=titles.find(title=>Number(title.TitleIndex)===1),title3=titles.find(title=>Number(title.TitleIndex)===2),title1or2Signed=title1?.AuthorSigning?.IsFinished===true||title2?.AuthorSigning?.IsFinished===true,title2Signed=title2?.AuthorSigning?.IsFinished===true,isReception=String(customData["kl-func"]||"").toLowerCase()==="reception",title3Signed=title3?.AuthorSigning?.IsFinished===true||(isReception&&title1?.AuthorSigning?.IsFinished===true);let title2Xml="";const title2EntityId=title2?.Version?.EntityId;if(title2EntityId&&title2EntityId!==document.EntityId){try{title2Xml=await diadocEntityText(accessToken,config.boxId,document.MessageId,title2EntityId);}catch{}}const firstParty=(source,...tags)=>tags.map(tag=>xmlParty(source,tag)).find(value=>value!=="Не указано")||"";const carrier=firstParty(title2Xml,"СвПер","СвИсп")||boxesById.get(String(title2?.Author?.BoxId||"").toLowerCase())||firstParty(xml,"СвПер","СвИсп")||"Не указано",consignee=boxesById.get(String(title3?.Author?.BoxId||"").toLowerCase())||firstParty(xml,"СвГП")||"Не указано";const rawDate=document.DocumentDate||document.CreationTimestamp||"";const match=String(rawDate).match(/^(\d{2})\.(\d{2})\.(\d{4})/);const parsed=match?new Date(`${match[3]}-${match[2]}-${match[1]}T00:00:00+03:00`):new Date(rawDate);const month=Number.isNaN(parsed.getTime())?"Не определён":`${parsed.getFullYear()}-${String(parsed.getMonth()+1).padStart(2,"0")}`;const containers=[...new Set(String(xml).match(/[A-Z]{4}\d{7}/g)||[])];const orderParty=xmlSection(xml,"СвЗак");
    const signingClient={
      name:xmlAttribute(orderParty,"НаимОрг"),
      inn:xmlAttribute(orderParty,"ИННЮЛ")||xmlAttribute(orderParty,"ИННФЛ"),
    };
    return {signingClient,forwardDates:document.Function==="fwd"?Object.fromEntries(["ДатИнфГО","ВрИнфГО","ДатФайлИнфГО","ВрФайлИнфГО","ДатИнфПрвПрием"].map(k=>[k,xmlAttribute(xml,k)])):null,evidence:timingEvidence(document,flow,xml,boxesById),businessIdentity:waybillBusinessIdentity(xml),messageId:document.MessageId,logisticsId:customData["mt-id"]||customData["kl-id"]||"",month,carrier,consignee,title1or2Signed,carrierTitle2Signed:title2Signed,consigneeTitle3Signed:title3Signed,...waybillTitleFlags(document,flow,xml),number:document.DocumentNumber||xmlAttribute(xml,"НомерТрН")||"Без номера",containers,documentUrl:konturDocumentUrl(config.boxId,document.MessageId,document.EntityId,"LogisticsWaybill",customData["kl-id"]),deliveryTimestamp:Number.isNaN(deliveryTimestamp)?null:deliveryTimestamp,deliveryDate:Number.isNaN(deliveryTimestamp)?"":new Intl.DateTimeFormat("ru-RU",{timeZone:"Europe/Moscow"}).format(deliveryDate)};});
  const resolveWaybillIdentity=waybillIdentityResolver(unique);
  for(const item of items.filter(Boolean))item.logisticsId=resolveWaybillIdentity(item.logisticsId);
  const signedTitle4ByMessage=new Map();
  for(const document of unique){const signed=isCarrierTitle4Signed(flowById.get(`${document.MessageId}:${document.EntityId}`));signedTitle4ByMessage.set(document.MessageId,signedTitle4ByMessage.get(document.MessageId)===true||signed);}
  for(const item of items.filter(Boolean))item.carrierTitle4Signed ||= !item.isForwarded&&signedTitle4ByMessage.get(item.messageId)===true;
  const rows=loadTmsRows(),expeditionOnlyIds=new Set();
  const signing=completedSigningDates(items.filter(Boolean).map(i=>{
    const flow=flowById.get(i.evidence.key),titles=flow?.Docflow?.Titles||[];
    const author=n=>titles.find(t=>t.TitleIndex===n)?.AuthorSigning;
    const first=author(0);
    const {forwardDates,...rest}=i;delete i.forwardDates;delete i.signingClient;
    return {...rest,forwardDates:forwardDates&&first?.Title?.Signature?.IsValid===true?{...forwardDates,stamp:moscowStamp(first.Title.Signature.Cms?.CreationTimestamp?.Ticks)}:null,signing:evidenceForSigning(flow),signedMask:signedTitles(flow?.DocumentInfo?.FullVersion?.Function,
      first?.Title?.Attachment?.AttachmentFilename,first?.IsFinished,author(1)?.IsFinished)};
  }));
  const timings=buildTimings(deliveredTrips(rows,expeditionOnlyIds,resolveWaybillIdentity),items.filter(Boolean));
  const merged=new Map();for(const item of items.filter(Boolean)){const hasStableNumber=item.number&&!/^(?:б\/н|Без номера)$/iu.test(item.number),logicalKey=item.logisticsId||(hasStableNumber?`${item.month}:${item.number}`:item.messageId);const current=merged.get(logicalKey);if(!current){merged.set(logicalKey,item);continue;}if(!current.businessIdentity&&item.businessIdentity)current.businessIdentity=item.businessIdentity;current.title1or2Signed=current.title1or2Signed||item.title1or2Signed;current.carrierTitle2Signed=current.carrierTitle2Signed||item.carrierTitle2Signed;current.consigneeTitle3Signed=current.consigneeTitle3Signed||item.consigneeTitle3Signed;if(current.carrier==="Не указано"&&item.carrier!=="Не указано")current.carrier=item.carrier;if(current.consignee==="Не указано"&&item.consignee!=="Не указано")current.consignee=item.consignee;if(current.deliveryTimestamp===null&&item.deliveryTimestamp!==null){current.deliveryTimestamp=item.deliveryTimestamp;current.deliveryDate=item.deliveryDate;}if(current.number==="Без номера"&&item.number!=="Без номера")current.number=item.number;current.containers=[...new Set([...current.containers,...item.containers])];}
  for(const item of items.filter(Boolean)){const hasStableNumber=item.number&&!/^(?:б\/н|Без номера)$/iu.test(item.number),logicalKey=item.logisticsId||(hasStableNumber?`${item.month}:${item.number}`:item.messageId);const current=merged.get(logicalKey);current.carrierTitle4Signed ||= item.carrierTitle4Signed;}
  const now=Date.now(),completed=classifyDuplicateWaybills([...merged.values()]).filter(item=>item.deliveryTimestamp!==null&&item.deliveryTimestamp<=now).map(({logisticsId,deliveryTimestamp,evidence,...item})=>item);
  const allTrips=backlogTrips(rows,completed);
  const weekly=recordWeeklyStatistics(weeklyStatisticsFile,{items:completed,tmsTrips:allTrips},new Date(),expeditionOnlyIds);
  const value={statisticsVersion:12,signing,timings,generatedAt:new Date().toISOString(),fromMonth:"2026-09",items:completed.filter(item=>month==="all"||item.month===month),tmsTrips:allTrips.filter(item=>month==="all"||item.month===month),weekly};statisticsCache.set(cacheKey,{expiresAt:Date.now()+10*60_000,value});return value;
}
async function loadSigningControl(){
  const config=konturConfig();const accessToken=await getKonturAccessToken();const months=Math.max(1,Number(process.env.KONTUR_CONTROL_MONTHS||4));const from=new Date();from.setMonth(from.getMonth()-months);
  const formatDate=date=>`${String(date.getDate()).padStart(2,"0")}.${String(date.getMonth()+1).padStart(2,"0")}.${date.getFullYear()}`;
  const documents=[];let afterIndexKey="";for(let page=0;page<10;page++){const body={DocumentTypeNamedIds:["LogisticsWaybill","LogisticsOrderRequest","LogisticsForwardingOrder"],DocumentCategory:"Any",FromDocumentDate:formatDate(from),SortDirection:"Descending",Count:100,...(afterIndexKey?{AfterIndexKey:afterIndexKey}:{})};const list=await diadocJson(`/V4/GetDocuments?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify(body)});const portion=list.Documents||[];documents.push(...portion);if(portion.length<100)break;afterIndexKey=portion.at(-1)?.IndexKey||"";if(!afterIndexKey)break;}
  const unique=[];const seen=new Set();for(const document of documents){if(document.IsDeleted)continue;const key=`${document.MessageId}:${document.EntityId}`;if(!seen.has(key)){seen.add(key);unique.push(document);}}
  const docflows=[];for(let offset=0;offset<unique.length;offset+=100){const part=unique.slice(offset,offset+100);const response=await diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:part.map(item=>({DocumentId:{MessageId:item.MessageId,EntityId:item.EntityId}}))})});docflows.push(...(response.Documents||[]));}
  const flowById=new Map(docflows.map(item=>[`${item.DocumentId?.MessageId}:${item.DocumentId?.EntityId}`,item]));
  const items=(await mapLimit(unique,5,async document=>{
    const flow=flowById.get(`${document.MessageId}:${document.EntityId}`);if(flow?.DocumentInfo?.IsDeleted)return [];const isForwarding=document.TypeNamedId==="LogisticsForwardingOrder";const titles=flow?.Docflow?.Titles||[];const waiting=titles.filter(title=>title.AuthorSigning&&title.AuthorSigning.IsFinished===false&&title.AuthorSigning.Status==="TitleAuthorStatusWaiting").filter(title=>!isForwarding||Number(title.TitleIndex||0)<2);const forwardingAgreed=isForwarding&&forwardingDirection(document)==="outgoing"&&!waiting.length&&titles.some(title=>Number(title.TitleIndex||0)===1&&title.AuthorSigning?.IsFinished===true);if(!waiting.length&&!forwardingAgreed)return [];
    const customData=Object.fromEntries((document.CustomData||[]).map(item=>[item.Key,item.Value]));
    const initialParts=String(customData["kl-initial-document-id"]||"").split(":");
    const sourceMessageId=initialParts.length===3?initialParts[1]:document.MessageId;
    const sourceEntityId=initialParts.length===3?initialParts[2]:document.EntityId;
    let xml="";try{xml=await diadocEntityText(accessToken,config.boxId,sourceMessageId,sourceEntityId);}catch{try{xml=await diadocEntityText(accessToken,config.boxId,document.MessageId,document.EntityId);}catch{/* metadata remains available */}}
    const isOrder=document.TypeNamedId==="LogisticsOrderRequest";const container=(xml.match(/[A-Z]{4}\d{7}/)||[])[0]||"—";const firstParty=(...tags)=>tags.map(tag=>xmlParty(xml,tag)).find(value=>value!=="Не указано")||"Не указано";const client=isForwarding?firstParty("СвКл","СвЗакТЭУ","СвЗак"):xmlParty(xml,"СвЗак");const carrier=isForwarding?firstParty("СвЭксп","СвИсп","СвПер"):(xmlParty(xml,"СвПер")!=="Не указано"?xmlParty(xml,"СвПер"):xmlParty(xml,"СвИсп"));const consignee=xmlParty(xml,"СвГП");
    const trackedTitles=forwardingAgreed?[{TitleIndex:1,agreed:true}]:waiting;const serviceCost=isForwarding?forwardingServiceCost(xml):"";const direction=isForwarding?forwardingDirection(document):null;
    return trackedTitles.map(title=>{const titleNumber=Number(title.TitleIndex||0)+1;let controlDate=null;let controlDateLabel="Дата документа";
      if(isForwarding){controlDate=addHours(documentDate(document.DocumentDate)||new Date(document.CreationTimestamp||Date.now()),Number(process.env.KONTUR_FORWARDING_RESPONSE_HOURS||24));controlDateLabel=direction==="incoming"?"Срок нашей подписи":"Срок подписи экспедитора";}
      else if(isOrder){controlDate=addHours(documentDate(document.DocumentDate)||new Date(document.CreationTimestamp||Date.now()),Number(process.env.KONTUR_ORDER_RESPONSE_HOURS||24));controlDateLabel="Срок ответа перевозчика";}
      else if(titleNumber===2){controlDate=new Date(xmlAttribute(xml,"ЗаявПогр")||xmlAttribute(xml,"StatedArrivalDateTime")||"");controlDateLabel="Плановая подача ТС под погрузку";}
      else if(titleNumber===3){controlDate=new Date(xmlAttribute(xml,"ДатВрДостГр")||xmlAttribute(xml,"DeliveryDateTime")||"");controlDateLabel="Плановая доставка груза";}
      else if(titleNumber===4){controlDate=new Date(xmlAttribute(xml,"ФДатВрУбыт")||xmlAttribute(xml,"ActualDepartureDateTime")||xmlAttribute(xml,"ФДатВрПриб")||"");controlDateLabel="Фактическое завершение выгрузки";}
      if(!controlDate||Number.isNaN(controlDate.getTime()))controlDate=documentDate(document.DocumentDate)||ticksToDate(document.SendTimestampTicks)||new Date(document.CreationTimestamp||Date.now());const delay=describeDelay(controlDate);
      const agreed=Boolean(title.agreed);const responsible=isForwarding?(direction==="incoming"?"Мы":"Экспедитор"):titleNumber===3?"Грузополучатель":titleNumber===1?"Грузоотправитель":"Перевозчик";
      return {id:`${document.MessageId}:${document.EntityId}:${titleNumber}`,documentType:isForwarding?"Поручение экспедитору":isOrder?"Заявка":"ЭТрН",workflowGroup:direction,direction,agreed,serviceCost,number:document.DocumentNumber||xmlAttribute(xml,isForwarding?"НомДок":isOrder?"НомерЗаяв":"НомерТрН")||"Без номера",container,client,carrier,consignee,waitingTitle:agreed?"Согласовано":`Т${titleNumber}`,responsible,status:agreed?"agreed":delay.status,statusText:agreed?"Подписано экспедитором":isForwarding&&direction==="incoming"?"Требуется наша подпись":`Ожидается подпись: ${responsible.toLowerCase()}`,controlDate:controlDate.toISOString(),controlDateLabel,overdueText:agreed?"Согласовано":delay.text,messageId:document.MessageId,entityId:document.EntityId,sourceMessageId,sourceEntityId,documentUrl:konturDocumentUrl(config.boxId,document.MessageId,document.EntityId,document.TypeNamedId,customData["kl-id"])};});
  })).flat();
  return {source:"kontur",generatedAt:new Date().toISOString(),connected:true,user:konturUserInfo(loadKonturTokens()),items,note:null};
}
async function loadForwardingOrders(){
  const config=konturConfig(),accessToken=await getKonturAccessToken();
  const currentMonth=new Intl.DateTimeFormat("sv-SE",{year:"numeric",month:"2-digit",timeZone:"Europe/Moscow"}).format(new Date());
  const documents=await loadMonthlyDocuments("2026-09",currentMonth,({fromDocumentDate,toDocumentDate,afterIndexKey})=>diadocJson(`/V4/GetDocuments?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({DocumentTypeNamedIds:["LogisticsForwardingOrder"],DocumentCategory:"Any",FromDocumentDate:fromDocumentDate,ToDocumentDate:toDocumentDate,SortDirection:"Descending",Count:100,...(afterIndexKey?{AfterIndexKey:afterIndexKey}:{})})}));
  const unique=[],seen=new Set();for(const document of documents){const key=`${document.MessageId}:${document.EntityId}`;if(document.IsDeleted||seen.has(key))continue;seen.add(key);unique.push(document);}
  const docflows=[];for(let offset=0;offset<unique.length;offset+=100){const part=unique.slice(offset,offset+100);const flow=await diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:part.map(item=>({DocumentId:{MessageId:item.MessageId,EntityId:item.EntityId}}))})});docflows.push(...(flow.Documents||[]));}
  const flowById=new Map(docflows.map(item=>[`${item.DocumentId?.MessageId}:${item.DocumentId?.EntityId}`,item]));
  const boxesById=new Map();await mapLimit([...new Set(unique.map(item=>item.CounteragentBoxId).filter(Boolean))],8,async boxId=>{try{const box=await diadocJson(`/GetBox?boxId=${encodeURIComponent(boxId)}`,accessToken);const name=box.Organization?.FullName||box.Organization?.ShortName||box.Title;if(name)boxesById.set(boxId,name);}catch{}});
  const items=(await mapLimit(unique,6,async document=>{
    const flow=flowById.get(`${document.MessageId}:${document.EntityId}`);if(flow?.DocumentInfo?.IsDeleted)return null;
    const customData=Object.fromEntries((document.CustomData||[]).map(item=>[item.Key,item.Value]));
    const initialParts=String(customData["kl-initial-document-id"]||"").split(":");
    const sourceMessageId=initialParts.length===3?initialParts[1]:document.MessageId,sourceEntityId=initialParts.length===3?initialParts[2]:document.EntityId;
    let xml="";try{xml=await diadocEntityText(accessToken,config.boxId,sourceMessageId,sourceEntityId);}catch{try{xml=await diadocEntityText(accessToken,config.boxId,document.MessageId,document.EntityId);}catch{}}
    const titles=flow?.Docflow?.Titles||[],title1=titles.find(item=>Number(item.TitleIndex)===0),title2=titles.find(item=>Number(item.TitleIndex)===1),title3=titles.find(item=>Number(item.TitleIndex)===2);
    const agreed=title2?.AuthorSigning?.IsFinished===true,revoked=title3?.AuthorSigning?.IsFinished===true,firstSigned=title1?.AuthorSigning?.IsFinished===true;
    const status=revoked?"Отозвано":agreed?"Согласовано":firstSigned?"Ожидается ответ":title1?.AuthorSigning?.IsFinished===false?"Ожидает подписи":"Черновик";
    const party=(...tags)=>tags.map(tag=>xmlParty(xml,tag)).find(value=>value!=="Не указано")||"Не указано";
    const direction=forwardingDirection(document),counteragent=boxesById.get(document.CounteragentBoxId)||"Не указано";
    const client=party("СвКл","СвЗакТЭУ","СвЗак"),expeditor=party("СвЭксп","СвИсп","СвПер");
    return {id:`${document.MessageId}:${document.EntityId}`,direction,number:document.DocumentNumber||xmlAttribute(xml,"НомДок")||"Без номера",container:(xml.match(/[A-Z]{4}\d{7}/)||[])[0]||"—",client:client==="Не указано"&&direction==="incoming"?counteragent:client,expeditor:expeditor==="Не указано"&&direction==="outgoing"?counteragent:expeditor,status,serviceCost:forwardingServiceCost(xml),date:document.DocumentDate||document.CreationTimestamp||"",messageId:document.MessageId,entityId:document.EntityId,documentUrl:konturDocumentUrl(config.boxId,document.MessageId,document.EntityId,"LogisticsForwardingOrder",customData["kl-id"])};
  })).filter(Boolean);
  return {source:"kontur",generatedAt:new Date().toISOString(),items};
}

const sourceFiles = {
  cargo: () => path.join(cacheRoot,"cargo.xlsx"),
  auto: () => path.join(cacheRoot,"auto.xlsx"),
  points: () => path.join(referenceRoot,"route-points.xlsx"),
  contracts: () => path.join(referenceRoot,"contracts.json"),
  edo: () => path.join(referenceRoot,"counteragents.csv"),
};
function sourceStatus() {
  return Object.fromEntries(Object.entries(sourceFiles).map(([kind,getFile])=>{
    const file=getFile();
    if(!fs.existsSync(file)) return [kind,null];
    const stat=fs.statSync(file);
    return [kind,{available:true,updatedAt:stat.mtime.toISOString(),size:stat.size}];
  }));
}


import {collectStaff} from "./staff-t1.mjs";
let staffJob=null,staffError="",staffAttempt=0;
const staffFile=path.join(cacheRoot,"staff-report-"+encodeURIComponent(konturConfig().boxId)+".json");
async function refreshStaff(){
  fs.mkdirSync(cacheRoot,{recursive:true});
  const token=await getKonturAccessToken(),box=konturConfig().boxId;
  const post=(path,body)=>diadocJson(path+"?boxId="+encodeURIComponent(box),token,{method:"POST",body:JSON.stringify(body)});
  await collectStaff({box,post,info:params=>diadocJson("/GetSignatureInfo?"+new URLSearchParams(params),token),
    xml:(m,e)=>diadocEntityText(token,box,m,e),xmlParty,xmlAttribute,mapLimit,file:staffFile});
}
const app = spawn(process.execPath, [vinextCli, "start", "--hostname", "127.0.0.1", "--port", String(appPort)], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, PORT: String(appPort) },
});

const python = process.env.PYTHON_BIN || (process.platform === "win32" ? "C:/Users/alekseev/.cache/codex-runtimes/codex-primary-runtime/dependencies/python/python.exe" : "python3");
const workerScript = path.join(root,"..","universal_app","web_worker.py");
let generatorWorker, workerBuffer="", requestSequence=0;
const pending=new Map();
const garCacheFile=path.join(root,"work","gar-addresses.json");
const edoPreferencesFile=path.join(root,"work","edo-preferences.json");
const employeeDirectoryFile=path.join(root,"work","employees.json");
const defaultEmployees=[
  "Алексеев Михаил Геннадьевич",
  "Воронцов Аркадий Петрович",
  "Кузьмин Денис Викторович",
  "Петров Дмитрий Александрович",
  "Якимчук Виталий Алексеевич",
  "Тарасова Олеся Александровна",
  "Горбовская Мария Алексеевна",
  "Князева Есения Альбертовна",
  "Фандеева Дарья Валерьевна",
  "Панамарева Анастасия Владимировна",
  "Светашова Каролина Олеговна",
  "Федоров Владимир Алексеевич",
  "Богданова Юлия Игоревна",
  "Кулинич Наталья Алексеевна",
  "Першина Ольга Геннадьевна",
  "Сергеев Павел Николаевич",
  "Шогенов Эдуард Анзорович",
  "Вдовина Людмила Геннадьевна",
  "Ящук Андрей Викторович",
  "Дудкина Мария Александровна",
  "Чепогузов Роман Петрович",
  "Сафронова Екатерина Александровна",
  "Осипова Юлия Алексеевна",
  "Левкина Вера Ивановна",
  "Шестаков Сергей Алексеевич"
];
const normalizeEmployee=value=>String(value||"").trim().replace(/\s+/g," ");
const loadEmployees=()=>{try{const saved=JSON.parse(fs.readFileSync(employeeDirectoryFile,"utf8"));return [...new Set([...defaultEmployees,...(Array.isArray(saved)?saved:[])].map(normalizeEmployee).filter(Boolean))].sort((a,b)=>a.localeCompare(b,"ru"));}catch{return [...defaultEmployees].sort((a,b)=>a.localeCompare(b,"ru"));}};
const saveEmployee=name=>{const employees=loadEmployees();if(!employees.some(item=>item.toLocaleLowerCase("ru")===name.toLocaleLowerCase("ru"))){employees.push(name);employees.sort((a,b)=>a.localeCompare(b,"ru"));fs.mkdirSync(path.dirname(employeeDirectoryFile),{recursive:true});fs.writeFileSync(employeeDirectoryFile,JSON.stringify(employees,null,2),"utf8");}return employees;};
const loadEdoPreferences=()=>{try{return JSON.parse(fs.readFileSync(edoPreferencesFile,"utf8"));}catch{return {};}};
const saveEdoPreferences=value=>{fs.mkdirSync(path.dirname(edoPreferencesFile),{recursive:true});fs.writeFileSync(edoPreferencesFile,JSON.stringify(value,null,2),"utf8");};
const edoPreferenceKey=party=>`${String(party.inn||"").trim()}|${String(party.kpp||"").trim()}`;
const normalizeBoxId=value=>String(value||"").toLowerCase().replace(/@diadoc\.ru$/i,"").replaceAll("-","");
const edoOperator=participantId=>{const prefix=String(participantId||"").trim().slice(0,3).toUpperCase();return ({"2AE":"Калуга Астрал","2BE":"СБИС (Тензор)","2BM":"Контур.Диадок","2PS":"ПС СТ (OFD.ru)","2JD":"НИИАС","2AH":"ИнфоТеКС Интернет Траст","2AD":"Русь-Телеком","2LB":"ЭТП ГПБ","2VO":"Эвотор ОФД","2LT":"Оператор-ЦРПТ","2HU":"Национальный удостоверяющий центр","2BK":"КОРУС Консалтинг СНГ","2BA":"НТЦ СТЭК","2HX":"Криптэкс","2AK":"ТаксНет","2LD":"Э-КОМ","2LJ":"Финтендер-крипто","2LH":"ФораПром (LERADATA)","2CI":"Электронный экспресс (Гарант)","2LG":"Бифит ЭДО","2BV":"МО ПНИЭИ-КрасКрипт","2JM":"Сислинк","2IJ":"Эдисофт","2CA":"Мостинфо-Екатеринбург","2JF":"НТСсофт","2GP":"КДС","2MC":"АТИ-Доки","2BN":"Линк-Сервис"})[prefix]||`Оператор с кодом ${prefix||"не определён"}`;};
let signedEdoEvidenceCache={expiresAt:0,value:new Map(),checked:new Set(),documents:null};
async function loadSignedEdoEvidence(parties=[]){
  if(signedEdoEvidenceCache.expiresAt<=Date.now())signedEdoEvidenceCache={expiresAt:Date.now()+10*60_000,value:new Map(),checked:new Set(),documents:null};
  const targetBoxes=new Set((parties||[]).flatMap(party=>party.options||[]).map(option=>normalizeBoxId(option.boxId)).filter(Boolean));const missing=new Set([...targetBoxes].filter(boxId=>!signedEdoEvidenceCache.checked.has(boxId)));if(!missing.size)return signedEdoEvidenceCache.value;
  const config=konturConfig();const accessToken=await getKonturAccessToken();const months=Math.max(1,Number(process.env.KONTUR_EDO_HISTORY_MONTHS||12));const from=new Date();from.setMonth(from.getMonth()-months);
  const formatDate=date=>`${String(date.getDate()).padStart(2,"0")}.${String(date.getMonth()+1).padStart(2,"0")}.${date.getFullYear()}`;
  if(!signedEdoEvidenceCache.documents){const documents=[];let afterIndexKey="";for(let page=0;page<20;page++){
    const body={DocumentTypeNamedIds:["LogisticsWaybill","LogisticsOrderRequest","LogisticsForwardingOrder"],DocumentCategory:"Any",FromDocumentDate:formatDate(from),SortDirection:"Descending",Count:100,...(afterIndexKey?{AfterIndexKey:afterIndexKey}:{})};const list=await diadocJson(`/V4/GetDocuments?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify(body)});const portion=list.Documents||[];documents.push(...portion);if(portion.length<100)break;afterIndexKey=portion.at(-1)?.IndexKey||"";if(!afterIndexKey)break;
  }const unique=[];const seen=new Set();for(const document of documents){if(document.IsDeleted)continue;const key=`${document.MessageId}:${document.EntityId}`;if(!seen.has(key)){seen.add(key);unique.push(document);}}signedEdoEvidenceCache.documents=unique;
  }
  const relevant=signedEdoEvidenceCache.documents.filter(document=>missing.has(normalizeBoxId(document.CounteragentBoxId)));const messages=await mapLimit(relevant,5,async document=>{try{return {document,message:await diadocJson(`/V3/GetMessage?boxId=${encodeURIComponent(config.boxId)}&messageId=${encodeURIComponent(document.MessageId)}&injectEntityContent=false`,accessToken)};}catch{return {document,message:null};}});const stats=new Map([...missing].map(boxId=>[boxId,{count:0,lastSignedAt:"",documentNumber:""}]));
  for(const {document,message} of messages){const boxId=normalizeBoxId(document.CounteragentBoxId);const signed=(message?.Entities||[]).some(entity=>entity.EntityType==="Signature"&&normalizeBoxId(entity.SignerBoxId)===boxId);if(!signed)continue;const current=stats.get(boxId);current.count++;if(!current.lastSignedAt){current.lastSignedAt=document.CreationTimestamp||document.DocumentDate||"";current.documentNumber=document.DocumentNumber||"";}}
  for(const boxId of missing){const stat=stats.get(boxId);if(stat?.count)signedEdoEvidenceCache.value.set(boxId,stat);signedEdoEvidenceCache.checked.add(boxId);}return signedEdoEvidenceCache.value;
}
const decorateEdoParties=(parties,evidence=new Map())=>{const preferences=loadEdoPreferences();return (parties||[]).map(party=>{const key=edoPreferenceKey(party);const preference=preferences[key];const options=(party.options||[]).map(option=>({...option,operator:edoOperator(option.id),history:evidence.get(normalizeBoxId(option.boxId))||null}));const confirmed=options.filter(option=>option.history).sort((left,right)=>right.history.count-left.history.count);const historyChoice=confirmed.length===1?confirmed[0]:null;const ambiguous=options.length>1;const selectedId=preference?.participantId||historyChoice?.id||(!ambiguous?party.currentId||options[0]?.id||"":"");const history=historyChoice?.history||null;return {...party,options,key,selectedId,selectionSource:preference?"manual":historyChoice?"history":selectedId?"automatic":"unresolved",selectedBy:preference?.selectedBy||"",selectedAt:preference?.selectedAt||"",history};});};
const edoDirectoryParties=()=>{if(!fs.existsSync(sourceFiles.edo()))return [];const groups=new Map();for(const row of parseSemicolonCsv(fs.readFileSync(sourceFiles.edo(),"utf8"))){const inn=String(row["ИНН"]||"").trim(),kpp=String(row["КПП"]||"").trim(),id=String(row["Идентификатор участника ЭДО"]||"").trim();if(!inn||!id)continue;const key=`${inn}|${kpp}`;if(!groups.has(key))groups.set(key,{role:"counterparty",name:String(row["Название организации"]||"").trim(),inn,kpp,currentId:id,options:[]});const group=groups.get(key);if(!group.currentId)group.currentId=id;if(!group.options.some(option=>option.id===id))group.options.push({id,name:String(row["Название организации"]||"").trim(),status:String(row["Статус"]||"").trim(),boxId:String(row["ID ящика"]||"").trim()});}return [...groups.values()].sort((left,right)=>left.name.localeCompare(right.name,"ru"));};
let garAddressCache=null;
function loadGarAddressCache(){
  if(garAddressCache)return garAddressCache;
  try{garAddressCache=JSON.parse(fs.readFileSync(garCacheFile,"utf8"));}catch{garAddressCache={};}
  return garAddressCache;
}
function saveGarAddressCache(){fs.mkdirSync(path.dirname(garCacheFile),{recursive:true});fs.writeFileSync(garCacheFile,JSON.stringify(garAddressCache,null,2),"utf8");}
const normalizeAddressKey=value=>String(value||"").toLowerCase().replace(/\s+/g," ").trim();
function sendGeneratorRequest(payload,timeoutMs=60_000){
  return new Promise(resolve=>{
    const requestId=++requestSequence;payload={...payload,requestId};
    if(!generatorWorker||generatorWorker.exitCode!==null||generatorWorker.killed)startGeneratorWorker();
    const timeout=setTimeout(()=>{const item=pending.get(requestId);if(item){pending.delete(requestId);item({requestId,error:"Генератор XML не ответил за 60 секунд"});}},timeoutMs);
    pending.set(requestId,result=>{clearTimeout(timeout);resolve(result);});
    generatorWorker.stdin.write(JSON.stringify(payload)+"\n");
  });
}
function failPendingDocuments(message){
  for(const [id,item] of pending){pending.delete(id);item({requestId:id,error:message});}
}
function startGeneratorWorker(){
  workerBuffer="";
  generatorWorker=spawn(python,[workerScript],{cwd:path.dirname(workerScript),stdio:["pipe","pipe","inherit"],env:{...process.env,PYTHONIOENCODING:"utf-8",
    AGR_COMPANIES_FILE:process.env.AGR_COMPANIES_FILE||path.join(referenceRoot,"companies.xlsx"),
    AGR_EDO_FILE:process.env.AGR_EDO_FILE||path.join(referenceRoot,"counteragents.csv"),
    AGR_VEHICLES_FILE:process.env.AGR_VEHICLES_FILE||path.join(referenceRoot,"vehicles.xlsx"),
    AGR_DRIVERS_FILE:process.env.AGR_DRIVERS_FILE||path.join(referenceRoot,"drivers.xlsx"),
    AGR_POINTS_FILE:process.env.AGR_POINTS_FILE||path.join(referenceRoot,"route-points.xlsx"),
    AGR_CONTRACTS_FILE:process.env.AGR_CONTRACTS_FILE||path.join(referenceRoot,"contracts.json")}});
  generatorWorker.stdout.setEncoding("utf8");
  generatorWorker.stdout.on("data",chunk=>{
    workerBuffer+=chunk; const lines=workerBuffer.split(/\r?\n/); workerBuffer=lines.pop()||"";
    for(const line of lines){if(!line.trim())continue;try{const result=JSON.parse(line);if(isGeneratorStartupMessage(result))continue;const item=pending.get(result.requestId);if(item){pending.delete(result.requestId);item(result);}}catch{}}
  });
  generatorWorker.on("error",error=>failPendingDocuments("Не удалось запустить генератор XML: "+error.message));
  generatorWorker.on("exit",code=>{if(code)failPendingDocuments("Генератор XML остановился с кодом "+code);});
}
function restartGeneratorWorker(){
  failPendingDocuments("Справочники обновляются, повторите формирование");
  if(generatorWorker) generatorWorker.kill(); startGeneratorWorker();
}
startGeneratorWorker();

// TMS is refreshed only on an explicit request with personal credentials.

const types = { ".css":"text/css; charset=utf-8", ".js":"text/javascript; charset=utf-8", ".map":"application/json", ".png":"image/png", ".jpg":"image/jpeg", ".svg":"image/svg+xml", ".woff2":"font/woff2" };

const server = http.createServer((request, response) => {
  const url = new URL(request.url || "/", `http://${request.headers.host || "127.0.0.1"}`);
  if(request.method==="GET"&&url.pathname==="/agr-logo.png"){
    const logoFile=path.join(root,"public","agr-logo.png");
    response.writeHead(200,{"Content-Type":"image/png","Cache-Control":"public, max-age=86400"});
    fs.createReadStream(logoFile).pipe(response);return;
  }
  if(request.method==="GET"&&url.pathname==="/api/employees"){
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    response.end(JSON.stringify({employees:loadEmployees()}));return;
  }
  if(request.method==="POST"&&url.pathname==="/api/employees"){
    let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>{try{
      const name=normalizeEmployee(JSON.parse(body).name);
      if(name.length>120||!/^\S+(?:\s+\S+){1,3}$/.test(name))throw new Error("Укажите фамилию и имя сотрудника");
      const employees=saveEmployee(name);
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({employees,name}));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось сохранить сотрудника"}));}});return;
  }
  if (request.method === "GET" && url.pathname === "/api/kontur/status") {
    const config=konturConfig(); const tokens=loadKonturTokens();
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    response.end(JSON.stringify({configured:Boolean(config.clientId&&config.clientSecret&&config.redirectUri&&config.boxId),connected:Boolean(tokens?.access_token),boxId:config.boxId||null,user:konturUserInfo(tokens),permissions:konturPermissionLabels()})); return;
  }
  if (request.method === "GET" && url.pathname === "/api/kontur/login") {
    const config=konturConfig();
    if(!config.clientId||!config.clientSecret||!config.redirectUri||!config.boxId){response.writeHead(503,{"Content-Type":"text/plain; charset=utf-8"});response.end("Интеграция Контур не настроена на сервере");return;}
    const state=randomBytes(24).toString("hex"); const nonce=randomBytes(24).toString("hex");const returnTo=url.searchParams.get("returnTo")==="/control"?"/control":"/workspace";
    const target=new URL(`${konturIdentityUrl}/connect/authorize`);
    target.search=new URLSearchParams({response_type:"code",client_id:config.clientId,scope:konturScopes,redirect_uri:config.redirectUri,state,nonce}).toString();
    response.writeHead(302,{Location:target.toString(),"Set-Cookie":[konturStateCookie(state),konturReturnCookie(returnTo)],"Cache-Control":"no-store"}); response.end(); return;
  }
  if (request.method === "GET" && url.pathname === "/api/kontur/callback") {
    void (async()=>{
      const cookies=requestCookies(request);const state=url.searchParams.get("state")||""; const expectedState=cookies.kontur_oauth_state||"";const returnTo=cookies.kontur_return_to==="/control"?"/control":"/workspace";
      try {
        if(url.searchParams.get("error")) throw new Error(url.searchParams.get("error_description")||url.searchParams.get("error"));
        if(!state||!expectedState||state!==expectedState) throw new Error("Проверка state не пройдена или время входа истекло");
        const code=url.searchParams.get("code"); if(!code) throw new Error("Контур не вернул код авторизации");
        // Do not replace the shared server session until this account is
        // confirmed to have access to the configured Diadoc box.
        const tokens=await exchangeKonturToken({grant_type:"authorization_code",code,redirect_uri:konturConfig().redirectUri},{persist:false});
        await verifyKonturBox(tokens.access_token);
        saveKonturTokens(tokens);
        response.writeHead(302,{Location:`${returnTo}?kontur=connected`,"Set-Cookie":[konturStateCookie("",0),konturReturnCookie("",0)],"Cache-Control":"no-store"}); response.end();
      } catch(error){response.writeHead(302,{Location:`${returnTo}?kontur=error&message=${encodeURIComponent(error.message||"Ошибка авторизации")}`,"Set-Cookie":[konturStateCookie("",0),konturReturnCookie("",0)],"Cache-Control":"no-store"});response.end();}
    })(); return;
  }
  if (request.method === "POST" && url.pathname === "/api/kontur/draft") {
    const chunks=[]; let received=0;
    request.on("data",chunk=>{received+=chunk.length;if(received>15_000_000){response.writeHead(413,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:"XML превышает допустимый размер"}));request.destroy();return;}chunks.push(chunk);});
    request.on("end",()=>{
      try {
        if(response.writableEnded)return;
        const payload=JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if(!["cargo","empty","order","forwarding"].includes(payload.kind)) throw new Error("Неизвестный вид документа");
        assertDraftTransferAllowed(payload);
        if(!payload.content||typeof payload.content!=="string") throw new Error("XML документа не передан");
        const jobId=randomBytes(16).toString("hex");
        konturDraftJobs.set(jobId,{state:"queued",phase:"queued",message:"Операция поставлена в очередь",createdAt:Date.now(),updatedAt:Date.now()});
        void createKonturDraft(jobId,payload);
        response.writeHead(202,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({ok:true,jobId}));
      }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось запустить создание черновика"}));}
    }); return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/draft-status"){
    const jobId=url.searchParams.get("jobId")||""; const job=konturDraftJobs.get(jobId);
    if(!job){response.writeHead(404,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:"Операция передачи не найдена. Возможно, сервер был перезапущен."}));return;}
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(job));return;
  }
  if(request.method==="POST"&&url.pathname==="/api/kontur/document-presence"){
    let body="";request.setEncoding("utf8");request.on("data",chunk=>{body+=chunk;if(body.length>20_000)request.destroy();});
    request.on("end",()=>void(async()=>{try{
      const requested=JSON.parse(body).containers;
      const containers=[...new Set((Array.isArray(requested)?requested:[]).map(value=>String(value||"").trim().toUpperCase()).filter(value=>/^[A-Z]{4}\d{7}$/.test(value)))].slice(0,20);
      if(!containers.length)throw new Error("Не указаны номера контейнеров");
      const config=konturConfig(),accessToken=await getKonturAccessToken();
      const items=await mapLimit(containers,3,async container=>{
        const found={cargo:false,order:false,empty:false,forwarding:false};
        const links={};
        let forwardingLocation=null;
        let forwardingError=null;
        const result=await diadocJson(`/V5/SearchDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({QueryString:container,Scope:"SearchScopeAny",Count:100})});
        for(const item of result.Documents||[]){
          if(item.DocumentInfo?.IsDeleted)continue;
          const id=item.DocumentId||{},info=item.DocumentInfo||{};
          const type=info.DocumentType?.TypeNamedId||info.FullVersion?.TypeNamedId||"";
          if(!["LogisticsWaybill","LogisticsOrderRequest","LogisticsForwardingOrder"].includes(type))continue;
          const number=String(info.DocumentNumber||"");
          let xml="";try{if(id.MessageId&&id.EntityId)xml=await diadocEntityText(accessToken,config.boxId,id.MessageId,id.EntityId);}catch{/* An unreadable title is not evidence of a match. */}
          if(!new RegExp(`(^|[^A-Z0-9])${container}([^A-Z0-9]|$)`,"i").test(`${number} ${xml}`))continue;
          let kind="";
          if(type==="LogisticsOrderRequest")kind="order";
          else if(type==="LogisticsForwardingOrder")kind="forwarding";
          else if(/(?:^|[-_\s])EMPTY(?:$|[-_\s])/i.test(number)||/Порожн/i.test(xml))kind="empty";
          else if(/(?:^|[-_\s])CARGO(?:$|[-_\s])/i.test(number)||/СвГруз|Грузоотпр/i.test(xml))kind="cargo";
          if(kind==="forwarding"){
            const logisticsId=logisticsIdFromCustomData(info.CustomData);
            if(info.MessageType==="Letter"){
              found.forwarding=true;
              const location=logisticsId?"logistics":"diadoc";
              if(!links.forwarding||location==="logistics"){
                links.forwarding=konturDocumentUrl(config.boxId,id.MessageId,id.EntityId,type,logisticsId,info.MessageType);
                forwardingLocation=location;
                forwardingError=location==="diadoc"?(item.Docflow?.OuterDocflows||[]).flatMap(flow=>flow.StatusEntities||[]).map(entity=>entity.Status).filter(status=>status?.Type==="Error").flatMap(status=>(status.Details||[]).map(detail=>detail.Text).filter(Boolean)).join("; ")||null:null;
              }
            }
          }else if(kind){found[kind]=true;links[kind] ||= konturDocumentUrl(config.boxId,id.MessageId,id.EntityId,type,logisticsIdFromCustomData(info.CustomData),info.MessageType);}
        }
        const verifiedLink=verifiedForwardingUrl(forwardingLinks,container,config.boxId);
        const linkedDocument=forwardingLinks[container];
        if(verifiedLink&&linkedDocument?.messageId&&linkedDocument?.entityId){
          const flow=await diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:[{DocumentId:{MessageId:linkedDocument.messageId,EntityId:linkedDocument.entityId}}]})});
          const info=flow.Documents?.[0]?.DocumentInfo;
          if(info?.FullVersion?.TypeNamedId==="LogisticsForwardingOrder"&&!info.IsDeleted&&info.DraftInfo?.IsRecycled!==true){found.forwarding=true;links.forwarding=verifiedLink;forwardingLocation="logistics";forwardingError=null;}
        }
        return {container,found,links,forwardingLocation,forwardingError};
      });
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({items}));
    }catch(error){response.writeHead(502,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:error.message||"Не удалось проверить документы в Диадоке"}));}})());return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/signing-control"){
    void(async()=>{try{const force=url.searchParams.get("refresh")==="1";if(force||!signingControlCache.value||signingControlCache.expiresAt<Date.now()){signingControlCache.value=await loadSigningControl();signingControlCache.expiresAt=Date.now()+5*60_000;}response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(signingControlCache.value));}catch(error){const unauthorized=["Сначала подключите","Сеанс Контур","invalid_grant","Invalid auth token"].some(text=>error.message?.includes(text));response.writeHead(unauthorized?401:502,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:unauthorized?"Сеанс Контур истёк. Выполните вход повторно":error.message||"Не удалось получить статусы документов из Контур"}));}})();return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/forwarding-orders"){
    void(async()=>{try{const force=url.searchParams.get("refresh")==="1";if(force||!forwardingOrdersCache.value||forwardingOrdersCache.expiresAt<Date.now()){forwardingOrdersCache.value=await loadForwardingOrders();forwardingOrdersCache.expiresAt=Date.now()+5*60_000;}response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(forwardingOrdersCache.value));}catch(error){response.writeHead(502,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:error.message||"Не удалось загрузить поручения из Контура"}));}})();return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/signable-title"){
    void(async()=>{try{
      const messageId=diadocId(url.searchParams.get("messageId")),entityId=diadocId(url.searchParams.get("entityId"));
      const config=konturConfig(),accessToken=await getKonturAccessToken();
      const title=await signableTitle(accessToken,config.boxId,messageId,entityId);
      if(!title){response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({canSign:false,reason:"Для текущего пользователя у документа нет готового титула, доступного для подписи"}));return;}
      const bytes=await diadocEntityBytes(accessToken,config.boxId,messageId,title.titleEntityId);
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({canSign:true,titleIndex:title.titleIndex,titleEntityId:title.titleEntityId,contentBase64:bytes.toString("base64"),contentSha256:createHash("sha256").update(bytes).digest("hex")}));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:error.message||"Не удалось подготовить титул к подписи"}));}})();return;
  }
  if(request.method==="POST"&&url.pathname==="/api/kontur/sign-document"){
    const chunks=[];let size=0;request.on("data",chunk=>{size+=chunk.length;if(size>2_000_000)request.destroy();else chunks.push(chunk);});request.on("end",()=>void(async()=>{try{
      const payload=JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const messageId=diadocId(payload.messageId),entityId=diadocId(payload.entityId),titleEntityId=diadocId(payload.titleEntityId);
      if(!/^[0-9a-f]{64}$/i.test(String(payload.contentSha256||"")))throw new Error("Некорректная контрольная сумма титула");
      const signature=Buffer.from(String(payload.signatureBase64||""),"base64");if(signature.length<128||signature.length>1_000_000||signature[0]!==0x30)throw new Error("Некорректная электронная подпись");
      const config=konturConfig(),accessToken=await getKonturAccessToken();const title=await signableTitle(accessToken,config.boxId,messageId,entityId);
      if(!title||title.titleEntityId.toLowerCase()!==titleEntityId.toLowerCase()||title.titleIndex!==Number(payload.titleIndex))throw new Error("Состояние титула изменилось. Обновите документ и повторите подпись");
      const content=await diadocEntityBytes(accessToken,config.boxId,messageId,titleEntityId);
      if(createHash("sha256").update(content).digest("hex")!==payload.contentSha256.toLowerCase())throw new Error("Содержимое титула изменилось. Подпись не отправлена");
      const fullId=payload.powerOfAttorney?.fullId;
      const powerOfAttorney=fullId&&/^[0-9a-f-]{36}$/i.test(String(fullId.RegistrationNumber||""))&&/^\d{10,12}$/.test(String(fullId.IssuerInn||""))&&/^\d{10,12}$/.test(String(fullId.RepresentativeInn||""))?{FullId:{RegistrationNumber:fullId.RegistrationNumber,IssuerInn:fullId.IssuerInn,RepresentativeInn:fullId.RepresentativeInn},UseDefault:false}:null;
      if(fullId&&!powerOfAttorney)throw new Error("Некорректные реквизиты МЧД");
      const patch=await diadocJson("/V4/PostMessagePatch",accessToken,{method:"POST",body:JSON.stringify({BoxId:config.boxId,MessageId:messageId,Signatures:[{ParentEntityId:titleEntityId,Signature:payload.signatureBase64,...(powerOfAttorney?{PowerOfAttorney:powerOfAttorney}:{})}]})});
      signingControlCache.value=null;
      forwardingOrdersCache.value=null;
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({ok:true,messageId:patch.MessageId,patchId:patch.PatchId}));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:error.message||"Не удалось отправить подпись"}));}})());return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/staff-t1"){
    const saved=fs.existsSync(staffFile)?JSON.parse(fs.readFileSync(staffFile,"utf8")):null;
    const stale=!saved||Date.now()-Date.parse(saved.updated)>3600000;
    if(!staffJob&&(url.searchParams.has("refresh")||(stale&&Date.now()-staffAttempt>3600000))){
      staffError="";staffAttempt=Date.now();
      staffJob=refreshStaff().catch(()=>{staffError="Не удалось обновить подписи. Проверьте подключение к Контуру."}).finally(()=>{staffJob=null});
    }
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    const changed=saved&&saved.updated!==url.searchParams.get("since");
    response.end(JSON.stringify({...(changed?saved:{}),refreshing:!!staffJob,error:staffError}));
    return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/signing-dates"){
    const ready=fs.existsSync(signingFile);
    if(url.searchParams.has("refresh")||(!ready&&!statisticsRefreshError))startStatisticsRefresh();
    response.writeHead(ready?200:statisticsRefreshPromise?202:502,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    const saved=ready?JSON.parse(fs.readFileSync(signingFile,"utf8")):{};
    response.end(JSON.stringify({...saved,refreshing:!!statisticsRefreshPromise,error:statisticsRefreshError}));
    return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/statistics"){
    const month=url.searchParams.get("month")||"all",currentMonth=new Intl.DateTimeFormat("sv-SE",{year:"numeric",month:"2-digit",timeZone:"Europe/Moscow"}).format(new Date());
    if(month!=="all"&&(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)||month<"2026-09"||month>currentMonth)){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:"Некорректный отчётный месяц"}));return;}
    const cachedAt=Date.parse(statisticsLatest?.generatedAt||"");
    const stale=!Number.isFinite(cachedAt)||Date.now()-cachedAt>10*60_000;
    if(url.searchParams.get("refresh")==="1"||stale&&!statisticsRefreshPromise&&Date.now()-statisticsRefreshAttempt>60_000)startStatisticsRefresh();
    response.writeHead(statisticsLatest?200:statisticsRefreshPromise?202:502,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    if(statisticsLatest&&url.searchParams.get("since")===statisticsLatest.generatedAt){
      response.end(JSON.stringify({unchanged:true,refreshing:Boolean(statisticsRefreshPromise),refreshError:statisticsRefreshError}));return;
    }
    response.end(JSON.stringify(statisticsLatest?{...statisticsLatest,timings:url.searchParams.has("timings")?statisticsLatest.timings:undefined,items:statisticsLatest.items.filter(item=>month==="all"||item.month===month),tmsTrips:statisticsLatest.tmsTrips.filter(item=>month==="all"||item.month===month),refreshing:Boolean(statisticsRefreshPromise),refreshError:statisticsRefreshError}:statisticsRefreshPromise?{state:"loading",refreshing:true,retryAfterMs:5000}:{error:statisticsRefreshError||"Не удалось получить статистику"}));return;
  }
  if(request.method==="POST"&&url.pathname==="/api/kontur/forwarding-revoke"){
    const chunks=[];request.on("data",chunk=>chunks.push(chunk));request.on("end",()=>void(async()=>{try{
      const payload=JSON.parse(Buffer.concat(chunks).toString("utf8"));const required=["messageId","entityId","reason","terminationDate","signerLastName","signerFirstName"];for(const key of required)if(!String(payload[key]||"").trim())throw new Error(`Не заполнено поле: ${key}`);
      const config=konturConfig();const accessToken=await getKonturAccessToken();const flowResult=await diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:[{DocumentId:{MessageId:payload.messageId,EntityId:payload.entityId}}]})});const flow=flowResult.Documents?.[0];const info=flow?.DocumentInfo;if(!flow||info?.DocumentType?.TypeNamedId&&info.DocumentType.TypeNamedId!=="LogisticsForwardingOrder")throw new Error("Поручение не найдено");const titles=flow.Docflow?.Titles||[];if(!titles.some(title=>Number(title.TitleIndex)===1&&title.AuthorSigning?.IsFinished===true))throw new Error("Отзыв возможен только после подписанного Т2 экспедитора");if(titles.some(title=>Number(title.TitleIndex)===2))throw new Error("Т3 для этого поручения уже сформирован");
      const sourceXml=await diadocEntityText(accessToken,config.boxId,payload.sourceMessageId||payload.messageId,payload.sourceEntityId||payload.entityId);const orderId=xmlAttribute(sourceXml,"УИД_ПорЭксп")||xmlAttribute(sourceXml,"ForwardingOrderId")||xmlAttribute(sourceXml,"ИдПорЭксп")||xmlAttribute(sourceXml,"ИдентПорЭксп")||(sourceXml.match(/[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/i)||[])[0];if(!orderId)throw new Error("В исходном поручении не найден УИД");const middle=payload.signerMiddleName?` MiddleName="${xmlEscape(payload.signerMiddleName)}"`:"";const position=payload.signerPosition?`<Position PositionSource="Manual">${xmlEscape(payload.signerPosition)}</Position>`:"";const expenses=String(payload.actualExpenses||"").replace(",",".").trim();if(expenses&&!/^\d+(?:\.\d{1,2})?$/.test(expenses))throw new Error("Сумма расходов должна быть числом с двумя знаками после запятой");const contractDate=value=>{const match=String(value||"").match(/^(\d{4})-(\d{2})-(\d{2})$/);return match?`${match[3]}.${match[2]}.${match[1]}`:String(value||"")};const userXml=`<?xml version="1.0" encoding="utf-8"?><LogisticsForwardingOrderRevokedTitle><RevokedOrderInfo ForwardingOrderId="${xmlEscape(orderId)}" RevokedDate="${xmlEscape(contractDate(payload.revokedDate||new Date().toISOString().slice(0,10)))}" ExecutionTerminationDate="${xmlEscape(contractDate(payload.terminationDate))}"${payload.terminationTime?` ExecutionTerminationTime="${xmlEscape(payload.terminationTime)}"`:""} RevocationReason="${xmlEscape(payload.reason)}"${expenses?` ActualExpensesSum="${expenses}"`:""}${payload.cargoInstructions?` CargoInstructions="${xmlEscape(payload.cargoInstructions)}"`:""}/><Signers><Signer SignerPowersConfirmationMethod="1"><Fio LastName="${xmlEscape(payload.signerLastName)}" FirstName="${xmlEscape(payload.signerFirstName)}"${middle}/>${position}</Signer></Signers></LogisticsForwardingOrderRevokedTitle>`;
      const generateUrl=`${diadocApiUrl}/GenerateTitleXml?boxId=${encodeURIComponent(config.boxId)}&documentTypeNamedId=LogisticsForwardingOrder&documentFunction=default&documentVersion=kl_porek_wt3_05_02_01&titleIndex=2&letterId=${encodeURIComponent(payload.messageId)}&documentId=${encodeURIComponent(payload.entityId)}`;const generated=await fetch(generateUrl,{method:"POST",headers:{Authorization:`Bearer ${accessToken}`,"Content-Type":"application/xml; charset=utf-8"},body:userXml,signal:AbortSignal.timeout(45_000)});const bytes=Buffer.from(await generated.arrayBuffer());if(!generated.ok)throw new Error(new TextDecoder().decode(bytes)||`Диадок вернул HTTP ${generated.status}`);response.writeHead(200,{"Content-Type":"application/xml","Content-Disposition":`attachment; filename="forwarding-revoke-${payload.entityId}.xml"`});response.end(bytes);
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось сформировать Т3"}));}})());return;
  }
  if(request.method==="GET"&&url.pathname==="/api/kontur/powers-of-attorney"){
    void(async()=>{try{const config=konturConfig();const accessToken=await getKonturAccessToken();const result=await diadocJson(`/GetEmployeePowersOfAttorney?boxId=${encodeURIComponent(config.boxId)}&onlyActual=true`,accessToken);const items=(result.PowersOfAttorney||[]).map(item=>{const value=item.PowerOfAttorney||{};const issuer=value.Issuer?.LegalEntity||value.Issuer?.IndividualEntity||value.Issuer?.ForeignEntity||{};const person=value.Confidant?.PersonName||{};return {fullId:value.FullId,isDefault:Boolean(item.IsDefault),issuerName:issuer.OrganizationName||"Доверитель не указан",representativeName:[person.LastName,person.FirstName,person.MiddleName].filter(Boolean).join(" ")||"Представитель не указан",validFrom:value.StartAtByMoscow||value.StartAt||null,validTo:value.ExpireAtByMoscow||value.ExpireAt||null};}).filter(item=>item.fullId?.RegistrationNumber&&item.fullId?.IssuerInn&&item.fullId?.RepresentativeInn);response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({items}));}catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось получить МЧД"}));}})();return;
  }
  if(request.method==="POST"&&url.pathname==="/api/forwarding-order"){
    let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>void(async()=>{try{
      const payload=JSON.parse(body);for(const key of ["orderNumber","user","signer"])if(!String(payload[key]||"").trim())throw new Error(`Не заполнено поле: ${key}`);if(!Array.isArray(payload.containers)||!payload.containers.length)throw new Error("В заказе нет контейнеров");
      await ensureCurrentTms(payload.containers,{strict:true});
      const edoPreferences=loadEdoPreferences();
      const departureCheck=await sendGeneratorRequest({...payload,action:"forwarding_departure_check"});
      if(departureCheck.error)throw new Error(departureCheck.error);
      if(departureCheck.requiresConfirmation){response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(departureCheck));return;}
      let recipientBoxId="";
      if(payload.direction==="taglex_to_carrier"){
        for(const container of payload.containers){
          const options=await sendGeneratorRequest({...payload,action:"edo_options",container,recordId:payload.containers.length===1?payload.recordId:""});
          if(options.error)throw new Error(options.error);
          let evidence=new Map();try{evidence=await loadSignedEdoEvidence(options.parties);}catch{}
          const carrier=decorateEdoParties(options.parties,evidence).find(party=>party.role==="carrier");
          if(carrier?.selectedId&&!edoPreferences[carrier.key])edoPreferences[carrier.key]={participantId:carrier.selectedId};
          const boxId=carrier?.options.find(option=>option.id===carrier.selectedId)?.boxId||"";
          if(recipientBoxId&&boxId&&recipientBoxId!==boxId)throw new Error("Для контейнеров выбраны разные ящики ЭДО перевозчика. Сформируйте отдельные поручения.");
          recipientBoxId=boxId||recipientBoxId;
        }
      }
      const generatedData=await sendGeneratorRequest({...payload,action:"forwarding_userdata_multi",date:payload.date||new Date().toISOString().slice(0,10),edoPreferences});if(generatedData.error)throw new Error(generatedData.error);
      if(generatedData.requiresConfirmation){response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(generatedData));return;}
      const config=konturConfig();const accessToken=await getKonturAccessToken();const generateUrl=`${diadocApiUrl}/GenerateTitleXml?boxId=${encodeURIComponent(config.boxId)}&documentTypeNamedId=LogisticsForwardingOrder&documentFunction=default&documentVersion=kl_porek_wt3_05_02_01&titleIndex=0`;
      const generated=await fetch(generateUrl,{method:"POST",headers:{Authorization:`Bearer ${accessToken}`,"Content-Type":"application/xml; charset=utf-8"},body:generatedData.userDataXml,signal:AbortSignal.timeout(45_000)});const bytes=Buffer.from(await generated.arrayBuffer());if(!generated.ok)throw new Error(new TextDecoder().decode(bytes)||`Диадок вернул HTTP ${generated.status}`);
      const officialId=xmlAttribute(bytes.toString("utf8"),"ИдФайл");
      const filename=payload.direction==="taglex_to_carrier"&&officialId?`${officialId}.xml`:`Поручение-${String(payload.orderNumber).replace(/[^a-zа-я0-9._-]+/gi,"-")}-${new Date().toISOString().slice(0,10)}.xml`;
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({filename,content:bytes.toString("base64"),recipientBoxId}));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось сформировать поручение"}));}})());return;
  }
  if(request.method==="POST"&&url.pathname==="/api/kontur/forwarding-revoke/send"){
    const chunks=[];request.on("data",chunk=>chunks.push(chunk));request.on("end",()=>void(async()=>{try{
      const payload=JSON.parse(Buffer.concat(chunks).toString("utf8"));for(const key of ["messageId","parentEntityId","contentBase64","signatureBase64"])if(!String(payload[key]||"").trim())throw new Error(`Не заполнено поле: ${key}`);const content=Buffer.from(payload.contentBase64,"base64");const signature=Buffer.from(payload.signatureBase64,"base64");if(!content.length||content.length>2_000_000)throw new Error("Некорректный размер XML");if(!signature.length||signature.length>1_000_000)throw new Error("Некорректный размер подписи");const xml=content.toString("utf8");if(!xml.includes("СодИнфОтз")||!xml.includes("ПричОтз="))throw new Error("Передан не титул отзыва поручения");const config=konturConfig();const accessToken=await getKonturAccessToken();const flowResult=await diadocJson(`/V5/GetDocflows?boxId=${encodeURIComponent(config.boxId)}`,accessToken,{method:"POST",body:JSON.stringify({Requests:[{DocumentId:{MessageId:payload.messageId,EntityId:payload.parentEntityId}}]})});const flow=flowResult.Documents?.[0];const typeNamedId=flow?.DocumentInfo?.DocumentType?.TypeNamedId;if(!flow||typeNamedId&&typeNamedId!=="LogisticsForwardingOrder")throw new Error("Исходное поручение не найдено");const titles=flow.Docflow?.Titles||[];if(!titles.some(title=>Number(title.TitleIndex)===1&&title.AuthorSigning?.IsFinished===true))throw new Error("Т2 экспедитора ещё не подписан");if(titles.some(title=>Number(title.TitleIndex)===2))throw new Error("Т3 уже отправлен");const fullId=payload.powerOfAttorney?.fullId;const powerOfAttorney=payload.powerOfAttorney?.useDefault===true?{UseDefault:true}:fullId&&/^[0-9a-f-]{36}$/i.test(String(fullId.RegistrationNumber||""))&&/^\d{10,12}$/.test(String(fullId.IssuerInn||""))&&/^\d{10,12}$/.test(String(fullId.RepresentativeInn||""))?{FullId:{RegistrationNumber:fullId.RegistrationNumber,IssuerInn:fullId.IssuerInn,RepresentativeInn:fullId.RepresentativeInn},UseDefault:false}:null;const patch=await diadocJson("/V4/PostMessagePatch",accessToken,{method:"POST",body:JSON.stringify({BoxId:config.boxId,MessageId:payload.messageId,RecipientTitles:[{ParentEntityId:payload.parentEntityId,TitleIndex:2,SignedContent:{Content:payload.contentBase64,Signature:payload.signatureBase64,...(powerOfAttorney?{PowerOfAttorney:powerOfAttorney}:{})}}]})});signingControlCache.value=null;response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({ok:true,messageId:patch.MessageId,patchId:patch.PatchId}));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось отправить Т3"}));}})());return;
  }
  if(request.method==="POST"&&url.pathname==="/api/kontur/sync-counteragents"){
    response.writeHead(200,{"Content-Type":"application/x-ndjson; charset=utf-8","Cache-Control":"no-cache"});const send=payload=>response.write(JSON.stringify(payload)+"\n");void(async()=>{try{const result=await runCounteragentSync(event=>send({type:"progress",...event}));send({type:"complete",result});}catch(error){send({type:"error",error:error.message||"Не удалось обновить контрагентов из Диадока"});}finally{response.end();}})();return;
  }
  if(request.method==="GET"&&url.pathname==="/api/version"){
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
    response.end(JSON.stringify({version:appPackage.version,build:appBuild}));return;
  }
  if (request.method === "GET" && url.pathname === "/api/tms-status") {
    const configured=isTmsApiConfigured();
    response.writeHead(200,{"Content-Type":"application/json; charset=utf-8"});
    response.end(JSON.stringify({configured,requiresCredentials:!configured,sources:sourceStatus()})); return;
  }
  if (request.method === "POST" && url.pathname === "/api/trips/search") {
    let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>void(async()=>{try{
      const payload=JSON.parse(body||"{}");if(!Array.isArray(payload.containers))throw new Error("Не переданы номера контейнеров");
      const tmsRefresh=await ensureCurrentTms(payload.containers);
      let result=await sendGeneratorRequest({...payload,action:"search_trips"});if(result.error)throw new Error(result.error);
      result={...result,tmsRefresh};
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(result));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось выполнить поиск"}));}})());return;
  }
  if (request.method === "POST" && url.pathname === "/api/trips/refresh-history") {
    let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>void(async()=>{try{
      const payload=JSON.parse(body||"{}");const container=String(payload.container||"").trim().toUpperCase();
      if(!/^[A-Z]{4}\d{7}$/.test(container))throw new Error("Укажите номер контейнера для загрузки истории TMS");
      const credentials=resolveTmsCredentials(payload);
      const result=await refreshTmsContainers({...credentials,cacheDir:cacheRoot,containers:[container]});
      if(!result.auto)throw new Error(`TMS не вернула записи ТТН/CMR для ${container}`);
      markTmsContainersChecked([container]);
      restartGeneratorWorker();
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(result));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:error.message||"Не удалось загрузить историю контейнера"}));}})());return;
  }
  if (request.method === "GET" && url.pathname === "/api/orders/search") {
    void(async()=>{try{
      const result=await sendGeneratorRequest({action:"search_orders",query:url.searchParams.get("query")||"",limit:Number(url.searchParams.get("limit")||20)});if(result.error)throw new Error(result.error);
      response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify(result));
    }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось загрузить заказы"}));}})();return;
  }
  if (request.method === "GET" && url.pathname === "/api/source-cache") {
    const kind=url.searchParams.get("kind");
    const getFile=sourceFiles[kind||""];
    const file=getFile?.();
    if(!file||!fs.existsSync(file)){response.writeHead(404);response.end();return;}
    const isCsv=kind==="edo";response.writeHead(200,{"Content-Type":isCsv?"text/csv; charset=utf-8":"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet","Content-Disposition":`attachment; filename="${kind}.${isCsv?"csv":"xlsx"}"`}); fs.createReadStream(file).pipe(response); return;
  }
  if (request.method === "POST" && url.pathname === "/api/tms-captcha") {
    let body=""; request.setEncoding("utf8"); request.on("data",chunk=>body+=chunk); request.on("end",async()=>{
      try {
        const login=String(JSON.parse(body||"{}").login||"").trim();
        if(!login)throw new Error("Укажите логин TMS");
        const image=await generateTmsCaptcha(login);
        response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});
        response.end(JSON.stringify({image:captchaDataUrl(image)}));
      }catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({error:error.message||"Не удалось получить капчу TMS"}));}
    }); return;
  }
  if (request.method === "POST" && url.pathname === "/api/tms-update") {
    let body=""; request.setEncoding("utf8"); request.on("data",chunk=>body+=chunk); request.on("end",async()=>{
      response.writeHead(200,{"Content-Type":"application/x-ndjson; charset=utf-8","Cache-Control":"no-cache"});
      const send=(payload)=>response.write(JSON.stringify(payload)+"\n");
      try {
        const supplied=body?JSON.parse(body):{};
        const credentials=resolveTmsCredentials(supplied);
        fs.mkdirSync(referenceRoot,{recursive:true});
        const result=await syncTms({...credentials,cacheDir:cacheRoot,referenceDir:referenceRoot,onStatus:(key,state,message,details={})=>send({type:"status",key,state,message,...details})});
        send({type:"status",key:"apply",state:"working",message:"Перезагружаем справочники…"}); restartGeneratorWorker();
        send({type:"status",key:"apply",state:"saved",message:"Справочники применены"}); send({type:"complete",result}); response.end();
      } catch(error){send({type:"fatal",error:error.message||"Не удалось обновить данные из TMS",...(error instanceof TmsCaptchaError?{captchaImage:captchaDataUrl(error.image)}:{})});response.end();}
    }); return;
  }
  if (request.method === "POST" && url.pathname === "/api/cache-source") {
    const kind = url.searchParams.get("kind");
    if (!["cargo","auto","points","contracts","edo"].includes(kind || "")) { response.writeHead(400); response.end(); return; }
    const chunks=[]; request.on("data",chunk=>chunks.push(chunk)); request.on("end",()=>{
      try {
        const cache=cacheRoot; fs.mkdirSync(cache,{recursive:true}); fs.mkdirSync(referenceRoot,{recursive:true});
        const target=kind==="contracts"?path.join(referenceRoot,"contracts.json"):kind==="edo"?path.join(referenceRoot,"counteragents.csv"):path.join(cache,kind+".xlsx");
        const incoming=Buffer.concat(chunks);let normalizedIncoming=incoming;
        if(kind==="contracts"){
          let parsed;
          if(incoming[0]===0x50&&incoming[1]===0x4b){
            const workbook=XLSX.read(incoming,{type:"buffer",cellDates:true});
            const sheet=workbook.Sheets["LIST_CONTRACTS"]||workbook.Sheets[workbook.SheetNames[0]];
            parsed=contractRowsToCatalog(XLSX.utils.sheet_to_json(sheet,{defval:"",raw:true}));
            if(!parsed.length)throw new Error("В реестре LIST_CONTRACTS не найдены действующие договоры");
            normalizedIncoming=Buffer.from(JSON.stringify(parsed,null,2)+"\n","utf8");
          }else parsed=JSON.parse(incoming.toString("utf8").replace(/^\uFEFF/,""));
          if(!Array.isArray(parsed)||parsed.some(item=>!(item.client||item.carrier||item.counterparty)||!item.number)) throw new Error("Некорректный справочник договоров");
        }
        if(kind==="edo"){
          const header=incoming.toString("utf8").replace(/^\uFEFF/,"").split(/\r?\n/,1)[0]||"";
          for(const required of ["ИНН","КПП","Идентификатор участника ЭДО"]){if(!header.split(";").map(item=>item.replace(/^"|"$/g,"").trim()).includes(required))throw new Error(`В CSV отсутствует колонка «${required}»`);}
        }
        const unchanged=fs.existsSync(target) && fs.readFileSync(target).equals(normalizedIncoming);
        if(!unchanged) fs.writeFileSync(target,normalizedIncoming);
        if((kind==="contracts"||kind==="edo")&&!unchanged) restartGeneratorWorker();
        response.writeHead(200,{"Content-Type":"application/json"}); response.end(JSON.stringify({ok:true,unchanged}));
      } catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось сохранить справочник"}));}
    }); return;
  }
  if(request.method==="POST"&&url.pathname==="/api/edo-options"){
    let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>{void(async()=>{try{const payload=JSON.parse(body);const result=await sendGeneratorRequest({...payload,action:"edo_options"});if(result.error)throw new Error(result.error);let evidence=new Map();try{evidence=await loadSignedEdoEvidence(result.parties);}catch{}response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({parties:decorateEdoParties(result.parties,evidence)}));}catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось получить варианты ID ЭДО"}));}})();});return;
  }
  if(request.method==="GET"&&url.pathname==="/api/edo-directory"){
    void(async()=>{try{const parties=edoDirectoryParties();let evidence=new Map();try{evidence=await loadSignedEdoEvidence(parties);}catch{}response.writeHead(200,{"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"});response.end(JSON.stringify({parties:decorateEdoParties(parties,evidence),generatedAt:new Date().toISOString()}));}catch(error){response.writeHead(502,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось загрузить настройки ID ЭДО"}));}})();return;
  }
  if(request.method==="POST"&&url.pathname==="/api/edo-preference"){
    let body="";request.setEncoding("utf8");request.on("data",chunk=>body+=chunk);request.on("end",()=>{try{const payload=JSON.parse(body);const key=String(payload.key||"").trim();const participantId=String(payload.participantId||"").trim();if(!/^\d{10,12}\|/.test(key)||!participantId)throw new Error("Некорректный участник ЭДО");const selectedBy=normalizeEmployee(payload.selectedBy);if(!loadEmployees().includes(selectedBy))throw new Error("Выберите сотрудника, который закрепляет ID ЭДО");const preferences=loadEdoPreferences();preferences[key]={participantId,selectedBy,selectedAt:new Date().toISOString()};saveEdoPreferences(preferences);response.writeHead(200,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({ok:true,preference:preferences[key]}));}catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Не удалось сохранить выбор ID ЭДО"}));}});return;
  }
  if (request.method === "POST" && url.pathname === "/api/generate") {
    let body=""; request.setEncoding("utf8"); request.on("data",chunk=>{body+=chunk;}); request.on("end",()=>{void(async()=>{
      try {
        const payload=JSON.parse(body);
        await ensureCurrentTms([payload.container],{strict:true});
        payload.savedCorrections=loadManualCorrections();
        const edoOptions=await sendGeneratorRequest({...payload,action:"edo_options"});
        if(edoOptions.error)throw new Error(edoOptions.error);
        let evidence=new Map();try{evidence=await loadSignedEdoEvidence(edoOptions.parties);}catch{}
        const decoratedEdoParties=decorateEdoParties(edoOptions.parties,evidence);const unresolvedEdoParties=decoratedEdoParties.filter(party=>!party.selectedId);if(unresolvedEdoParties.length){const missing=unresolvedEdoParties.filter(party=>!(party.options||[]).length);const prefix=missing.length?"Нет ID в справочнике ЭДО для":"Выберите ID ЭДО для";throw new Error(`${prefix}: ${[...new Set(unresolvedEdoParties.map(party=>party.name))].join(", ")}`);}payload.edoOverrides=Object.fromEntries(decoratedEdoParties.map(party=>[party.role,party.selectedId]));
        if(payload.kind==="order"){
          const addresses=await sendGeneratorRequest({...payload,action:"resolve_order_addresses"});
          if(addresses.error)throw new Error(addresses.error);
          const [loading,delivery]=await Promise.all([resolveGarAddress(addresses.loading),resolveGarAddress(addresses.delivery)]);
          payload.garAddresses={loading,delivery};
          const garWarnings=[];
          if(!loading)garWarnings.push("Для адреса погрузки не определён код ФИАС. Скорректируйте адрес вручную в заявке перед подписанием.");
          if(!delivery)garWarnings.push("Для адреса выгрузки не определён код ФИАС. Скорректируйте адрес вручную в заявке перед подписанием.");
          if(garWarnings.length&&!payload.confirmWarnings){
            response.writeHead(200,{"Content-Type":"application/json; charset=utf-8"});
            response.end(JSON.stringify({requiresConfirmation:true,warnings:garWarnings}));
            return;
          }
        }
        const result=await sendGeneratorRequest(payload);
        if(!result.error&&result.content&&payload.saveManualValues===true)saveManualCorrections(result.appliedCorrections);
        response.writeHead(result.error?400:200,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify(result));
      } catch(error){response.writeHead(400,{"Content-Type":"application/json; charset=utf-8"});response.end(JSON.stringify({error:error.message||"Некорректный запрос"}));}
    })();}); return;
  }
  const relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
  const staticFile = path.join(clientRoot, relativePath);
  if (relativePath && staticFile.startsWith(clientRoot) && fs.existsSync(staticFile) && fs.statSync(staticFile).isFile()) {
    response.writeHead(200, { "Content-Type": types[path.extname(staticFile)] || "application/octet-stream", "Cache-Control":"no-cache" });
    fs.createReadStream(staticFile).pipe(response);
    return;
  }
  const proxy = http.request({ hostname:"127.0.0.1", port:appPort, path:request.url, method:request.method, headers:request.headers }, (upstream) => {
    const headers = { ...upstream.headers };
    if (headers.location) {
      headers.location = headers.location.replace(`127.0.0.1:${appPort}`, request.headers.host || `127.0.0.1:${publicPort}`);
    }
    response.writeHead(upstream.statusCode || 502, headers);
    upstream.pipe(response);
  });
  proxy.on("error", () => { response.writeHead(503, {"Content-Type":"text/plain; charset=utf-8"}); response.end("AGR is starting. Refresh the page in a few seconds."); });
  request.pipe(proxy);
});

server.listen(publicPort, process.env.HOST || "0.0.0.0", () => console.log(`AGR local website: http://127.0.0.1:${publicPort}`));
const dailyCounteragentSync=()=>{const file=sourceFiles.edo();const fresh=fs.existsSync(file)&&Date.now()-fs.statSync(file).mtimeMs<24*60*60_000;if(!fresh&&loadKonturTokens()?.access_token)void runCounteragentSync(()=>{}).catch(error=>console.error("Daily counteragent sync:",error.message));};
setTimeout(dailyCounteragentSync,20_000);const counteragentTimer=setInterval(dailyCounteragentSync,60*60_000);counteragentTimer.unref();
setTimeout(ensureMondayStatisticsSnapshot,30_000);const mondaySnapshotTimer=setInterval(ensureMondayStatisticsSnapshot,5*60_000);mondaySnapshotTimer.unref();
const stop = () => { server.close(); app.kill(); if(generatorWorker) generatorWorker.kill(); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
app.on("exit", (code) => { if (code) process.exitCode = code; server.close(); });
import {waybillTitleFlags,waybillIdentityResolver} from './statistics-waybill-titles.mjs';

import {waybillBusinessIdentity,classifyDuplicateWaybills} from "./statistics-duplicates.mjs";
