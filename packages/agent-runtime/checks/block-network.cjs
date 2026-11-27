// Test instrumentation, not an operating-system security sandbox.
const { syncBuiltinESMExports } = require('node:module');
let attempts = 0;
const deny = () => { attempts++; throw new Error('Discovery network/subprocess access blocked'); };
globalThis.fetch = deny;
for (const [name, methods] of [
  ['node:net', ['connect', 'createConnection']],
  ['node:tls', ['connect']], ['node:http', ['request', 'get']], ['node:https', ['request', 'get']],
  ['node:dgram', ['createSocket']], ['node:dns', ['lookup', 'resolve', 'resolve4', 'resolve6']],
  ['node:child_process', ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']],
]) { const mod = require(name); for (const key of methods) mod[key] = deny; }
require('node:net').Socket.prototype.connect = deny;
for (const key of Object.keys(require('node:dns').promises)) if (typeof require('node:dns').promises[key] === 'function') require('node:dns').promises[key] = deny;
syncBuiltinESMExports();
process.on('exit', () => { if (attempts) { process.stderr.write(`Blocked discovery access attempts: ${attempts}\n`); process.exitCode = 91; } });
