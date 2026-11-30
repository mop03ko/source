import {createHash,randomUUID} from 'node:crypto';

export const spreadsheetId='1M2axJmy54eQ7ksUS-6bZLACftqkWHFQ4tj82h88DPbk';
export const statusMap={
 'харилцагч татгалзсан':'lost','татгалзсан':'lost','материал хүлээгдэж байгаа':'materials',
 'хүлээгдэж байгаа':'pending','шийдвэрлэсэн, аваагүй':'pending','шийдвэрлэсэн, авсан':'won',
 'холбогдоогүй':'unreachable','өдөр товлосон':'appointment','мэдээлэл авсан':'contacted',
};
export const stages={new:'Шинэ хүсэлт',lost:'Татгалзсан',materials:'Материал бүрдүүлж буй',pending:'Шийдвэр хүлээж буй',won:'Худалдан авсан',unreachable:'Холбогдоогүй',appointment:'Уулзалт товлосон',contacted:'Холбогдсон'};
const norm=v=>String(v??'').normalize('NFC').trim().replace(/\s+/g,' ').toLowerCase();
const registration=v=>norm(v).replace(/\s/g,'');
export const phone=v=>{let p=String(v??'').replace(/[\s()+-]/g,'');if(/^976\d{8}$/.test(p))p=p.slice(3);return /^\d{8}$/.test(p)?p:null;};
export const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
export function wallTime(iso){const ms=Date.parse(iso);return Number.isFinite(ms)?new Date(ms+8*3600000).toISOString().slice(0,19).replace('T',' '):null;}
export function sourceTime(row){
 if(row.createdUtc)return wallTime(row.createdUtc);
 return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(row.date||'')?row.date:null;
}
export function fromExport(rows){return rows.map(r=>({...r,created_at:r.date.slice(0,19).replace(' ','T')+'+08:00',registration:r.reg,status:Object.entries(stages).find(([,label])=>label===r.status)?.[0]||r.status}));}
export function reconcile(source,leads){
 if(source.spreadsheetId!==spreadsheetId||source.month!=='2026-11'||!Array.isArray(source.rows))throw Error('Expected the November 2026 AntMall source snapshot');
 const ids=new Set();for(const lead of leads){if(ids.has(lead.id))throw Error('Duplicate CRM ID');ids.add(lead.id);}
 const byIdentity=new Map();for(const lead of leads){const p=phone(lead.phone),time=wallTime(lead.created_at);if(!p||!time)continue;const key=p+'|'+time.slice(0,16);byIdentity.set(key,[...(byIdentity.get(key)||[]),lead]);}
 const entries=source.rows.map(row=>{
  const item={kind:row.kind,row:row.row,sheetStatus:row.status,target:statusMap[norm(row.status)]||null,note:row.note||'',staff:row.staff||'',source:row};
  const time=sourceTime(row),p=phone(row.phone);
  if(!time?.startsWith(source.month+'-')||!p)return {...item,reason:'invalid_identity'};
  const candidates=(byIdentity.get(p+'|'+time.slice(0,16))||[]).filter(l=>time.length===16||wallTime(l.created_at)===time);
  if(candidates.length!==1)return {...item,reason:candidates.length?'ambiguous':'unmatched'};
  const lead=candidates[0];item.id=lead.id;item.before=lead;
  // Historical displaced markers exist. A marker never overrides other identity fields.
  if(row.marker&&row.marker!==lead.id)return {...item,reason:'marker_conflict'};
  if(registration(row.reg)&&registration(lead.registration)&&registration(row.reg)!==registration(lead.registration))return {...item,reason:'registration_conflict'};
  if(norm(row.product)!==norm(lead.product))return {...item,reason:'product_conflict'};
  if(!norm(row.status))return {...item,reason:'blank_status'};
  if(!item.target)return {...item,reason:'unknown_status'};
  if(lead.deleted_at||lead.blocked||lead.has_sale)return {...item,reason:'protected_record'};
  if(lead.status===item.target)return {...item,reason:'already_matches'};
  if(lead.status!=='new'||lead.manual_status_edit)return {...item,reason:'crm_status_conflict'};
  return {...item,reason:'change'};
 });
 const counts=new Map();for(const e of entries)if(e.id)counts.set(e.id,(counts.get(e.id)||0)+1);
 for(const e of entries)if(e.id&&counts.get(e.id)>1)e.reason='duplicate_source';
 return {entries,counts:entries.reduce((a,e)=>(a[e.reason]=(a[e.reason]||0)+1,a),{}),changes:entries.filter(e=>e.reason==='change')};
}
export function changeValues(entry,now){
 const closed=['won','lost','invalid'].includes(entry.target);
 return {status:entry.target,next_at:closed?null:entry.before.next_at,next_action:closed?'Хаагдсан':entry.before.next_action,version:entry.before.version+1,updated_at:now};
}
export function activityNote(entry){
 const gid=entry.kind==='web'?2042487499:1363608705;
 const link=`https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${gid}&range=A${entry.row}`;
 return `2026-11 Sheet тулгалт. ${stages[entry.before.status]||entry.before.status} → ${stages[entry.target]||entry.target}. Эх төлөв: ${entry.sheetStatus.trim()}. ${link}\n${entry.target==='won'?'Түүхэн худалдан авалтын төлөвийг Sheet-ээс нөхөв; шинэ борлуулалт, агуулахын хөдөлгөөн, SMS үүсгээгүй.\n':''}${entry.note?`Sheet тэмдэглэл: ${entry.note}`:''}`;
}
// Caller owns the transaction and the application's write lock.
export async function applyChanges(db,changes,now){
 const applied=[];
 for(const entry of changes){
  const next=changeValues(entry,now),op=randomUUID();
  const [result]=await db.execute('UPDATE leads SET status=?,next_at=?,next_action=?,updated_at=?,version=version+1,op=? WHERE id=? AND version=? AND status=?',
   [next.status,next.next_at,next.next_action,now,op,entry.id,entry.before.version,entry.before.status]);
  if(result.affectedRows!==1)throw Error('Concurrent CRM edit; rolled back');
  await db.execute("INSERT INTO activities(id,lead_id,phone,kind,note,actor,created_at) VALUES(?,?,?,'sheet_update',?,'Sheet reconciliation 2026-11',?)",
   [op,entry.id,entry.before.phone,activityNote(entry),now]);
  const [[after]]=await db.execute('SELECT * FROM leads WHERE id=?',[entry.id]);
  for(const [key,value] of Object.entries(entry.before)){
   if(['blocked','has_sale','manual_status_edit','op'].includes(key))continue;
   const expected=Object.hasOwn(next,key)?next[key]:value;
   if(after[key]!==expected)throw Error('Readback mismatch: '+key);
  }
  applied.push({id:entry.id,sourceRow:entry.row,kind:entry.kind,before:entry.before.status,after:entry.target,activityId:op});
 }
 return applied;
}
