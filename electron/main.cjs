const {
	app,
	BrowserWindow,
	Menu,
	Notification,
	Tray,
	dialog,
	ipcMain,
	net,
	shell
} = require('electron');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { AppManager, ForeignCopyError } = require('./appManager.cjs');
const { GitHub } = require('./github.cjs');
const { Links } = require('./links.cjs');
const { compareVersions, parseRepo } = require('./manifest.cjs');
const { moveEntry, opensAtLogin, setOpenAtLogin } = require('./startup.cjs');
const { Store } = require('./store.cjs');
const { spawnDetached } = require('./system.cjs');
const { createTrayIcons } = require('./trayIcon.cjs');

const APP_NAME = 'LOL Hub';
const HUB_REPO = 'khanhtq2802/lol-hub';
const HUB_SETUP = /^LOL-Hub-Setup-.*\.exe$/i;
const ICON = path.join(__dirname, '..', 'static', 'desktop-icon.ico');
const CATALOG_DIR = path.join(__dirname, '..', 'catalog');
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;
// a server that stands in for GitHub in tests, never in the packaged app
const TEST_SERVER = app.isPackaged ? undefined : process.env.LOL_HUB_TEST_SERVER;

// The apps take hundreds of MB, keep them out of the roaming profile
const OWN_DATA_DIR = app.commandLine.hasSwitch('user-data-dir');
if (!OWN_DATA_DIR && process.env.LOCALAPPDATA) {
	app.setPath('userData', path.join(process.env.LOCALAPPDATA, 'lol-hub'));
}

/** @type {BrowserWindow | null} */
let win = null;
/** @type {Tray | null} */
let tray = null;
/** @type {Store} */
let store;
/** @type {GitHub} */
let github;
/** @type {AppManager} */
let manager;
/** @type {Links} */
let links;
/** @type {ReturnType<typeof createTrayIcons>} */
let icons;
// the app whose settings the window has to open, count tells one request from the next
let opened = { app: null, count: 0 };

const hub = {
	openAtLogin: false,
	checking: false,
	/** @type {import('./appManager.cjs').Release | null} */
	latest: null,
	busy: null,
	progress: null,
	error: null
};
// 'running' -> 'closing' (waits for the apps) -> 'closed'
let phase = 'running';
// versions the user was already told about
const announced = new Set();

/** The apps as the manager lists them, with what they show in the hub */
function listApps() {
	return manager
		.list()
		.map((item) => ({ ...item, panel: item.running ? links.panel(item.id) : null }));
}

function state() {
	return {
		opened,
		hub: {
			version: app.getVersion(),
			packaged: app.isPackaged,
			openAtLogin: hub.openAtLogin,
			checking: hub.checking,
			update:
				hub.latest && compareVersions(hub.latest.version, app.getVersion()) > 0
					? hub.latest.version
					: null,
			busy: phase === 'running' ? hub.busy : 'Closing the apps',
			progress: hub.progress,
			error: hub.error
		},
		apps: listApps().map(({ iconFile, ...item }) => {
			const file = [iconFile, path.join(CATALOG_DIR, `${item.id}.svg`)].find(
				(f) => f && fs.existsSync(f)
			);
			return { ...item, icon: file ? pathToFileURL(file).href : null };
		})
	};
}

function refresh() {
	if (win && !win.isDestroyed()) win.webContents.send('hub:state', state());
	updateTray();
}

function formatElapsed(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	const pad = (n) => String(n).padStart(2, '0');
	return s >= 3600
		? `${Math.floor(s / 3600)}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`
		: `${pad(Math.floor(s / 60))}:${pad(s % 60)}`;
}

let tooltip = '';
function updateTooltip() {
	if (!tray) return;
	const running = listApps().filter((item) => item.running);
	const lines = running.map(({ name, panel }) => {
		const elapsed = panel?.since ? ` ${formatElapsed(Date.now() - panel.since)}` : '';
		return `${name}: ${panel?.status || 'Running'}${elapsed}`;
	});
	const next =
		phase === 'running'
			? [APP_NAME, ...(lines.length ? lines : ['No app is running'])].join('\n')
			: `${APP_NAME} - closing the apps...`;
	if (next === tooltip) return;
	tooltip = next;
	// the most Windows shows
	tray.setToolTip(next.slice(0, 127));
}

