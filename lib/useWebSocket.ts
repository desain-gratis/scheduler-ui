import { useEffect, useRef, useState } from 'react';

export type SocketStatus = 'connecting' | 'open' | 'closed';

interface Options {
  /** null (or enabled=false) keeps the socket closed. */
  url: string | null;
  enabled?: boolean;
  /** Called with every text frame. */
  onMessage: (data: string) => void;
  /** `reconnected` is true when the socket had been open before and dropped in between. */
  onOpen?: (reconnected: boolean) => void;
}

const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 10000;

/**
 * WebSocket that reconnects by itself (modelled on raft-chess-ui's useWebSocket, with the retry
 * timer cleaned up on unmount and a growing delay up to 10s).
 *
 * Callbacks are read through refs, so passing a new function every render never reconnects.
 * `status` is 'connecting' until the first open or failure, 'open' while connected, 'closed'
 * while waiting to retry.
 */
export function useWebSocket({ url, enabled = true, onMessage, onOpen }: Options): SocketStatus {
  const [status, setStatus] = useState<SocketStatus>('connecting');
  const onMessageRef = useRef(onMessage);
  const onOpenRef = useRef(onOpen);
  onMessageRef.current = onMessage;
  onOpenRef.current = onOpen;

  useEffect(() => {
    if (!url || !enabled) return;
    let stopped = false;
    let ws: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let everOpened = false;
    let failures = 0;
    setStatus('connecting');

    const connect = () => {
      try {
        ws = new WebSocket(url);
      } catch {
        // e.g. an https page asked to open ws:// — treat as a failed attempt
        schedule();
        return;
      }
      ws.onopen = () => {
        failures = 0;
        setStatus('open');
        const reconnected = everOpened;
        everOpened = true;
        onOpenRef.current?.(reconnected);
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data === 'string') onMessageRef.current(ev.data);
      };
      ws.onclose = () => {
        if (!stopped) schedule();
      };
      // onerror is always followed by onclose, which handles the retry.
    };

    const schedule = () => {
      setStatus('closed');
      failures += 1;
      const delay = Math.min(RETRY_MIN_MS * failures, RETRY_MAX_MS);
      timer = setTimeout(connect, delay);
    };

    connect();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      ws?.close();
    };
  }, [url, enabled]);

  return status;
}
