import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {parseOptions, releasePlan, hasRosetta, stageAssets, findRelease, publishAssets, main, githubTagCommit} from '../scripts/publish.mjs';
import {sha256} from '../scripts/packaging.mjs';
import {removeClientFixture} from './client-test-utils.mjs';
import {nextVersion, versionPlan, VERSION_FILES} from '../scripts/version.mjs';
import {versionFixture} from './version-test-utils.mjs';

test('publish options and native platform selection', () => {
  assert.deepEqual(parseOptions(['--kind=portable', '--repo', 'owner/repo', '--dry-run']), {kind: 'portable', repo: 'owner/repo', 'dry-run': true});
  assert.equal(parseOptions(['--bump=patch']).bump, 'patch');
  assert.equal(parseOptions(['--bump', '0.7.0-rc.1']).bump, '0.7.0-rc.1');
  assert.equal(parseOptions(['--arch=x64']).arch, 'x64');
  assert.equal(parseOptions(['--arch', 'arm64']).arch, 'arm64');
  for (const args of [['--arch'], ['--arch', '--dry-run'], ['--arch=amd64'], ['--arch=x64', '--arch=arm64'], ['--kind=npm', '--arch=x64']]) assert.throws(() => parseOptions(args));
  for (const args of [['--kind'], ['--kind', '--draft'], ['--kind=invalid'], ['--repo=x'], ['--clobber'], ['--draft=false'], ['--bump'], ['--bump', '--draft'], ['--bump=invalid']]) assert.throws(() => parseOptions(args));
  assert.deepEqual(releasePlan('native', 'win32', 'x64').map(p => p.build), ['package:portable']);
  assert.deepEqual(releasePlan('native', 'linux', 'arm64').map(p => [p.slug, p.directory, p.build]), [['portable-linux-arm64', 'portable/linux-arm64', 'package:portable']]);
  assert.deepEqual(releasePlan('all', 'linux', 'x64').map(p => p.slug), ['portable-linux-x64', 'npm']);
  assert.deepEqual(releasePlan('npm', 'linux', 'x64').map(p => p.slug), ['npm']);
  for (const kind of ['native', 'npm']) assert.throws(() => releasePlan(kind, 'freebsd', 'x64'), /Unsupported release host/);
  assert.equal(releasePlan('portable', 'darwin', 'arm64')[0].test, 'test:portable');
  assert.throws(() => releasePlan('desktop', 'linux', 'x64'), /Unsupported/);
  assert.throws(() => releasePlan('portable', 'win32', 'arm64'), /Unsupported/);
  assert.equal(releasePlan('all', 'darwin', 'x64').length, 2);
  assert.deepEqual(releasePlan('all', 'darwin', ['arm64', 'x64']).map(p => p.slug), ['portable-macos-arm64', 'portable-macos-x64', 'npm']);
});

test('Rosetta detection requires Apple Silicon hardware and working Intel execution', () => {
  for (const scenario of ['available', 'intel', 'missing', 'sysctl failure']) {
    const calls = [];
    const available = hasRosetta('darwin', {run: (executable, args, options) => {
      calls.push([executable, args]);
      assert.ok(options.timeout > 0);
      if (executable === '/usr/sbin/sysctl') {
        if (scenario === 'sysctl failure') throw new Error('sysctl unavailable');
        return scenario === 'intel' ? '0\n' : '1\n';
      }
      if (scenario === 'missing') throw new Error('Bad CPU type in executable');
      return '';
    }});
    assert.equal(available, scenario === 'available');
    assert.deepEqual(calls[0], ['/usr/sbin/sysctl', ['-n', 'hw.optional.arm64']]);
    if (['available', 'missing'].includes(scenario)) assert.deepEqual(calls[1], ['/usr/bin/arch', ['-x86_64', '/usr/bin/true']]);
    else assert.equal(calls.length, 1);
  }
  for (const platform of ['win32', 'linux']) assert.equal(hasRosetta(platform, {run: () => assert.fail('Only macOS probes Rosetta')}), false);
});

