#!/usr/bin/env node
'use strict';
const { main } = require('../lib/bootstrap');
const path = require('node:path');
main(process.argv.slice(2), { packageRoot: path.resolve(__dirname, '../../..') }).then(({ code, signal }) => {
  if (signal && process.platform !== 'win32') {
    process.kill(process.pid, signal);
  } else {
    process.exitCode = code === null ? 1 : code;
  }
}).catch(error => {
  const code = typeof error?.code === 'string' && error.code ? ` [${error.code}]` : '';
  console.error(`Stackbite: ${error.message}${code}`);
  if (process.env.STACKBITE_DEBUG === '1' && error?.stack) console.error(error.stack);
  process.exitCode = 1;
});
