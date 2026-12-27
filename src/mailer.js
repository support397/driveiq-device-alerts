import nodemailer from 'nodemailer';
import { createHash } from 'node:crypto';
const descriptions = {
  BatteryDisconnect: 'Battery Disconnect',
  NetworkIssue: 'Network Issue',
  SensorDisconnect: 'Sensor Disconnect'
};
const clean = value => String(value ?? '').replace(/[\r\n]+/g,' ').trim();
const indiaTimeFormatter = new Intl.DateTimeFormat('en-IN', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric', month: 'short', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});

export function formatAlertTime(value) {
  if (value === null || value === undefined || value === '') return 'Unknown';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return 'Unknown';
  const parts = Object.fromEntries(indiaTimeFormatter.formatToParts(date).map(p => [p.type,p.value]));
  return parts.day+' '+parts.month+' '+parts.year+', '+parts.hour+':'+parts.minute+':'+parts.second+' IST';
}

export function buildAlertMessage(config,row,assignment) {
  const label=descriptions[row.AlertType];
  const deviceName=clean(assignment.DeviceName)||clean(assignment.IMEI)||'Device #'+assignment.DeviceInfoId;
  const faultDescription = row.AlertType==='BatteryDisconnect' ?
    'External voltage was at or below '+(config.batteryThreshold ?? 8)+' V for at least '+(config.batteryMinutes ?? 5)+' continuous minutes.' :
    'Fuel sensor EDC was at or below '+config.sensorThreshold+' for more than '+config.sensorMinutes+' continuous minutes while external power remained available.';
  // Use the persisted event timestamps as well as the current evaluation so
  // a retry of an offline-low-voltage event does not falsely claim five minutes of low readings.
  const opened = row.OpenedUtc == null ? NaN : new Date(row.OpenedUtc).getTime();
  const received = row.ObservedReceiveUtc == null ? NaN : new Date(row.ObservedReceiveUtc).getTime();
  const observedVoltage = row.ObservedVoltage == null || String(row.ObservedVoltage).trim()==='' ? NaN : Number(row.ObservedVoltage);
  const lowOffline = row.AlertType==='BatteryDisconnect' && Number.isFinite(observedVoltage) &&
    observedVoltage>=0 && observedVoltage<=(config.batteryThreshold ?? 8) && (row.LowVoltageOffline===true ||
      (Number.isFinite(opened) && Number.isFinite(received) && opened-received>=config.networkHours*3600000));
  const detail = row.AlertType==='NetworkIssue' ?
    'No data has been received from the device for at least '+config.networkHours+' hours.' :
    lowOffline ?
      'Last-known battery disconnect: The last recorded external voltage was '+observedVoltage+' V, with no device data received for at least '+config.networkHours+' hours. This indicates possible external power disconnection; the current condition cannot be verified.' :
      row.LastKnownOnly ?
        'Last-known confirmed fault: '+faultDescription+' No recent telemetry is available to verify the current condition.' :
        'Confirmed fault: '+faultDescription;
  const lines=[
    'Dear '+(clean(assignment.Name)||'Customer')+',','',
    detail,'',
    'Alert: '+label,
    'Device: '+deviceName,
    'IMEI: '+clean(assignment.IMEI),
    'Last observed packet: '+formatAlertTime(row.ObservedPacketUtc),
    'Last received data: '+formatAlertTime(row.ObservedReceiveUtc),
    'External power: '+(row.ObservedVoltage==null?'Unavailable':Number(row.ObservedVoltage)+' V'),
    'Fuel EDC: '+(row.ObservedFuelEdc==null?'Unavailable':Number(row.ObservedFuelEdc)),
    '',
    'Please check the device installation and connectivity. This notification is sent once per unresolved alert.',
    '',
    'Regards,','DriveIQ Private Limited'
  ];
  return {
    subject:'DriveIQ Private Limited | '+label+' | '+deviceName,
    text:lines.join('\n')
  };
}

export function safeRetry(error) {
  const command = String(error.command ?? '').toUpperCase();
  // Only retry known pre-submission failures or explicit SMTP rejection.
  if (['EAUTH','EENVELOPE'].includes(error.code)) return true;
  if (['CONN','EHLO','HELO','STARTTLS','AUTH','MAIL FROM','RCPT TO'].some(c=>command===c||command.startsWith(c+' '))) return true;
  return Number(error.responseCode)>=400 && Number(error.responseCode)<=599;
}
export function createMailer(config) {
  const transport = nodemailer.createTransport({
    host:config.smtp.host,port:config.smtp.port,
    secure:config.smtp.port===465,requireTLS:config.smtp.port!==465,
    auth:{user:config.smtp.user,pass:config.smtp.password},
    connectionTimeout:15000,greetingTimeout:15000,socketTimeout:60000
  });
  return {
    async send(row, assignment) {
      const message=buildAlertMessage(config,row,assignment);
      const hash=createHash('sha256').update(String(row.EventId)+':'+row.Recipient).digest('hex');
      const result=await transport.sendMail({
        from:{name:config.smtp.fromName,address:config.smtp.user},
        to:row.Recipient,
        ...message,
        messageId:'<fuelark-'+hash+'@'+config.smtp.user.split('@').at(-1)+'>'
      });
      if (!result.accepted?.length) throw Object.assign(new Error('Recipient was not accepted'),{code:'EENVELOPE'});
    },
    close(){transport.close();}
  };
}




