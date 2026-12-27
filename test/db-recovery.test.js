import test from 'node:test';
import assert from 'node:assert/strict';
import { Database } from '../src/db.js';
test('suppressed battery fault is inserted once per blocking sensor incident without opening delivery',async()=>{
  const db=new Database({sql:{server:'localhost',database:'test',user:'test',password:'test'}});
  const a={UserId:1,DeviceInfoId:2,EventId:3,AlertType:'SensorDisconnect',BatteryDisconnect:1,SensorDisconnect:1,NetworkIssue:1,EmailId:'test@example.com',ObservedReceiveUtc:new Date('2026-12-25T12:00:00Z')};
  db.tx=async fn=>fn({});
  db.current=async()=>a;
  const queries=[];
  db.query=async(_owner,statement,values)=>{queries.push({statement,values});return /SELECT EventId,AlertType/.test(statement)?[{EventId:3,AlertType:'SensorDisconnect'}]:[];};
  const result=await db.applyDecision(a,{clear:[],resolve:false,open:null,deliver:null,suppressed:'BatteryDisconnect'},
    {latest:{at:Date.UTC(2026,11,25,13),voltage:7,edc:100},receivedAt:Date.UTC(2026,11,25,13)},['test@example.com']);
  assert.equal(result,null);
  assert.equal(queries.length,2);
  assert.match(queries[1].statement,/INSERT dbo\.DeviceAlertSuppressedFaultHistory/);
  assert.match(queries[1].statement,/WHERE NOT EXISTS/);
  assert.equal(queries[1].values.blockEvent,3);
  assert.ok(!queries.some(q=>/INSERT dbo\.DeviceAlertDeliveryHistory/.test(q.statement)));
});


test('revised schema preflight reports additive migration before monitoring',async()=>{
  const db=new Database({sql:{server:'localhost',database:'test',user:'test',password:'test'}});
  db.query=async()=>[{Ready:0}];
  await assert.rejects(()=>db.checkRecoverySchema(),{code:'RECOVERY_SCHEMA_MISSING'});
  db.query=async()=>[{Ready:1}];
  await db.checkRecoverySchema();
});

