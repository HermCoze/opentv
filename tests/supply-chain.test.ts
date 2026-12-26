import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { renderTestInstaller } from '../scripts/release/r2.ts';
import { BRAND } from '../shared/brand.ts';
import { test, type TestContext } from 'node:test';
import { runInNewContext } from 'node:vm';
import { parse } from 'yaml';

const read = (path: string) => readFileSync(path, 'utf8');
const workflows = '.github/workflows/';

const ephemeralPackage = /\b(?:npx(?:[ \t]+[^\s;&|]+)*?[ \t]+(?:--yes|-y)\b|npm(?:[ \t]+(?:--prefix(?:=|[ \t]+)|-C[ \t]+)(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s;&|]+))?[ \t]+exec\b)/;

test('workflow guard rejects ad hoc packages and allows locked local tools', () => {
  for (const command of ['npx --yes cli', 'run && npx -y cli', 'npm exec -- cli', 'npm --prefix desktop exec cli']) {
    assert.match(command, ephemeralPackage);
  }
  assert.doesNotMatch('npx --no-install odui-lint', ephemeralPackage);
});

test('package guards respect shell command boundaries and npm directory flags', () => {
  for (const separator of ['\n', ';', '&&', '||', '|']) {
    assert.doesNotMatch('npx --no-install odui-lint ' + separator + ' apt-get install -y curl', ephemeralPackage);
  }
  for (const prefix of ['--prefix=desktop', '--prefix "Open TV"', "-C 'Open TV'", '-C desktop']) {
    assert.match('npm ' + prefix + ' exec cli', ephemeralPackage);
  }
});

test('workflows use ephemeral checkout credentials and skip dependency lifecycle scripts', () => {
  for (const file of readdirSync(workflows).filter(name => name.endsWith('.yml'))) {
    const workflow = parse(read(workflows + file));
    for (const job of Object.values<{ steps?: { uses?: string; run?: string; with?: Record<string, unknown> }[] }>(workflow.jobs)) {
      for (const step of job.steps ?? []) {
        if (step.uses?.startsWith('actions/checkout@')) {
          assert.equal(step.with?.['persist-credentials'], false, file);
          assert.equal(step.with?.token, undefined, file);
        }
        assert.doesNotMatch(step.run?.replace(/\\\r?\n/g, ' ') ?? '', ephemeralPackage, file);
        for (const line of step.run?.split('\n') ?? []) {
          if (/^\s*npm (?:--prefix \S+ )?(?:ci|install)\b/.test(line)) assert.match(line, /--ignore-scripts\b/, file);
        }
      }
    }
  }
});

