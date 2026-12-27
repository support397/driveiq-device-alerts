import { MARKERS, assessment, decide, recipients, normalizePacket, advanceNetworkEvidence, withNetworkEvidence } from './rules.js';
const code = e=>String(e?.code ?? e?.name ?? 'ERROR').replace(/[^a-zA-Z0-9_ -]/g,'').slice(0,80);
const hasIncident=(a,type)=>a.AlertType===type && a.EventId!=null || a[MARKERS[type]]!=null;
export async function runMonitor(db, mailer, config, logger=console, isSafeRetry=()=>false) {
  const stats={assignments:0,devices:0,missing:0,duplicates:0,historyErrors:0,opened:0,resolved:0,
    noRecipient:0,sent:0,deduplicated:0,uncertain:0,retry:0,suppressedBatteryObservations:0,dryRun:config.dryRun};
  let unlock=null;
  if (!config.dryRun) {
    unlock=await db.lock();
    if (!unlock) { logger.info('Another monitor run is active; skipping.'); return stats; }
  }
  try {
    if (!config.dryRun) await db.recoverSending();
    const all=await db.listAssignments();
    const assignments=all.filter(a=>Number(a.AssignmentCount)===1);
    stats.duplicates=all.length-assignments.length;
    stats.assignments=assignments.length;
    const devices=new Map();
    for (const a of assignments) {
      const key=Number(a.DeviceInfoId);
      if (!devices.has(key)) devices.set(key,{device:a,assignments:[]});
      devices.get(key).assignments.push(a);
    }
    stats.devices=devices.size;
    const latest=await db.latest([...devices.keys()]);
    const eligible=[];
    for (const [id,group] of devices) {
      const device=group.device;
      const row=latest.get(id);
      if (!row) { stats.missing++; continue; }
      const now=row.CheckedUtc ? new Date(row.CheckedUtc).getTime() : Date.now();
      const initial=assessment(device,row,[],config,now);
      if (!normalizePacket(row,device,config)) { stats.missing++; continue; }
      const incident=type=>group.assignments.some(a=>hasIncident(a,type));
      let minutes=0;
      // Check physical confirmation even if its email flag is disabled: it controls
      // whether an offline device truly qualifies for a network notification.
      if (initial.batteryFault && !initial.lowVoltageOffline) minutes=config.batteryMinutes;
      if ((initial.fresh || initial.offline) && initial.powered && initial.sensorReadingLow)
        minutes=Math.max(minutes,config.sensorMinutes);
      if (initial.fresh && initial.powered && incident('BatteryDisconnect'))
        minutes=Math.max(minutes,config.batteryRecoveryMinutes ?? 5);
      if (initial.fresh && initial.powered && initial.latest.edc != null &&
          initial.latest.edc>config.sensorThreshold && incident('SensorDisconnect'))
        minutes=Math.max(minutes,config.sensorRecoveryMinutes ?? 10);
      let history=[], historyAvailable=true;
      if (minutes>0) {
        try { history=await db.history(device,row,minutes); }
        catch(e) { historyAvailable=false; stats.historyErrors++; logger.warn('Historical evidence unavailable: '+code(e)); }
      }
      let state=assessment(device,row,history,config,now,historyAvailable);
      if (incident('NetworkIssue')) {
        // Only a live run persists two distinct observations. Dry-run can preview the
        // decision based on existing evidence without writing or increasing the streak.
        const prior=await db.networkEvidence(id);
        const evidence=advanceNetworkEvidence(state,prior,config);
        if (!config.dryRun && JSON.stringify(prior)!==JSON.stringify(evidence))
          await db.saveNetworkEvidence(id,evidence);
        state=withNetworkEvidence(state,evidence);
      }
      for (const a of group.assignments) {
        const event=a.EventId!=null?a:null;
        const decision=decide(a,state,event);
        const emails=recipients(a.EmailId);
        if (decision.open && !emails.length) stats.noRecipient++;
        if (decision.open && emails.length) stats.opened++;
        if (decision.resolve) stats.resolved++;
        if (decision.suppressed) stats.suppressedBatteryObservations++;
        if (config.dryRun) continue;
        if (!decision.resolve && !decision.clear.length && !decision.open && !decision.deliver && !decision.suppressed) continue;
        const eventId=await db.applyDecision(a,decision,state,emails);
        if (eventId!=null) eligible.push({eventId,assignment:a,lastKnownOnly:!state.fresh,lowVoltageOffline:state.lowVoltageOffline});
      }
    }
    if (!config.dryRun) {
      for (const {eventId,assignment,lastKnownOnly,lowVoltageOffline} of eligible) {
        for (const row of await db.pending(eventId)) {
          const claim=await db.claim(row);
          if (claim==='deduplicated') { stats.deduplicated++; continue; }
          if (claim==='uncertain') { stats.uncertain++; continue; }
          if (claim!=='claimed') continue;
          try {
            await mailer.send({...row,LastKnownOnly:lastKnownOnly,LowVoltageOffline:lowVoltageOffline},assignment);
          } catch(e) {
            const safe=isSafeRetry(e);
            await db.failed(row,safe,code(e));
            if (safe) stats.retry++; else stats.uncertain++;
            logger.warn('SMTP delivery '+(safe?'will retry':'uncertain; manual review required')+': '+code(e));
            continue;
          }
          // Don't turn an accepted email into a retry if DB commit fails.
          await db.complete(row);
          stats.sent++;
        }
      }
    }
    logger.info(JSON.stringify(stats));
    return stats;
  } finally { if (unlock) await unlock(); }
}



