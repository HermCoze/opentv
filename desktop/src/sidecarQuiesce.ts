import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

type Result = { state: 'idle' | 'busy' | 'unavailable'; resume: () => Promise<void> };
type Request = { type: 'opentv:quiesce' | 'opentv:resume'; id: string; interrupt?: boolean };

function request(child: ChildProcess, command: Request, timeout: number) {
  return new Promise<Result['state']>(resolve => {
    function finish(state: Result['state']) {
      clearTimeout(timer);
      child.off('message', message);
      child.off('disconnect', unavailable);
      resolve(state);
    }
    function unavailable() { finish('unavailable'); }
    function message(reply: { type?: string; id?: string; idle?: boolean } | null) {
      if (reply?.type !== command.type || reply.id !== command.id) return;
      finish(command.type === 'opentv:resume' || reply.idle === true ? 'idle' : 'busy');
    }
    const timer = setTimeout(unavailable, timeout);
    child.on('message', message);
    child.once('disconnect', unavailable);
    try {
      child.send(command, error => { if (error) unavailable(); });
    } catch {
      unavailable();
    }
  });
}

export async function quiesce(child: ChildProcess | null, interrupt: boolean): Promise<Result> {
  if (!child?.connected) return { state: 'unavailable', async resume() {} };
  const id = randomUUID();
  const state = await request(child, { type: 'opentv:quiesce', id, interrupt }, 3000);
  let heartbeat: NodeJS.Timeout | undefined;
  const stopRenewing = () => {
    clearInterval(heartbeat);
    child.off('disconnect', stopRenewing);
  };
  const resume = async () => {
    stopRenewing();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt) await delay(50 * attempt);
      if (!child.connected || await request(child, { type: 'opentv:resume', id }, 300) === 'idle') return;
    }
    console.warn('Sidecar resume unconfirmed, waiting for pause expiry');
  };
  if (state === 'unavailable' && !interrupt) {
    // Undo a late pause in IPC order even when its reply was lost.
    await resume();
  } else if (state !== 'busy' && child.connected) {
    // Keep the lease through slow native verification and the final drain.
    // Cancellation stops renewal before the first resume attempt.
    heartbeat = setInterval(() => {
      try {
        child.send({ type: 'opentv:renew', id }, error => {
          if (error) console.warn('Sidecar pause renewal unavailable');
        });
      } catch {
        console.warn('Sidecar pause renewal unavailable');
      }
    }, 1500).unref();
    child.once('disconnect', stopRenewing);
  }
  return { state, resume };
}

// A library change must prove that this exact paused child exited. Unlike
// ordinary quit, a deadline or a failed IPC send never escalates to a signal.
export function stopPaused(child: ChildProcess) {
  return new Promise<boolean>((resolve, reject) => {
    const timer = setTimeout(unconfirmed, 6500);
    function unconfirmed() {
      clearTimeout(timer);
      child.off('exit', exited);
      reject(new Error('Library shutdown unconfirmed'));
    }
    function exited(code: number | null, signal: NodeJS.Signals | null) {
      clearTimeout(timer);
      resolve(code === 0 && !signal);
    }
    child.once('exit', exited);
    try {
      child.send('opentv:shutdown', error => { if (error) unconfirmed(); });
    } catch {
      unconfirmed();
    }
  });
}
