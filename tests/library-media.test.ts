import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import lockfile from 'proper-lockfile';
import { InteractiveStoryService } from '../server/interactive/service.ts';
import { ffmpegMedia } from '../server/media/ffmpeg.ts';
import { buildScultaAsset, renderScultaGlbView } from '../server/media/sculta.ts';
import { ThumbnailQueue } from '../server/media/thumbnail-queue.ts';
import { assetThumbnail } from '../server/media/thumbnails.ts';
import { assertActiveLibrary, inLibrary } from '../server/projects/library-scope.ts';
import { ProjectStore } from '../server/projects/store.ts';

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'library media '));
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(home, 'projects');
  const store = new ProjectStore(root, {}, { OPENTV_HOME: home });
  const { project } = await store.createProject({ id: 'same', name: 'Original' });
  return { home, root, store, project };
}

for (const replace of [false, true]) {
  const code = replace ? 'library_replaced' : 'library_missing';
  for (const action of ['build', 'render']) {
    test(`Sculta ${action} leaves the library untouched after a probe reports success (${code})`, async t => {
      const { home, root, store, project } = await fixture(t);
      const env = { OPENTV_SCULTA_DIR: home, SCULTA_BIN: process.execPath };
      const glbRelativePath = 'assets/3d/input.glb';
      await mkdir(path.join(project.rootDir, 'assets/3d'), { recursive: true });
      await writeFile(path.join(project.rootDir, glbRelativePath), 'glTF');
      await mkdir(path.join(home, 'bin'));
      await writeFile(path.join(home, 'package.json'), JSON.stringify({ name: 'sculta-3d', version: '0.4.7' }));
      await writeFile(path.join(home, 'bin/sculta.mjs'), `
        import fs from 'node:fs';
        const root = ${JSON.stringify(root)};
        if (fs.existsSync(root + '.original')) process.exit(1);
        fs.renameSync(root, root + '.original');
        if (${replace}) fs.mkdirSync(root);
        console.log('{"ok":true}');
      `);
      const request = action === 'build' ? buildScultaAsset(store, project.id, { code: 'box()' }, env)
        : renderScultaGlbView(store, project.id, { glbRelativePath }, env);
      await assert.rejects(request, { code });
      assert.ok(fs.existsSync(root + '.original'));
      if (replace) assert.deepEqual(await readdir(root), []);
      else assert.equal(fs.existsSync(root), false);
    });
  }

  test(`story lock retries never reclaim a different library's stale lock (${code})`, async t => {
    const { root, store, project } = await fixture(t);
    const service = new InteractiveStoryService(store);
    const { story } = await service.createStory(project.id, { mode: 'blank' });
    const file = path.join(project.rootDir, 'interactive', story.id + '.json');
    const lock = file + '.lock';
    await mkdir(lock);
    const acquire = lockfile.lock;
    // Switch after the first EEXIST stat, before the retry can touch the path.
    let moved = false;
    t.mock.method(lockfile, 'lock', (name: string, options: lockfile.LockOptions) => {
      const io = options.fs ?? fs;
      return acquire(name, { ...options, fs: { ...io, stat(target: string, done: (err: Error | null, info: fs.Stats) => void) {
        fs.stat(target, (err, info) => {
          if (!moved && target === lock) {
            moved = true;
            fs.renameSync(root, root + '.original');
            if (replace) {
              fs.cpSync(root + '.original', root, { recursive: true });
              fs.utimesSync(lock, new Date(0), new Date(0));
            }
          }
          done(err, info);
        });
      } } });
    });
    await assert.rejects(inLibrary(store.library, () => service.deleteStory(project.id, story.id)), { code });
    assert.ok(moved);
    if (replace) {
      assert.equal(fs.statSync(lock).mtimeMs, 0);
      assert.ok(fs.existsSync(file));
    } else assert.equal(fs.existsSync(root), false);
  });

  test(`queued thumbnail inherits its caller even when both running jobs lose their library (${code})`, async t => {
    const { root, store } = await fixture(t);
    const other = await fixture(t);
    const queue = new ThumbnailQueue();
    const signal = new AbortController().signal;
    const gate = Promise.withResolvers<Buffer>();
    const running = inLibrary(store.library, () => ['a', 'b'].map(key => queue.run(key, signal, () => gate.promise)));
    const queued = inLibrary(other.store.library, () => queue.run('c', signal, async () => {
      assertActiveLibrary();
      return Buffer.from('ok');
    }));
    fs.renameSync(root, root + '.original');
    if (replace) await mkdir(root);
    gate.resolve(Buffer.alloc(0));
    await Promise.all(running);
    assert.equal((await queued).toString(), 'ok');
  });
}

