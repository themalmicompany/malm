#!/usr/bin/env node
if (process.argv.includes('--version')) {
  console.log('1.0.0');
} else {
  console.log('FAILED');
}
