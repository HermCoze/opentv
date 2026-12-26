// The registry caches the literal slash separately from %2f (actions run 51888501104).
const https = require('node:https');
const request = https.request;
const path = '/-/npm/v1/attestations/@oxc-parser%2fbinding-linux-x64-gnu@0.160.0';

https.request = function (options, ...args) {
  if (options.hostname === 'registry.npmjs.org' && options.method === 'GET' && options.path === path) {
    options = { ...options, path: path.replace('%2f', '/') };
    console.error('Retrying npm attestation at', options.path);
  }
  return request(options, ...args);
};
