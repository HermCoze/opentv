import { mkdtemp, rm } from '../projects/project-files.ts';
import { scultaStorageError } from './sculta-bundled.ts';
import { lstat, open } from 'node:fs/promises';
import path from 'node:path';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const glbSignature = Buffer.from('glTF');

function matchesFormat(header: Buffer, format: 'GLB' | 'PNG' | 'SVG') {
  if (format === 'PNG') return header.subarray(0, 8).equals(pngSignature);
  if (format === 'GLB') return header.subarray(0, 4).equals(glbSignature);
  // Sculta may prefix the root element with an XML declaration and comments.
  return /^\s*(?:<\?xml\s[^?]*\?>\s*)?(?:<!--(?:[^-]|-(?!-))*-->\s*)*<svg(?=[\s/>])/.test(header.toString('utf8'));
}

export function outputError(message: string) {
  return Object.assign(new Error(message), { code: 'LOCAL_OUTPUT_INVALID' });
}

export async function checkOutput(file: string, format: 'GLB' | 'PNG' | 'SVG') {
  const info = await lstat(file);
  if (!info.isFile() || !info.size) {
    throw outputError(`Sculta produced an empty ${format} file or invalid output.`);
  }
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(format === 'SVG' ? 8192 : 8);
    const { bytesRead } = await handle.read(header);
    if (!matchesFormat(header.subarray(0, bytesRead), format)) {
      throw outputError(`Sculta produced an invalid ${format} file.`);
    }
  } finally {
    await handle.close();
  }
}

// ProjectStore discovers files in assets even without explicit registration.
export async function withScultaOutputs<T>(root: string, run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(path.join(root, '.sculta-')).catch(cause => {
    throw scultaStorageError(cause);
  });
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