test('Sentry symbols use the verified Linux CLI on main for both release channels', t => {
  const { steps } = parse(read(workflows + 'desktop-release.yml')).jobs.release;
  const upload = steps.find((step: { name?: string }) => step.name === 'Upload desktop sourcemaps to Sentry');
  const { candidate, release } = parse(read(workflows + 'desktop-release.yml')).jobs;
  assert.equal(release.needs, 'candidate');
  const target = candidate.steps.find((step: { id?: string }) => step.id === 'target');
  assert.ok(target.run.includes('git merge-base --is-ancestor "$GITHUB_SHA" refs/remotes/origin/main'));
  assert.ok(read('scripts/release/prepare-draft.ts').includes('if (sha !== env.GITHUB_SHA) throw'));
  assert.ok(read('scripts/release/prepare-draft.ts').includes("workflowRef !== 'refs/tags/' + run.head_branch"));
  function enabled(prerelease: boolean, dry_run = false, outcome = 'success', ref_type = 'tag', dsn = 'configured') {
    return runInNewContext(upload.if, { inputs: { dry_run }, github: { ref_type }, env: { PRERELEASE: String(prerelease) },
      vars: { OPENTV_SENTRY_DSN: dsn }, steps: { prepare: { outcome } } });
  }
  assert.equal(enabled(false), true);
  assert.equal(enabled(true), true);
  assert.equal(enabled(true, true), false);
  assert.equal(enabled(true, false, 'failure'), false);
  assert.equal(enabled(true, false, 'skipped'), false);
  assert.equal(enabled(true, false, 'success', 'branch'), false);
  assert.equal(enabled(false, false, 'success', 'tag', ''), false);
  assert.match(upload.run, /https:\/\/github\.com\/getsentry\/sentry-cli\/releases\/download\/2\.58\.6\/sentry-cli-Linux-x86_64/);
  assert.match(upload.run, /36b689311b399d9332950d84f4299aee682d2d290a770a77372b30a74f7e7add/);
  assert.match(upload.run, /curl .*--connect-timeout 15 --max-time 120\b/);
  const unconfigured = spawnSync('bash', ['-e', '-c', 'curl() { exit 1; }\n' + upload.run], {
    encoding: 'utf8', env: {},
  });
  assert.equal(unconfigured.status, 0);
  assert.match(unconfigured.stdout, /::warning::Desktop symbol upload is not configured/);
  const dir = mkdtempSync(join(tmpdir(), 'desktop symbols-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const symbols = join(dir, 'candidates', 'desktop-symbols-Windows-x64');
  mkdirSync(symbols, { recursive: true });
  writeFileSync(join(symbols, 'main.mjs.map'), '{}');
  const stub = `curl() { printf '#!/bin/bash\\necho executed "$@"\\n' > "$RUNNER_TEMP/sentry-cli"; }`;
  for (const verified of [false, true]) {
    const script = [stub, verified ? 'sha256sum() { cat >/dev/null; }' : '', upload.run].join('\n');
    const result = spawnSync('bash', ['-eo', 'pipefail', '-c', script], {
      encoding: 'utf8', env: { RUNNER_TEMP: dir, RELEASE_TAG: 'v0.1.4-test.2',
        SENTRY_RELEASE_PREFIX: 'opendesign-tv-desktop', SENTRY_AUTH_TOKEN: 'fixture', SENTRY_ORG: 'fixture', SENTRY_PROJECT: 'fixture' },
    });
    if (verified) {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /executed sourcemaps upload --release opendesign-tv-desktop@0\.1\.4-test\.2/);
      assert.ok(result.stdout.includes(symbols));
    } else {
      assert.notEqual(result.status, 0);
      assert.doesNotMatch(result.stdout, /executed/);
    }
  }
});

test('template staging and publication use the same Node 24 runtime', () => {
  for (const file of ['deploy-templates-dev.yml', 'publish-template-catalog.yml']) {
    const { jobs } = parse(read(workflows + file));
    const job = jobs.stage ?? jobs['publish-bundles'];
    const setup = job.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/setup-node@'));
    assert.equal(String(setup.with['node-version']), '24', file);
  }
});

test('weekly Dependabot checks cover all npm projects with grouped updates and a cooldown', () => {
  const { updates } = parse(read('.github/dependabot.yml'));
  const npm = updates.find((update: Record<string, string>) => update['package-ecosystem'] === 'npm');
  assert.deepEqual(npm.directories.sort(), ['/', '/desktop', '/integrations/dsh', '/packages/opentv']);
  assert.equal(npm.schedule.interval, 'weekly');
  assert.ok(npm['open-pull-requests-limit'] > 0);
  assert.ok(npm.cooldown['default-days'] >= 5);
  assert.ok(npm.groups['electron-stack']);
});

test('the root undici dependency and both npm overrides pin the same fixed release', () => {
  const { dependencies, overrides } = JSON.parse(read('package.json'));
  const { packages } = JSON.parse(read('package-lock.json'));
  const version = dependencies.undici;
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.ok(Number(version.split('.')[0]) >= 8);
  assert.equal(overrides.undici, version);
  assert.equal(JSON.parse(read('desktop/package.json')).overrides.undici, version);
  assert.equal(packages[''].dependencies.undici, version);
  assert.equal(packages['node_modules/undici'].version, version);
});

test('npm locks resolve undici at or above the CVE-2026-139849 fixes', () => {
  // GHSA-5p8q-mfqp-v63m: EnvHttpProxyAgent drops TLS options on one route. Pi pins 8.12.4,
  // so the root lock relies on an override. First affected and first fixed release per major.
  const ranges: Record<string, [number[], number[]]> = {
    6: [[6, 14, 0], [6, 29, 2]], 7: [[7, 0, 0], [7, 30, 4]], 8: [[8, 0, 0], [8, 14, 1]],
  };
  const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const expected = JSON.parse(read('package.json')).dependencies.undici;
  let checked = 0;
  for (const lock of ['package-lock.json', 'desktop/package-lock.json', 'integrations/dsh/package-lock.json', 'packages/opentv/package-lock.json']) {
    const { packages } = JSON.parse(read(lock)) as { packages: Record<string, { version?: string }> };
    for (const [path, { version }] of Object.entries(packages)) {
      if (!path.endsWith('node_modules/undici')) continue;
      assert.ok(version, lock + ' ' + path);
      assert.equal(version, expected, lock + ' ' + path);
      checked += 1;
      const parts = version.split(/[.-]/).slice(0, 3).map(Number);
      const range = ranges[parts[0]];
      if (range && compare(parts, range[0]) >= 0) assert.ok(compare(parts, range[1]) >= 0, lock + ' ' + path + ' ' + version);
    }
  }
  assert.ok(checked > 0);
});

test('macOS installer pins both identities before removing quarantine', () => {
  const script = read('scripts/release/install-test-mac.sh');
  assert.ok(script.indexOf('case "$BUNDLE_ID"') > script.indexOf('CFBundleIdentifier'));
  assert.ok(script.indexOf('DEV_ID_REQUIREMENT=') > script.indexOf('case "$BUNDLE_ID"'));
  assert.match(script, /certificate leaf\[subject\.OU\] = "[^"]+"/);
  const check = script.indexOf('codesign --verify --deep --strict -R="$DEV_ID_REQUIREMENT"');
  assert.ok(check > 0 && check < script.indexOf('xattr -dr'));
});

test('release preflight rejects self-hosted substitutes before checkout or signing', () => {
  const { jobs } = parse(read(workflows + 'desktop-candidate.yml'));
  const guard = jobs.release_package.steps[0];
  assert.equal(guard.id, 'attest_runner');
  assert.equal(guard.if, "needs.validate.outputs.attest == 'true' || inputs.rehearsal_sha != ''");
  assert.equal(guard.shell, 'bash');
  assert.equal(guard['continue-on-error'], undefined);
  const selfHosted = 'unlisted-macos-15';
  const mac = { runner: 'macos-15', host: selfHosted, arch: 'arm64' };
  const runner = { environment: 'self-hosted', name: selfHosted + '-example', os: 'macOS', arch: 'ARM64' };
  function check(matrix: object, override: Partial<typeof runner> = {}) {
    const approved = runInNewContext(guard.env.APPROVED.slice(3, -2), {
      matrix, runner: { ...runner, ...override },
      startsWith: (value: string, prefix: string) => value.startsWith(prefix),
    });
    return spawnSync('bash', ['-eo', 'pipefail', '-c', guard.run], {
      env: { ...process.env, APPROVED: String(approved) },
    }).status;
  }
  for (const host of ['macos-15', 'macos-26', 'macos-15-intel', 'windows-2025', 'ubuntu-24.04']) {
    const matrix = ['macos-15', 'macos-26'].includes(host)
      ? { ...mac, host, runner: host } : { runner: host, arch: 'x64' };
    assert.equal(check(matrix, { environment: 'github-hosted' }), 0, host);
    assert.equal(check(matrix), 1, host);
    assert.equal(check(matrix, { environment: '' }), 1, host);
  }
  // Stable attestations must pass `gh attestation verify --deny-self-hosted-runners`.
  assert.equal(check(mac), 1);
  assert.equal(check(mac, { name: 'unrelated-runner' }), 1);
  assert.equal(check(mac, { os: 'Linux' }), 1);
  assert.equal(check(mac, { arch: 'X64' }), 1);
  assert.equal(check({ ...mac, arch: 'x64' }), 1);
  assert.equal(check({ ...mac, host: selfHosted + '-other' }), 1);
  assert.equal(check({ ...mac, host: 'opentv-macos-arm64' }), 1);
});

test('only trusted release packaging has OIDC and attests the verified files before upload', () => {
  const { jobs } = parse(read(workflows + 'desktop-candidate.yml'));
  const trusted = jobs.release_package;
  assert.equal(trusted.permissions['id-token'], 'write');
  assert.equal(trusted.permissions.attestations, 'write');
  assert.equal(jobs.package.permissions?.['id-token'], undefined);
  assert.match(trusted.if, /needs.validate.outputs.attest == 'true'/);
  const steps = trusted.steps;
  const signing = steps.find((step: { name?: string }) => step.name === 'Check Windows signing configuration');
  assert.equal(signing.if, "runner.os == 'Windows'");
  assert.match(signing.run, /RUNNER_ENVIRONMENT -ne 'github-hosted'/);
  const indexes = steps.flatMap((step: { uses?: string }, i: number) => step.uses?.startsWith('actions/attest@') ? [i] : []);
  assert.equal(indexes.length, 2);
  const index = (name: string) => steps.findIndex((step: { name?: string }) => step.name === name);
  assert.ok(index('Verify candidate files and update metadata') < indexes[0]);
  assert.ok(indexes[1] < index('Upload candidates and update metadata'));
  for (const i of indexes) {
    assert.match(steps[i].uses, /^actions\/attest@[0-9a-f]{40}$/);
    assert.equal(steps[i].if, "needs.validate.outputs.attest == 'true' && steps.attest_runner.outcome == 'success'");
    for (const ext of ['.dmg', '.zip', '-setup.exe', '.AppImage']) assert.ok(steps[i].with['subject-path'].includes(ext));
  }
  assert.match(steps[indexes[0]].with['subject-path'], /\.cdx\.json/);
  assert.ok(steps[indexes[1]].with['sbom-path']);
});

test('release verification pins both the signing workflow and source ref for all three checks', () => {
  const guide = read('docs/releasing-desktop.md');
  assert.match(guide, /^repo=nexu-io\/opentv$/m);
  const commands = guide.split('\n').filter(line => line.startsWith('gh attestation verify '));
  assert.equal(commands.length, 3);
  for (const command of commands) {
    assert.ok(command.includes('--signer-workflow "$repo/.github/workflows/desktop-candidate.yml"'));
    assert.ok(command.includes('--source-ref "refs/tags/$tag"'));
    assert.ok(command.includes('--deny-self-hosted-runners'));
  }
  assert.ok(commands.some(command => command.includes('--predicate-type https://cyclonedx.org/bom')));
});

test('CycloneDX inventory includes both npm locks and all verified media source digests', async () => {
  const { desktopSbom } = await import('../scripts/release/sbom.ts');
  const lines = Array.from(read('desktop/scripts/media.sh').matchAll(/^fetch (\S+) ([\da-f]{64}) /gm),
    ([, file, digest]) => `${digest}  ${file}  https://example.invalid/${file}`);
  const bom = desktopSbom('.', lines.join('\n'), 'linux-x64');
  assert.equal(bom.bomFormat, 'CycloneDX');
  // actions/attest needs all three fields to recognize a CycloneDX predicate.
  assert.ok(bom.specVersion);
  assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
  assert.equal(bom.metadata.component.version, JSON.parse(read('desktop/package.json')).version);
  const refs = new Set(bom.components.map(c => c['bom-ref']));
  assert.equal(refs.size, bom.components.length);
  for (const name of ['electron', 'hono', 'ffmpeg', 'openh264', 'zlib']) {
    const pkg = bom.components.find(c => c.name === name);
    assert.ok(pkg?.version && pkg.hashes[0]?.content);
  }
  assert.doesNotMatch(JSON.stringify(bom), /https?:\/\//);
  const changed = lines.join('\n').replace(/^[\da-f]{64}/, '0'.repeat(64));
  assert.throws(() => desktopSbom('.', changed, 'linux-x64'), /differs from build pin/);
  assert.throws(() => desktopSbom('.', lines.slice(1).join('\n'), 'linux-x64'), /Missing media/);
  assert.throws(() => desktopSbom('.', lines.concat(lines).join('\n'), 'linux-x64'), /Unexpected media/);
});

test('SBOM generation rejects a stale desktop lockfile before attestation', async t => {
  const { desktopSbom } = await import('../scripts/release/sbom.ts');
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sbom-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'desktop'));
  writeFileSync(join(dir, 'desktop/package.json'), JSON.stringify({ version: '1.2.3' }));
  for (const [top, root] of [['1.2.2', '1.2.3'], ['1.2.3', '1.2.2']]) {
    writeFileSync(join(dir, 'desktop/package-lock.json'), JSON.stringify({
      version: top, packages: { '': { version: root } },
    }));
    assert.throws(() => desktopSbom(dir, '', 'darwin-arm64'), /Desktop version mismatch/);
  }
});

function installerFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-installer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = renderTestInstaller('ABCD123456');
  const mocks = `
    uname() { echo Darwin; }
    curl() { echo "$*"; }
    osascript() { printf '0.1.3\\t%s-0.1.3-mac-arm64.zip\\thttps://qa.example.invalid/test.zip\\t%064d\\n' "$PREFIX" 0; }
    shasum() { printf '%064d  archive\\n' 0; }
    ditto() {
      mkdir -p "$3/$APP"
      if [[ "$MULTIPLE" == 1 ]]; then mkdir "$3/Other.app"; fi
    }
    mv() {
      if [[ "$FAIL_MOVE" == 1 && "$1" == */extract/* ]]; then return 9; fi
      command mv "$@"
    }
    plutil() {
      [[ "$2" == CFBundleIdentifier ]] || return 1
      if [[ "$4" == *"OpenDesign TV Candidate.app/"* ]]; then echo "$OLD_ID"; else echo "$PLIST_ID"; fi
    }
    codesign() { echo "$*"; return "$SIGNATURE_STATUS"; }
    xattr() { echo "$*"; }
  `;
  function install(id: string, signatureStatus = 0, extra: Record<string, string> = {}) {
    return spawnSync('bash', ['-s', '--', '--latest-url', 'https://qa.example.invalid/latest.json',
      '--mirror', '--arch', 'arm64', '--install-dir', dir, '--no-launch'], {
      input: mocks + script, encoding: 'utf8',
      env: {
        PATH: process.env.PATH, TMPDIR: dir, APPLE_TEAM_ID: 'ZZZZ999999',
        OPENTV_TEST_MIRROR_URL: 'https://mirror.example.invalid/test/',
        PLIST_ID: id, SIGNATURE_STATUS: String(signatureStatus),
        APP: 'OpenDesign TV.app', PREFIX: 'OpenDesign-TV', OLD_ID: 'io.opentv.desktop.candidate',
        MULTIPLE: '0', FAIL_MOVE: '0', ...extra,
      },
    });
  }
  return { dir, install };
}

test('legacy test archives cannot replace a stable application with the same name', {
  skip: process.platform === 'win32',
}, t => {
  const { dir, install } = installerFixture(t);
  for (const [PREFIX, APP] of [['OpenTV', 'OpenTV.app'], ['OpenDesign-TV', 'OpenDesign TV.app']]) {
    const target = join(dir, APP);
    mkdirSync(target);
    writeFileSync(join(target, 'marker'), 'stable');
    const result = install('io.opentv.desktop', 0, { PREFIX, APP });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /--install-dir/);
    assert.equal(readFileSync(join(target, 'marker'), 'utf8'), 'stable');
    assert.doesNotMatch(result.stdout, /Installing to/);
    assert.equal(install('io.opentv.desktop.candidate', 0, { PREFIX, APP }).status, 0);
    assert.equal(readFileSync(join(target, 'marker'), 'utf8'), 'stable');
  }
});

