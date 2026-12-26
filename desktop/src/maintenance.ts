// All three operations may span native prompts. Reserve synchronously before
// the first await and reject contention rather than replaying stale intent.
export function createMaintenance() {
  let busy = false;
  return {
    reserve() {
      if (busy) return;
      busy = true;
      return () => { busy = false; };
    },
    async run<T>(work: () => Promise<T>) {
      const release = this.reserve();
      if (!release) throw new Error('Desktop maintenance in progress');
      try {
        return await work();
      } finally {
        release();
      }
    },
  };
}

export type DesktopMaintenance = ReturnType<typeof createMaintenance>;
