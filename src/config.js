import { existsSync } from 'node:fs';

export function loadConfig(argv = process.argv.slice(2), env = process.env) {
  if (env === process.env && existsSync('.env') && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile('.env');
  }
  function required(key) {
    const value = env[key];
    if (!value || !value.trim()) throw new Error(`Missing required environment variable: ${key}`);
    return value.trim();
  }
  function num(key, fallback, min, max) {
    const n = Number(env[key] ?? fallback);
    if (!Number.isFinite(n) || n < min || n > max) throw new Error(`Invalid ${key}`);
    return n;
  }
  function bool(key, fallback) {
    const v = String(env[key] ?? fallback).toLowerCase();
    if (!['true', 'false'].includes(v)) throw new Error(`Invalid ${key}: use true or false`);
    return v === 'true';
  }
  function divisors(key) {
    let value;
    try { value = JSON.parse(env[key] ?? '{}'); } catch { throw new Error(`Invalid JSON for ${key}`); }
    if (!value || Array.isArray(value) || typeof value !== 'object' ||
        Object.entries(value).some(([k,v]) => !/^\d+$/.test(k) || typeof v !== 'number' || !Number.isFinite(v) || v <= 0))
      throw new Error(`Invalid mapping for ${key}`);
    return value;
  }
  const dryRun = argv.includes('--dry-run') || bool('DRY_RUN', true);
  if (!dryRun && !env.IO66_DIVISOR) throw new Error('Set IO66_DIVISOR explicitly after verifying raw voltage units.');
  const receiveClock = String(env.RECEIVE_CLOCK ?? 'local').toLowerCase();
  if (!['utc','local'].includes(receiveClock)) throw new Error('RECEIVE_CLOCK must be local or utc');
  return {
    dryRun,
    sql: {
      server: required('SQL_SERVER'), port: num('SQL_PORT', 1433, 1, 65535),
      database: required('SQL_DATABASE'), user: required('SQL_USER'), password: required('SQL_PASSWORD'),
      requestTimeout: num('SQL_REQUEST_TIMEOUT_MS', 60000, 1000, 600000),
      connectionTimeout: 15000,
      options: { encrypt: bool('SQL_ENCRYPT', true), trustServerCertificate: bool('SQL_TRUST_SERVER_CERTIFICATE', false), useUTC: true },
      pool: { min: 0, max: 4, idleTimeoutMillis: 30000 }
    },
    smtp: {
      host: env.SMTP_HOST ?? 'smtp.gmail.com', port: num('SMTP_PORT', 587, 1, 65535),
      user: dryRun ? env.SMTP_USER : required('SMTP_USER'),
      password: dryRun ? env.SMTP_PASSWORD : required('SMTP_PASSWORD'),
      fromName: env.SMTP_FROM_NAME ?? 'DriveIQ Private Limited'
    },
    io66Divisor: num('IO66_DIVISOR', 1000, 0.001, 100000),
    io66TypeDivisors: divisors('IO66_TYPE_DIVISORS_JSON'),
    io66DeviceDivisors: divisors('IO66_DEVICE_DIVISORS_JSON'),
    batteryThreshold: num('BATTERY_THRESHOLD_V', 8, 0, 100),
    batteryMinutes: num('BATTERY_CONTINUOUS_MINUTES', 5, 5, 60),
    batteryRecoveryMinutes: num('BATTERY_RECOVERY_MINUTES', 5, 5, 60),
    sensorRecoveryMinutes: num('SENSOR_RECOVERY_MINUTES', 10, 10, 60),
    sensorThreshold: num('SENSOR_EDC_THRESHOLD', 150, 0, 100000),
    sensorMinutes: num('SENSOR_CONTINUOUS_MINUTES', 60, 60, 1440),
    networkHours: num('NETWORK_OFFLINE_HOURS', 24, 1, 720),
    gapMinutes: num('MAX_SAMPLE_GAP_MINUTES', 15, 1, 120),
    maxHistoryRows: num('MAX_HISTORY_ROWS', 20000, 10, 100000),
    history640Types: new Set(String(env.HISTORY_640_TYPES ?? '640').split(',').map(x => x.trim()).filter(Boolean)),
    receiveClock
  };
}