/** What an app shows in the hub, as menu items. The rest of its settings is only in the window. */
function panelMenu({ id, panel }) {
	const set = (itemId, value) => {
		try {
			links.set(id, itemId, value);
		} catch {
			// it just closed
		}
		// Windows already changed the check mark, the answer of the app may be to leave it
		trayKey = '';
	};
	return (panel?.items ?? []).flatMap((item) => {
		if (item.type === 'action') return [{ label: item.label, click: () => set(item.id) }];
		if (item.type === 'toggle') {
			return [
				{
					label: item.label,
					type: 'checkbox',
					checked: item.value,
					click: () => set(item.id, !item.value)
				}
			];
		}
		if (item.type === 'choice' && item.options.length) {
			return [
				{
					label: item.label,
					submenu: item.options.map((option) => ({
						label: option.label,
						type: 'radio',
						checked: option.value === item.value,
						click: () => set(item.id, option.value)
					}))
				}
			];
		}
		return [];
	});
}

function appMenu(item) {
	const items = panelMenu(item);
	const status = item.running ? item.panel?.status || 'Running' : 'Not running';
	return {
		label: item.name + (item.update ? ' (update available)' : ''),
		submenu: [
			{ label: status, enabled: false },
			{
				label: 'Enabled',
				type: 'checkbox',
				checked: item.enabled,
				enabled: !item.busy && phase === 'running',
				click: () => {
					trayKey = '';
					manager
						.setEnabled(item.id, !item.enabled)
						// the window explains what is wrong and offers to solve it
						.catch(() => showWindow())
						.finally(refresh);
				}
			},
			{ type: 'separator' },
			...items,
			...(items.length ? [{ type: 'separator' }] : []),
			{ label: 'Settings...', click: () => openApp(item.id) }
		]
	};
}

let trayKey = '';
function updateTray() {
	if (!tray) return;
	updateTooltip();
	const apps = listApps().filter((item) => item.installed);
	// rebuilding the menu closes it, so not on every step of a download
	const key = JSON.stringify([
		phase,
		hub.openAtLogin,
		apps.map((item) => [
			item.name,
			item.enabled,
			item.running,
			!!item.busy,
			item.update,
			item.panel && { ...item.panel, since: null }
		])
	]);
	if (key === trayKey) return;
	trayKey = key;
	tray.setImage(apps.some((item) => item.panel?.badge) ? icons.badge : icons.idle);
	tray.setContextMenu(
		Menu.buildFromTemplate([
			{ label: `Open ${APP_NAME}`, click: showWindow },
			{ type: 'separator' },
			...apps.map(appMenu),
			...(apps.length ? [{ type: 'separator' }] : []),
			{
				label: 'Start with Windows',
				type: 'checkbox',
				checked: hub.openAtLogin,
				enabled: app.isPackaged,
				click: (item) => changeOpenAtLogin(item.checked)
			},
			{ label: 'Quit and close the apps', enabled: phase === 'running', click: () => app.quit() }
		])
	);
}

/** Opens the window with the settings of this app */
function openApp(id) {
	opened = { app: id, count: opened.count + 1 };
	showWindow();
	refresh();
}

function showWindow() {
	if (win && !win.isDestroyed()) {
		if (win.isMinimized()) win.restore();
		win.show();
		win.focus();
		return;
	}
	win = new BrowserWindow({
		width: 760,
		height: 600,
		minWidth: 560,
		minHeight: 400,
		title: APP_NAME,
		icon: ICON,
		backgroundColor: '#12181f',
		autoHideMenuBar: true,
		webPreferences: { preload: path.join(__dirname, 'preload.cjs') }
	});
	win.removeMenu();
	// the hub keeps running in the tray, without the memory of the window
	win.on('closed', () => (win = null));
	win.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith('https://github.com/')) shell.openExternal(url);
		return { action: 'deny' };
	});
	win.webContents.on('will-navigate', (event) => event.preventDefault());
	win.loadFile(path.join(__dirname, '..', 'ui', 'index.html'));
}

async function changeOpenAtLogin(openAtLogin) {
	if (app.isPackaged) setOpenAtLogin(openAtLogin);
	hub.openAtLogin = app.isPackaged && (await opensAtLogin());
	trayKey = '';
	refresh();
}