test('stage only current verified artifacts with distinct platform metadata names', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'linebridge-publish-'));
  try {
    const plan = releasePlan('native', 'win32', 'x64');
    for (const item of plan) {
      const source = join(directory, item.directory);
      await mkdir(source, {recursive: true});
      const filename = 'LineBridge-0.6.0-windows-x64.zip', bytes = Buffer.from(item.slug), digest = sha256(bytes);
      await writeFile(join(source, filename), bytes);
      await writeFile(join(source, 'old-private-file.zip'), 'must not upload');
      await writeFile(join(source, item.manifest), JSON.stringify({version: '0.6.0', platform: item.platform, architecture: item.arch, filename, sha256: digest}));
      await writeFile(join(source, 'SHA256SUMS.txt'), `${digest}  ${filename}\n`);
    }
    const assets = await stageAssets(plan, '0.6.0', directory);
    assert.equal(assets.length, 3);
    assert.equal(new Set(assets).size, 3);
    assert.ok(assets.every(path => !path.includes('private')));
    assert.equal(await readFile(assets[0], 'utf8'), 'portable-windows-x64');
    await assert.rejects(stageAssets(plan, '0.7.0', directory), /Stale/);
    const source = join(directory, plan[0].directory), manifest = join(source, plan[0].manifest);
    const info = JSON.parse(await readFile(manifest, 'utf8'));
    for (const wrongTarget of [{architecture: 'arm64'}, {platform: 'darwin'}, {filename: 'LineBridge-0.6.0-macos-x64.tar.gz'}]) {
      await writeFile(manifest, JSON.stringify({...info, ...wrongTarget}));
      await assert.rejects(stageAssets(plan, '0.6.0', directory), /Portable target mismatch/);
    }
    await writeFile(manifest, JSON.stringify(info));
    await writeFile(join(source, 'SHA256SUMS.txt'), 'invalid checksum entry');
    await assert.rejects(stageAssets(plan, '0.6.0', directory), /Checksum manifest mismatch/);
    await writeFile(join(source, info.filename), 'tampered');
    await assert.rejects(stageAssets(plan, '0.6.0', directory), /SHA-256 mismatch/);
    await writeFile(manifest, JSON.stringify({...info, filename: '../private-0.6.0.zip'}));
    await assert.rejects(stageAssets(plan, '0.6.0', directory), /Invalid artifact/);
  } finally { await removeClientFixture(directory); }
});

test('release lookup treats only HTTP 404 as a missing release and still finds drafts', () => {
  const fail = status => () => { throw Object.assign(new Error('gh failed'), {stderr: `gh: failure (HTTP ${status})`}); };
  const draft = {assets: [{name: 'LineBridge-0.6.0-windows-x64.zip'}], html_url: 'https://github.com/owner/repo/releases/tag/untagged-1', draft: true};
  const listing = (lines, listError) => (exe, args) => {
    if (args[1].includes('/releases/tags/')) return fail(404)();
    assert.deepEqual(args.slice(0, 3), ['api', '--paginate', 'repos/owner/repo/releases?per_page=100']);
    assert.match(args[4], /select\(\.tag_name == "v0\.6\.0"\)/);
    if (listError) return fail(listError)();
    return lines.map(line => JSON.stringify(line)).join('\n');
  };
  assert.equal(findRelease('owner/repo', 'v0.6.0', listing([])), null);
  assert.deepEqual(findRelease('owner/repo', 'v0.6.0', listing([draft])), draft);
  assert.throws(() => findRelease('owner/repo', 'v0.6.0', listing([draft, draft])), /Several GitHub releases use v0\.6\.0/);
  assert.throws(() => findRelease('owner/repo', 'v0.6.0', listing([], 403)), /gh failed/);
  for (const status of [401, 403, 500]) assert.throws(() => findRelease('owner/repo', 'v0.6.0', fail(status)), /gh failed/);
});

test('new release command verifies tag and preserves notes paths without shell interpolation', () => {
  const calls = [];
  publishAssets({repo: 'owner/repo', tag: 'v0.6.0', assets: ['path with spaces/app.zip'], existing: null, options: {draft: true, prerelease: true, 'notes-file': 'notes with spaces.md'}}, (...args) => calls.push(args));
  assert.deepEqual(calls[0], ['gh', ['release', 'create', 'v0.6.0', 'path with spaces/app.zip', '--repo', 'owner/repo', '--verify-tag', '--title', 'LineBridge v0.6.0', '--draft', '--prerelease', '--notes-file', 'notes with spaces.md'], true]);
});