test('rendered installer validates the bundle and signature before removing quarantine, even with URL overrides', {
  skip: process.platform === 'win32',
}, t => {
  for (const id of [undefined, '', 'ABCDE', 'ABCDE"1234']) assert.throws(() => renderTestInstaller(id), /APPLE_TEAM_ID/);
  const { dir, install } = installerFixture(t);
  for (const id of ['', 'io.opentv.desktop.other', 'io.opentv.desktop" or true']) {
    const result = install(id);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unexpected application identifier/);
    assert.doesNotMatch(result.stdout, /--verify|com\.apple\.quarantine/);
  }
  for (const id of ['io.opentv.desktop.candidate', 'io.opentv.desktop']) {
    const rejected = install(id, 42);
    assert.equal(rejected.status, 42, rejected.stderr);
    assert.ok(rejected.stdout.includes('https://mirror.example.invalid/test/0.1.3/OpenDesign-TV-0.1.3-mac-arm64.zip'));
    assert.doesNotMatch(rejected.stdout, /ZZZZ999999|com\.apple\.quarantine/);
    assert.deepEqual(readdirSync(dir), []);
  }
  for (const [id, name] of [
    ['io.opentv.desktop.candidate', 'OpenDesign TV Candidate.app'], ['io.opentv.desktop', 'OpenDesign TV.app'],
  ]) {
    const result = install(id);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('--verify --deep --strict -R=identifier "' + id + '" and anchor apple generic'));
    assert.match(result.stdout, /certificate leaf\[subject\.OU\] = "ABCD123456"/);
    assert.ok(result.stdout.indexOf('com.apple.quarantine') > result.stdout.indexOf('--verify'));
    assert.ok(readdirSync(dir).includes(name));
  }

  const legacy = join(dir, 'OpenDesign TV Candidate.app');
  const current = join(dir, 'OpenTV Candidate.app');
  const candidate = 'io.opentv.desktop.candidate';
  const renamed = { APP: 'OpenTV.app', PREFIX: 'OpenTV' };
  assert.equal(install(candidate, 0, { ...renamed, MULTIPLE: '1' }).status, 1);
  assert.equal(install(candidate, 0, { ...renamed, PREFIX: 'Other' }).status, 1);
  assert.equal(install(candidate, 0, { ...renamed, FAIL_MOVE: '1' }).status, 9);
  assert.deepEqual(readdirSync(legacy), []);
  assert.equal(install(candidate, 0, { ...renamed, OLD_ID: 'io.opentv.desktop' }).status, 0);
  assert.deepEqual(readdirSync(legacy), []);
  assert.equal(install(candidate, 0, renamed).status, 0);
  assert.deepEqual(readdirSync(current), []);
  assert.ok(!readdirSync(dir).includes('OpenDesign TV Candidate.app'));
  symlinkSync(join(dir, 'OpenDesign TV.app'), legacy);
  assert.equal(install(candidate, 0, renamed).status, 0);
  assert.ok(readdirSync(dir).includes('OpenDesign TV Candidate.app'));
});

test('the SBOM command emits the renamed candidate filename and component for the upload step', t => {
  const dir = mkdtempSync(join(tmpdir(), 'opentv-sbom-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of ['shared', 'scripts/release', 'desktop/scripts', 'desktop/.media', 'desktop/release']) {
    mkdirSync(join(dir, path), { recursive: true });
  }
  for (const file of ['shared/brand.ts', 'shared/yt-dlp.json', 'scripts/release/sbom.ts', 'desktop/scripts/build-h3.mjs', 'desktop/scripts/media.sh']) {
    writeFileSync(join(dir, file), read(file));
  }
  const config = JSON.parse(read('shared/brand.json'));
  config.brand.displayName = config.brand.artifactPrefix = 'OpenTV';
  writeFileSync(join(dir, 'shared/brand.json'), JSON.stringify(config));
  const version = '0.1.4';
  writeFileSync(join(dir, 'desktop/package.json'), JSON.stringify({ version }));
  for (const file of ['package-lock.json', 'desktop/package-lock.json']) {
    writeFileSync(join(dir, file), JSON.stringify({ version, packages: { '': { version } } }));
  }
  const sources = Array.from(read('desktop/scripts/media.sh').matchAll(/^fetch (\S+) ([\da-f]{64}) /gm),
    ([, file, digest]) => `${digest}  ${file}  https://example.invalid/${file}`);
  writeFileSync(join(dir, 'desktop/.media/SOURCES.txt'), sources.join('\n'));
  const output = join(dir, 'output');
  const result = spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/release/sbom.ts'], {
    cwd: dir, env: { GITHUB_OUTPUT: output }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'win' : process.platform;
  const name = `desktop/release/OpenTV-0.1.4-${platform}-${process.arch}.cdx.json`;
  assert.equal(read(output), 'path=' + name + '\n');
  assert.equal(JSON.parse(read(join(dir, name))).metadata.component.name, 'OpenTV');
});

test('the test installer recognizes configured artifact prefixes outside the history', {
  skip: process.platform === 'win32',
}, t => {
  const previous = BRAND.artifactPrefix;
  t.after(() => { Object.assign(BRAND, { artifactPrefix: previous }); });
  Object.assign(BRAND, { artifactPrefix: 'Example-Studio' });
  const { install } = installerFixture(t);
  for (const PREFIX of ['Example-Studio', 'OpenDesign-TV', 'OpenTV']) {
    const result = install('io.opentv.desktop.candidate', 0, { PREFIX });
    assert.equal(result.status, 0, result.stderr);
  }
  Object.assign(BRAND, { artifactPrefix: 'Example|Other' });
  assert.throws(() => renderTestInstaller('ABCD123456'), /Invalid artifact prefix/);
});

const owners = '@PerishCode @heggria @alchemistklk @nettee @qd1993102 @lefarcen @luogao @ivy-ting';

function codeOwners(path: string) {
  let match: string[] = [];
  for (const line of read('.github/CODEOWNERS').split('\n')) {
    const [pattern, ...rest] = line.trim().split(/\s+/);
    if (!pattern || pattern.startsWith('#')) continue;
    assert.ok(pattern.startsWith('/'), 'CODEOWNERS patterns are anchored: ' + pattern);
    const rule = pattern.slice(1);
    if (rule.endsWith('/') ? path.startsWith(rule) : path === rule) match = rest;
  }
  return match.join(' ');
}

test('code owners review every desktop and release trust root', () => {
  for (const path of [
    '.github/CODEOWNERS', '.github/workflows/desktop-candidate.yml', '.github/dependabot.yml',
    'desktop/config/runtime-config-roots.json', 'desktop/config/runtime-config/stable.payload.json',
    'desktop/build/entitlements.mac.plist', 'desktop/build/installer.nsh', 'desktop/electron-builder.yml',
    'server/signed-config/verifier.ts', 'server/signed-config/canonical.ts', 'server/desktop-extra-ca.ts',
    'shared/runtime-config.ts', 'scripts/sign-desktop-config.ts', 'scripts/ci/r2-cache.ts', 'scripts/release/sbom.ts',
    '.npmrc', 'desktop/.npmrc', 'packages/opentv/.npmrc', 'integrations/dsh/.npmrc',
  ]) assert.equal(codeOwners(path), owners, path);
});

function runsOnMacMini(job: object) {
  return JSON.stringify(job).includes('opentv-macos-arm64');
}

test('the persistent Mac mini never writes the release cache channel outside guarded candidate jobs', () => {
  let checked = 0;
  for (const file of readdirSync(workflows).filter(name => name.endsWith('.yml') && name !== 'desktop-candidate.yml')) {
    const { jobs } = parse(read(workflows + file));
    for (const [name, job] of Object.entries<{ environment?: unknown }>(jobs)) {
      if (!runsOnMacMini(job)) continue;
      checked++;
      const text = JSON.stringify(job);
      assert.doesNotMatch(text, /CLOUDFLARE_R2_CI_CACHE_WRITE|r2-cache\.ts save/, `${file} ${name}`);
      assert.doesNotMatch(String(job.environment ?? ''), /ci-cache-write/, `${file} ${name}`);
    }
  }
  assert.ok(checked > 0, 'the Mac mini still runs main-only model tests');
  const maintenance = parse(read(workflows + 'cache-maintenance.yml'));
  // Signed Windows builds never save to R2, so a key change must rewarm on merge.
  assert.ok(maintenance.on.push.paths.includes('.github/workflows/cache-maintenance.yml'));
  const warm = maintenance.jobs['warm-media-cache'];
  assert.equal(runsOnMacMini(warm), false);
  assert.ok(warm.strategy.matrix.include.some((entry: { runner: string; arch: string }) =>
    entry.runner === 'macos-15' && entry.arch === 'arm64'));
});

// The plan step is bash with embedded Node. Windows has no POSIX /usr/bin or default bash.
test('signed candidates never plan a build on the persistent Mac mini', { skip: process.platform === 'win32' }, () => {
  const workflow = parse(read(workflows + 'desktop-candidate.yml'));
  const { validate } = workflow.jobs;
  const plan = validate.steps.find((step: { id?: string }) => step.id === 'plan');
  const run = (env: Record<string, string>) => spawnSync('bash', ['-eo', 'pipefail', '-c', plan.run.replace('>> "$GITHUB_OUTPUT"', '')], {
    encoding: 'utf8',
    env: {
      // Only Node and bash are needed; keep the host environment out of the plan.
      PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), PROFILE: 'release', SIGN: 'true', NOTARIZE: 'false', WINDOWS_SIGNER: 'none',
      MAC_ARM64_RUNNER: 'opentv-macos-arm64', INCLUDE_MAC_X64: 'false', INCLUDE_LINUX: 'false', TEST_PLATFORM: 'windows', ...env,
    },
  });
  const signed = run({});
  assert.notEqual(signed.status, 0);
  assert.match(signed.stderr, /persistent Mac mini/);
  assert.notEqual(run({ PROFILE: 'test', TEST_PLATFORM: 'mac-arm64' }).status, 0);
  // The host is irrelevant when the selected test platform does not build on it.
  assert.equal(run({ PROFILE: 'test', TEST_PLATFORM: 'windows' }).status, 0);
  const unsigned = run({ SIGN: 'false' });
  assert.equal(unsigned.status, 0, unsigned.stderr);
  assert.match(unsigned.stdout, /"host":"opentv-macos-arm64"/);
  for (const host of ['macos-15', 'macos-26']) {
    assert.equal(run({ MAC_ARM64_RUNNER: host }).status, 0, host);
  }
});