function notifyUpdates() {
	const updates = manager.list().filter((item) => item.update);
	const { hub: self } = state();
	if (self.update) updates.push({ id: 'hub', name: APP_NAME, latest: self.update });
	const fresh = updates.filter((item) => !announced.has(`${item.id} ${item.latest}`));
	if (!fresh.length) return;
	for (const item of fresh) announced.add(`${item.id} ${item.latest}`);
	if (win?.isFocused() || !Notification.isSupported()) return;
	const notification = new Notification({
		title: 'Update available',
		body: fresh.map((item) => `${item.name} ${item.latest}`).join('\n'),
		icon: ICON
	});
	notification.on('click', showWindow);
	notification.show();
}

async function checkUpdates() {
	if (hub.checking) return;
	hub.checking = true;
	hub.error = null;
	refresh();
	try {
		await Promise.all([
			manager.checkUpdates(),
			github.latest(HUB_REPO, HUB_SETUP).then((latest) => (hub.latest = latest))
		]);
	} catch (error) {
		hub.error = error.message;
	} finally {
		hub.checking = false;
		refresh();
	}
	notifyUpdates();
}

/** Runs the setup of the new version. The apps keep running, the new hub finds them. */
async function updateHub() {
	if (!hub.latest || hub.busy) return;
	if (!app.isPackaged) throw new Error('Only the installed hub can update itself');
	hub.busy = 'Downloading';
	hub.error = null;
	refresh();
	const file = path.join(app.getPath('temp'), `LOL-Hub-Setup-${process.pid}.exe`);
	try {
		let shown = 0;
		await github.download(hub.latest, file, {
			signal: manager.abort.signal,
			onProgress: (ratio) => {
				hub.progress = ratio;
				if (Date.now() - shown < 100) return;
				shown = Date.now();
				refresh();
			}
		});
		// an app that is being installed would be left half done
		await Promise.all([...manager.entries.values()].map((entry) => entry.task));
		const setup = spawnDetached(file, ['--updated', '/S', '--force-run']);
		await new Promise((resolve, reject) => {
			setup.once('spawn', resolve);
			setup.once('error', reject);
		});
		setup.unref();
		phase = 'closed';
		app.quit();
	} catch (error) {
		hub.busy = null;
		hub.progress = null;
		throw error;
	}
}

/** What replacing the other copy of an app will do, in words */
function otherCopyLines(found) {
	const lines = [];
	if (found.running.length) lines.push(`Close the running copy: ${found.running[0].path}`);
	if (found.uninstall)
		lines.push(`Uninstall the standalone version ${found.uninstall.version ?? ''}`);
	if (found.startup) lines.push('Remove its own "Start with Windows" entry, the hub starts it now');
	if (found.running.length) lines.push('A match it is recording or timing right now is cut off.');
	lines.push('Its settings are kept.');
	return lines;
}

// Each returns nothing, or { confirm } to ask the user first: the window then runs it again with
// confirmed set.
const actions = {
	checkUpdates,
	updateHub,
	setOpenAtLogin: ({ value }) => changeOpenAtLogin(!!value),

	async install({ id, confirmed }) {
		if (!confirmed && !store.data.apps[id]) {
			const found = await manager.findOtherCopy(id);
			if (found) {
				const { name } = manager.entry(id).manifest;
				return {
					confirm: {
						title: `Replace the ${name} already on this computer?`,
						lines: otherCopyLines(found),
						action: 'Replace and install'
					}
				};
			}
		}
		await manager.install(id);
	},

	setEnabled: ({ id, value }) => offerReplace(id, () => manager.setEnabled(id, !!value)),
	start: ({ id }) => offerReplace(id, () => manager.start(id)),
	replaceOtherCopy: ({ id }) => manager.replaceOtherCopy(id),
	stop: ({ id }) => manager.stop(id),
	setItem: ({ id, item, value }) => links.set(id, item, value),

	async chooseFolder({ id, item, value }) {
		const { canceled, filePaths } = await dialog.showOpenDialog(win, {
			defaultPath: value,
			properties: ['openDirectory', 'createDirectory']
		});
		if (!canceled && filePaths[0]) links.set(id, item, filePaths[0]);
	},

	async uninstall({ id, confirmed }) {
		const { name } = manager.entry(id).manifest;
		if (!confirmed) {
			return {
				confirm: {
					title: `Uninstall ${name}?`,
					lines: ['It is closed and removed.', 'Its settings and the files it made are kept.'],
					action: 'Uninstall'
				}
			};
		}
		await manager.uninstall(id);
	},

	async addApp({ repo: input, confirmed }) {
		const repo = parseRepo(input);
		if (!repo) throw new Error('Type a GitHub repository, like owner/name');
		const manifest = await manager.fetchCustom(repo);
		if (!confirmed) {
			return {
				confirm: {
					title: `Add ${manifest.name}?`,
					lines: [
						manifest.description,
						`From github.com/${repo}. Its programs run on your computer with your rights: only add it if you trust its author.`
					],
					action: 'Add'
				}
			};
		}
		manager.addCustom(manifest);
	},
	removeApp: ({ id }) => manager.removeCustom(id)
};