test('append assets without overwriting files or changing existing release metadata', () => {
  const calls = [], existing = {assets: [{name: 'windows.zip'}], html_url: 'https://github.com/owner/repo/releases/tag/v0.6.0'};
  const request = {repo: 'owner/repo', tag: 'v0.6.0', assets: ['C:\\staged\\windows.zip'], existing, options: {}};
  assert.throws(() => publishAssets(request, (...args) => calls.push(args)), /already exist/);
  assert.equal(calls.length, 0);
  publishAssets({...request, assets: ['/staged/macos.dmg']}, (...args) => calls.push(args));
  assert.deepEqual(calls[0][1], ['release', 'upload', 'v0.6.0', '/staged/macos.dmg', '--repo', 'owner/repo']);
});

async function publishFixture(t) {
  const {directory, current} = await versionFixture(t);
  const git = args => execFileSync('git', args, {cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}).trim();
  git(['init', '-b', 'release-test']);
  git(['config', 'user.name', 'Release Test']);
  git(['config', 'user.email', 'release@example.invalid']);
  git(['config', 'commit.gpgsign', 'false']);
  git(['config', 'tag.gpgsign', 'false']);
  git(['config', 'core.autocrlf', 'false']);
  git(['config', 'core.hooksPath', '.git/empty-hooks']);
  await writeFile(join(directory, '.gitignore'), 'release/\n');
  git(['add', '.']);
  git(['commit', '-m', 'Initial fixture']);
  git(['remote', 'add', 'origin', 'https://github.com/example/linebridge.git']);
  const initial = git(['rev-parse', 'HEAD']);
  const state = {calls: [], scripts: [], npmCalls: [], output: [], remoteTag: null, release: null};
  const notFound = () => { throw Object.assign(new Error('Not Found'), {stderr: 'gh: Not Found (HTTP 404)'}); };
  const run = (executable, args) => {
    state.calls.push([executable, args]);
    if (executable === 'git') {
      if (args[0] === 'push') {
        if (state.failPush) throw new Error('synthetic push failure');
        state.remoteTag = state.wrongRemoteTag ? 'unexpected-sha' : git(['rev-parse', args.at(-1)]);
        return '';
      }
      if (args[0] === 'commit' && state.changeDuringCommit) {
        // Simulate a hook staging extra content into the release commit.
        writeFileSync(join(directory, '.gitignore'), 'release/\n# hook edit\n');
        execFileSync('git', ['add', '.gitignore'], {cwd: directory});
      }
      return git(args);
    }
    assert.equal(executable, 'gh');
    if (args[0] === 'auth') return '';
    if (args[0] === 'repo') return 'example/linebridge';
    if (args[0] === 'api') {
      if (args[1].includes('/git/ref/tags/')) return state.remoteTag ? args[1] : notFound();
      if (args[1].includes('/commits/')) return state.remoteTag;
      if (args[1].includes('/releases/tags/')) return state.release && !state.release.draft ? JSON.stringify(state.release) : notFound();
      if (args[1] === '--paginate' && args[2].includes('/releases?')) return state.release?.draft ? JSON.stringify(state.release) : '';
    }
    if (args[0] === 'release') return '';
    assert.fail(`Unexpected mocked gh command: ${args.join(' ')}`);
  };
  const runNpm = async args => {
    const script = args[1];
    state.scripts.push(script);
    state.npmCalls.push(args);
    if (script === state.failAt && (!state.failAtArch || args[4] === state.failAtArch)) throw new Error('synthetic build failure');
    const version = (await versionPlan(undefined, directory)).current;
    if (script === 'package') {
      const out = join(directory, 'release', 'npm'), filename = `line-bridge-${version}.tgz`, bytes = Buffer.from('synthetic package'), digest = sha256(bytes);
      await mkdir(out, {recursive: true});
      await writeFile(join(out, filename), bytes);
      await writeFile(join(out, 'SHA256SUMS.txt'), `${digest}  ${filename}\n`);
      await writeFile(join(out, 'package-info.json'), JSON.stringify({version, filename, sha256: digest}));
    }
    if (script === 'package:portable') {
      assert.deepEqual(args.slice(2, 4), ['--', '--arch']);
      const architecture = args[4], platform = state.portablePlatform ?? 'win32';
      const slug = `${{darwin: 'macos', linux: 'linux'}[platform] ?? 'windows'}-${architecture}`;
      const filename = `LineBridge-${version}-${slug}.${platform === 'win32' ? 'zip' : 'tar.gz'}`;
      const out = join(directory, 'release', 'portable', slug), bytes = Buffer.from('synthetic portable package'), digest = sha256(bytes);
      await mkdir(out, {recursive: true});
      await writeFile(join(out, filename), bytes);
      await writeFile(join(out, 'SHA256SUMS.txt'), `${digest}  ${filename}\n`);
      await writeFile(join(out, 'build-info.json'), JSON.stringify({version, platform, architecture, filename, sha256: digest}));
    }
    if (script === 'test:package-cli' && state.changeDuringBuild) await writeFile(join(directory, 'unrelated.txt'), 'concurrent edit');
  };
  return {directory, current, initial, git, state, dependencies: {directory, run, runNpm, log: message => state.output.push(message), platform: 'win32', arch: 'x64', detectRosetta: () => false}};
}

