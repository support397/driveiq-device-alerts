import test from 'node:test';
import assert from 'node:assert/strict';
import {errorDetails} from '../src/diagnostics.js';
test('nested certificate cause is recognized without exposing secret messages',()=>{
  const err={code:'ESOCKET',originalError:{name:'AggregateError',errors:[{code:'DEPTH_ZERO_SELF_SIGNED_CERT',message:'password=SECRET'}]}};
  const result=errorDetails(err);
  assert.deepEqual(result.codes,['ESOCKET','AggregateError','DEPTH_ZERO_SELF_SIGNED_CERT']);
  assert.match(result.hint,/certificate is not trusted/);
  assert.doesNotMatch(JSON.stringify(result),/SECRET/);
});
test('nested network permission failure is distinguished from certificate error',()=>{
  const result=errorDetails({code:'ESOCKET',cause:{errors:[{code:'EACCES'}]}});
  assert.match(result.hint,/Network access is blocked/);
});

