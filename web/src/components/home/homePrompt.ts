import type { Preferences } from '../../store/preferences';

// Only shadow storage while a write is unavailable. A successful write lets
// subsequent mounts pick up edits made in other tabs again.
const pending = new WeakMap<Preferences, Map<string, string>>();

export function homePrompt(preferences: Preferences, scope: string, key?: string) {
  return {
    read() {
      const value = pending.get(preferences)?.get(scope);
      if (value !== undefined || !key) return value ?? '';
      try { return preferences.get(key) ?? ''; }
      catch { // fail-open: Disabled storage must not block a new draft.
        return '';
      }
    },
    write(value: string) {
      if (key) {
        try {
          preferences.set(key, value);
          pending.get(preferences)?.delete(scope);
          return;
        } catch { /* fail-open: Keep the latest edit until storage accepts a write. */ }
      }
      const drafts = pending.get(preferences) ?? new Map<string, string>();
      drafts.set(scope, value);
      pending.set(preferences, drafts);
    },
  };
}