test('macOS default dry-run includes both architectures with Rosetta, even under Intel Node', async t => {
  for (const arch of ['arm64', 'x64']) {
    const {directory, current, git, state, dependencies} = await publishFixture(t);
    let probes = 0;
    await main(['--bump', 'patch', '--dry-run'], {...dependencies, platform: 'darwin', arch, detectRosetta: platform => {
      assert.equal(platform, 'darwin');
      probes++;
      return true;
    }});
    assert.equal(probes, 1);
    for (const target of ['arm64', 'x64']) {
      const output = state.output.join('\n');
      assert.ok(output.includes(`npm run package:portable -- --arch ${target}`));
      assert.ok(output.includes(`npm run test:portable -- --arch ${target}`));
      assert.ok(output.includes(`release/portable/macos-${target}`));
    }
    assert.deepEqual(state.calls, []);
    assert.deepEqual(state.npmCalls, []);
    assert.equal((await versionPlan(undefined, directory)).current, current);
    assert.equal(git(['status', '--porcelain']), '');
  }
});

test('macOS without Rosetta uses the host CPU; explicit targets, npm, Windows and Linux skip detection', async t => {
  const cases = [
    {platform: 'darwin', arch: 'arm64', args: [], target: 'arm64', probes: 1},
    {platform: 'darwin', arch: 'x64', args: [], target: 'x64', probes: 1},
    {platform: 'darwin', arch: 'arm64', args: ['--arch', 'x64'], target: 'x64', probes: 0},
    {platform: 'darwin', arch: 'arm64', args: ['--arch', 'arm64'], target: 'arm64', probes: 0},
    {platform: 'darwin', arch: 'arm64', args: ['--kind', 'npm'], probes: 0},
    {platform: 'win32', arch: 'x64', args: [], target: 'x64', probes: 0},
    {platform: 'linux', arch: 'x64', args: [], target: 'x64', probes: 0},
    {platform: 'linux', arch: 'arm64', args: [], target: 'arm64', probes: 0},
  ];
  for (const scenario of cases) {
    const {state, dependencies} = await publishFixture(t);
    let probes = 0;
    await main([...scenario.args, '--dry-run'], {...dependencies, platform: scenario.platform, arch: scenario.arch, detectRosetta: () => {
      assert.equal(scenario.probes, 1, 'An explicit target or nonportable/non-macOS plan must skip detection');
      probes++;
      return false;
    }});
    assert.equal(probes, scenario.probes);
    const builds = state.output.filter(line => line.startsWith('npm run package:portable'));
    assert.equal(builds.length, scenario.target ? 1 : 0);
    if (scenario.target) assert.ok(builds[0].startsWith(`npm run package:portable -- --arch ${scenario.target}\n`));
    assert.deepEqual(state.calls, []);
    assert.deepEqual(state.npmCalls, []);
  }
});

