import fs from 'node:fs/promises';
import { writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { confirmLibrary, manageLibrary, prepareLibrary } from '../../desktop/src/libraryService.ts';
import { createMaintenance } from '../../desktop/src/maintenance.ts';
import { requireProjectsLocation } from '../../server/projects/location.ts';
import { rawProcessEnv } from '../../server/providers/store.ts';
import { ProjectStore } from '../../server/projects/store.ts';

const [phase, file, dir] = process.argv.slice(2);
const env = rawProcessEnv();
if (phase === 'write') {
  try {
    const store = new ProjectStore(dir, {}, env);
    await store.library.run(() => store.updateProject('original', { name: 'external edit' }));
    console.log('written');
  } catch (error) {
    if ((error as { code?: string }).code !== 'library_busy') throw error;
    console.log('blocked');
  }
} else {
  const stop = () => {
    writeSync(1, phase);
    process.kill(process.pid, 'SIGKILL');
  };
  let reservations = 0;
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (to === file && phase === 'before') stop();
    await rename(from, to);
    if (String(to).endsWith('.pending') && phase === 'reservation-' + ++reservations) stop();
    if (to === file && phase === 'after') stop();
  };
  syncBuiltinESMExports();
  if (phase.startsWith('reservation-') || phase === 'committed') {
    const current = requireProjectsLocation(env);
    const owner = {};
    const send = (command: unknown) => manageLibrary(current, owner, command, {
      env, maintenance: createMaintenance(), protectedDirs: [], trusted: () => true,
      detect: async () => 'fixed', pick: async () => dir, save: work => work(),
      checkDrafts() {}, relaunch: stop, restore: async () => {},
      sidecar: { quiesce: async () => ({ state: 'idle', async resume() {}, async stopForSwitch() { return true; } }) },
    });
    const { plan } = await send({ action: 'choose' });
    if (!plan) throw new Error('Missing selection');
    await send({ action: 'commit', id: plan.id });
  } else {
    const location = await prepareLibrary(file, env);
    if (phase === 'prepared') stop();
    await confirmLibrary(location, env);
  }
  throw new Error('Expected interruption');
}
