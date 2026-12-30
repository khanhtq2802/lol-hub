const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { GitHub, pickRelease } = require('../electron/github.cjs');
const { Links, parsePanel } = require('../electron/links.cjs');
const { compareVersions, parseManifest, parseRepo } = require('../electron/manifest.cjs');

const manifest = {
	schema: 1,
	id: 'my-app',
	name: 'My App',
	description: 'Does things',
	repo: 'me/my-app',
	exe: 'My App.exe'
};

test('the catalog is valid', () => {
	for (const raw of require('../catalog/catalog.json')) {
		const parsed = parseManifest(raw, { trusted: true });
		assert.equal(!!parsed.legacy, !!raw.legacy);
		assert.ok(fs.existsSync(path.join(__dirname, '..', 'catalog', `${parsed.id}.svg`)));
	}
});

test('a manifest gets its defaults, and only the catalog names older copies', () => {
	const parsed = parseManifest({ ...manifest, legacy: { startupEntry: 'OneDrive' } });
	assert.deepEqual(parsed.args, []);
	assert.equal(parsed.quitTimeoutSeconds, 20);
	assert.equal(parsed.legacy, null);
});

test('manifests that reach outside the app folder are refused', () => {
	for (const bad of [
		{ id: '../x' },
		{ id: '.new-my-app' },
		{ exe: '..\\cmd.exe' },
		{ exe: 'C:\\Windows\\cmd.exe' },
		{ exe: 'a|b.exe' },
		{ icon: '../../secret.png' },
		{ icon: '/secret.png' },
		{ repo: 'me/..' },
		{ repo: 'me/x/y' },
		{ schema: 2 },
		{ args: 'x' }
	]) {
		assert.throws(() => parseManifest({ ...manifest, ...bad }), undefined, JSON.stringify(bad));
	}
});

test('repositories can be typed or pasted', () => {
	assert.equal(parseRepo(' me/my-app '), 'me/my-app');
	assert.equal(parseRepo('https://github.com/me/my-app.git'), 'me/my-app');
	assert.equal(parseRepo('github.com/me/my-app/releases?x=1'), 'me/my-app');
	assert.equal(parseRepo('me'), null);
	assert.equal(parseRepo('https://example.com/me/my-app'), null);
});

test('versions compare by number', () => {
	assert.ok(compareVersions('26.24.10', '26.24.9') > 0);
	assert.ok(compareVersions('v0.3.0', '0.2.9') > 0);
	assert.equal(compareVersions('1.0', '1.0.0'), 0);
});

test('the newest stable release with a hub package is picked', () => {
	const release = (tag, name, extra) => ({
		tag_name: tag,
		assets: [{ name, browser_download_url: tag, size: 1, digest: `sha256:${'a'.repeat(64)}` }],
		...extra
	});
	const picked = pickRelease([
		release('v1.9.0', 'A-1.9.0-hub.zip'),
		release('v1.10.0', 'A-1.10.0-hub.zip'),
		release('v2.0.0', 'A-Setup-2.0.0.exe'),
		release('v3.0.0', 'A-3.0.0-hub.zip', { prerelease: true })
	]);
	assert.equal(picked.version, '1.10.0');
	assert.equal(picked.sha256, 'a'.repeat(64));
	assert.equal(pickRelease([]), null);
});

test('a download with another checksum is refused', async () => {
	const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-')), 'x.zip');
	const github = new GitHub({ fetch: async () => new Response('hello') });
	const options = { signal: new AbortController().signal, onProgress() {} };
	const sha256 = createHash('sha256').update('hello').digest('hex');
	await github.download({ url: 'x', size: 5, sha256 }, file, options);
	assert.equal(fs.readFileSync(file, 'utf8'), 'hello');
	await assert.rejects(
		github.download({ url: 'x', size: 5, sha256: 'b'.repeat(64) }, file, options),
		/checksum/
	);
	await assert.rejects(
		github.download({ url: 'x', size: 5, sha256: null }, file, options),
		/checksum/
	);
	fs.rmSync(path.dirname(file), { recursive: true });
});

test('a panel keeps only valid items', () => {
	const key = { id: 'k', label: 'K', value: { vk: 84, mods: 0, label: 'T' } };
	const panel = parsePanel({
		status: 'Ready',
		badge: 'yes',
		items: [
			{ type: 'toggle', id: 'a', label: 'A', value: true, extra: 1 },
			{ type: 'keys', label: 'Keys', keys: [key] },
			{ type: 'keys', label: 'Keys', keys: [{ ...key, value: null }] },
			{ type: 'number', id: 'n', label: 'N', value: '1', min: 0, max: 2 },
			{ type: 'action', id: 'bad id"]', label: 'A' },
			{ type: 'action', id: 'x' },
			{ type: 'later', id: 'x', label: 'X' },
			null
		]
	});
	assert.equal(panel.badge, false);
	assert.deepEqual(panel.items, [
		{ type: 'toggle', id: 'a', label: 'A', hint: '', value: true },
		{ type: 'keys', label: 'Keys', hint: '', keys: [key] }
	]);
	assert.deepEqual(parsePanel(null).items, []);
});

test('an app connects, shows its settings and gets the changes', { timeout: 20000 }, async () => {
	const pipe = `\\\\.\\pipe\\lol-hub-test-${process.pid}`;
	const links = new Links({ pipe, isKnown: (id) => id === 'my-app' });
	const net = require('node:net');
	const { once } = require('node:events');
	const stranger = net.connect(pipe);
	stranger.write('{"type":"hello","app":"other"}\n{"type":"panel","panel":{"status":"x"}}\n');
	const app = net.connect(pipe);
	app.write('not json\n{"type":"hello","app":"my-app"}\n{"type":"panel","panel":{"sta');
	app.write('tus":"Ready"}}\n');
	await once(links, 'change');
	assert.equal(links.panel('my-app').status, 'Ready');
	assert.equal(links.panel('other'), null);
	links.set('my-app', 'a', false);
	const [data] = await once(app, 'data');
	assert.deepEqual(JSON.parse(String(data)), { type: 'set', id: 'a', value: false });
	app.destroy();
	await once(links, 'change');
	assert.equal(links.panel('my-app'), null);
	assert.throws(() => links.set('my-app', 'a', true), /not connected/);
	stranger.destroy();
	links.server.close();
});