test('default Rosetta publishing verifies and stages both targets with one npm archive and one upload', async t => {
  for (const bump of [false, true]) {
    const {directory, current, initial, git, state, dependencies} = await publishFixture(t);
    state.portablePlatform = 'darwin';
    if (!bump) {
      state.remoteTag = initial;
      state.release = {assets: [], html_url: 'https://github.com/example/linebridge/releases'};
    }
    await main(['--kind', 'all', ...(bump ? ['--bump', 'patch'] : [])], {...dependencies, platform: 'darwin', arch: 'arm64', detectRosetta: () => true});
    assert.deepEqual(state.npmCalls, [
      ['run', 'check'], ['run', 'test'], ['run', 'test:smoke'],
      ['run', 'package:portable', '--', '--arch', 'arm64'],
      ['run', 'test:portable', '--', '--arch', 'arm64'],
      ['run', 'package:portable', '--', '--arch', 'x64'],
      ['run', 'test:portable', '--', '--arch', 'x64'],
      ['run', 'package'], ['run', 'test:package-cli'],
    ]);
    const uploads = state.calls.filter(([exe, args]) => exe === 'gh' && args[0] === 'release');
    assert.equal(uploads.length, 1);
    assert.equal(uploads[0][1][1], bump ? 'create' : 'upload');
    const version = bump ? nextVersion(current, 'patch') : current;
    const assets = uploads[0][1].filter(arg => arg.startsWith(join(directory, 'release', 'github', `v${version}`)));
    assert.equal(assets.length, 9);
    assert.equal(new Set(assets).size, 9);
    for (const arch of ['arm64', 'x64']) {
      assert.ok(assets.some(path => path.endsWith(`LineBridge-${version}-macos-${arch}.tar.gz`)));
      const manifest = assets.find(path => path.endsWith(`portable-macos-${arch}-build-info.json`));
      assert.equal(JSON.parse(await readFile(manifest, 'utf8')).architecture, arch);
    }
    assert.equal(assets.filter(path => path.endsWith('.tgz')).length, 1);
    if (bump) {
      assert.equal(git(['rev-parse', 'HEAD^']), initial);
      assert.equal(git(['rev-parse', `v${version}`]), state.remoteTag);
      assert.equal(state.calls.filter(([exe, args]) => exe === 'git' && args[0] === 'push').length, 1);
    } else assert.equal(git(['rev-parse', 'HEAD']), initial);
  }
});

test('Intel smoke failure in a default dual build prevents the release commit, tag, push and upload', async t => {
  const {directory, current, initial, git, state, dependencies} = await publishFixture(t);
  state.portablePlatform = 'darwin';
  state.failAt = 'test:portable';
  state.failAtArch = 'x64';
  await assert.rejects(main(['--bump', 'patch'], {...dependencies, platform: 'darwin', arch: 'arm64', detectRosetta: () => true}), /synthetic build failure/);
  assert.ok(state.npmCalls.some(args => args[1] === 'test:portable' && args[4] === 'arm64'));
  assert.ok(state.npmCalls.some(args => args[1] === 'test:portable' && args[4] === 'x64'));
  assert.equal((await versionPlan(undefined, directory)).current, nextVersion(current, 'patch'));
  assert.equal(git(['rev-parse', 'HEAD']), initial);
  assert.equal(git(['tag', '--list']), '');
  assert.ok(!state.calls.some(([exe, args]) => exe === 'git' && ['commit', 'push'].includes(args[0])));
  assert.ok(!state.calls.some(([exe, args]) => exe === 'gh' && args[0] === 'release'));
});

