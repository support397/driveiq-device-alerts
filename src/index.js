import { loadConfig } from './config.js';
import { Database } from './db.js';
import { createMailer, safeRetry } from './mailer.js';
import { runMonitor } from './monitor.js';
import { errorDetails } from './diagnostics.js';
let db,mailer;
try {
  const config=loadConfig();
  db=new Database(config);
  await db.connect();
  await db.checkRecoverySchema();
  if (!config.dryRun) mailer=createMailer(config);
  await runMonitor(db,mailer,config,console,safeRetry);
} catch(e) {
  // Connection/provider error text can contain sensitive host/user details.
  const detail=errorDetails(e); const errorCode=detail.codes.join(' -> ') || 'ERROR';
  const message=e.code==='RECOVERY_SCHEMA_MISSING' ? 'Run sql/02_alert_recovery.sql before starting the revised monitor.' : /^(Missing required environment variable:|Invalid |Set IO66_DIVISOR|RECEIVE_CLOCK)/.test(e.message)?e.message:detail.hint;
  console.error('Monitor failed: '+errorCode+'. '+message);
  process.exitCode=1;
} finally {
  if (mailer) mailer.close();
  if (db) await db.close().catch(()=>{process.exitCode=1;});
}



