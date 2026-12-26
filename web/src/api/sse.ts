import { isPageVisible, subscribePageVisibility } from '../utils/pageVisibility';
import { getHost } from '../host';
import { connectJobEvents, notifyJobProgress } from './job-poll';
import { EventSourceParserStream } from 'eventsource-parser/stream';
import { apiFetch, apiUrl, canOpenEvents, isApiMounted, watchApiSession } from './transport';
import type { AppEvent, WorkflowJob } from '@shared/types';

type ApiEvents = EventTarget & Pick<EventSource, 'readyState' | 'close'>;

export function openApiEvents(projectId?: string | null): ApiEvents {
  if (!canOpenEvents()) {
    return Object.assign(new EventTarget(), { readyState: EventSource.CLOSED, close() {} });
  }
  const path = projectId ? `/events?projectId=${encodeURIComponent(projectId)}` : '/events';
  if (!isApiMounted()) return new EventSource(apiUrl(path));

  // Native EventSource cannot use the shell's fetch or surface an HTTP status.
  const controller = new AbortController();
  const { signal } = controller;
  const source = Object.assign(new EventTarget(), {
    readyState: EventSource.CONNECTING as number,
    close() {
      source.readyState = EventSource.CLOSED;
      controller.abort();
    },
  });

  async function readStream() {
    const response = await apiFetch(path, {
      headers: { Accept: 'text/event-stream' }, cache: 'no-store', signal,
    });
    if (!response.ok || !response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
      await response.body?.cancel();
      return;
    }
    if (signal.aborted) return;
    source.readyState = EventSource.OPEN;
    await response.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(new EventSourceParserStream())
      .pipeTo(new WritableStream({
        write({ event, data }) {
          if (!signal.aborted) source.dispatchEvent(new MessageEvent(event || 'message', { data }));
        },
      }), { signal });
  }

  // EOF and network failures use the same reconnect policy. Closing a stream
  // during an account change or unmount must never schedule another attempt.
  const disconnected = () => {
    if (!signal.aborted) source.dispatchEvent(new Event('error'));
  };
  void readStream().then(disconnected, disconnected);
  return source;
}

export function subscribeEvents(
  onEvent: (event: AppEvent) => void,
  projectId?: string | null,
  options?: { pauseWhenHidden?: boolean },
): () => void {
  if (typeof EventSource === 'undefined') return () => {};
  let source: ReturnType<typeof openApiEvents> | null = null;
  let closed = false;
  let reconnectTimer: number | null = null;
  let failures = 0;
  let releaseJobs: (() => void) | undefined;

  const connect = () => {
    if (closed || source || (options?.pauseWhenHidden && !isPageVisible())) return;
    source = openApiEvents(projectId);

    const current = source;
    const handleRaw = (raw: string) => {
      if (closed || current !== source) return;
      try {
        const parsed = JSON.parse(raw) as AppEvent;
        if (parsed && parsed.type) {
          failures = 0;
          if (parsed.type === 'connected' && projectId) releaseJobs ??= connectJobEvents(projectId);
          if (parsed.type === 'job:progress' && parsed.payload?.job) {
            notifyJobProgress(parsed.payload.job as WorkflowJob);
          }
          onEvent(parsed);
        }
      } catch {
        // ignore malformed heartbeat/non-JSON frames
      }
    };

    const eventTypes: (AppEvent['type'] | 'message')[] = [
      'message',
      'connected',
      'account:updated',
      'project:updated',
      'studio:open',
      'canvas:updated',
      'assets:updated',
      'node:updated',
      'job:progress',
      'agent:delta',
      'agent:thinking',
      'agent:confirm',
      'agent:tool',
      'agent:done',
      'agent:error',
      'agent:session',
    ];

    for (const type of eventTypes) {
      source.addEventListener(type, (evt) => {
        if (evt instanceof MessageEvent) {
          handleRaw(evt.data);
        }
      });
    }

    source.addEventListener('error', () => {
      if (closed || current !== source) return;
      disconnect();
      if (!closed && reconnectTimer === null) {
        let delay = 2500;
        if (isApiMounted() || getHost().surface === 'desktop') {
          // Add jitter even at the cap so tabs do not resynchronize.
          const ceiling = Math.min(30_000, delay * 1.25 * 2 ** failures);
          delay = Math.round(ceiling * (0.8 + Math.random() * 0.2));
          failures++;
        }
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      }
    });
  };

  const disconnect = () => {
    releaseJobs?.();
    releaseJobs = undefined;
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    source?.close();
    source = null;
  };

  // An HTTP/1 event stream per background tab can exhaust the browser's
  // connections, queueing the very requests that launch an adaptation.
  const onVisibility = () => {
    if (!isPageVisible()) disconnect();
    else if (reconnectTimer === null) connect();
  };
  const reconnect = () => {
    disconnect();
    failures = 0;
    connect();
  };
  const unwatch = watchApiSession((event) => {
    if (event === 'dispose') return cleanup();
    reconnect();
  });
  if (!unwatch) return () => {};
  function cleanup() {
    if (closed) return;
    closed = true;
    unwatch?.();
    disconnect();
    stopVisibility?.();
    window.removeEventListener('opentv:service-recovered', reconnect);
    window.removeEventListener('pagehide', cleanup);
  }
  // A cancelled beforeunload must keep the current editor subscribed.
  const stopVisibility = options?.pauseWhenHidden ? subscribePageVisibility(onVisibility) : undefined;
  if (!isApiMounted()) window.addEventListener('opentv:service-recovered', reconnect);
  window.addEventListener('pagehide', cleanup);

  connect();
  return cleanup;
}