test('Linux host builds, verifies and appends its headless tarball for the host CPU only', async t => {
  const {directory, current, initial, git, state, dependencies} = await publishFixture(t);
  state.remoteTag = initial;
  state.portablePlatform = 'linux';
  state.release = {assets: [], html_url: 'https://github.com/example/linebridge/releases'};
  await main(['--kind', 'all'], {...dependencies, platform: 'linux', arch: 'arm64', detectRosetta: () => assert.fail('Only macOS probes Rosetta')});
  assert.deepEqual(state.npmCalls, [
    ['run', 'check'], ['run', 'test'], ['run', 'test:smoke'],
    ['run', 'package:portable', '--', '--arch', 'arm64'],
    ['run', 'test:portable', '--', '--arch', 'arm64'],
    ['run', 'package'], ['run', 'test:package-cli'],
  ]);
  const uploads = state.calls.filter(([exe, args]) => exe === 'gh' && args[0] === 'release');
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0][1][1], 'upload');
  const assets = uploads[0][1].filter(arg => arg.startsWith(join(directory, 'release', 'github', `v${current}`))).map(path => path.split(/[\\/]/).at(-1)).sort();
  assert.deepEqual(assets, [
    `LineBridge-${current}-linux-arm64.tar.gz`,
    `LineBridge-${current}-npm-SHA256SUMS.txt`,
    `LineBridge-${current}-npm-package-info.json`,
    `LineBridge-${current}-portable-linux-arm64-SHA256SUMS.txt`,
    `LineBridge-${current}-portable-linux-arm64-build-info.json`,
    `line-bridge-${current}.tgz`,
  ]);
  assert.equal(git(['rev-parse', 'HEAD']), initial);
});

test('Intel macOS dry-run selects matching build, smoke and asset paths without side effects', async t => {
  const {state, dependencies} = await publishFixture(t);
  await main(['--arch', 'x64', '--dry-run'], {...dependencies, platform: 'darwin', arch: 'arm64'});
  assert.deepEqual(state.calls, []);
  assert.deepEqual(state.npmCalls, []);
  const output = state.output.join('\n');
  assert.ok(output.includes('npm run package:portable -- --arch x64'));
  assert.ok(output.includes('npm run test:portable -- --arch x64'));
  assert.ok(output.includes('release/portable/macos-x64'));
  assert.ok(!output.includes('macos-arm64'));
});

test('selected Intel target reaches build and smoke before append; all does not pass CPU options to npm packaging', async t => {
  const {initial, git, state, dependencies} = await publishFixture(t);
  state.remoteTag = initial;
  state.portablePlatform = 'darwin';
  state.release = {assets: [], html_url: 'https://github.com/example/linebridge/releases'};
  await main(['--arch', 'x64', '--kind', 'all'], {...dependencies, platform: 'darwin', arch: 'arm64'});
  assert.deepEqual(state.npmCalls, [
    ['run', 'check'], ['run', 'test'], ['run', 'test:smoke'],
    ['run', 'package:portable', '--', '--arch', 'x64'],
    ['run', 'test:portable', '--', '--arch', 'x64'],
    ['run', 'package'], ['run', 'test:package-cli'],
  ]);
  const upload = state.calls.find(([exe, args]) => exe === 'gh' && args[0] === 'release');
  assert.equal(upload[1][1], 'upload');
  assert.ok(upload[1].some(arg => arg.endsWith('-macos-x64.tar.gz')));
  assert.ok(!upload[1].some(arg => arg.includes('macos-arm64')));
  assert.equal(git(['rev-parse', 'HEAD']), initial);
});

test('failed target execution smoke prevents any release upload', async t => {
  const {initial, state, dependencies} = await publishFixture(t);
  state.remoteTag = initial;
  state.portablePlatform = 'darwin';
  state.failAt = 'test:portable';
  await assert.rejects(main(['--arch=x64'], {...dependencies, platform: 'darwin', arch: 'arm64'}), /synthetic build failure/);
  assert.ok(state.npmCalls.some(args => args[1] === 'test:portable' && args[4] === 'x64'));
  assert.ok(!state.calls.some(([exe, args]) => exe === 'gh' && args[0] === 'release'));
});

test('unsupported Windows target fails before builds, GitHub or version edits', async t => {
  const {directory, current, state, dependencies} = await publishFixture(t);
  await assert.rejects(main(['--arch=arm64', '--bump=patch'], {...dependencies, platform: 'win32', arch: 'x64'}), /Unsupported/);
  assert.deepEqual(state.calls, []);
  assert.deepEqual(state.npmCalls, []);
  assert.equal((await versionPlan(undefined, directory)).current, current);
});

