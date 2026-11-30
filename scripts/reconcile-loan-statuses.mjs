import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {reconcile,fromExport,digest,applyChanges} from './loan-sheet-reconciliation.mjs';

const args=process.argv.slice(2),option=name=>{const i=args.indexOf(name);return i<0?null:args[i+1];};
const sourceFile=args[0],out=resolve(option('--out')||'artifacts/loan-reconciliation');
if(!sourceFile)throw Error('Usage: node scripts/reconcile-loan-statuses.mjs source.json [--export crm.json] [--out DIR] [--apply --plan-sha SHA256]');
const source=JSON.parse(await readFile(sourceFile,'utf8'));
await mkdir(out,{recursive:true,mode:0o700});
const save=async(name,data)=>writeFile(resolve(out,name),JSON.stringify(data,null,2),{mode:0o600,flag:'wx'});
const exportFile=option('--export');
if(exportFile){
 if(args.includes('--apply'))throw Error('An offline export cannot authorize live writes');
 const plan=reconcile(source,fromExport(JSON.parse(await readFile(exportFile,'utf8'))));
 await save('offline-plan.json',plan);
 console.log(JSON.stringify({mode:'offline',total:plan.entries.length,counts:plan.counts,out}));
}else{
 if(!process.env.MYSQL_URL)throw Error('MYSQL_URL is required; credentials must stay server-private');
 const mysql=(await import('mysql2/promise')).default;
 const db=await mysql.createConnection(process.env.MYSQL_URL);let transaction=false;
 try{
  await db.query("SET SESSION time_zone='+00:00'");
  const readLeads=async()=>{const [rows]=await db.execute(`SELECT l.*,
   EXISTS(SELECT 1 FROM suppressions s WHERE s.phone=l.phone) blocked,
   EXISTS(SELECT 1 FROM inventory_sales s WHERE s.lead_id=l.id) has_sale,
   EXISTS(SELECT 1 FROM activities a WHERE a.lead_id=l.id AND a.kind='update' AND a.note LIKE 'Мэдээлэл шинэчилсэн:%') manual_status_edit
   FROM leads l WHERE l.created_at>=? AND l.created_at<? ORDER BY l.id`,['2026-10-31T16:00:00.000Z','2026-11-30T16:00:00.000Z']);return rows;};
  const before=await readLeads(),plan=reconcile(source,before),sha=digest({source,changes:plan.changes});
  await save('before.json',before);await save('plan.json',{sha,...plan});
  console.log(JSON.stringify({mode:'dry-run',total:plan.entries.length,counts:plan.counts,sha,out}));
  if(args.includes('--apply')){
   if(option('--plan-sha')!==sha)throw Error('Reviewed plan SHA does not match current source and database; no changes applied');
   await db.beginTransaction();transaction=true;
   // Same lock as the application serializes lead/inventory writes during this transaction.
   await db.query('SELECT id FROM crm_write_lock WHERE id=1 FOR UPDATE');
   const current=await readLeads();if(digest(current)!==digest(before))throw Error('Concurrent CRM edit; rerun dry-run');
   const protectedSnapshot=async()=>{const result={};for(const table of ['inventory_sales','inventory_stock_moves','direct_sale_requests','sms_rules']){
    const [rows]=await db.query('SELECT * FROM `'+table+'`');result[table]=digest(rows.map(r=>JSON.stringify(r)).sort());
   }return result;};
   const protectedBefore=await protectedSnapshot(),now=new Date().toISOString();
   const applied=await applyChanges(db,plan.changes,now);
   if(digest(protectedBefore)!==digest(await protectedSnapshot()))throw Error('Inventory or SMS rules changed; rolled back');
   await save('pending-commit.json',{sha,applied,protectedTablesPreserved:true});
   await db.commit();transaction=false;
   const final=await readLeads();for(const a of applied)if(final.find(l=>l.id===a.id)?.status!==a.after)throw Error('Post-commit verification failed');
   await save('applied.json',{sha,applied,protectedTablesPreserved:true,verified:true});
   console.log(JSON.stringify({mode:'applied',updated:applied.length,verified:true,out}));
  }
 }catch(error){if(transaction)await db.rollback();throw error;}finally{await db.end();}
}
