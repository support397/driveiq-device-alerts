import test from 'node:test';
import assert from 'node:assert/strict';
import { assessment, decide, recipients, voltage, parseReading, advanceNetworkEvidence, withNetworkEvidence } from '../src/rules.js';
const now=Date.UTC(2026,11,25,12);
const device={DeviceInfoId:99,DeviceType:640};
const config={io66Divisor:1000,batteryThreshold:8,batteryMinutes:5,batteryRecoveryMinutes:5,sensorThreshold:150,sensorMinutes:60,sensorRecoveryMinutes:10,networkHours:24,gapMinutes:15};
const a={BatteryDisconnect:1,NetworkIssue:1,SensorDisconnect:1};
const row=(minutes,power=12500,edc=300,age=0,verified=1)=>({PacketUtc:new Date(now-minutes*60000),IO_66:power,IO_9:edc,AgeSeconds:age,ReceiveVerified:verified});
const state=(latest,history=[],clock=now,available=true)=>assessment(device,latest,history,config,clock,available);
const pick=(latest,history=[],assignment=a)=>decide(assignment,state(latest,history)).open;
const sensorHistory=(power=12000,edc=150,end=0)=>[10,20,30,40,50,60,61].map(m=>row(m+end,power,edc));
const event=(type,minutes=20)=>({AlertType:type,ObservedPacketUtc:new Date(now-minutes*60000),ObservedReceiveUtc:new Date(now-minutes*60000)});
const observe=(s,p={})=>advanceNetworkEvidence(s,p,config);
test('verified millivolts, null and zero are distinct',()=>{
  assert.equal(voltage(8000,device,config),8);
  assert.equal(voltage(8001,device,config),8.001);
  assert.equal(parseReading(null),null);assert.equal(parseReading(''),null);
  assert.equal(parseReading('0'),0);assert.equal(parseReading(false),null);
});
test('battery needs five minutes and boundary is inclusive',()=>{
  assert.equal(pick(row(0,8000),[row(5,8000)]),'BatteryDisconnect');
  assert.equal(pick(row(0,8000),[row(4,8000)]),null);
  assert.equal(pick(row(0,8001),[row(5,8000)]),null);
  assert.equal(pick(row(0,0),[row(5,0)]),'BatteryDisconnect');
  assert.equal(pick(row(0,8000),[row(3,9000),row(5,8000)]),null);
  assert.equal(pick(row(0,null),[row(5,0)]),null);
  assert.equal(pick(row(0,8000),[row(3,null),row(5,8000)]),null);
});
test('sensor more than an hour, power present throughout',()=>{
  assert.equal(pick(row(0,12000,150),sensorHistory()),'SensorDisconnect');
  assert.equal(pick(row(0,12000,150),sensorHistory().slice(0,-1)),null);
  assert.equal(pick(row(0,12000,151),sensorHistory()),null);
  assert.equal(pick(row(0,null,100),sensorHistory()),null);
  assert.equal(pick(row(0,8000,100),sensorHistory()),null);
  assert.equal(pick(row(0,12000,100),[...sensorHistory(),row(25,null,100)]),null);
  assert.equal(pick(row(0,12000,100),[...sensorHistory(),row(25,12000,151)]),null);
  assert.equal(pick(row(0,12000,100),[row(61,12000,100)]),null);
  assert.equal(pick(row(0,12000,100),[...sensorHistory(),row(61,12000,151)]),null);
});
test('24h network fallback for unconfirmed sensor faults or missing voltage; low voltage is battery',()=>{
  assert.equal(pick(row(1440,12000,300,86400)),'NetworkIssue');
  assert.equal(pick(row(1439,12000,300,86399)),null);
  assert.equal(pick(row(1440,8000,300,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,12000,150,86400)),'NetworkIssue');
  assert.equal(pick(row(1440,null,149,86400)),'NetworkIssue');
  assert.equal(pick(row(1440,8000,300,86400),[row(1444,8000,300)]),'BatteryDisconnect');
  assert.equal(pick(row(1440,12000,150,86400),sensorHistory(12000,150,1440).slice(0,-1)),'NetworkIssue');
  assert.equal(pick(null),null);
  assert.equal(pick(row(0,12000,300,0)),null);
});
test('offline confirmed battery or powered sensor overrides network, only enabled physical type can email',()=>{
  assert.equal(pick(row(1440,8000,100,86400),[row(1445,8000,100)]),'BatteryDisconnect');
  assert.equal(pick(row(1440,8000,100,86400),[row(1445,8000,100)],{...a,BatteryDisconnect:0}),null);
  assert.equal(pick(row(1440,12000,100,86400),sensorHistory(12000,100,1440)),'SensorDisconnect');
  assert.equal(pick(row(1440,12000,100,86400),sensorHistory(12000,100,1440),{...a,SensorDisconnect:0}),null);
  assert.equal(pick(row(1440,12000,100,86400),[],{...a,NetworkIssue:0}),null);
});
test('an unsuccessful history query does not mislabel an unknown physical fault as network',()=>{
  assert.equal(decide(a,state(row(1440,8000,100,86400),[],now,false)).open,'BatteryDisconnect');
  assert.equal(decide(a,state(row(1440,12000,100,86400),[],now,false)).open,null);
  assert.equal(decide(a,state(row(1440,null,100,86400),[],now,false)).open,'NetworkIssue');
});
test('existing battery incident suppresses sensor and network; same incident can retry',()=>{
  const marker=new Date(now-10*60000);
  const assignment={...a,LastCheckedBatteryDisconnect:marker};
  const prior=event('BatteryDisconnect',10);
  const offline=state(row(1440,12000,300,86400));
  assert.equal(decide(assignment,offline,prior).open,null);
  assert.equal(decide(assignment,offline,prior).deliver,null);
  assert.equal(decide(assignment,state(row(0,8000,300),[row(5,8000)]),prior).deliver,'BatteryDisconnect');
  assert.equal(decide(assignment,offline).open,null);
});
test('battery recovery requires five healthy minutes after fault; fluctuation and null break it',()=>{
  const prior=event('BatteryDisconnect',20);
  const assignment={...a,LastCheckedBatteryDisconnect:prior.ObservedReceiveUtc};
  const recovery=(h,latest=row(0,12000,300))=>decide(assignment,state(latest,h),prior);
  assert.equal(recovery([]).resolve,false);
  assert.equal(recovery([row(4,12000,300)]).resolve,false);
  assert.equal(recovery([row(5,12000,300),row(2,8000,300)]).resolve,false);
  assert.equal(recovery([row(5,12000,300),row(2,null,300)]).resolve,false);
  const good=recovery([row(5,8001,300)]);
  assert.equal(good.resolve,true);assert.deepEqual(good.clear,['BatteryDisconnect']);
  assert.equal(recovery([row(5,12000,300)],row(0,8000,300)).resolve,false);
  assert.equal(decide(assignment,state(row(0,12000,300),[row(5,12000,300)]),event('BatteryDisconnect',4)).resolve,false);
});
test('sensor recovery requires ten minutes of healthy EDC and voltage after fault',()=>{
  const prior=event('SensorDisconnect',30);
  const assignment={...a,LastCheckedSensorDisconnect:prior.ObservedReceiveUtc};
  const recovery=(h,latest=row(0,12000,151))=>decide(assignment,state(latest,h),prior);
  assert.equal(recovery([]).resolve,false);
  assert.equal(recovery([row(9,12000,151)]).resolve,false);
  assert.equal(recovery([row(10,12000,151),row(5,8000,151)]).resolve,false);
  assert.equal(recovery([row(10,12000,151),row(5,12000,150)]).resolve,false);
  assert.equal(recovery([row(10,12000,151),row(5,null,151)]).resolve,false);
  const good=recovery([row(10,12000,151)]);
  assert.equal(good.resolve,true);assert.deepEqual(good.clear,['SensorDisconnect']);
});
test('existing sensor alert blocks both offline network and confirmed battery notification and records suppression',()=>{
  const prior=event('SensorDisconnect',30);
  const assignment={...a,LastCheckedSensorDisconnect:prior.ObservedReceiveUtc};
  const decision=decide(assignment,state(row(0,8000,300),[row(5,8000,300)]),prior);
  assert.equal(decision.resolve,false);assert.equal(decision.open,null);
  assert.equal(decision.deliver,null);assert.equal(decision.suppressed,'BatteryDisconnect');
  assert.equal(decide(assignment,state(row(0,8000,300),[row(5,8000,300)])).suppressed,'BatteryDisconnect');
  assert.equal(decide(assignment,state(row(1440,12000,300,86400)),prior).open,null);
});
test('network recovery requires two distinct newer valid fresh observations; repeats do not increment',()=>{
  const prior=event('NetworkIssue',1500);
  const assignment={...a,LastCheckedNetworkIssue:new Date(now-60*60000)};
  const s1=state(row(5),[],now-5*60000);
  const e1=observe(s1);
  assert.equal(e1.points.length,1);
  assert.equal(decide(assignment,withNetworkEvidence(s1,e1),prior).resolve,false);
  const repeated=state(row(5,12500,300,300),[],now);
  const eRepeat=observe(repeated,e1);
  assert.equal(eRepeat.points.length,1);
  const s2=state(row(0),[],now);
  const e2=observe(s2,eRepeat);
  assert.equal(e2.points.length,2);
  const good=decide(assignment,withNetworkEvidence(s2,e2),prior);
  assert.equal(good.resolve,true);assert.deepEqual(good.clear,['NetworkIssue']);
  assert.equal(decide(assignment,withNetworkEvidence(s2,e2),event('NetworkIssue',4)).resolve,false);
});
test('replayed, old buffered, missing receipt and future-clock packets break the network recovery streak',()=>{
  const s1=state(row(5),[],now-5*60000),e1=observe(s1);
  const invalid=[
    state(row(5),[],now), // same packet timestamp, later receipt
    state(row(30),[],now), // delayed buffered packet
    state(row(0,12500,300,0,0),[],now), // unverified receipt
    state(row(-3),[],now) // future device clock
  ];
  for(const s of invalid){
    const evidence=observe(s,e1);
    assert.equal(evidence.points.length,0);
    assert.equal(withNetworkEvidence(s,evidence).recovered.NetworkIssue,false);
  }
  const replay=observe(invalid[0],e1);
  const next=observe(state(row(0)),replay);
  assert.equal(next.points.length,1);
  assert.equal(withNetworkEvidence(state(row(0)),next).recovered.NetworkIssue,false);
});
test('network incident blocks other alerts until two valid recovery packets',()=>{
  const prior=event('NetworkIssue',1500);
  const assignment={...a,LastCheckedNetworkIssue:prior.ObservedReceiveUtc};
  assert.equal(decide(assignment,state(row(1440,12000,150,86400)),prior).resolve,false);
  const s1=state(row(5,12000,150),sensorHistory(12000,150,5),now-5*60000);
  const e1=observe(s1);
  assert.equal(decide(assignment,withNetworkEvidence(s1,e1),prior).open,null);
  const s2=state(row(0,12000,150),sensorHistory());
  const e2=observe(s2,e1);
  const next=decide(assignment,withNetworkEvidence(s2,e2),prior);
  assert.equal(next.resolve,true);assert.equal(next.open,'SensorDisconnect');
});
test('alert toggles and deduplicated addresses',()=>{
  assert.equal(pick(row(0,8000),[row(5,8000)],{...a,BatteryDisconnect:0}),null);
  assert.equal(pick(row(1440,12000,300,86400),[],{...a,NetworkIssue:0}),null);
  assert.equal(pick(row(0,12000,150),sensorHistory(),{...a,SensorDisconnect:0}),null);
  assert.deepEqual(recipients(' A@Example.com; a@example.com, b@example.com ; invalid'),['a@example.com','b@example.com']);
});