test('bump dry-run previews the new version without git, GitHub, builds or file writes', async t => {
  const fixture = await publishFixture(t);
  await main(['--bump', 'patch', '--kind', 'npm', '--dry-run'], fixture.dependencies);
  assert.equal((await versionPlan(undefined, fixture.directory)).current, fixture.current);
  assert.deepEqual(fixture.state.calls, []);
  assert.deepEqual(fixture.state.scripts, []);
  assert.equal(fixture.git(['status', '--porcelain']), '');
  const output = fixture.state.output.join('\n');
  assert.ok(output.includes(`Version: ${fixture.current} -> ${nextVersion(fixture.current, 'patch')}`));
  assert.ok(output.includes('git push --atomic origin HEAD refs/tags/'));
  for (const file of VERSION_FILES) assert.ok(output.includes(file));
});

test('bump builds first, commits only version files, pushes atomically and verifies tag before publishing', async t => {
  const {directory, current, initial, git, state, dependencies} = await publishFixture(t);
  await main(['--bump', 'patch', '--kind', 'npm', '--draft'], dependencies);
  const version = nextVersion(current, 'patch'), head = git(['rev-parse', 'HEAD']);
  assert.notEqual(head, initial);
  assert.equal(git(['rev-parse', 'HEAD^']), initial);
  assert.equal(git(['rev-parse', `v${version}`]), head);
  assert.equal(state.remoteTag, head);
  assert.equal(git(['status', '--porcelain']), '');
  assert.deepEqual(git(['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']).split('\n').sort(), [...VERSION_FILES].sort());
  assert.equal((await versionPlan(undefined, directory)).current, version);
  assert.deepEqual(state.scripts, ['check', 'test', 'test:smoke', 'package', 'test:package-cli']);
  const push = state.calls.findIndex(([exe, args]) => exe === 'git' && args[0] === 'push');
  const upload = state.calls.findIndex(([exe, args]) => exe === 'gh' && args[0] === 'release');
  assert.deepEqual(state.calls[push][1], ['push', '--atomic', 'origin', 'HEAD', `refs/tags/v${version}`]);
  assert.ok(upload > push);
  assert.ok(state.calls.slice(push + 1, upload).some(([exe, args]) => exe === 'gh' && args[1]?.includes('/commits/')));
  assert.ok(state.calls[upload][1].includes('--draft'));
});

test('failed builds leave reviewable version edits without committing, tagging, pushing or publishing', async t => {
  const {directory, current, initial, git, state, dependencies} = await publishFixture(t);
  state.failAt = 'package';
  await assert.rejects(main(['--bump', 'minor', '--kind', 'npm'], dependencies), /synthetic build failure/);
  assert.equal((await versionPlan(undefined, directory)).current, nextVersion(current, 'minor'));
  assert.equal(git(['rev-parse', 'HEAD']), initial);
  assert.equal(git(['tag', '--list']), '');
  assert.ok(!state.calls.some(([exe, args]) => exe === 'git' && ['commit', 'tag', 'push'].includes(args[0]) && args[1] !== '--list'));
  assert.ok(!state.calls.some(([exe, args]) => exe === 'gh' && args[0] === 'release'));
});

test('dirty checkouts, detached HEAD, wrong origin and existing tags fail before version writes', async t => {
  for (const mode of ['dirty', 'detached', 'origin', 'multiple origins', 'local tag', 'remote tag', 'release']) {
    const {directory, current, git, state, dependencies} = await publishFixture(t);
    const tag = `v${nextVersion(current, 'patch')}`;
    if (mode === 'dirty') await writeFile(join(directory, 'unrelated.txt'), 'user work');
    if (mode === 'detached') git(['checkout', '--detach']);
    if (mode === 'origin') git(['remote', 'set-url', 'origin', 'git@github.com:other/repo.git']);
    if (mode === 'multiple origins') {
      git(['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/example/linebridge.git']);
      git(['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/other/repo.git']);
    }
    if (mode === 'local tag') git(['tag', tag]);
    if (mode === 'remote tag') state.remoteTag = git(['rev-parse', 'HEAD']);
    if (mode === 'release') state.release = {assets: []};
    await assert.rejects(main(['--bump', 'patch', '--kind', 'npm'], dependencies), /Commit or stash|branch checkout|push URL|already exists/);
    assert.equal((await versionPlan(undefined, directory)).current, current);
    assert.deepEqual(state.scripts, []);
  }
});

