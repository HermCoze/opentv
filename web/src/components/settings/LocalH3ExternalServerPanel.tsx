import { useState } from 'react';
import { detectLocalVideoEngine } from '@shared/local-video-engine';
import type { ProviderConfig } from '@shared/types';
import RiArrowDownSLine from 'open-design-ui/icons/arrow-down-s-line';
import RiArrowUpSLine from 'open-design-ui/icons/arrow-up-s-line';
import RiPlugLine from 'open-design-ui/icons/plug-line';
import RiServerLine from 'open-design-ui/icons/server-line';
import { Button } from 'open-design-ui/button';
import type { LocalH3ExternalServerCopy } from '../../i18n/local-h3';

export type ExternalHttpEngine = 'tela' | 'sglang' | 'comfyui' | 'freevideo';
type Endpoint = { engine: ExternalHttpEngine; url: string };

interface LocalH3ExternalServerPanelProps {
  copy: LocalH3ExternalServerCopy;
  savedProvider?: Pick<ProviderConfig, 'baseUrl' | 'notes'>;
  telaEndpoint?: string;
  connecting: boolean;
  onConnect: (input: { baseUrl: string; engine: ExternalHttpEngine; apiKey?: string }) => Promise<boolean>;
}

const PRESETS: Array<{
  engine: ExternalHttpEngine;
  url: string;
  key: 'presetTela' | 'presetSglang' | 'presetComfy';
}> = [
  { engine: 'tela', url: 'http://127.0.0.1:8765', key: 'presetTela' },
  { engine: 'sglang', url: 'http://127.0.0.1:30000', key: 'presetSglang' },
  { engine: 'comfyui', url: 'http://127.0.0.1:8188', key: 'presetComfy' },
];

function initialEndpoint(provider: LocalH3ExternalServerPanelProps['savedProvider'], telaEndpoint?: string): Endpoint {
  if (provider?.baseUrl && /^https?:\/\//i.test(provider.baseUrl)) {
    const engine = detectLocalVideoEngine(provider);
    if (engine !== 'h3c' && engine !== 'h3-ncnn') return { engine, url: provider.baseUrl };
  }
  return { engine: 'tela', url: telaEndpoint || PRESETS[0].url };
}

export function LocalH3ExternalServerPanel({
  copy,
  savedProvider,
  telaEndpoint,
  connecting,
  onConnect,
}: LocalH3ExternalServerPanelProps) {
  const [expanded, setExpanded] = useState(false);
  // Providers and the hardware report load independently. Keep the pair together once edited.
  const [draft, setDraft] = useState<(Endpoint & { apiKey?: string }) | null>(null);
  const { engine, url } = draft ?? initialEndpoint(savedProvider, telaEndpoint);
  const apiKey = draft?.apiKey ?? '';

  const handleSubmit = async () => {
    const trimmed = url.trim();
    if (!trimmed) return;
    const ok = await onConnect({
      baseUrl: trimmed,
      engine,
      ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
    });
    if (ok) {
      setDraft(null);
    }
  };

  return (
    <div className="otv-h3-reqs" data-testid="local-h3-external-server">
      <div className="otv-h3-reqs-header">
        <span className="otv-h3-reqs-title">
          <RiServerLine size={13} aria-hidden="true" className="otv-accent-text" />
          <span>{copy.title}</span>
          <span
            className="otv-badge"
            style={{ fontSize: 'var(--od-text-xs)', padding: '0 var(--od-space-5)' }}
          >
            {copy.badge}
          </span>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="local-h3-external-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <span>{expanded ? copy.collapseLabel : copy.expandLabel}</span>
          {expanded ? (
            <RiArrowUpSLine size={12} aria-hidden="true" />
          ) : (
            <RiArrowDownSLine size={12} aria-hidden="true" />
          )}
        </Button>
      </div>

      {expanded && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--od-space-8)' }}>
          <div className="otv-muted" style={{ fontSize: 'var(--od-text-xs)', lineHeight: 1.5 }}>
            {copy.description}
          </div>

          <div className="otv-h3-reqs-tabs" role="tablist" aria-label={copy.badge}>
            {PRESETS.map((preset) => {
              // FreeVideo uses the ComfyUI API. Preserve its saved engine on reconnect.
              const active = (engine === 'freevideo' ? 'comfyui' : engine) === preset.engine;
              return (
                <Button
                  key={preset.engine}
                  type="button"
                  variant="plain"
                  role="tab"
                  aria-selected={active}
                  data-active={active ? 'true' : undefined}
                  data-testid={`local-h3-external-preset-${preset.engine}`}
                  className="otv-h3-reqs-tab"
                  disabled={connecting}
                  onClick={() => {
                    if (active) return;
                    const saved = initialEndpoint(savedProvider, telaEndpoint);
                    const savedTab = saved.engine === 'freevideo' ? 'comfyui' : saved.engine;
                    setDraft(savedTab === preset.engine ? saved : { engine: preset.engine, url: preset.url });
                  }}
                >
                  <span>{copy[preset.key]}</span>
                </Button>
              );
            })}
          </div>

          <div className="otv-form-row" style={{ gap: 'var(--od-space-8)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <label style={{ flex: '2 1 220px', display: 'flex', flexDirection: 'column', gap: 'var(--od-space-4)' }}>
              <span className="otv-subtle" style={{ fontSize: 'var(--od-text-xs)' }}>
                {copy.urlLabel}
              </span>
              <input
                type="url"
                className="otv-input"
                value={url}
                disabled={connecting}
                placeholder={copy.urlPlaceholder}
                data-testid="local-h3-external-url"
                onChange={(e) => setDraft({ engine, url: e.target.value })}
              />
            </label>
            <label style={{ flex: '1 1 160px', display: 'flex', flexDirection: 'column', gap: 'var(--od-space-4)' }}>
              <span className="otv-subtle" style={{ fontSize: 'var(--od-text-xs)' }}>
                {copy.apiKeyLabel}
              </span>
              <input
                type="password"
                className="otv-input"
                value={apiKey}
                disabled={connecting}
                placeholder={copy.apiKeyPlaceholder}
                data-testid="local-h3-external-apikey"
                onChange={(e) => setDraft({ engine, url, apiKey: e.target.value })}
              />
            </label>
            <Button
              type="button"
              variant="secondary"
              size="md"
              disabled={connecting || !url.trim()}
              icon={<RiPlugLine size={13} aria-hidden="true" />}
              data-testid="local-h3-external-connect-btn"
              onClick={() => void handleSubmit()}
            >
              <span>{connecting ? copy.connectingCta : copy.connectCta}</span>
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
