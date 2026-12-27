import test from 'node:test';
import assert from 'node:assert/strict';
import { runMonitor } from '../src/monitor.js';
const now=Date.UTC(2026,11,25,12);
const a={UserId:7,DeviceInfoId:99,AssignmentCount:1,DeviceType:640,BatteryDisconnect:1,NetworkIssue:1,SensorDisconnect:1,EmailId:'x@example.com; X@example.com'};
const row={PacketUtc:new Date(now),CheckedUtc:new Date(now),IO_66:8000,IO_9:100,AgeSeconds:0};
const past={...row,PacketUtc:new Date(now-5*60000)};
const config={io66Divisor:1000,batteryThreshold:8,batteryMinutes:5,sensorThreshold:150,sensorMinutes:60,networkHours:24,gapMinutes:15};
const logger={info(){},warn(){}};
test('dry-run reads one history window per device; no writes, locks or email',async()=>{
  let reads=0;
  const db={listAssignments:async()=>[a,{...a,UserId:8}],latest:async()=>new Map([[99,row]]),history:async()=>{reads++;return [past];}};
  const s=await runMonitor(db,null,{...config,dryRun:true},logger);
  assert.equal(s.opened,2);assert.equal(reads,1);assert.equal(s.sent,0);
});
test('simulated live run: claim before SMTP and persist accepted mail',async()=>{
  const actions=[];const delivery={EventId:1,DeliveryId:2,Recipient:'x@example.com',AlertType:'BatteryDisconnect'};
  const db={lock:async()=>async()=>actions.push('unlock'),recoverSending:async()=>{},listAssignments:async()=>[a],
    latest:async()=>new Map([[99,row]]),history:async()=>[past],
    applyDecision:async(_a,d,_s,emails)=>{assert.equal(d.open,'BatteryDisconnect');assert.deepEqual(emails,['x@example.com']);return 1;},
    pending:async()=>[delivery],claim:async()=>{actions.push('claim');return 'claimed';},
    complete:async()=>actions.push('persist')};
  const stats=await runMonitor(db,{send:async()=>actions.push('smtp')},{...config,dryRun:false},logger);
  assert.deepEqual(actions,['claim','smtp','persist','unlock']);assert.equal(stats.sent,1);
});
test('simulated ambiguous failure never marks delivery sent',async()=>{
  const actions=[];
  const db={lock:async()=>async()=>{},recoverSending:async()=>{},listAssignments:async()=>[a],
    latest:async()=>new Map([[99,row]]),history:async()=>[past],applyDecision:async()=>1,pending:async()=>[{}],
    claim:async()=>'claimed',failed:async(_r,safe)=>actions.push(safe),complete:async()=>assert.fail('must not mark sent')};
  const stats=await runMonitor(db,{send:async()=>{throw Error('timeout');}},{...config,dryRun:false},logger);
  assert.deepEqual(actions,[false]);assert.equal(stats.uncertain,1);
});


test('offline single low battery reading is labeled last-known',async()=>{
  const offline={...row,PacketUtc:new Date(now-24*3600000),AgeSeconds:86400};
  let evidence=[];
  const db={listAssignments:async()=>[a],latest:async()=>new Map([[99,offline]]),history:async()=>evidence};
  const first=await runMonitor(db,null,{...config,dryRun:true},logger);
  assert.equal(first.opened,1);
  evidence=[{...offline,PacketUtc:new Date(offline.PacketUtc.getTime()-5*60000)}];
  let type, message;
  Object.assign(db,{
    lock:async()=>async()=>{},recoverSending:async()=>{},applyDecision:async(_a,d)=>{type=d.open;return 1;},
    pending:async()=>[{AlertType:type,EventId:1,Recipient:'test@example.com'}],
    claim:async()=>'claimed',complete:async()=>{}
  });
  await runMonitor(db,{send:async r=>{message=r;}},{...config,dryRun:false},logger);
  assert.equal(type,'BatteryDisconnect');assert.equal(message.LastKnownOnly,true);
});

