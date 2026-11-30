import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

/** Restarts the long-running relay worker and forwards intentional shutdown. */
export default async function supervise(args: readonly string[]): Promise<number> {
  const script = fileURLToPath(new URL('./index.js', import.meta.url));
  const stop = new AbortController();
  /** Interrupts the restart delay or shuts down the current worker. */
  function requestStop() {
    stop.abort();
  }
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);

  let retryDelay = 1_000;
  try {
    while (!stop.signal.aborted) {
      const started = performance.now();
      const worker = spawn(process.execPath, [script, ...args], { stdio: 'inherit' });
      console.log(`Relay worker started (pid ${worker.pid ?? 'unknown'})`);
      let forceExit: NodeJS.Timeout | undefined;

      /** Gives the worker time to finish, then stops it if a dependency is hung. */
      function stopWorker() {
        worker.kill('SIGTERM');
        forceExit = globalThis.setTimeout(() => worker.kill('SIGKILL'), 10_000);
        forceExit.unref();
      }

      stop.signal.addEventListener('abort', stopWorker, { once: true });
      const status = await new Promise<number>(resolve => {
        worker.once('error', () => resolve(1));
        worker.once('exit', (code) => resolve(code ?? 1));
      });
      if (forceExit) clearTimeout(forceExit);
      stop.signal.removeEventListener('abort', stopWorker);
      if (stop.signal.aborted) return 0;
      if (args.includes('--once')) return status;
      if (performance.now() - started >= 60_000) retryDelay = 1_000;
      console.error(`Relay worker exited (status ${status}); restarting in ${retryDelay} ms`);
      await setTimeout(retryDelay, undefined, { signal: stop.signal }).catch(() => {});
      retryDelay = Math.min(30_000, retryDelay * 2);
    }
    return 0;
  } finally {
    process.removeListener('SIGINT', requestStop);
    process.removeListener('SIGTERM', requestStop);
  }
}

process.exitCode = await supervise(process.argv.slice(2));
