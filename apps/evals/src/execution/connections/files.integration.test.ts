import { createTraceValueRedactor } from '../../results/trace/redact-trace-value.ts';
import { EVALUATION_REDACTION_TEXT } from '../../evidence/redaction.constants.ts';
import { expect, test } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connectionRedactionValues } from '@malm/contracts';
import { evalConnectionReferenceSchema } from '@malm/eval-contracts';

const execute = promisify(execFile);
test('private credential paths reject escape and noncanonical paths', () => {
  for (const file of [
    '/etc/passwd',
    '/home/malm/../root/key',
    '/home/malm//key',
    '/workspace/.credentials/./key',
  ]) {
    expect(
      evalConnectionReferenceSchema.safeParse({
        kind: 'connection',
        name: 'example',
        field: 'config',
        file_path: file,
      }).success,
    ).toBe(false);
  }
});
test.skipIf(process.env['MALM_CONNECTION_DOCKER_CHECK'] !== '1')(
  'packaged private files and MCP forwarding work inside one disposable container',
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'malm-connection-runtime-'));
    try {
      const script = `
import assert from 'node:assert/strict';
import { readFile, stat, symlink, mkdir, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { materializeConnectionFiles } from '/runtime/execution/connections/files.mjs';
import { forwardHttpMcp } from '/runtime/execution/proxies/http-mcp-forwarder.mjs';
const path='/home/malm/.config/example/auth.json';
await writeFile('/tmp/malm-connection-input.json',JSON.stringify({[path]:'synthetic-file-secret\\n'}),{mode:0o600});
execFileSync('node',['/runtime/execution/connections/files.mjs','/tmp/malm-connection-input.json']);
await assert.rejects(stat('/tmp/malm-connection-input.json'));
assert.equal(await readFile(path,'utf8'),'synthetic-file-secret\\n');
assert.equal((await stat(path)).mode & 0o777,0o600);
await assert.rejects(materializeConnectionFiles({[path]:'overwritten'}));
await mkdir('/home/malm/linked');
await symlink('/tmp','/home/malm/linked/escape');
await assert.rejects(materializeConnectionFiles({'/home/malm/linked/escape/leak':'must-not-write'}));
await assert.rejects(stat('/tmp/leak'));
process.env.EXAMPLE_KEY='synthetic-header-secret';
const upstream=createServer((req,res)=>{
 assert.equal(req.headers['x-api-key'],'synthetic-header-secret');
 if(req.url==='/redirect'){res.writeHead(302,{location:'http://127.0.0.1:1/leak'}).end();return;}
 res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true}));
});
await new Promise(r=>upstream.listen(0,'127.0.0.1',r));
const target='http://127.0.0.1:'+upstream.address().port;
const proxy=createServer((req,res)=>{void forwardHttpMcp({url:target+(req.url==='/redirect'?'/redirect':'/mcp'),header:'x-api-key',key_env:'EXAMPLE_KEY'},req,res).catch(()=>res.writeHead(502).end());});
await new Promise(r=>proxy.listen(0,'127.0.0.1',r));
try {
 const origin='http://127.0.0.1:'+proxy.address().port;
 assert.deepEqual(await (await fetch(origin+'/mcp',{method:'POST',body:'{}'})).json(),{ok:true});
 assert.equal((await fetch(origin+'/redirect')).status,502);
 console.log('private-files-and-fixed-destination-forwarding-ok');
} finally {proxy.closeAllConnections();upstream.closeAllConnections();await Promise.all([new Promise(r=>proxy.close(r)),new Promise(r=>upstream.close(r))]);}
`;
      await writeFile(join(directory, 'check.mjs'), script);
      // The script is synthetic; let the unprivileged container traverse its host directory.
      await chmod(directory, 0o755);
      const result = await execute(
        'docker',
        [
          'run',
          '--rm',
          '--network',
          'none',
          '--memory',
          '128m',
          '--cpus',
          '1',
          '--pids-limit',
          '64',
          '--user',
          '1000:1000',
          '--read-only',
          '--cap-drop',
          'ALL',
          '--security-opt',
          'no-new-privileges:true',
          '--tmpfs',
          '/home/malm:rw,noexec,nosuid,size=1m,uid=1000,gid=1000,mode=0700',
          '--tmpfs',
          '/tmp:rw,noexec,nosuid,size=1m',
          '--mount',
          `type=bind,source=${resolve('.local/eval-artifact/dist/eval-runtime')},target=/runtime,readonly`,
          '--mount',
          `type=bind,source=${directory},target=/check,readonly`,
          process.env['MALM_CONNECTION_TEST_IMAGE'] ??
            'mirror.gcr.io/library/node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb',
          'node',
          '/check/check.mjs',
        ],
        { timeout: 20000 },
      );
      expect(result.stdout.trim()).toBe('private-files-and-fixed-destination-forwarding-ok');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('JSON credential-file strings stay redacted after tools parse or reformat them', () => {
  const secrets = connectionRedactionValues(['{"opaque":{"value":"synthetic-file-value"}}']);
  expect(secrets).toStrictEqual([
    '{"opaque":{"value":"synthetic-file-value"}}',
    'synthetic-file-value',
  ]);
  expect(
    JSON.parse(createTraceValueRedactor(secrets)({ printed: 'synthetic-file-value' })),
  ).toStrictEqual({ printed: EVALUATION_REDACTION_TEXT });
});