test('network recovery persists distinct observations across runs and dry-run never persists',async()=>{
  let evidence={},writes=0,decisions=[],clock=now-5*60000,packet=clock;
  const marker=new Date(now-30*3600000);
  const network={...a,EventId:1,AlertType:'NetworkIssue',LastCheckedNetworkIssue:marker,ObservedPacketUtc:marker,ObservedReceiveUtc:marker};
  const db={lock:async()=>async()=>{},recoverSending:async()=>{},listAssignments:async()=>[network],
    latest:async()=>new Map([[99,{...row,IO_66:12000,IO_9:300,PacketUtc:new Date(packet),CheckedUtc:new Date(clock),AgeSeconds:(clock-packet)/1000,ReceiveVerified:1}]]),
    networkEvidence:async()=>evidence,
    saveNetworkEvidence:async(_id,e)=>{writes++;evidence=e;},
    applyDecision:async(_a,d)=>{decisions.push(d);return null;}
  };
  const live={...config,dryRun:false};
  await runMonitor(db,null,{...config,dryRun:true},logger);
  assert.equal(writes,0);assert.deepEqual(evidence,{});
  await runMonitor(db,null,live,logger);
  assert.equal(writes,1);assert.equal(decisions.length,0);
  clock=now;
  await runMonitor(db,null,live,logger);
  assert.equal(writes,1);assert.equal(decisions.length,0);
  packet=now;
  await runMonitor(db,null,live,logger);
  assert.equal(writes,2);assert.equal(decisions.length,1);
  assert.equal(decisions[0].resolve,true);assert.deepEqual(decisions[0].clear,['NetworkIssue']);
});
test('unresolved battery and sensor recovery read healthy packet history even after fault ceased',async()=>{
  const marker=new Date(now-20*60000);
  for(const [type,markerName,minutes,edc] of [['BatteryDisconnect','LastCheckedBatteryDisconnect',5,300],['SensorDisconnect','LastCheckedSensorDisconnect',10,151]]){
    let read=0;
    const assignment={...a,EventId:1,AlertType:type,[markerName]:marker,ObservedReceiveUtc:marker,ObservedPacketUtc:marker};
    const healthy={...row,IO_66:12000,IO_9:edc};
    const db={listAssignments:async()=>[assignment],latest:async()=>new Map([[99,healthy]]),
      history:async(_device,_packet,duration)=>{read=duration;return [{...healthy,PacketUtc:new Date(now-minutes*60000)}];}};
    const result=await runMonitor(db,null,{...config,dryRun:true},logger);
    assert.equal(read,minutes);assert.equal(result.resolved,1);
  }
});
test('confirmed battery under sensor incident invokes internal record, not mail delivery',async()=>{
  const marker=new Date(now-30*60000);
  const sensor={...a,EventId:1,AlertType:'SensorDisconnect',LastCheckedSensorDisconnect:marker,ObservedReceiveUtc:marker,ObservedPacketUtc:marker};
  let recorded=0;
  const db={lock:async()=>async()=>{},recoverSending:async()=>{},listAssignments:async()=>[sensor],latest:async()=>new Map([[99,row]]),history:async()=>[past],
    applyDecision:async(_a,d)=>{assert.equal(d.suppressed,'BatteryDisconnect');assert.equal(d.open,null);assert.equal(d.deliver,null);recorded++;return null;}};
  const stats=await runMonitor(db,{send:async()=>assert.fail('must not send another email')},{...config,dryRun:false},logger);
  assert.equal(recorded,1);assert.equal(stats.suppressedBatteryObservations,1);assert.equal(stats.sent,0);
});


test('offline final low voltage sends Battery Disconnect without querying five-minute history',async()=>{
  const offline={...row,IO_66:7500,IO_9:172,PacketUtc:new Date(now-24*3600000),AgeSeconds:86400};
  const db={lock:async()=>async()=>{},recoverSending:async()=>{},listAssignments:async()=>[a],
    latest:async()=>new Map([[99,offline]]),
    history:async()=>assert.fail('offline low voltage must not require historical confirmation'),
    applyDecision:async(_a,d)=>{assert.equal(d.open,'BatteryDisconnect');return 1;},
    pending:async()=>[{AlertType:'BatteryDisconnect',ObservedVoltage:7.5,EventId:1,Recipient:'test@example.com'}],
    claim:async()=>'claimed',complete:async()=>{}};
  let delivered;
  const stats=await runMonitor(db,{send:async r=>{delivered=r;}},{...config,dryRun:false},logger);
  assert.equal(stats.sent,1);
  assert.equal(delivered.AlertType,'BatteryDisconnect');
  assert.equal(delivered.LastKnownOnly,true);
  assert.equal(delivered.LowVoltageOffline,true);
});