test('the persistent Mac mini cannot write release or GitHub Actions caches from candidate jobs', () => {
  const pkg = parse(read(workflows + 'desktop-candidate.yml')).jobs.package;
  const environment = (host: string) => runInNewContext(pkg.environment.slice(3, -2), {
    matrix: { runner: 'macos-15', host, arch: 'arm64' },
    needs: { validate: { outputs: { signing_ready: 'true' } } },
    inputs: { profile: 'release' }, github: { ref: 'refs/heads/main' },
  });
  assert.equal(environment('macos-15'), 'ci-cache-write');
  assert.equal(environment('opentv-macos-arm64'), '');
  for (const name of ['Save native media tools to R2', 'Save Electron cache to R2']) {
    const step = pkg.steps.find((s: { name?: string }) => s.name === name);
    assert.match(step.if, /matrix\.host != 'opentv-macos-arm64'/, name);
  }
  // Unsigned Mac mini builds must not seed the GHA npm or media caches either.
  const media = pkg.steps.find((s: { name?: string }) => s.name === 'Cache verified media before packaging (GHA fallback)');
  assert.match(media.if, /matrix\.host != 'opentv-macos-arm64'/);
  const setup = pkg.steps.find((s: { uses?: string }) => s.uses?.startsWith('actions/setup-node@'));
  const npmCache = (host: string) => runInNewContext(setup.with.cache.slice(3, -2), {
    inputs: { preview_sha: '', sign: false }, matrix: { certum: false, host }, runner: { os: 'macOS' },
  });
  assert.equal(npmCache('macos-15'), 'npm');
  assert.equal(npmCache('opentv-macos-arm64'), '');
});

test('release cache readers and writers share keys that exclude entries written by the Mac mini', () => {
  const keys: Record<string, Set<string>> = { MEDIA_KEY: new Set(), ELECTRON_KEY: new Set() };
  for (const file of ['cache-maintenance.yml', 'desktop-candidate.yml']) {
    for (const [, name, value] of read(workflows + file).matchAll(/^\s+(MEDIA_KEY|ELECTRON_KEY): (.+)$/gm)) {
      keys[name].add(value);
    }
  }
  for (const [name, values] of Object.entries(keys)) {
    assert.equal(values.size, 1, name);
    // Bumped once when the Mac mini stopped writing release/media; older entries are never read.
    assert.match([...values][0], /^v2-\$\{\{ matrix\.runner \}\}-\$\{\{ matrix\.arch \}\}-/, name);
  }
});

test('every npm project applies the same release-age cooldown and audit threshold', () => {
  const { updates } = parse(read('.github/dependabot.yml'));
  const npm = updates.find((update: Record<string, string>) => update['package-ecosystem'] === 'npm');
  // npm reads only the project's own .npmrc, so `npm --prefix <dir>` ignores the root file.
  for (const dir of npm.directories) {
    const path = (dir === '/' ? '' : dir.slice(1) + '/') + '.npmrc';
    const config = Object.fromEntries(read(path).split('\n').filter(Boolean).map(line => line.split('=')));
    assert.ok(Number(config['min-release-age']) >= 5, path);
    assert.equal(config['audit-level'], 'high', path);
    assert.equal(config['allow-git'], 'none', path);
    // Older npm ignores min-release-age and allow-git, so declare the minimum and keep the lockfile in sync.
    const manifest = path.replace('.npmrc', 'package.json');
    const lockfile = JSON.parse(read(path.replace('.npmrc', 'package-lock.json')));
    assert.equal(JSON.parse(read(manifest)).engines?.npm, '>=11.10.0', manifest);
    assert.equal(lockfile.packages[''].engines?.npm, '>=11.10.0', manifest);
    assert.ok(!JSON.stringify(lockfile).includes('"resolved":"git'), manifest);
  }
});

test('dependency review blocks high-severity additions and audits registry signatures for every npm project', () => {
  const workflow = parse(read(workflows + 'dependency-review.yml'));
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  // A required check must report on every PR, so the workflow cannot use path filters.
  assert.equal(workflow.on.pull_request.paths, undefined);
  assert.equal(workflow.on.pull_request['paths-ignore'], undefined);
  assert.deepEqual(workflow.on.pull_request.branches, ['main']);
  assert.ok(workflow.on.schedule?.length);
  const { review, audit } = workflow.jobs;
  assert.equal(review.permissions, undefined);
  const action = review.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/dependency-review-action@'));
  assert.match(action.uses, /^actions\/dependency-review-action@[0-9a-f]{40}$/);
  assert.equal(action.with['fail-on-severity'], 'high');
  assert.equal(action.with['warn-only'], undefined);
  assert.match(review.if, /pull_request/);

  const { updates } = parse(read('.github/dependabot.yml'));
  const npm = updates.find((update: Record<string, string>) => update['package-ecosystem'] === 'npm');
  assert.deepEqual(audit.strategy.matrix.project.map((dir: string) => '/' + dir.replace(/^\.$/, '')).sort(), npm.directories.sort());
  const run = audit.steps.map((step: { run?: string }) => step.run ?? '').join('\n');
  assert.match(run, /npm --prefix "\$PROJECT" ci --ignore-scripts/);
  assert.match(run, /npm --prefix "\$PROJECT" audit signatures/);
  const vulnerabilities = audit.steps.find((step: { run?: string }) => step.run?.includes('--audit-level=high'));
  assert.match(vulnerabilities.if, /github.event_name != 'pull_request'/);
});

