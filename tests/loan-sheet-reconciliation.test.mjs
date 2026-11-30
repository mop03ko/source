import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {reconcile,spreadsheetId,changeValues,activityNote,applyChanges} from '../scripts/loan-sheet-reconciliation.mjs';
const row={kind:'web',row:3000,date:'2026-11-20 10:00:00',phone:'99000001',reg:'АА00000000',product:'Phone',status:' Шийдвэрлэсэн, авсан ',marker:'lead-1',note:'Sheet note'};
const lead={id:'lead-1',phone:'99000001',registration:'АА00000000',product:'Phone',created_at:'2026-11-20T02:00:00.000Z',status:'new',version:2,next_at:null,next_action:'Ажилтантай холбох хүлээлт'};
const run=(rows=[row],leads=[lead])=>reconcile({spreadsheetId,month:'2026-11',rows},leads);
test('historical purchase matches full identity and emits explicit provenance',()=>{const p=run();assert.equal(p.changes.length,1);assert.equal(p.changes[0].target,'won');assert.match(activityNote(p.changes[0]),/шинэ борлуулалт, агуулахын хөдөлгөөн, SMS үүсгээгүй/);});
test('blank status never erases current status',()=>assert.equal(run([{...row,status:''}]).entries[0].reason,'blank_status'));
test('known CRM status is protected and same status is idempotent',()=>{assert.equal(run([row],[{...lead,status:'pending'}]).entries[0].reason,'crm_status_conflict');assert.equal(run([row],[{...lead,status:'won'}]).entries[0].reason,'already_matches');});
test('wrong marker, product or registration cannot match',()=>{for(const [field,value,reason] of [['marker','other','marker_conflict'],['product','Other','product_conflict'],['reg','ББ00000000','registration_conflict']])assert.equal(run([{...row,[field]:value}]).entries[0].reason,reason);});
test('same phone at another time is another request',()=>assert.equal(run([{...row,date:'2026-11-20 11:00:00'}]).entries[0].reason,'unmatched'));
test('duplicate identities and duplicate source rows never produce writes',()=>{assert.equal(run([row],[lead,{...lead,id:'lead-2'}]).entries[0].reason,'ambiguous');assert.equal(run([row,{...row,row:3001}]).changes.length,0);});
test('raw Sheet millisecond timestamp resolves displayed rounding without time tolerance',()=>{assert.equal(run([{...row,kind:'online',createdUtc:'2026-11-20T01:59:59.600Z'}],[{...lead,created_at:'2026-11-20T01:59:59.600Z'}]).changes.length,1);assert.equal(run([{...row,date:'2026-11-20 10:00:04'}]).changes.length,0);});
test('deleted, suppressed, sale-linked and manually reset records are protected',()=>{for(const key of ['deleted_at','blocked','has_sale','manual_status_edit'])assert.equal(run([row],[{...lead,[key]:1}]).changes.length,0);});
test('closing clears followup; active stages preserve it and owner is not altered',()=>{const purchase=run().changes[0];assert.equal(changeValues(purchase,'now').next_action,'Хаагдсан');const pending=run([{...row,status:'Хүлээгдэж байгаа'}]).changes[0];assert.equal(changeValues(pending,'now').next_action,lead.next_action);assert.equal(changeValues(pending,'now').version,3);assert.equal(Object.hasOwn(changeValues(pending,'now'),'owner'),false);});
test('source identity validation rejects wrong month, bad phone and wrong source',()=>{assert.equal(run([{...row,phone:'bad'}]).entries[0].reason,'invalid_identity');assert.equal(run([{...row,date:'2026-10-20 10:00:00'}]).entries[0].reason,'invalid_identity');assert.throws(()=>reconcile({spreadsheetId:'wrong',month:'2026-11',rows:[row]},[lead]));});
function database(){
 const sql=new DatabaseSync(':memory:');
 sql.exec(`CREATE TABLE leads(id TEXT PRIMARY KEY,phone TEXT,registration TEXT,product TEXT,created_at TEXT,status TEXT,version INTEGER,next_at TEXT,next_action TEXT,owner TEXT,updated_at TEXT,op TEXT);
 CREATE TABLE activities(id TEXT PRIMARY KEY,lead_id TEXT,phone TEXT,kind TEXT,note TEXT,actor TEXT,created_at TEXT);
 CREATE TABLE inventory_sales(id TEXT PRIMARY KEY,qty INTEGER); INSERT INTO inventory_sales VALUES('old-sale',3);
 CREATE TABLE inventory_stock_moves(id TEXT PRIMARY KEY,qty_delta INTEGER); INSERT INTO inventory_stock_moves VALUES('old-stock',-3);
 CREATE TABLE sms_rules(status TEXT PRIMARY KEY,enabled INTEGER); INSERT INTO sms_rules VALUES('won',1);`);
 const saved={...lead,owner:'staff@example.test',updated_at:lead.created_at,op:'import'};
 sql.prepare('INSERT INTO leads('+Object.keys(saved).join(',')+') VALUES('+Object.keys(saved).map(()=>'?').join(',')+')').run(...Object.values(saved));
 const db={async execute(query,params=[]){const statement=sql.prepare(query);if(query.startsWith('SELECT'))return [statement.all(...params)];return [{affectedRows:statement.run(...params).changes}];}};
 return {sql,db,saved};
}
test('SQL apply appends provenance, preserves owner and does not change sale, stock or SMS rules',async()=>{
 const {sql,db,saved}=database();try{
  const plan=run([row],[saved]);sql.exec('BEGIN');await applyChanges(db,plan.changes,'2026-11-30T11:00:00.000Z');sql.exec('COMMIT');
  const after=sql.prepare('SELECT * FROM leads').get();assert.equal(after.status,'won');assert.equal(after.owner,saved.owner);assert.equal(after.version,3);
  assert.equal(sql.prepare('SELECT count(*) n FROM activities').get().n,1);
  assert.equal(sql.prepare('SELECT qty FROM inventory_sales').get().qty,3);
  assert.equal(sql.prepare('SELECT qty_delta FROM inventory_stock_moves').get().qty_delta,-3);
  assert.equal(sql.prepare('SELECT enabled FROM sms_rules').get().enabled,1);
  assert.equal(run([row],[after]).changes.length,0);
 }finally{sql.close();}
});
test('SQL stale version rolls back the preceding write and its activity',async()=>{
 const {sql,db,saved}=database();try{
  const entry=run([row],[saved]).changes[0];sql.exec('BEGIN');
  await assert.rejects(()=>applyChanges(db,[entry,{...entry,id:'missing'}],'2026-11-30T11:00:00.000Z'),/Concurrent CRM edit/);
  sql.exec('ROLLBACK');assert.equal(sql.prepare('SELECT status FROM leads').get().status,'new');assert.equal(sql.prepare('SELECT count(*) n FROM activities').get().n,0);
 }finally{sql.close();}
});