test('concurrent unrelated edits prevent the release commit and remain intact', async t => {
  const {directory, initial, git, state, dependencies} = await publishFixture(t);
  state.changeDuringBuild = true;
  await assert.rejects(main(['--bump', 'patch', '--kind', 'npm'], dependencies), /Checkout changed during the build/);
  assert.equal(git(['rev-parse', 'HEAD']), initial);
  assert.equal(await readFile(join(directory, 'unrelated.txt'), 'utf8'), 'concurrent edit');
  assert.equal(state.remoteTag, null);
});

test('failed pushes and remote tag mismatches retain the local release commit without uploading', async t => {
  for (const mode of ['failPush', 'wrongRemoteTag']) {
    const {initial, git, state, dependencies} = await publishFixture(t);
    state[mode] = true;
    await assert.rejects(main(['--bump', 'patch', '--kind', 'npm'], dependencies), /synthetic push failure|does not match the release commit/);
    assert.notEqual(git(['rev-parse', 'HEAD']), initial);
    assert.ok(git(['tag', '--list']));
    assert.ok(!state.calls.some(([exe, args]) => exe === 'gh' && args[0] === 'release'));
  }
});

test('a commit hook adding unrelated content prevents the tag, push and upload', async t => {
  const {initial, git, state, dependencies} = await publishFixture(t);
  state.changeDuringCommit = true;
  await assert.rejects(main(['--bump', 'patch', '--kind', 'npm'], dependencies), /Checkout changed during the release commit/);
  assert.notEqual(git(['rev-parse', 'HEAD']), initial);
  assert.equal(git(['tag', '--list']), '');
  assert.equal(state.remoteTag, null);
  assert.ok(!state.calls.some(([exe, args]) => exe === 'gh' && args[0] === 'release'));
});

test('another host appends to a draft release instead of creating a second one', async t => {
  const {initial, state, dependencies} = await publishFixture(t);
  state.remoteTag = initial;
  state.portablePlatform = 'linux';
  state.release = {assets: [{name: 'LineBridge-0.0.0-windows-x64.zip'}], html_url: 'https://github.com/example/linebridge/releases/tag/untagged-1', draft: true};
  await main([], {...dependencies, platform: 'linux', arch: 'x64'});
  const releases = state.calls.filter(([exe, args]) => exe === 'gh' && args[0] === 'release');
  assert.equal(releases.length, 1);
  assert.equal(releases[0][1][1], 'upload');
  assert.ok(releases[0][1].some(arg => arg.endsWith('-linux-x64.tar.gz')));
  await assert.rejects(main(['--draft'], {...dependencies, platform: 'linux', arch: 'x64'}), /cannot change an existing release/);
});

test('publishing without bump preserves the tagged checkout and appends assets', async t => {
  const {directory, current, initial, git, state, dependencies} = await publishFixture(t);
  state.remoteTag = initial;
  state.release = {assets: [], html_url: 'https://github.com/example/linebridge/releases'};
  await main(['--kind', 'npm'], dependencies);
  assert.equal((await versionPlan(undefined, directory)).current, current);
  assert.equal(git(['rev-parse', 'HEAD']), initial);
  assert.ok(!state.calls.some(([exe, args]) => exe === 'git' && ['add', 'commit', 'tag', 'push'].includes(args[0])));
  assert.ok(state.calls.some(([exe, args]) => exe === 'gh' && args[0] === 'release' && args[1] === 'upload'));
});

test('tag lookup only treats a missing ref as absent; other API errors abort', () => {
  for (const status of [401, 403, 500]) assert.throws(() => githubTagCommit('owner/repo', 'v1.0.0', () => { throw Object.assign(new Error('gh failed'), {stderr: `HTTP error (HTTP ${status})`}); }), /gh failed/);
  let calls = 0;
  assert.throws(() => githubTagCommit('owner/repo', 'v1.0.0', () => { if (!calls++) return 'refs/tags/v1.0.0'; throw Object.assign(new Error('commit lookup failed'), {stderr: '(HTTP 404)'}); }), /commit lookup failed/);
});