test('CycloneDX inventory records licenses, scope, the dependency graph, the macOS H3 helper and a reproducible serial', async () => {
  const { desktopSbom } = await import('../scripts/release/sbom.ts');
  const sources = Array.from(read('desktop/scripts/media.sh').matchAll(/^fetch (\S+) ([\da-f]{64}) /gm),
    ([, file, digest]) => `${digest}  ${file}  https://example.invalid/${file}`).join('\n');
  const mac = desktopSbom('.', sources, 'darwin-arm64');
  const linux = desktopSbom('.', sources, 'linux-x64');
  type Component = { name: string; version: string; purl: string; scope?: string; 'bom-ref': string;
    licenses?: ({ expression: string } | { license: { name: string } })[]; hashes: { alg: string; content: string }[] };
  const find = (bom: typeof mac, name: string) => (bom.components as Component[]).find(c => c.name === name);

  // UUIDv5: the same inputs give the same serial, and different platforms differ.
  assert.match(mac.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(desktopSbom('.', sources, 'darwin-arm64').serialNumber, mac.serialNumber);
  assert.notEqual(linux.serialNumber, mac.serialNumber);

  const h3 = find(mac, 'h3');
  const pin = /const revision = '([\da-f]{40})';\nconst sha256 = '([\da-f]{64})';/.exec(read('desktop/scripts/build-h3.mjs'))!;
  assert.equal(h3?.version, pin[1]);
  assert.equal(h3.purl, 'pkg:github/antirez/h3.c@' + pin[1]);
  assert.deepEqual(h3.hashes, [{ alg: 'SHA-256', content: pin[2] }]);
  assert.deepEqual(h3.licenses, [{ expression: 'MIT' }]);
  assert.equal(find(linux, 'h3'), undefined);
  assert.equal(find(desktopSbom('.', sources, 'win32-x64'), 'h3'), undefined);
  const pins = JSON.parse(read('shared/yt-dlp.json'));
  for (const os of ['darwin', 'linux', 'win32']) {
    const sbom = desktopSbom('.', sources, os + '-x64');
    const sculta = find(sbom, 'sculta-3d');
    assert.equal(sculta?.scope, 'required');
    assert.deepEqual(sculta?.licenses, [{ expression: 'GPL-3.0-or-later' }]);
    const tool = find(sbom, 'yt-dlp');
    assert.equal(tool?.version, pins.version);
    const asset = os === 'darwin' ? pins.darwinDesktop : pins[os];
    assert.deepEqual(tool?.hashes, [{ alg: 'SHA-256', content: asset.sha256 }]);
    assert.deepEqual(tool?.licenses, [{ expression: 'GPL-3.0-or-later' }]);
  }
  assert.deepEqual(find(mac, 'ffmpeg')?.licenses, [{ expression: 'LGPL-2.1-or-later' }]);

  for (const name of ['electron', 'electron-updater', 'hono', 'react']) {
    assert.equal(find(mac, name)?.scope, 'required', name);
    assert.ok(find(mac, name)?.licenses?.length, name);
  }
  for (const name of ['electron-builder', 'vite']) assert.equal(find(mac, name)?.scope, 'excluded', name);
  // npm marks dev tools that are also optional production peers as devOptional.
  assert.equal(find(mac, 'typescript')?.scope, 'optional');

  const refs = new Set((mac.components as Component[]).map(c => c['bom-ref']));
  const app = mac.metadata.component['bom-ref'];
  const graph = new Map((mac.dependencies as { ref: string; dependsOn: string[] }[]).map(d => [d.ref, d.dependsOn]));
  for (const [ref, dependsOn] of graph) {
    assert.ok(ref === app || refs.has(ref), ref);
    for (const dep of dependsOn) assert.ok(refs.has(dep), `${ref} -> ${dep}`);
  }
  const updater = find(mac, 'electron-updater')!['bom-ref'];
  assert.ok(graph.get(app)?.includes(updater));
  assert.ok(graph.get(app)?.includes(find(mac, 'ffmpeg')!['bom-ref']));
  assert.ok(graph.get(app)?.includes(h3['bom-ref']));
  assert.ok(graph.get(updater)?.some(ref => ref.startsWith('pkg:npm/semver@')));
});

test('CI runs the supply-chain guards when only CODEOWNERS or a skipped workflow changes', { skip: process.platform === 'win32' }, () => {
  const { jobs } = parse(read(workflows + 'ci.yml'));
  const scope = jobs.scope.steps.find((step: { id?: string }) => step.id === 'scope');
  const detect = scope.run.match(/detect_scope\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(detect);
  for (const path of ['.github/CODEOWNERS', '.github/workflows/cache-maintenance.yml', '.github/workflows/desktop-candidate.yml',
    '.github/workflows/agent-models-test.yml']) {
    const result = execFileSync('bash', ['-eu', '-c', detect + '\ndetect_scope "$1"\necho "$run_core $run_supply_chain"', 'scope', path],
      { encoding: 'utf8' });
    assert.equal(result.trim(), 'false true', path);
  }
  assert.equal(execFileSync('bash', ['-eu', '-c', detect + '\ndetect_scope "$1"\necho "$run_supply_chain"', 'scope', 'docs/x.md'],
    { encoding: 'utf8' }).trim(), 'false');
  assert.match(scope.run, /"run_supply_chain=\$run_supply_chain"/);
  assert.equal(jobs.scope.outputs.run_supply_chain, '${{ steps.scope.outputs.run_supply_chain }}');
  const check = jobs.core.steps.find((step: { run?: string }) => step.run?.includes('tests/supply-chain.test.ts'));
  assert.equal(check?.if, "needs.scope.outputs.run_core == 'false' && needs.scope.outputs.run_supply_chain == 'true'");
  const install = jobs.core.steps.find((step: { id?: string }) => step.id === 'install');
  assert.match(install.if, /needs.scope.outputs.run_supply_chain == 'true'/);
});

test('immutable releases allow notes and Latest edits but never asset cleanup', async () => {
  // Immutable releases lock assets and the tag; title, notes, prerelease and latest stay editable.
  const { updateNotes, moveLatest } = await import('../scripts/release/github.ts');
  const writes: { method: string; body: Record<string, unknown> }[] = [];
  const { existingChannel, githubRelease } = await import('./helpers/release-archive.ts');
  const { manifest } = existingChannel('OpenTV', 'stable', '1.2.3');
  const release = githubRelease(manifest);
  const digest = manifest.files.find(file => file.name === 'SHA256SUMS.txt')!.sha256;
  release.body = `<!-- opentv-upgrade candidate=1 attempt=1 baseline=2 sha=${'a'.repeat(40)} sums=${digest} draft=3 -->`;
  release.immutable = true;
  const request = (path: string, method = 'GET', body?: string) => {
    if (method !== 'GET') writes.push({ method, body: JSON.parse(body!) });
    return JSON.stringify(path === 'latest' ? { id: release.id } : release);
  };
  updateNotes(release, manifest, request);
  moveLatest(release, request);
  assert.equal(writes.length, 2);
  for (const { method, body } of writes) {
    assert.equal(method, 'PATCH');
    for (const key of Object.keys(body)) assert.ok(['body', 'make_latest', 'name', 'prerelease'].includes(key), key);
  }
  for (const file of readdirSync(workflows).filter(name => name.endsWith('.yml'))) {
    assert.doesNotMatch(read(workflows + file), /gh release (?:upload|delete-asset|delete)\b/, file);
  }
  for (const file of readdirSync('scripts/release').filter(name => name.endsWith('.ts'))) {
    const source = read('scripts/release/' + file);
    const cleanup = "for (const asset of remove) request('assets/' + asset.id, 'DELETE');";
    assert.doesNotMatch(file === 'github.ts' ? source.replace(cleanup, '') : source,
      /releases\/assets|uploads\.github\.com|'DELETE'/, file);
  }
});

test('GitHub Actions cache hits never seed the trusted R2 release channel', () => {
  const pkg = parse(read(workflows + 'desktop-candidate.yml')).jobs.package;
  const step = (name: string) => pkg.steps.find((s: { name?: string }) => s.name === name);
  // The old media-v1 GHA entries were writable by the Mac mini, so the fallback key rotates too.
  assert.match(step('Restore native media tools (GHA fallback)').with.key, /^media-v2-/);
  // Only media built from pinned sources on this runner may be promoted into R2.
  assert.match(step('Save native media tools to R2').if, /steps\.media_gha\.outputs\.cache-hit != 'true'/);
});

test('dependency review gates development and unknown scopes as well as runtime', () => {
  const { review } = parse(read(workflows + 'dependency-review.yml')).jobs;
  const action = review.steps.find((step: { uses?: string }) => step.uses?.startsWith('actions/dependency-review-action@'));
  // Electron and the packaging toolchain are devDependencies that ship or build the app.
  assert.deepEqual(String(action.with['fail-on-scopes']).split(/,\s*/).sort(), ['development', 'runtime', 'unknown']);
});

test('locked tarballs must match signed registry metadata on every platform', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { lockedTarballs, checkTarball, verifyLockfiles, REGISTRY } = await import('../scripts/ci/verify-lockfile-signatures.ts');
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const keys = [{ keyid: 'SHA256:test', key: publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }];
  const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
  const tarball = REGISTRY + '@vela/cli-win32-x64/-/cli-win32-x64-1.0.0.tgz';
  const meta = (overrides: { integrity?: string; sig?: string; tarball?: string } = {}) => {
    const signed = overrides.integrity ?? integrity;
    const sig = overrides.sig ?? sign('sha256', Buffer.from('@vela/cli-win32-x64@1.0.0:' + signed), privateKey).toString('base64');
    return { name: '@vela/cli-win32-x64', version: '1.0.0',
      dist: { tarball: overrides.tarball ?? tarball, integrity: signed, signatures: [{ keyid: 'SHA256:test', sig }] } };
  };
  // A Windows-only optional package is checked even though this runner would not install it.
  const lock = { packages: {
    '': { name: 'app' },
    'node_modules/@vela/cli-win32-x64': { version: '1.0.0', resolved: tarball, integrity, optional: true, os: ['win32'], cpu: ['x64'] },
    'node_modules/a/node_modules/b': { version: '1.0.0', inBundle: true },
  } };
  const [entry] = lockedTarballs(lock, 'lock');
  assert.equal(lockedTarballs(lock, 'lock').length, 1);
  checkTarball(entry, meta(), keys);
  assert.throws(() => checkTarball(entry, meta({ integrity: 'sha512-' + Buffer.alloc(64, 2).toString('base64') }), keys), /integrity differs/);
  assert.throws(() => checkTarball(entry, meta({ sig: Buffer.alloc(70).toString('base64') }), keys), /signature/);
  assert.throws(() => checkTarball(entry, meta(), [{ ...keys[0], keyid: 'other' }]), /signature/);
  assert.throws(() => checkTarball(entry, meta({ tarball: 'https://evil.invalid/x.tgz' }), keys), /Tarball URL/);
  for (const bad of [
    { resolved: 'git+https://github.com/x/y.git' }, { resolved: 'file:../x' }, { resolved: 'https://evil.invalid/x.tgz' },
    { integrity: undefined }, { integrity: 'sha1-abc' },
  ]) {
    const entryLock = { packages: { 'node_modules/x': { version: '1.0.0', resolved: REGISTRY + 'x/-/x-1.0.0.tgz', integrity, ...bad } } };
    assert.throws(() => lockedTarballs(entryLock, 'lock'), /Non-registry|Unverifiable|Weak/);
  }
  // The four project lockfiles only use verifiable registry entries.
  for (const path of ['package-lock.json', 'desktop/package-lock.json', 'packages/opentv/package-lock.json', 'integrations/dsh/package-lock.json']) {
    assert.ok(lockedTarballs(JSON.parse(read(path)), path).length > 0, path);
  }
  const dir = mkdtempSync(join(tmpdir(), 'opentv-lock-'));
  try {
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify(lock));
    const get = async (url: string) => url.endsWith('/-/npm/v1/keys') ? { keys } : meta();
    assert.equal(await verifyLockfiles([join(dir, 'package-lock.json')], get), 1);
    await assert.rejects(verifyLockfiles([join(dir, 'package-lock.json')], async url =>
      url.endsWith('/-/npm/v1/keys') ? { keys } : meta({ integrity: 'sha512-' + Buffer.alloc(64, 3).toString('base64') })), /integrity differs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const audit = parse(read(workflows + 'dependency-review.yml')).jobs.audit;
  assert.ok(audit.steps.some((step: { run?: string }) =>
    step.run === 'node --experimental-strip-types scripts/ci/verify-lockfile-signatures.ts "$PROJECT/package-lock.json"'));
});

test('SBOM follows peer edges, scopes native packages to the target platform and keeps legacy licenses', async () => {
  const { desktopSbom } = await import('../scripts/release/sbom.ts');
  const sources = Array.from(read('desktop/scripts/media.sh').matchAll(/^fetch (\S+) ([\da-f]{64}) /gm),
    ([, file, digest]) => `${digest}  ${file}  https://example.invalid/${file}`).join('\n');
  type Component = { name: string; scope: string; 'bom-ref': string; licenses?: unknown[] };
  const bom = (platform: string) => desktopSbom('.', sources, platform);
  const find = (b: ReturnType<typeof bom>, name: string) => (b.components as Component[]).find(c => c.name === name)!;
  const mac = bom('darwin-arm64');
  const graph = new Map((mac.dependencies as { ref: string; dependsOn: string[] }[]).map(d => [d.ref, d.dependsOn]));
  for (const [from, to] of [['@openfeature/web-sdk', '@openfeature/core']]) {
    assert.ok(graph.get(find(mac, from)['bom-ref'])?.includes(find(mac, to)['bom-ref']), `${from} -> ${to}`);
  }
  const vela = (b: ReturnType<typeof bom>, target: string) => find(b, '@powerformer/vela-cli-' + target).scope;
  assert.equal(vela(mac, 'darwin-arm64'), 'required');
  for (const other of ['darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64']) assert.equal(vela(mac, other), 'excluded', other);
  const windows = bom('win32-x64');
  assert.equal(vela(windows, 'win32-x64'), 'required');
  assert.equal(vela(windows, 'darwin-arm64'), 'excluded');
  for (const name of ['busboy', 'streamsearch']) assert.deepEqual(find(mac, name).licenses, [{ expression: 'MIT' }], name);
});

test('registry reads retry only transient failures with bounded backoff', async () => {
  const { createFetchJson, verifyLockfiles, REGISTRY } = await import('../scripts/ci/verify-lockfile-signatures.ts');
  const delays: number[] = [];
  const sleep = async (ms: number) => { delays.push(ms); };
  const scripted = (responses: ({ status: number; body?: string; retryAfter?: string } | Error)[]) => {
    const calls: string[] = [];
    const request = async (url: string) => {
      calls.push(url);
      const next = responses.shift()!;
      if (next instanceof Error) throw next;
      return { status: next.status, body: next.body ?? '', retryAfter: next.retryAfter };
    };
    return { calls, request };
  };

  // 429 (honouring Retry-After), 408 and a network error recover.
  const ok = scripted([{ status: 429, retryAfter: '2' }, { status: 408 }, new Error('socket hang up'), { status: 200, body: '{"ok":true}' }]);
  assert.deepEqual(await createFetchJson({ request: ok.request, sleep })('u'), { ok: true });
  assert.equal(ok.calls.length, 4);
  assert.deepEqual(delays, [2000, 2000, 4000]);

  // Persistent 5xx stops after the attempt limit with a clear message and capped delays.
  delays.length = 0;
  const down = scripted(Array.from({ length: 10 }, () => ({ status: 503 })));
  await assert.rejects(createFetchJson({ request: down.request, sleep, attempts: 5 })('u'),
    /GET u failed after 5 attempts \(last: HTTP 503\)/);
  assert.equal(down.calls.length, 5);
  assert.ok(delays.every(ms => ms <= 16_000));

  // Other client errors fail at once.
  const missing = scripted([{ status: 404 }, { status: 200, body: '{}' }]);
  await assert.rejects(createFetchJson({ request: missing.request, sleep })('u'), /GET u failed with HTTP 404/);
  assert.equal(missing.calls.length, 1);

  // A signature or integrity mismatch is a verdict, not a transient error: one read, no retry.
  const dir = mkdtempSync(join(tmpdir(), 'opentv-lock-'));
  try {
    const integrity = 'sha512-' + Buffer.alloc(64, 1).toString('base64');
    const tarball = REGISTRY + 'x/-/x-1.0.0.tgz';
    writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: { 'node_modules/x': { version: '1.0.0', resolved: tarball, integrity } } }));
    const reads: string[] = [];
    await assert.rejects(verifyLockfiles([join(dir, 'package-lock.json')], async url => {
      reads.push(url);
      return url.endsWith('/-/npm/v1/keys') ? { keys: [] }
        : { name: 'x', version: '1.0.0', dist: { tarball, integrity, signatures: [{ keyid: 'k', sig: 'AA==' }] } };
    }), /signature/);
    assert.equal(reads.filter(url => !url.endsWith('/keys')).length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('npm audit signatures retries registry fetch errors but never invalid signatures', { skip: process.platform === 'win32' }, () => {
  const { audit } = parse(read(workflows + 'dependency-review.yml')).jobs;
  const step = audit.steps.find((s: { name?: string }) => s.name === 'Verify registry signatures and provenance');
  const run = (outputs: string[]) => {
    const fake = `
      npm() {
        echo x >> "$SCRIPT.calls"
        out=$(cat "$SCRIPT.$(wc -l < "$SCRIPT.calls" | tr -d ' ')")
        echo "$out" >&2
        if [[ "$out" == retry ]]; then
          [[ "$NODE_OPTIONS" == *--require=./scripts/ci/retry-npm-attestation.cjs && -n "$npm_config_cache" ]]
        else
          [[ "$out" == ok ]]
        fi
      }
      sleep() { :; }
    `;
    const dir = mkdtempSync(join(tmpdir(), 'opentv-audit-'));
    try {
      outputs.forEach((out, i) => writeFileSync(join(dir, 'script.' + (i + 1)), out));
      const result = spawnSync('bash', ['-e', '-c', fake + step.run], {
        encoding: 'utf8', env: { PATH: [dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter), PROJECT: 'x', SCRIPT: join(dir, 'script') },
      });
      return { status: result.status, calls: read(join(dir, 'script.calls')).trim().split('\n').length };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  assert.deepEqual(run(['npm error code FETCH_ERROR', 'ok']), { status: 0, calls: 2 });
  assert.deepEqual(run(['npm error code E503', 'npm error code ECONNRESET', 'ok']), { status: 0, calls: 3 });
  assert.equal(run(Array(5).fill('npm error code E429')).status, 1);
  assert.ok(run(Array(5).fill('npm error code E429')).calls <= 3);
  const url = 'https://registry.npmjs.org/-/npm/v1/attestations/@oxc-parser%2fbinding-linux-x64-gnu@0.160.0';
  const fault = `npm error code FETCH_ERROR\nnpm error invalid json response body at ${url} reason: Unexpected token 'O', "OK\nnpm error " is not valid JSON`;
  assert.deepEqual(run(['npm error code FETCH_ERROR', 'retry']), { status: 1, calls: 2 });
  assert.deepEqual(run([fault, 'retry']), { status: 0, calls: 2 });
  assert.deepEqual(run([fault, '1 package has an invalid attestation', 'ok']), { status: 1, calls: 2 });
  assert.deepEqual(run([fault, fault, fault, 'ok']), { status: 1, calls: 3 });
  // A verdict about the packages is final.
  assert.deepEqual(run(['1 package has an invalid registry signature', 'ok']), { status: 1, calls: 1 });
});

test('the npm retry changes only the registry path for the affected attestation', () => {
  const https = { request: (options: object) => options };
  runInNewContext(read('scripts/ci/retry-npm-attestation.cjs'), { require: () => https });
  const path = '/-/npm/v1/attestations/@oxc-parser%2fbinding-linux-x64-gnu@0.160.0';
  const options = { hostname: 'registry.npmjs.org', method: 'GET', path };
  assert.deepEqual({ ...https.request(options) }, { ...options, path: path.replace('%2f', '/') });
  for (const other of [{ ...options, path: path + '1' }, { ...options, hostname: 'example.invalid' }]) {
    assert.equal(https.request(other), other);
  }
});
