import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAlertMessage, formatAlertTime } from '../src/mailer.js';
import { Database } from '../src/db.js';

test('assignment query uses the same full device-name selection as Fuelark Device Alerts',async()=>{
  const db=new Database({sql:{server:'localhost',database:'test',user:'test',password:'test'}});
  let statement;
  db.query=async(_owner,sql)=>{statement=sql;return [];};
  await db.listAssignments();
  assert.match(statement,/CONCAT\(cd\.DeviceName,' ',cd\.SecondaryName\)/);
  assert.match(statement,/WHERE cd\.DeviceInfoId=a\.DeviceInfoId/);
  assert.match(statement,/ORDER BY CASE WHEN cd\.ClientId=a\.UserId THEN 0 ELSE 1 END, cd\.IsActive DESC, cd\.Id/);
  assert.match(statement,/WHERE a\.IsActive=1 AND/);
});

test('UTC is presented in IST including date rollover and unknown values',()=>{
  assert.equal(formatAlertTime(new Date('2026-12-25T22:00:00Z')),'26 Dec 2026, 03:30:00 IST');
  assert.equal(formatAlertTime('2026-01-01T18:30:00Z'),'02 Jan 2026, 00:00:00 IST');
  assert.equal(formatAlertTime(null),'Unknown');
  assert.equal(formatAlertTime('invalid'),'Unknown');
});

test('all alert email types use entire full device name and both IST timestamps',()=>{
  const config={networkHours:24,sensorThreshold:150,sensorMinutes:60};
  const assignment={Name:'Sample Client',DeviceName:'Site Excavator EX-25 MH-12-AB-1234 (New)',IMEI:'123456789012345'};
  for(const type of ['BatteryDisconnect','NetworkIssue','SensorDisconnect']){
    const message=buildAlertMessage(config,{
      AlertType:type,
      ObservedPacketUtc:new Date('2026-12-25T22:00:00Z'),
      ObservedReceiveUtc:new Date('2026-12-25T22:01:00Z'),
      ObservedVoltage:7.5,ObservedFuelEdc:100
    },assignment);
    assert.ok(message.subject.startsWith('DriveIQ Private Limited | '));
    assert.ok(message.subject.endsWith(assignment.DeviceName));
    assert.ok(message.text.endsWith('Regards,\nDriveIQ Private Limited'));
    assert.ok(message.text.includes('Device: '+assignment.DeviceName));
    assert.ok(message.text.includes('IMEI: '+assignment.IMEI));
    assert.ok(message.text.includes('Last observed packet: 26 Dec 2026, 03:30:00 IST'));
    assert.ok(message.text.includes('Last received data: 26 Dec 2026, 03:31:00 IST'));
  }
});

test('empty device name falls back to IMEI without changing the alert type',()=>{
  const message=buildAlertMessage({networkHours:24},{AlertType:'NetworkIssue'},{
    DeviceName:'   ',IMEI:'111111111111111',DeviceInfoId:2
  });
  assert.equal(message.subject,'DriveIQ Private Limited | Network Issue | 111111111111111');
  assert.match(message.text,/Device: 111111111111111/);
});


test('offline confirmed battery and sensor emails say last-known, without claiming live telemetry',()=>{
  const config={networkHours:24,batteryThreshold:8,batteryMinutes:5,sensorThreshold:150,sensorMinutes:60};
  for(const type of ['BatteryDisconnect','SensorDisconnect']){
    const row={AlertType:type,LastKnownOnly:true,ObservedPacketUtc:new Date('2026-12-25T22:00:00Z')};
    const message=buildAlertMessage(config,row,{DeviceName:'Sample Machine',IMEI:'123456789012345'});
    assert.match(message.text,/Last-known confirmed fault:/);
    assert.match(message.text,/No recent telemetry is available/);
    assert.match(message.text,/DriveIQ Private Limited/);
  }
});


test('offline low battery email explains voltage-plus-outage evidence without asserting five minutes',()=>{
  const config={networkHours:24,batteryThreshold:8,batteryMinutes:5,sensorThreshold:150,sensorMinutes:60};
  const row={AlertType:'BatteryDisconnect',ObservedVoltage:0,ObservedReceiveUtc:new Date('2026-12-02T06:50:44Z'),OpenedUtc:new Date('2026-12-03T06:50:44Z')};
  const message=buildAlertMessage(config,row,{DeviceName:'Sample Truck',IMEI:'123456789012345'});
  assert.match(message.subject,/Battery Disconnect/);
  assert.match(message.text,/last recorded external voltage was 0 V/);
  const low=buildAlertMessage(config,{...row,ObservedVoltage:7.5},{DeviceName:'Sample Truck'});
  assert.match(low.text,/last recorded external voltage was 7\.5 V/);
  assert.doesNotMatch(low.text,/5 continuous minutes/);
  assert.match(message.text,/at least 24 hours/);
  assert.doesNotMatch(message.text,/five continuous minutes|5 continuous minutes/);
  const current=buildAlertMessage(config,{...row,OpenedUtc:null,LowVoltageOffline:true},{DeviceName:'Sample Truck'});
  assert.match(current.text,/Last-known battery disconnect:/);
});



