import sql from 'mssql';
import { ALERTS, MARKERS, enabled, recipients } from './rules.js';

const activeFlags = ALERTS.map(t => 'a.'+t+'=1').join(' OR ');
const markerFields = Object.values(MARKERS);
const same = (a,b) => a == null && b == null || String(a) === String(b);
const eventKey = x => x == null ? null : String(x);
const ids = values => JSON.stringify([...new Set(values.map(Number))]);
export class Database {
  constructor(config) { this.config = config; this.pool = new sql.ConnectionPool(config.sql); }
  async connect() { await this.pool.connect(); }
  async close() { await this.pool.close(); }
  async query(owner, statement, values = {}) {
    const req = owner.request();
    for (const [key, value] of Object.entries(values)) {
      if (key === 'user' || key === 'device' || key === 'limit') req.input(key, sql.Int, value);
      else if (key === 'event' || key === 'delivery' || key === 'blockEvent') req.input(key, sql.BigInt, value);
      else if (key === 'from' || key === 'to' || key === 'packet' || key === 'received' || key === 'sent' || key === 'blockingSince') req.input(key, sql.DateTime2, value);
      else if (key === 'voltage' || key === 'edc') req.input(key, sql.Decimal(18,4), value);
      else req.input(key, sql.NVarChar(sql.MAX), value);
    }
    return (await req.query(statement)).recordset ?? [];
  }
  async tx(fn) {
    const tx = this.pool.transaction();
    await tx.begin();
    try { const result = await fn(tx); await tx.commit(); return result; }
    catch (e) { try { await tx.rollback(); } catch {} throw e; }
  }
  async lock() {
    const tx = this.pool.transaction();
    await tx.begin();
    try {
      const [row] = await this.query(tx, `DECLARE @r int;
      EXEC @r = sys.sp_getapplock @Resource='Fuelark.DeviceAlertMonitor.v1',
        @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=0;
      SELECT @r AS Result;`);
      if (row.Result < 0) { await tx.rollback(); return null; }
      return async () => { await tx.rollback(); };
    } catch(e) { try { await tx.rollback(); } catch {} throw e; }
  }
  async listAssignments() {
    return this.query(this.pool, `SELECT a.UserId, a.DeviceInfoId,
      a.BatteryDisconnect,a.NetworkIssue,a.SensorDisconnect,
      a.LastCheckedBatteryDisconnect,a.LastCheckedNetworkIssue,a.LastCheckedSensorDisconnect,
      c.UserName,c.Name,c.EmailId,d.IMEI,d.DeviceType,
      COALESCE(NULLIF(LTRIM(RTRIM(CONCAT(cd.DeviceName,' ',cd.SecondaryName))),''), NULLIF(CONVERT(nvarchar(40),d.IMEI),''),CONCAT('Device #',a.DeviceInfoId)) AS DeviceName,
      e.EventId,e.AlertType,e.ObservedPacketUtc,e.ObservedReceiveUtc,e.SentUtc,e.OpenedUtc,
      COUNT(*) OVER(PARTITION BY a.UserId,a.DeviceInfoId) AS AssignmentCount
      FROM dbo.AssignedDeviceToUser a
      INNER JOIN dbo.Clients c ON c.Id=a.UserId AND c.IsActive=1
      INNER JOIN dbo.DeviceInfo d ON d.Id=a.DeviceInfoId
      LEFT JOIN dbo.DeviceAlertEventHistory e ON e.UserId=a.UserId AND e.DeviceInfoId=a.DeviceInfoId AND e.ResolvedUtc IS NULL
      OUTER APPLY (SELECT TOP (1) cd.DeviceName,cd.SecondaryName FROM dbo.ClientDevice cd
        WHERE cd.DeviceInfoId=a.DeviceInfoId
        ORDER BY CASE WHEN cd.ClientId=a.UserId THEN 0 ELSE 1 END, cd.IsActive DESC, cd.Id) cd
      WHERE a.IsActive=1 AND (`+activeFlags+` OR `+
        markerFields.map(f=>'a.'+f+' IS NOT NULL').join(' OR ')+` OR e.EventId IS NOT NULL);`);
  }
  async latest(devices) {
    const rows = [];
    const clock = this.config.receiveClock === 'utc' ? 'GETUTCDATE()' : 'GETDATE()';
    for (let i=0; i<devices.length; i+=500) {
      rows.push(...await this.query(this.pool, `SELECT v.DeviceInfoId,p.DeviceDataInsertTime AS PacketUtc,
        p.IO_66,p.IO_9,CASE WHEN p.CreateDatetime IS NOT NULL
          THEN DATEDIFF_BIG(SECOND,p.CreateDatetime,`+clock+`)
          ELSE DATEDIFF_BIG(SECOND,p.DeviceDataInsertTime,SYSUTCDATETIME()) END AS AgeSeconds,
        CASE WHEN p.CreateDatetime IS NULL THEN 0 ELSE 1 END AS ReceiveVerified, SYSUTCDATETIME() AS CheckedUtc
        FROM OPENJSON(@ids) WITH(DeviceInfoId int '$') v
        OUTER APPLY (SELECT TOP (1) pp.DeviceDataInsertTime,pp.CreateDatetime,pp.IO_66,pp.IO_9
          FROM dbo.LastReciveDeviceData pp WHERE pp.DeviceInfoId=v.DeviceInfoId
          ORDER BY pp.DeviceDataInsertTime DESC,pp.Id DESC) p;`,{ids:ids(devices.slice(i,i+500))}));
    }
    return new Map(rows.filter(r=>r.PacketUtc != null).map(r=>[Number(r.DeviceInfoId),r]));
  }
  async history(device, packet, minutes) {
    const table = this.config.history640Types.has(String(device.DeviceType)) ?
      'dbo.DeviceDataJsonToTable640_' : 'dbo.DeviceDataJsonToTable';
    const to = new Date(packet.PacketUtc);
    const from = new Date(to.getTime()-(minutes+this.config.gapMinutes)*60000);
    const rows = await this.query(this.pool, `SELECT TOP (@limit) DeviceDataInsertTime AS PacketUtc,IO_66,IO_9
      FROM `+table+` WHERE DeviceInfoId=@device AND DeviceDataInsertTime>=@from AND DeviceDataInsertTime<=@to
      ORDER BY DeviceDataInsertTime DESC;`,
      {device:Number(device.DeviceInfoId),from,to,limit:this.config.maxHistoryRows+1});
    if (rows.length>this.config.maxHistoryRows) throw Object.assign(new Error('History row limit exceeded'),{code:'HISTORY_LIMIT'});
    return rows;
  }
  async checkRecoverySchema() {
    const [row] = await this.query(this.pool, `SELECT
      CASE WHEN OBJECT_ID('dbo.DeviceAlertNetworkRecovery','U') IS NOT NULL
        AND OBJECT_ID('dbo.DeviceAlertSuppressedFaultHistory','U') IS NOT NULL THEN 1 ELSE 0 END AS Ready;`);
    if (Number(row?.Ready)!==1) throw Object.assign(new Error('Run sql/02_alert_recovery.sql before starting the revised monitor.'),{code:'RECOVERY_SCHEMA_MISSING'});
  }
  async networkEvidence(device) {
    const [row] = await this.query(this.pool, `SELECT EvidenceJson
      FROM dbo.DeviceAlertNetworkRecovery WHERE DeviceInfoId=@device;`,{device:Number(device)});
    return row ? JSON.parse(row.EvidenceJson) : {};
  }
  async saveNetworkEvidence(device, evidence) {
    // The monitor holds the existing global application lock.
    await this.tx(tx=>this.query(tx, `UPDATE dbo.DeviceAlertNetworkRecovery
      SET EvidenceJson=@evidence,UpdatedUtc=SYSUTCDATETIME() WHERE DeviceInfoId=@device;
      IF @@ROWCOUNT=0 INSERT dbo.DeviceAlertNetworkRecovery(DeviceInfoId,EvidenceJson)
        VALUES (@device,@evidence);`,{device:Number(device),evidence:JSON.stringify(evidence)}));
  }
  async current(tx, a, lockRows=true) {
    // Validate exactly one active assignment, including assignments with all flags off.
    const rows = await this.query(tx, `SELECT a.UserId,a.DeviceInfoId,a.BatteryDisconnect,a.NetworkIssue,a.SensorDisconnect,
      a.LastCheckedBatteryDisconnect,a.LastCheckedNetworkIssue,a.LastCheckedSensorDisconnect,c.EmailId
      FROM dbo.AssignedDeviceToUser a `+(lockRows?'WITH (UPDLOCK,HOLDLOCK) ':'')+`
      INNER JOIN dbo.Clients c ON c.Id=a.UserId AND c.IsActive=1
      WHERE a.IsActive=1 AND a.UserId=@user AND a.DeviceInfoId=@device;`,{user:Number(a.UserId),device:Number(a.DeviceInfoId)});
    return rows.length===1?rows[0]:null;
  }
  async applyDecision(a, decision, state, emails) {
    return this.tx(async tx=>{
      const pair = {user:Number(a.UserId),device:Number(a.DeviceInfoId)};
      const current = await this.current(tx,a);
      if (!current || ALERTS.some(t=>enabled(current,t)!==enabled(a,t)) ||
        markerFields.some(t=>!same(current[t],a[t])) || !same(current.EmailId,a.EmailId)) return null;
      const [existing] = await this.query(tx, `SELECT EventId,AlertType FROM dbo.DeviceAlertEventHistory WITH (UPDLOCK,HOLDLOCK)
        WHERE UserId=@user AND DeviceInfoId=@device AND ResolvedUtc IS NULL;`,pair);
      if (eventKey(existing?.EventId)!==eventKey(a.EventId)) return null;
      if (decision.clear.length) {
        const columns = decision.clear.map(t=>MARKERS[t]).filter(Boolean);
        if (columns.length) await this.query(tx, 'UPDATE dbo.AssignedDeviceToUser SET '+columns.map(c=>c+'=NULL').join(',')+
          ' WHERE IsActive=1 AND UserId=@user AND DeviceInfoId=@device;',pair);
      }
      if (decision.suppressed === 'BatteryDisconnect') {
        // One internal audit record for this blocking sensor incident; not an email event.
        const reference = a.AlertType === 'SensorDisconnect' ?
          (a.ObservedReceiveUtc ?? a.ObservedPacketUtc ?? a.OpenedUtc ?? a.LastCheckedSensorDisconnect) :
          a.LastCheckedSensorDisconnect;
        if (reference != null && state.latest && state.receivedAt != null) {
          await this.query(tx, `INSERT dbo.DeviceAlertSuppressedFaultHistory
            (UserId,DeviceInfoId,BlockingEventId,BlockingSinceUtc,BlockingAlertType,
             SuppressedAlertType,ObservedPacketUtc,ObservedReceiveUtc,ObservedVoltage,ObservedFuelEdc)
            SELECT @user,@device,@blockEvent,@blockingSince,'SensorDisconnect','BatteryDisconnect',
              @packet,@received,@voltage,@edc
            WHERE NOT EXISTS(SELECT 1 FROM dbo.DeviceAlertSuppressedFaultHistory WITH (UPDLOCK,HOLDLOCK)
              WHERE UserId=@user AND DeviceInfoId=@device AND BlockingSinceUtc=@blockingSince
                AND BlockingAlertType='SensorDisconnect' AND SuppressedAlertType='BatteryDisconnect');`,
            {...pair,blockEvent:a.AlertType==='SensorDisconnect' ? a.EventId : null,
              blockingSince:new Date(reference),packet:new Date(state.latest.at),
              received:new Date(state.receivedAt),voltage:state.latest.voltage,edc:state.latest.edc});
        }
      }
      let event = existing?.EventId ?? null;
      if (decision.resolve && event) {
        await this.query(tx, `UPDATE dbo.DeviceAlertEventHistory SET ResolvedUtc=SYSUTCDATETIME(),ResolutionReason='Recovered'
          WHERE EventId=@event AND ResolvedUtc IS NULL;
          UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Cancelled' WHERE EventId=@event AND DeliveryStatus='Pending';`,{event});
        event=null;
      }
      if (decision.open && emails.length && !event) {
        const [row] = await this.query(tx, `INSERT dbo.DeviceAlertEventHistory
          (UserId,DeviceInfoId,AlertType,ObservedPacketUtc,ObservedReceiveUtc,ObservedVoltage,ObservedFuelEdc)
          OUTPUT inserted.EventId VALUES (@user,@device,@type,@packet,@received,@voltage,@edc);`,
          {...pair,type:decision.open,packet:new Date(state.latest.at),received:new Date(state.receivedAt),
            voltage:state.latest.voltage,edc:state.latest.edc});
        event=row.EventId;
      }
      if (!event || !decision.deliver || !emails.length) return null;
      // Current configured addresses only; don't resurrect old already-sent deliveries.
      await this.query(tx, `UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Cancelled'
        WHERE EventId=@event AND DeliveryStatus='Pending'
          AND Recipient NOT IN(SELECT value FROM OPENJSON(@emails));
        UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Pending'
        WHERE EventId=@event AND DeliveryStatus='Cancelled'
          AND Recipient IN(SELECT value FROM OPENJSON(@emails));
        INSERT dbo.DeviceAlertDeliveryHistory(EventId,Recipient)
          SELECT @event,j.value FROM OPENJSON(@emails) j
          WHERE NOT EXISTS(SELECT 1 FROM dbo.DeviceAlertDeliveryHistory d WHERE d.EventId=@event AND d.Recipient=j.value);`,
        {event,emails:JSON.stringify(emails)});
      return event;
    });
  }
  async recoverSending() {
    // A crash between SMTP acceptance and DB commit has ambiguous delivery.
    // Never automatically resend it.
    await this.query(this.pool, `UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Uncertain',
      LastError='Interrupted while sending; reconcile SMTP manually'
      WHERE DeliveryStatus='Sending';`);
  }
  async pending(event) {
    return this.query(this.pool, `SELECT d.DeliveryId,d.Recipient,e.* FROM dbo.DeviceAlertDeliveryHistory d
      JOIN dbo.DeviceAlertEventHistory e ON e.EventId=d.EventId
      WHERE d.EventId=@event AND e.ResolvedUtc IS NULL AND d.DeliveryStatus='Pending'
      ORDER BY d.DeliveryId;`,{event});
  }
  async markSent(tx, row, sentAt=null) {
    const marker = MARKERS[row.AlertType];
    if (!marker) throw new Error('Unknown alert type');
    const values = {delivery:row.DeliveryId,event:row.EventId,user:Number(row.UserId),device:Number(row.DeviceInfoId),sent:sentAt};
    await this.query(tx, `UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Sent',
      SentUtc=COALESCE(@sent,SYSUTCDATETIME()),LastError=NULL
      WHERE DeliveryId=@delivery AND DeliveryStatus IN ('Pending','Sending');
      UPDATE dbo.DeviceAlertEventHistory SET SentUtc=COALESCE(SentUtc,@sent,SYSUTCDATETIME())
      WHERE EventId=@event AND ResolvedUtc IS NULL;
      UPDATE dbo.AssignedDeviceToUser SET `+marker+`=COALESCE(`+marker+`,SYSUTCDATETIME())
      WHERE UserId=@user AND DeviceInfoId=@device AND IsActive=1 AND `+row.AlertType+`=1
      AND (SELECT COUNT(*) FROM dbo.AssignedDeviceToUser WHERE UserId=@user AND DeviceInfoId=@device AND IsActive=1)=1;`,values);
  }
  async claim(row) {
    return this.tx(async tx=>{
      const current = await this.current(tx,row);
      if (!current || !enabled(current,row.AlertType) || !recipients(current.EmailId).includes(row.Recipient)) return 'skipped';
      const [event] = await this.query(tx, `SELECT EventId FROM dbo.DeviceAlertEventHistory
        WHERE EventId=@event AND ResolvedUtc IS NULL;`,{event:row.EventId});
      if (!event) return 'skipped';
      const [prior] = await this.query(tx, `SELECT TOP (1) d.DeliveryStatus,d.SentUtc
        FROM dbo.DeviceAlertDeliveryHistory d JOIN dbo.DeviceAlertEventHistory e ON e.EventId=d.EventId
        WHERE e.DeviceInfoId=@device AND e.AlertType=@type AND e.ResolvedUtc IS NULL
          AND d.Recipient=@recipient AND d.EventId<>@event
          AND d.DeliveryStatus IN ('Sent','Sending','Uncertain')
        ORDER BY CASE WHEN d.DeliveryStatus='Sent' THEN 0 ELSE 1 END,d.DeliveryId;`,
        {device:Number(row.DeviceInfoId),type:row.AlertType,recipient:row.Recipient,event:row.EventId});
      if (prior?.DeliveryStatus==='Sent') { await this.markSent(tx,row,prior.SentUtc); return 'deduplicated'; }
      if (prior) {
        await this.query(tx, "UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Uncertain',LastError='Matching previous delivery uncertain' WHERE DeliveryId=@delivery AND DeliveryStatus='Pending';",{delivery:row.DeliveryId});
        return 'uncertain';
      }
      const claimed = await this.query(tx, `UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus='Sending',
        Attempts=Attempts+1,AttemptedUtc=SYSUTCDATETIME(),LastError=NULL
        OUTPUT inserted.DeliveryId WHERE DeliveryId=@delivery AND DeliveryStatus='Pending';`,{delivery:row.DeliveryId});
      return claimed.length?'claimed':'skipped';
    });
  }
  async complete(row) { return this.tx(tx=>this.markSent(tx,row)); }
  async failed(row, safe, errorCode) {
    await this.query(this.pool, `UPDATE dbo.DeviceAlertDeliveryHistory SET DeliveryStatus=@status,LastError=@error
      WHERE DeliveryId=@delivery AND DeliveryStatus='Sending';`,
      {delivery:row.DeliveryId,status:safe?'Pending':'Uncertain',error:String(errorCode).slice(0,300)});
  }
}





