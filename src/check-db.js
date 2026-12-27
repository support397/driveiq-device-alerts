import sql from 'mssql';
import {loadConfig} from './config.js';
import {errorDetails} from './diagnostics.js';

let pool;
try {
  const config=loadConfig(['--dry-run']);
  console.log('Checking SQL connection only: no alerts, email, or database writes.');
  console.log('Port:',config.sql.port,'| Encryption:',config.sql.options.encrypt,'| Trust server certificate:',config.sql.options.trustServerCertificate);
  pool=new sql.ConnectionPool(config.sql);
  await pool.connect();
  await pool.request().query('SELECT 1 AS Connected');
  console.log('SQL connection successful.');
} catch(e) {
  const detail=errorDetails(e);
  const knownConfigError=/^(Missing required environment variable:|Invalid |Set IO66_DIVISOR|RECEIVE_CLOCK)/.test(e.message);
  console.error('SQL check failed: '+detail.codes.join(' -> ')+'. '+(knownConfigError?e.message:detail.hint));
  process.exitCode=1;
} finally {
  if(pool) await pool.close().catch(()=>{});
}