async function offerReplace(id, task) {
	try {
		await task();
	} catch (error) {
		const found = error instanceof ForeignCopyError && (await manager.findOtherCopy(id));
		if (!found) throw error;
		return {
			confirm: {
				title: `Another copy of ${manager.entry(id).manifest.name} is running`,
				lines: otherCopyLines(found),
				action: 'Replace and start',
				run: 'replaceOtherCopy'
			}
		};
	}
}

/** The uninstaller runs this: nothing of the apps may stay behind */
async function removeEverything() {
	setOpenAtLogin(false);
	// adopts the running ones, to be able to close them
	for (const record of Object.values(store.data.apps)) record.enabled = false;
	await manager.startEnabled();
	for (const id of Object.keys(store.data.apps)) await manager.uninstall(id).catch(() => {});
}

async function main() {
	app.setAppUserModelId(app.isPackaged ? 'com.lolhub.app' : APP_NAME);
	if (process.argv.includes('--make-icon')) {
		await require('./makeIcon.cjs').makeIcon();
		app.exit();
		return;
	}

	const dataDir = app.getPath('userData');
	fs.mkdirSync(dataDir, { recursive: true });
	store = new Store(path.join(dataDir, 'hub.json'));
	github = new GitHub({
		fetch: (url, options) => net.fetch(url, options),
		...(TEST_SERVER && { api: `${TEST_SERVER}/api`, raw: `${TEST_SERVER}/raw` })
	});
	// the same after a restart, so the apps that keep running find the hub again
	const dataId = createHash('sha256').update(dataDir.toLowerCase()).digest('hex').slice(0, 16);
	const pipe = `\\\\.\\pipe\\lol-hub-${dataId}`;
	manager = new AppManager({
		pipe,
		catalog: JSON.parse(fs.readFileSync(path.join(CATALOG_DIR, 'catalog.json'), 'utf8')),
		store,
		github,
		appsDir: path.join(dataDir, 'apps')
	});

	if (process.argv.includes('--uninstall-apps')) {
		await removeEverything().catch(() => {});
		app.exit();
		return;
	}

	links = new Links({ pipe, isKnown: (id) => manager.entries.has(id) });
	links.on('change', refresh);
	links.on('open', openApp);
	manager.on('change', refresh);
	ipcMain.handle('hub:state', state);
	ipcMain.handle('hub:run', async (_event, name, payload) => {
		try {
			if (!Object.hasOwn(actions, name)) throw new Error('Unknown action');
			return (await actions[name](payload ?? {})) ?? {};
		} catch (error) {
			if (name === 'updateHub') hub.error = error.message;
			refresh();
			return { error: error.message };
		}
	});

	icons = createTrayIcons(ICON);
	tray = new Tray(icons.idle);
	setInterval(updateTooltip, 1000);
	tray.on('click', showWindow);
	if (!process.argv.includes('--hidden')) showWindow();

	if (app.isPackaged && !OWN_DATA_DIR) await moveEntry();
	// turned on the first time the hub runs, like the apps did before
	const firstRun = app.isPackaged && !store.data.startupInitialized;
	if (firstRun) {
		store.data.startupInitialized = true;
		store.save();
	}
	await (firstRun ? changeOpenAtLogin(true) : opensAtLogin().then((on) => (hub.openAtLogin = on)));
	refresh();

	await manager.startEnabled();
	checkUpdates();
	setInterval(checkUpdates, CHECK_INTERVAL);
}

if (!app.requestSingleInstanceLock()) {
	app.quit();
} else {
	app.on('second-instance', (_event, argv) => {
		if (manager && !argv.includes('--hidden')) showWindow();
	});
	app.on('before-quit', (event) => {
		if (phase === 'closed' || !manager) return;
		event.preventDefault();
		if (phase === 'closing') return;
		phase = 'closing';
		refresh();
		manager.shutdown().finally(() => {
			phase = 'closed';
			app.quit();
		});
	});
	// keeps running in the tray
	app.on('window-all-closed', () => {});
	app.whenReady().then(main);
}
