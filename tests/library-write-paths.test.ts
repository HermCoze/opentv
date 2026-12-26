import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Keep project mutations behind project-files, project-file-lock and
// child-processes. Standalone caches, tools and OS temp files are separate.
test('project writers use guarded filesystem, lock and subprocess imports', async () => {
  const exceptions = new Set([
    'projects/library-lock.ts', 'projects/project-file-lock.ts', 'projects/project-files.ts',
    'projects/archive-upload.ts', 'projects/prism-templates.ts', 'projects/templates.ts',
    'interactive/share-bundle.ts', 'interactive/share-account.ts', 'workflows/http-jobs.ts',
    'media/validate-media.ts', 'media/validate-mp4.ts', 'remake/resolver.ts',
    'remake/link-preview.ts', 'remake/retake.ts', 'remake/take-observer.ts',
  ]);
  const writers = ['index.ts', 'agents/runtime.ts', 'agents/pi-tools.ts', 'mcp/interactive-tools.ts',
    'providers/store.ts', '../cli/commands.ts', '../cli/context.ts'];
  for (const dir of ['projects', 'interactive', 'media', 'workflows', 'remake']) {
    for (const name of await readdir('server/' + dir)) {
      if (name.endsWith('.ts') && !exceptions.has(dir + '/' + name)) writers.push(dir + '/' + name);
    }
  }
  for (const file of writers) {
    const source = await readFile('server/' + file, 'utf8');
    assert.doesNotMatch(source, /['"](?:proper-lockfile|(?:node:)?child_process)['"]/, file);
    for (const [, names] of source.matchAll(/import\s+([^;]+?)\s+from\s+['"](?:node:)?fs(?:\/promises)?['"]/g)) {
      assert.ok(names.startsWith('{'), file);
      assert.doesNotMatch(names, /\b(?:mkdir|rm|rmdir|unlink|rename|copyFile|cp|link|symlink|writeFile|appendFile|createWriteStream|utimes|truncate)(?:Sync)?\b/, file);
      if (/\bopen\b/.test(names)) assert.doesNotMatch(source, /\bopen\([^,]+,\s*(?!\s*['"]r['"])/, file);
    }
  }
});
