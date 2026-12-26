import { useEffect, useRef } from 'react';
import { Alert } from 'open-design-ui/alert';
import { ApiError } from '../../api/job-poll';
import { useI18n } from '../../store/useI18n';

export function CreationFailure({ message, error }: { message: string; error: unknown }) {
  const status = error instanceof ApiError ? error.status : 0;
  const detail = Number.isInteger(status) && status >= 400 && status <= 599 ? `HTTP ${status}` : undefined;
  const t = useI18n().creationFailure;
  const notice = useRef<HTMLDivElement>(null);
  useEffect(() => {
    notice.current?.scrollIntoView({ block: 'nearest' });
  }, [message, detail]);
  return (
    <div ref={notice}>
      <Alert variant="error" title={message}>
        {detail && (
          <details style={{ overflowWrap: 'anywhere' }}>
            <summary style={{ cursor: 'pointer' }}>{t.details}</summary>
            <div style={{ whiteSpace: 'pre-wrap', userSelect: 'text' }}>{detail}</div>
          </details>
        )}
      </Alert>
    </div>
  );
}
