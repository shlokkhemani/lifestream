// @ts-check
import { createServer } from 'node:http';

/**
 * @typedef {{ say: string } | { calls: { name: string, args: unknown }[] } | { status: number, error: string } | { hold: true } | { drop: true }} Reply
 * @typedef {{ messages: any[], model: string, tools: string[], authorization: string | undefined }} Asked
 */

/**
 * @param {string} model
 * @param {Record<string, unknown>} delta
 * @param {string | null} [finish]
 */
const chunk = (model, delta, finish = null) => ({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finish }] });

/**
 * @param {{ bearer: string }} options
 */
export async function fakeCompletions({ bearer }) {
  /** @type {Reply[]} */
  let replies = [];
  /** @type {Asked[]} */
  const asked = [];
  /** @type {Set<import('node:http').ServerResponse>} */
  const held = new Set();
  const server = createServer((request, response) => {
    /** @type {Buffer[]} */
    const parts = [];
    request.on('data', part => parts.push(part));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}');
      const authorization = request.headers.authorization;
      asked.push({ messages: body.messages ?? [], model: body.model, tools: (body.tools ?? []).map((/** @type {any} */ tool) => tool.function?.name), authorization });
      if (request.url !== '/v1/chat/completions' || authorization !== `Bearer ${bearer}`) {
        response.writeHead(401, { 'content-type': 'application/json' });
        return void response.end(JSON.stringify({ error: { message: 'not this pass' } }));
      }
      const reply = replies.shift() ?? { say: 'Nothing scripted.' };
      if ('status' in reply) {
        response.writeHead(reply.status, { 'content-type': 'application/json' });
        return void response.end(JSON.stringify({ error: { message: reply.error } }));
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      /** @param {unknown} data */
      const event = data => response.write(`data: ${JSON.stringify(data)}\n\n`);
      event(chunk(body.model, { role: 'assistant', content: '' }));
      if ('drop' in reply) {
        event(chunk(body.model, { content: 'Half an ' }));
        return void response.socket?.destroy();
      }
      if ('hold' in reply) {
        held.add(response);
        response.on('close', () => held.delete(response));
        return;
      }
      if ('calls' in reply) {
        reply.calls.forEach((call, index) => event(chunk(body.model, { tool_calls: [{ index, id: `call_${asked.length}_${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] })));
        event(chunk(body.model, {}, 'tool_calls'));
      } else {
        const half = Math.ceil(reply.say.length / 2);
        for (const part of [reply.say.slice(0, half), reply.say.slice(half)]) if (part !== '') event(chunk(body.model, { content: part }));
        event(chunk(body.model, {}, 'stop'));
      }
      event({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise(done => server.listen(0, '127.0.0.1', () => done(undefined)));
  const url = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}/v1`;
  return {
    url,
    asked,
    held: () => held.size,
    /** @param {Reply[]} next */
    script(next) {
      replies = [...next];
    },
    close: () => new Promise(done => {
      server.closeAllConnections();
      server.close(() => done(undefined));
    }),
  };
}
