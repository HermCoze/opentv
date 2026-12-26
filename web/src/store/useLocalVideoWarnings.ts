import { useEffect, useState } from 'react';
import { detectLocalVideoEngine } from '@shared/local-video-engine';
import type { ProviderConfig } from '@shared/types';
import { api } from '../api/client';

// Check the selected endpoint, or all video candidates when the picker opens.
export function useLocalVideoWarnings(providers: ProviderConfig[], target?: string | true) {
  const [results, setResults] = useState(new Map<ProviderConfig, string[]>());
  useEffect(() => {
    if (!target) return;
    let stale = false;
    const targets = providers.filter(provider => (target === true || target === provider.id)
      && provider.enabled && provider.kind === 'local-video' && provider.baseUrl
      && ['comfyui', 'freevideo'].includes(detectLocalVideoEngine(provider)));
    for (const provider of targets) {
      void api.testProvider(provider.id, { expectedKind: provider.kind, expectedBaseUrl: provider.baseUrl }).then(result => {
        if (stale) return;
        setResults(previous => {
          const next = new Map(previous);
          for (const saved of next.keys()) if (!providers.includes(saved)) next.delete(saved);
          next.set(provider, result.missingVideoNodes ?? []);
          return next;
        });
      }).catch(error => {
        if (!stale) console.warn('Local video check failed', error instanceof Error ? error.name : 'Error');
      });
    }
    return () => { stale = true; };
  }, [providers, target]);
  return Object.fromEntries(providers.map(provider => [provider.id, results.get(provider)]));
}
