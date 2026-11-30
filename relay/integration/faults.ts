import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import { setTimeout } from 'node:timers/promises';

/** Waits for an observable state with a monotonic deadline. */
export async function until(check: () => boolean | Promise<boolean>, description: string, timeout = 25_000): Promise<void> {
  const end = performance.now() + timeout;
  do {
    if (await check()) return;
    await setTimeout(100);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}

/** Binds a temporary service on loopback. */
async function listen(handler?: RequestListener): Promise<{ server: Server; port: number }> {
  const server = createServer(handler);
  const bound = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await bound;
  const local = server.address();
  assert.ok(local && typeof local === 'object');
  return { server, port: local.port };
}

/** Closes a temporary server and its open connections. */
async function close(server: Server): Promise<void> {
  const stopped = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await stopped;
}

/** Forwards the worker's own loopback RPCs and injects transport failures or lost acknowledgements. */
export default async function faultProxy(target: URL) {
  const upstream = new URL(target);
  upstream.username = '';
  upstream.password = '';
  let unavailable = false;
  let cut: { method: string; stop: () => void } | undefined;

  /** Forwards one request, optionally killing the worker after a successful send. */
  async function forward(req: Parameters<RequestListener>[0], res: Parameters<RequestListener>[1]) {
    try {
      if (unavailable) {
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks).toString('utf8');
      const decoded = JSON.parse(body);
      const requests: Array<{ method: string; id: number | string }> = Array.isArray(decoded) ? decoded : [decoded];
      const headers = new Headers({ 'content-type': 'application/json' });
      if (req.headers.authorization) headers.set('authorization', req.headers.authorization);
      const response = await fetch(upstream, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(10_000),
      });
      const result = await response.text();
      const active = cut;
      if (active) {
        const sent = requests.find(request => request.method === active.method);
        if (sent) {
          const parsed = JSON.parse(result);
          const replies = Array.isArray(parsed) ? parsed : [parsed];
          if (replies.some(reply => reply.id === sent.id && typeof reply.result === 'string' && !reply.error)) {
            cut = undefined;
            active.stop();
            res.destroy();
            return;
          }
        }
      }
      res.writeHead(response.status, { 'content-type': 'application/json' }).end(result);
    } catch {
      res.destroy();
    }
  }

  const { server, port } = await listen(forward);
  const url = new URL(target);
  url.port = String(port);
  return {
    url: url.href,
    /** Disconnects or reconnects this worker RPC. */
    outage(value: boolean) { unavailable = value; },
    /** Withholds the next successful acknowledgement for a specific send. */
    cutAfter(method: string, stop: () => void) { cut = { method, stop }; },
    /** Stops the proxy after the worker shuts down. */
    close: () => close(server),
  };
}

/** Runs the real supervisor and captures the worker PIDs it reports. */
export async function supervisedRelay(env: NodeJS.ProcessEnv) {
  const { server, port } = await listen();
  await close(server);
  const supervisor = spawn(process.execPath, ['dist/supervise.js'], {
    env: { ...env, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  let failure: Error | undefined;
  supervisor.on('error', (error) => { failure = error; });
  supervisor.stdout.setEncoding('utf8').on('data', (data: string) => { output += data; });
  supervisor.stderr.resume();

  /** Returns the worker generations observed since supervisor start. */
  function workers(): number[] {
    if (failure) throw failure;
    assert.equal(supervisor.exitCode, null, 'relay supervisor exited early');
    return [...output.matchAll(/Relay worker started \(pid (\d+)\)/g)].map(match => Number(match[1]));
  }

  return {
    workers,
    /** Kills the current relay worker while the actual supervisor stays running. */
    killWorker() {
      const pid = workers().at(-1);
      assert.ok(pid);
      process.kill(pid, 'SIGKILL');
    },
    /** Returns the current loopback readiness response, treating startup gaps as unavailable. */
    async health(): Promise<number> {
      let response: Response;
      try {
        response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      } catch {
        return 0;
      }
      const body = await response.json() as { ok: boolean; token?: { symbol: string } };
      if (response.status === 200) assert.equal(body.token?.symbol, 'WRXD');
      assert.equal(body.ok, response.status === 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.status;
    },
    /** Stops the supervisor and waits for its worker to close. */
    async close() {
      if (supervisor.exitCode !== null || supervisor.signalCode !== null) return;
      const stopped = once(supervisor, 'exit');
      supervisor.kill('SIGTERM');
      await stopped;
    },
  };
}
