import { desktopEnvironment } from '../../shared/api-environment.ts';
import { app } from 'electron';
import { enableCompileCache } from 'node:module';
import path from 'node:path';
import { cachePlan } from './compile-cache.ts';

// Enable before importing the application graph. Electron waits for this
// top-level await, including registration of the pre-ready lifecycle hooks.
declare const __OPENTV_UPDATE_CHANNEL__: string;
const name = desktopEnvironment?.candidate || __OPENTV_UPDATE_CHANNEL__ === 'test' ? 'OpenTV Test' : 'OpenTV';
const cache = cachePlan(path.join(app.getPath('appData'), name), app.getVersion(), import.meta.dirname, undefined, app.isPackaged);
if (cache?.ready) enableCompileCache(cache.target);
await (await import('./main.ts')).preReady;
