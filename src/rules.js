export const ALERTS = ['BatteryDisconnect', 'NetworkIssue', 'SensorDisconnect'];
export const MARKERS = {
  BatteryDisconnect: 'LastCheckedBatteryDisconnect',
  NetworkIssue: 'LastCheckedNetworkIssue',
  SensorDisconnect: 'LastCheckedSensorDisconnect'
};

export function parseReading(raw) {
  if (typeof raw === 'boolean' || raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
export function voltage(raw, device, config) {
  const n = parseReading(raw);
  if (n === null) return null;
  const divisor = config.io66DeviceDivisors?.[String(device.DeviceInfoId)] ??
    config.io66TypeDivisors?.[String(device.DeviceType)] ?? config.io66Divisor;
  return n / divisor;
}
const millis = time => {
  if (time === null || time === undefined || time === '') return null;
  const n = new Date(time).getTime();
  return Number.isFinite(n) ? n : null;
};
export function normalizePacket(row, device, config) {
  if (!row) return null;
  const at = millis(row.PacketUtc);
  if (at === null) return null;
  return { at, voltage: voltage(row.IO_66, device, config), edc: parseReading(row.IO_9) };
}

// Return the time of a qualifying historical sample at/before the duration boundary.
// Missing values, conflicting same-time samples and excessive gaps all break continuity.
export function continuousStart(latest, history, durationMinutes, gapMinutes, predicate, strict = false) {
  if (!latest || !predicate(latest)) return null;
  if (durationMinutes === 0) return latest.at;
  const cutoff = latest.at - durationMinutes * 60000;
  const gap = gapMinutes * 60000;
  const points = [...history, latest].filter(p => p && p.at <= latest.at && p.at >= cutoff - gap)
    .sort((a,b) => b.at - a.at);
  let previous = latest.at;
  for (const p of points) {
    if (previous - p.at > gap || !predicate(p)) return null;
    previous = p.at;
    if (p.at < cutoff || (!strict && p.at === cutoff))
      return points.filter(q => q.at === p.at).every(predicate) ? p.at : null;
  }
  return null;
}
export function continuous(latest, history, durationMinutes, gapMinutes, predicate, strict = false) {
  return continuousStart(latest,history,durationMinutes,gapMinutes,predicate,strict) !== null;
}

export function assessment(device, latestRow, historyRows, config, now = Date.now(), historyAvailable = true) {
  const latest = normalizePacket(latestRow, device, config);
  const age = latestRow?.AgeSeconds == null ? null : Number(latestRow.AgeSeconds);
  const knownAge = Number.isFinite(age) && age >= 0;
  const receivedAt = knownAge ? now - age * 1000 : null;
  const offline = knownAge && age >= config.networkHours * 3600;
  const fresh = knownAge && age <= config.gapMinutes * 60;
  const receiveVerified = latestRow?.ReceiveVerified === true || Number(latestRow?.ReceiveVerified) === 1;
  const history = historyRows.map(r => normalizePacket(r, device, config)).filter(Boolean);
  const batteryFault = latest?.voltage != null && latest.voltage <= config.batteryThreshold;
  const powered = latest?.voltage != null && latest.voltage > config.batteryThreshold;
  const sensorReadingLow = latest?.edc != null && latest.edc <= config.sensorThreshold;
  const sensorFault = powered && sensorReadingLow;
  const batteryGap = Math.min(config.gapMinutes, 5);
  // A valid final reading at or below the battery threshold followed by the full offline interval is the
  // exception to the five-minute battery confirmation window. Missing voltage is not a low reading.
  const lowVoltageOffline = offline && batteryFault;
  const batteryQualified = Boolean(latest) && knownAge && batteryFault &&
    (lowVoltageOffline || continuous(latest, history, config.batteryMinutes, batteryGap,
      p => p.voltage !== null && p.voltage <= config.batteryThreshold));
  const sensorQualified = Boolean(latest) && (fresh || offline) && sensorFault &&
    continuous(latest, history, config.sensorMinutes, config.gapMinutes,
      p => p.voltage !== null && p.voltage > config.batteryThreshold &&
        p.edc !== null && p.edc <= config.sensorThreshold, true);
  // A suspected condition no longer suppresses an offline alert. A failed history
  // query is not evidence of an unconfirmed fault, so defer that ambiguous decision.
  const networkQualified = Boolean(latest) && offline && !batteryQualified && !sensorQualified &&
    (historyAvailable || (!batteryFault && !sensorFault));
  const recoveryStart = {
    BatteryDisconnect: fresh && powered ? continuousStart(latest, history, config.batteryRecoveryMinutes ?? 5,
      batteryGap, p => p.voltage !== null && p.voltage > config.batteryThreshold) : null,
    SensorDisconnect: fresh && powered && latest?.edc != null && latest.edc > config.sensorThreshold ?
      continuousStart(latest, history, config.sensorRecoveryMinutes ?? 10, config.gapMinutes,
        p => p.voltage !== null && p.voltage > config.batteryThreshold &&
          p.edc !== null && p.edc > config.sensorThreshold) : null
  };
  return {
    latest, receivedAt, offline, fresh, receiveVerified, batteryFault, lowVoltageOffline, powered, sensorReadingLow,
    qualified: { BatteryDisconnect: batteryQualified, NetworkIssue: networkQualified, SensorDisconnect: sensorQualified },
    recovered: {
      BatteryDisconnect: recoveryStart.BatteryDisconnect !== null,
      NetworkIssue: false, // requires two verified observations, supplied by advanceNetworkEvidence
      SensorDisconnect: recoveryStart.SensorDisconnect !== null
    },
    recoveryStart, networkEvidence: []
  };
}

export function enabled(a, type) {
  return a[type] === true || a[type] === 1 || a[type] === '1';
}
export function recipients(raw) {
  return [...new Set(String(raw ?? '').split(/[,;\r\n]+/).map(s => s.trim().toLowerCase())
    .filter(s => s.length <= 254 && /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s)))];
}

// Latest-packet SQL gives an actual receipt age only when CreateDatetime is present.
// Store at most two distinct, recent observations across cron runs, not two rows
// from a possibly replayed history batch. Same snapshot does not increment.
export function advanceNetworkEvidence(state, prior = {}, config) {
  const prev = prior && typeof prior === 'object' ? prior : {};
  const points = Array.isArray(prev.points) ? prev.points.filter(p =>
    Number.isFinite(p?.packet) && Number.isFinite(p?.receive)).slice(-2) : [];
  const packet = state.latest?.at ?? null;
  const receive = state.receivedAt == null ? null : Math.floor(state.receivedAt / 1000) * 1000;
  const unchanged = prev.seenPacket === packet && prev.seenReceive === receive;
  const base = { points, highPacket: prev.highPacket ?? null, highReceive: prev.highReceive ?? null,
    seenPacket: packet, seenReceive: receive };
  if (state.offline || packet === null || receive === null) return {...base,points:[]};
  // Re-observing a polling snapshot is neither a new packet nor a new replay.
  if (unchanged) return base;
  const actualFresh = state.fresh && state.receiveVerified &&
    packet <= receive + 60000 && receive - packet <= config.gapMinutes * 60000;
  if (!actualFresh || (base.highPacket !== null && packet <= base.highPacket) ||
      (base.highReceive !== null && receive <= base.highReceive)) return {...base,points:[]};
  return {...base,highPacket:packet,highReceive:receive,points:[...points,{packet,receive}].slice(-2)};
}
export function withNetworkEvidence(state, evidence) {
  const points = evidence?.points ?? [];
  const last = points.at(-1);
  const receive = state.receivedAt == null ? null : Math.floor(state.receivedAt / 1000) * 1000;
  const valid = state.fresh && state.receiveVerified && !state.offline && points.length === 2 &&
    last.packet === state.latest?.at && last.receive === receive &&
    points[0].packet < last.packet && points[0].receive < last.receive;
  return {...state,networkEvidence:points,recovered:{...state.recovered,NetworkIssue:Boolean(valid)}};
}
export function hasRecovered(type, state, marker, event = null) {
  if (!state.recovered[type] || state.receivedAt == null) return false;
  const packetRef = millis(event?.ObservedPacketUtc) ?? millis(event?.ObservedReceiveUtc) ?? millis(marker);
  const receiveRef = millis(event?.ObservedReceiveUtc) ?? millis(event?.ObservedPacketUtc) ?? millis(marker);
  if (receiveRef !== null && state.receivedAt <= receiveRef) return false;
  if (type === 'NetworkIssue') {
    return state.networkEvidence.length === 2 && state.networkEvidence.every(p =>
      (packetRef === null || p.packet > packetRef) && (receiveRef === null || p.receive > receiveRef));
  }
  const start = state.recoveryStart[type];
  return start != null && (packetRef === null || start > packetRef);
}

// One unresolved incident per user/device. A confirmed battery fault occurring
// during an unresolved sensor notification is logged internally without another email.
export function decide(assignment, state, activeEvent = null) {
  const clear = ALERTS.filter(type => assignment[MARKERS[type]] != null &&
    hasRecovered(type, state, assignment[MARKERS[type]], activeEvent?.AlertType === type ? activeEvent : null));
  let resolve = false;
  if (activeEvent) {
    resolve = hasRecovered(activeEvent.AlertType, state, assignment[MARKERS[activeEvent.AlertType]], activeEvent);
    if (!resolve) return {
      clear, resolve: false, open: null,
      deliver: enabled(assignment, activeEvent.AlertType) && state.qualified[activeEvent.AlertType] ? activeEvent.AlertType : null,
      suppressed: activeEvent.AlertType === 'SensorDisconnect' && state.qualified.BatteryDisconnect ? 'BatteryDisconnect' : null
    };
  }
  const blocked = ALERTS.some(type => assignment[MARKERS[type]] != null && !clear.includes(type));
  if (blocked) return { clear, resolve, open: null, deliver: null,
    suppressed: assignment.LastCheckedSensorDisconnect != null && !clear.includes('SensorDisconnect') &&
      state.qualified.BatteryDisconnect ? 'BatteryDisconnect' : null };
  // Only confirmed physical conditions take precedence over a network outage.
  // A disabled confirmed physical alert must not be mislabeled as a network fault.
  let candidate = null;
  if (state.qualified.BatteryDisconnect) {
    if (enabled(assignment, 'BatteryDisconnect')) candidate = 'BatteryDisconnect';
  } else if (state.qualified.SensorDisconnect) {
    if (enabled(assignment, 'SensorDisconnect')) candidate = 'SensorDisconnect';
  } else if (state.qualified.NetworkIssue && enabled(assignment,'NetworkIssue')) {
    candidate = 'NetworkIssue';
  }
  return { clear, resolve, open: candidate, deliver: candidate, suppressed: null };
}