test('a failed thumbnail encode does not poison a second store at the same path', async t => {
  const { home, root, store, project } = await fixture(t);
  const other = new ProjectStore(root, {}, { OPENTV_HOME: home });
  const relative = 'assets/videos/test.mp4';
  await writeFile(path.join(project.rootDir, relative), 'video');
  t.mock.method(ffmpegMedia, 'resolveMediaBinaries', async () => ({ ffmpeg: 'mock' }));
  let calls = 0;
  t.mock.method(ffmpegMedia, 'extractVideoPosterFrame', async (_source: string, output: string) => {
    if (++calls === 1) return false;
    await writeFile(output, 'poster');
    return true;
  });
  const get = (owner: ProjectStore) => inLibrary(owner.library, () =>
    assetThumbnail(owner, project.id, new Request('http://localhost/thumb?path=' + relative)));
  assert.equal((await get(store)).status, 404);
  assert.equal((await get(other)).status, 200);
});

test('a stream validates the library when Node opens the destination on the next tick', async t => {
  const { root, store } = await fixture(t);
  const { finished } = await import('node:stream/promises');
  const { createWriteStream } = await import('../server/projects/project-files.ts');
  const stream = inLibrary(store.library, () => createWriteStream(path.join(root, 'asset'), { flags: 'wx' }));
  const result = finished(stream);
  fs.renameSync(root, root + '.original');
  fs.mkdirSync(root);
  stream.end('data');
  await assert.rejects(result, { code: 'library_replaced' });
  assert.deepEqual(await readdir(root), []);
});

test('Sculta probe cleanup does not unlink an identically named replacement file', async t => {
  const { root, store, project } = await fixture(t);
  const { syncBuiltinESMExports } = await import('node:module');
  const { prepareScultaFolders } = await import('../server/media/sculta-bundled.ts');
  const open = fs.promises.open;
  let probe = '';
  const mock = t.mock.method(fs.promises, 'open', async (file: string, flags: string) => {
    const handle = await open(file, flags);
    if (flags === 'wx' && path.basename(file).startsWith('.sculta-')) {
      probe = file;
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        fs.renameSync(root, root + '.original');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, 'replacement');
      };
    }
    return handle;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(inLibrary(store.library, () => prepareScultaFolders(project.rootDir, ['images'])),
      { code: 'library_replaced' });
    assert.equal(fs.readFileSync(probe, 'utf8'), 'replacement');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('story release does not remove a replacement lock after acquisition', async t => {
  const { root, store, project } = await fixture(t);
  const service = new InteractiveStoryService(store);
  const { story } = await service.createStory(project.id, { mode: 'blank' });
  const file = path.join(project.rootDir, 'interactive', story.id + '.json');
  store.onWrite = () => {
    assert.ok(fs.existsSync(file + '.lock'));
    fs.renameSync(root, root + '.original');
    fs.cpSync(root + '.original', root, { recursive: true });
  };
  await assert.rejects(service.deleteStory(project.id, story.id), { code: 'library_replaced' });
  assert.ok(fs.existsSync(file + '.lock'));
  assert.ok(fs.existsSync(file));
});

test('CLI binding after a project lookup cannot write to a replacement library', async t => {
  const { home, root, project } = await fixture(t);
  t.mock.method(os, 'homedir', () => home);
  const { runCli } = await import('../cli/index.ts');
  const { CliClient } = await import('../cli/client.ts');
  t.mock.method(CliClient.prototype, 'callTool', async () => {
    fs.renameSync(root, root + '.original');
    fs.mkdirSync(project.rootDir, { recursive: true });
    return { project };
  });
  const result = await runCli(['project', 'use', project.id, '--local'], {
    cwd: project.rootDir, env: { OPENTV_HOME: home }, projectsRoot: root,
  });
  assert.equal(JSON.parse(result.stdout).error.code, 'library_replaced');
  assert.deepEqual(await readdir(project.rootDir), []);
});
