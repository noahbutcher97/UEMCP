import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { TestRunner } from './test-helpers.mjs';
import { ConnectionManager } from './connection-manager.mjs';
import { TcpTransportError } from './tcp-transport.mjs';

const runner = new TestRunner('Listener liveness diagnostics');
const port = 55558;
const timeout = connected => new TcpTransportError('RESPONSE_TIMEOUT', port, { connected, timeoutMs: 200 });
const success = fields => ({
  status: 'success',
  result: { alive: true, game_thread_stopped: false, game_thread_busy: false, ...fields },
});
const busy = { in_flight_command: 'ping', in_flight_ms: 41.75, queued_commands: 2 };
const legacy = { status: 'error', code: 'UNKNOWN_COMMAND', error: 'unknown command: liveness' };

for (const [classification, reply, expected] of [
  ['alive_game_thread_busy', success({ game_thread_busy: true, ...busy }), busy],
  ['alive_editor_closing', success({ game_thread_busy: true, game_thread_stopped: true }), {}],
  ['alive_game_thread_idle', success({}), {}],
  ['unsupported_plugin', legacy, {}],
  ['unresponsive', timeout(true), { error_code: 'RESPONSE_TIMEOUT' }],
  ['unresponsive', { status: 'error', code: 'SERVER_BUSY' }, { error_code: 'SERVER_BUSY' }],
  ['unresponsive', {}, { error_code: 'INVALID_RESPONSE' }],
]) {
  const calls = [];
  const original = timeout(true);
  const message = original.message;
  const manager = new ConnectionManager({
    tcpPortCustom: port,
    tcpTimeoutMs: 5000,
    tcpCommandFn: async (...args) => {
      calls.push(args.slice(0, 4));
      if (args[1] !== 'liveness') throw original;
      if (reply instanceof Error) throw reply;
      return reply;
    },
  });
  await assert.rejects(manager.send('tcp-55558', 'ping'), error => {
    assert.equal(error, original);
    assert.deepEqual(error.liveness, { classification, ...expected });
    assert.ok(error.message.length > message.length);
    return true;
  });
  runner.assert(calls.length === 2, `Connected timeout probes once for ${classification} (${expected.error_code || 'answer'})`);
  assert.deepEqual(calls, [[port, 'ping', {}, 5000], [port, 'liveness', {}, 1500]]);
}

for (const [type, failure] of [
  ['liveness', timeout(true)],
  ['ping', timeout(false)],
  ['ping', new TcpTransportError('SOCKET_ERROR', port, { connected: true })],
]) {
  let calls = 0;
  const manager = new ConnectionManager({
    tcpPortCustom: port,
    tcpCommandFn: async () => {
      calls++;
      throw failure;
    },
  });
  await assert.rejects(manager.send('tcp-55558', type), error => error === failure);
  runner.assert(calls === 1, `Skip probe for ${type} ${failure.code} connected=${failure.details.connected}`);
  assert.equal(failure.liveness, undefined);
}

// Leave the first request unanswered. The second connection must bypass the queue.
for (const reply of [success({ game_thread_busy: true, ...busy }), legacy, null]) {
  const types = [];
  const server = net.createServer(socket => {
    let frame = '';
    socket.on('error', () => socket.destroy());
    socket.on('data', chunk => {
      frame += chunk.toString();
      const [header, body] = frame.split('\r\n\r\n');
      if (!body || body.length < Number(header.split(':')[1])) return;
      const { type } = JSON.parse(body);
      types.push(type);
      if (type === 'liveness' && reply) {
        const json = JSON.stringify(reply);
        socket.end(`Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const manager = new ConnectionManager({ tcpPortCustom: server.address().port, tcpTimeoutMs: 250 });
    await assert.rejects(manager.send('tcp-55558', 'get_editor_state'), error => {
      assert.equal(error.code, 'RESPONSE_TIMEOUT');
      assert.equal(error.details.connected, true);
      if (reply === legacy) assert.equal(error.liveness.classification, 'unsupported_plugin');
      else if (reply) {
        assert.deepEqual(error.liveness, { classification: 'alive_game_thread_busy', ...busy });
        assert.match(error.message, /ping, 42 ms,/);
      }
      else assert.deepEqual(error.liveness, { classification: 'unresponsive', error_code: 'RESPONSE_TIMEOUT' });
      return true;
    });
    runner.assert(types.join(',') === 'get_editor_state,liveness', `Loopback probe for ${reply?.status ?? 'silent listener'}`);
  } finally {
    server.close();
    await once(server, 'close');
  }
}

process.exitCode = runner.summary() ? 1 : 0;
