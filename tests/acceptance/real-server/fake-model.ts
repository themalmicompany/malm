// Fake model provider for the real-server job. run.sh runs it with `node -e` as a sidecar of the model
// gateway pod, on the loopback address the gateway accepts as a test receiver, and points every
// provider route at it. It accepts any key and answers every call with a short non-streaming reply,
// so no request leaves the runner. It does not script an agent; trials are cancelled after preparation.
import { createServer } from 'node:http';

const bodies: Record<string, object> = {
  '/v1/messages': {
    id: 'msg_fake',
    type: 'message',
    role: 'assistant',
    model: 'fake',
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  },
  '/v1/responses': {
    id: 'resp_fake',
    object: 'response',
    status: 'completed',
    model: 'fake',
    output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
    ],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  },
  '/v1/chat/completions': {
    id: 'chatcmpl_fake',
    object: 'chat.completion',
    model: 'fake',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  },
};
bodies['/chat/completions'] = bodies['/v1/chat/completions'];

createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    const path = request.url ?? '';
    const body = Object.hasOwn(bodies, path) ? bodies[path] : undefined;
    const status = body ? 200 : 404;
    console.log(`fake-model ${request.method ?? ''} ${path} ${String(status)}`);
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body ?? { error: { message: 'unknown path' } }));
  });
}).listen(Number(process.env.FAKE_MODEL_PORT), '127.0.0.1');
