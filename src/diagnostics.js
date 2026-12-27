// Report driver causes without printing potentially sensitive raw error messages.
export function errorDetails(error) {
  const codes = new Set();
  const visited = new Set();
  const visit = e => {
    if (!e || typeof e !== 'object' || visited.has(e)) return;
    visited.add(e);
    const code=String(e.code ?? e.name ?? '').replace(/[^a-zA-Z0-9_ -]/g,'').slice(0,80);
    if(code) codes.add(code);
    visit(e.originalError);
    visit(e.cause);
    if(Array.isArray(e.errors)) e.errors.forEach(visit);
    if(Array.isArray(e.precedingErrors)) e.precedingErrors.forEach(visit);
  };
  visit(error);
  const has = (...values)=>values.some(v=>codes.has(v));
  let hint='Check database connectivity, credentials, and SQL Server schema.';
  if (has('DEPTH_ZERO_SELF_SIGNED_CERT','SELF_SIGNED_CERT_IN_CHAIN','UNABLE_TO_VERIFY_LEAF_SIGNATURE','UNABLE_TO_GET_ISSUER_CERT_LOCALLY','UNABLE_TO_GET_ISSUER_CERT'))
    hint='SQL Server certificate is not trusted. Configure a trusted CA certificate and matching SQL hostname.';
  else if(has('ERR_TLS_CERT_ALTNAME_INVALID'))
    hint='SQL hostname does not match the certificate. Use its verified DNS hostname.';
  else if(has('CERT_HAS_EXPIRED','CERT_NOT_YET_VALID'))
    hint='SQL Server certificate is expired/not yet valid or system clock is incorrect.';
  else if(has('EACCES','EPERM'))
    hint='Network access is blocked by local permissions, firewall, or sandbox.';
  else if(has('ECONNREFUSED'))
    hint='TCP connection refused. Verify SQL Server is listening on the configured port and firewall rules.';
  else if(has('ETIMEOUT','ETIMEDOUT','EHOSTUNREACH','ENETUNREACH'))
    hint='SQL Server connection timed out or is unreachable. Check network route, firewall, host, port, or allowlist.';
  else if(has('ENOTFOUND','EAI_AGAIN'))
    hint='SQL hostname could not be resolved. Check DNS and server name.';
  else if(has('ELOGIN'))
    hint='SQL login failed. Check username, password, database access, and SQL authentication.';
  else if(has('ERR_SSL_WRONG_VERSION_NUMBER','ERR_SSL_UNSUPPORTED_PROTOCOL','ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION','ECONNRESET'))
    hint='Connection was reset or TLS negotiation failed. Check SQL Server TLS support and network intermediaries.';
  else if(has('ESOCKET'))
    hint='SQL socket failed. Check host/port reachability, firewall, and TLS certificate settings.';
  return {codes:[...codes],hint};
}

