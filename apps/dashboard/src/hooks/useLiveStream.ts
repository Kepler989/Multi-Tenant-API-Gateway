import { useEffect, useRef, useState } from 'react';
import type { LiveStreamEvent } from '@gateway/shared';
import { ADMIN_SECRET, API_BASE_URL } from '../api/client';

export type StreamConnectionStatus = 'connecting' | 'connected' | 'disconnected';

export function useLiveStream(
  onEvent: (event: LiveStreamEvent) => void
): StreamConnectionStatus {
  const [status, setStatus] = useState<StreamConnectionStatus>('connecting');
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => {
    let closed = false;
    let es: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      setStatus('connecting');
      const url = `${API_BASE_URL}/admin/stream?adminSecret=${encodeURIComponent(
        ADMIN_SECRET
      )}`;
      es = new EventSource(url);

      es.onopen = () => {
        if (!closed) setStatus('connected');
      };

      es.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(msg.data) as LiveStreamEvent;
          onEventRef.current(parsed);
        } catch {
          // Ignore malformed SSE payload
        }
      };

      es.onerror = () => {
        if (closed) return;
        setStatus('disconnected');
        es?.close();
        es = null;
        reconnectTimer = window.setTimeout(connect, 3000);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      es?.close();
    };
  }, []);

  return status;
}