test('final valid low voltage plus 24 hours offline qualifies as battery without historical packets',()=>{
  assert.equal(pick(row(1440,0,172,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,'0',172,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,7500,172,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,8000,172,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,0,172,86401),[row(1442,12000,172)]),'BatteryDisconnect');
  const result=state(row(1440,0,172,86400),[],now,false);
  assert.equal(result.lowVoltageOffline,true);
  assert.equal(result.qualified.BatteryDisconnect,true);
  assert.equal(result.qualified.NetworkIssue,false);
});
test('offline low-voltage exception preserves the pre-24h duration rule and missing-voltage fallback',()=>{
  assert.equal(pick(row(1439,0,172,86399)),null);
  assert.equal(pick(row(0,0,172)),null);
  assert.equal(pick(row(1439,7500,172,86399)),null);
  assert.equal(pick(row(0,7500,172)),null);
  assert.equal(pick(row(1440,1,172,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,7900,172,86400)),'BatteryDisconnect');
  assert.equal(pick(row(1440,8001,172,86400)),'NetworkIssue');
  assert.equal(pick(row(1440,null,172,86400)),'NetworkIssue');
  assert.equal(pick(row(1440,'',172,86400)),'NetworkIssue');
});
test('offline low voltage obeys enable flag and existing one-incident policy',()=>{
  const s=state(row(1440,0,172,86400));
  assert.equal(decide({...a,BatteryDisconnect:0},s).open,null);
  assert.equal(decide({...a,NetworkIssue:0},s).open,'BatteryDisconnect');
  assert.equal(decide({...a,LastCheckedNetworkIssue:new Date(now-60000)},s).open,null);
  const sensor=event('SensorDisconnect',1500);
  const decision=decide(a,s,sensor);
  assert.equal(decision.open,null);assert.equal(decision.suppressed,'BatteryDisconnect');
});


