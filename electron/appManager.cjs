// Installs, updates, removes, starts and stops the apps
const { EventEmitter } = require('node:events');
const path = require('node:path');
const system = require('./system.cjs');
const { compareVersions, parseManifest } = require('./manifest.cjs');

// Electron's own fs treats the .asar files inside the apps as folders, which breaks moving and
// deleting them
const fs = (() => {
	try {
		return require('original-fs');
	} catch {
		return require('node:fs');
	}
})();

// an app that closes this soon after its start did not start
const EARLY_EXIT = 4000;
// the helper processes of a closed app can hold its folder a little longer
const FOLDER_BUSY_TIMEOUT = 15000;
const LEGACY_UNINSTALL_TIMEOUT = 120000;

const isInside = (file, dir) => file.toLowerCase().startsWith(dir.toLowerCase() + path.sep);

/** Another copy of the app, not the one of the hub, is running */
class ForeignCopyError extends Error {}

/**
 * @typedef {{ version: string, url: string, size: number, sha256: string | null }} Release
 * @typedef {{
 *   manifest: ReturnType<typeof parseManifest>,
 *   builtIn: boolean,
 *   pid: number | null,
 *   busy: string | null,
 *   progress: number | null,
 *   task: Promise<any> | null,
 *   latest: Release | null,
 *   checked: boolean,
 *   error: string | null
 * }} Entry
 */

class AppManager extends EventEmitter {
	/**
	 * @param {{ catalog: any[], store: import('./store.cjs').Store, github: import('./github.cjs').GitHub, appsDir: string, pipe?: string }} options
	 * pipe: where the apps connect to the hub, see links.cjs
	 */
	constructor({ catalog, store, github, appsDir, pipe }) {
		super();
		this.store = store;
		this.github = github;
		this.appsDir = appsDir;
		this.pipe = pipe;
		this.abort = new AbortController();
		/** @type {Map<string, Entry>} */
		this.entries = new Map();
		fs.mkdirSync(appsDir, { recursive: true });

		for (const raw of catalog) this.addEntry(parseManifest(raw, { trusted: true }), true);
		for (const raw of store.data.custom) {
			try {
				const manifest = parseManifest(raw);
				if (!this.entries.has(manifest.id)) this.addEntry(manifest, false);
			} catch {
				// written by a newer version of the hub
			}
		}
		for (const id of this.entries.keys()) this.recover(id);
	}

	/** @returns {Entry} */
	addEntry(manifest, builtIn) {
		const entry = {
			manifest,
			builtIn,
			pid: null,
			busy: null,
			progress: null,
			task: null,
			latest: null,
			checked: false,
			error: null
		};
		this.entries.set(manifest.id, entry);
		return entry;
	}

	entry(id) {
		const entry = this.entries.get(id);
		if (!entry) throw new Error('Unknown app');
		return entry;
	}

	dir(id) {
		return path.join(this.appsDir, id);
	}
	stagingDir(id) {
		return path.join(this.appsDir, `.new-${id}`);
	}
	backupDir(id) {
		return path.join(this.appsDir, `.old-${id}`);
	}

	/** Finishes or undoes an install that was cut off, e.g. by a power cut */
	recover(id) {
		const record = this.store.data.apps[id];
		try {
			if (record && !fs.existsSync(this.dir(id)) && fs.existsSync(this.backupDir(id))) {
				fs.renameSync(this.backupDir(id), this.dir(id));
			}
			if (record) this.readInstalledManifest(id);
		} catch {
			// not usable, shown as not installed
			delete this.store.data.apps[id];
			this.store.save();
		}
		this.removeDir(this.stagingDir(id)).catch(() => {});
		this.removeDir(this.backupDir(id)).catch(() => {});
		fs.rm(path.join(this.appsDir, `.${id}.zip`), { force: true }, () => {});
	}

	/** The package has the manifest of its version, e.g. when an update renames the exe */
	readInstalledManifest(id, dir = this.dir(id)) {
		const entry = this.entry(id);
		const file = path.join(dir, 'hub-app.json');
		if (!fs.existsSync(file)) throw new Error('The package has no hub-app.json');
		const manifest = parseManifest(JSON.parse(fs.readFileSync(file, 'utf8')));
		if (manifest.id !== id) throw new Error(`The package is of another app (${manifest.id})`);
		if (!fs.existsSync(path.join(dir, manifest.exe))) {
			throw new Error(`The package has no ${manifest.exe}`);
		}
		// where updates come from and what counts as an older copy is not up to the package
		const { repo, legacy } = entry.manifest;
		if (dir === this.dir(id)) entry.manifest = { ...manifest, repo, legacy };
		return manifest;
	}

	async removeDir(dir) {
		await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
	}

	async move(from, to) {
		const end = Date.now() + FOLDER_BUSY_TIMEOUT;
		for (;;) {
			try {
				return await fs.promises.rename(from, to);
			} catch (error) {
				if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || Date.now() > end) throw error;
				await system.sleep(300);
			}
		}
	}

	/** One operation at a time per app. A failure is kept to be shown, and thrown. */
	run(id, busy, task) {
		const entry = this.entry(id);
		if (entry.busy) throw new Error(`${entry.manifest.name} is busy`);
		if (this.abort.signal.aborted) throw new Error('The hub is closing');
		entry.busy = busy;
		entry.error = null;
		const promise = (async () => {
			try {
				return await task(entry);
			} catch (error) {
				if (!(error instanceof ForeignCopyError)) entry.error = error.message;
				throw error;
			} finally {
				entry.busy = null;
				entry.progress = null;
				this.emit('change');
			}
		})();
		entry.task = promise.catch(() => {});
		this.emit('change');
		return promise;
	}

	setBusy(entry, busy) {
		entry.busy = busy;
		entry.progress = null;
		this.emit('change');
	}

	// ---- starting and stopping

	exeOf(entry) {
		return path.join(this.dir(entry.manifest.id), entry.manifest.exe);
	}

	track(entry, pid) {
		entry.pid = pid;
		const poll = async () => {
			while (entry.pid === pid && system.isAlive(pid)) await system.sleep(1000);
			if (entry.pid !== pid) return;
			entry.pid = null;
			this.emit('change');
		};
		poll();
	}

	/**
	 * Starts the enabled apps, and finds the ones that still run from before the hub restarted
	 */
	async startEnabled() {
		const installed = [...this.entries.values()].filter(
			(entry) => this.store.data.apps[entry.manifest.id]
		);
		const processes = await system
			.findProcesses(installed.map((entry) => entry.manifest.exe))
			.catch(() => []);
		for (const entry of installed) {
			const { id } = entry.manifest;
			const own = processes.find((p) => isInside(p.path, this.dir(id)));
			if (own) this.track(entry, own.pid);
		}
		this.emit('change');
		await Promise.all(
			installed
				.filter((entry) => this.store.data.apps[entry.manifest.id].enabled && !entry.pid)
				.map((entry) =>
					this.run(entry.manifest.id, 'Starting', () => this.launch(entry, processes)).catch(
						(error) => {
							if (error instanceof ForeignCopyError) entry.error = error.message;
							this.emit('change');
						}
					)
				)
		);
	}

	async launch(entry, processes) {
		if (entry.pid && system.isAlive(entry.pid)) return;
		const { id, name, exe, args } = entry.manifest;
		if (!this.store.data.apps[id]) throw new Error(`${name} is not installed`);
		const running = (processes ?? (await system.findProcesses([exe]))).filter(
			(p) => path.basename(p.path).toLowerCase() === exe.toLowerCase()
		);
		const own = running.find((p) => isInside(p.path, this.dir(id)));
		if (own) return this.track(entry, own.pid);
		if (running.length) {
			throw new ForeignCopyError(`Another copy is running, not from the hub: ${running[0].path}`);
		}

		// not in the folder of the app: that would keep it from being replaced by an update
		const child = system.spawnDetached(this.exeOf(entry), args, {
			cwd: this.appsDir,
			env: this.pipe ? { LOL_HUB_PIPE: this.pipe, LOL_HUB_APP: id } : {}
		});
		await new Promise((resolve, reject) => {
			child.once('spawn', resolve);
			child.once('error', (error) => reject(new Error(`Can't start ${name}: ${error.message}`)));
		});
		child.unref();
		entry.pid = child.pid;
		const exitCode = await Promise.race([
			new Promise((resolve) => child.once('exit', (code) => resolve(code ?? -1))),
			system.sleep(EARLY_EXIT).then(() => null)
		]);
		if (exitCode !== null) {
			entry.pid = null;
			throw new Error(`${name} closed right after its start (code ${exitCode})`);
		}
		this.track(entry, child.pid);
	}

	/** Asks the app to close (see the README, `--hub-quit`), and ends it when it doesn't in time */
	async close(entry) {
		const { pid } = entry;
		if (!pid || !system.isAlive(pid)) {
			entry.pid = null;
			return;
		}
		const { args, quitTimeoutSeconds } = entry.manifest;
		const messenger = system.spawnDetached(this.exeOf(entry), [...args, '--hub-quit'], {
			cwd: this.appsDir
		});
		messenger.on('error', () => {});
		messenger.unref();
		if (!(await system.waitForExit(pid, quitTimeoutSeconds * 1000))) await system.killTree(pid);
		// an app that ignores --hub-quit may have started a second time instead
		if (messenger.pid && !(await system.waitForExit(messenger.pid, 5000))) {
			await system.killTree(messenger.pid);
		}
		entry.pid = null;
		this.emit('change');
	}

	start(id) {
		return this.run(id, 'Starting', (entry) => this.launch(entry));
	}

	stop(id) {
		return this.run(id, 'Closing', (entry) => this.close(entry));
	}

	/** An enabled app starts with the hub. Turning it on or off also starts or closes it now. */
	setEnabled(id, enabled) {
		return this.run(id, enabled ? 'Starting' : 'Closing', async (entry) => {
			const record = this.store.data.apps[id];
			if (!record) throw new Error(`${entry.manifest.name} is not installed`);
			record.enabled = enabled;
			this.store.save();
			await (enabled ? this.launch(entry) : this.close(entry));
		});
	}

	/** Closes every app, for when the hub quits */
	async shutdown() {
		this.abort.abort();
		await Promise.all(
			[...this.entries.values()].map(async (entry) => {
				await entry.task;
				entry.busy = 'Closing';
				this.emit('change');
				await this.close(entry).catch(() => {});
			})
		);
	}

	// ---- standalone copies from before the hub

	/**
	 * What is on this computer of an older copy of the app that would get in the way of this one
	 * @returns {Promise<{ running: { pid: number, path: string }[], startup: string | null, uninstall: { command: string, version: string | null } | null } | null>}
	 */
	async findOtherCopy(id) {
		const { exe, legacy } = this.entry(id).manifest;
		const uninstallKey = legacy?.uninstallKey && `${system.UNINSTALL_KEY}\\${legacy.uninstallKey}`;
		const [processes, startup, command, version] = await Promise.all([
			system.findProcesses([exe]),
			legacy?.startupEntry ? system.readRegistry(system.RUN_KEY, legacy.startupEntry) : null,
			uninstallKey ? system.readRegistry(uninstallKey, 'QuietUninstallString') : null,
			uninstallKey ? system.readRegistry(uninstallKey, 'DisplayVersion') : null
		]);
		const running = processes.filter((p) => !isInside(p.path, this.dir(id)));
		const uninstall = command ? { command, version } : null;
		return running.length || startup || uninstall ? { running, startup, uninstall } : null;
	}

	async removeOtherCopy(id) {
		const found = await this.findOtherCopy(id);
		if (!found) return;
		const { legacy } = this.entry(id).manifest;
		for (const { pid } of found.running) await system.killTree(pid);
		if (found.uninstall) {
			const [, exe, args] = /^"([^"]+)"\s*(.*)$/.exec(found.uninstall.command) ?? [];
			if (!exe) throw new Error("Can't read how to uninstall the standalone version");
			const child = system.spawnDetached(exe, args.split(/\s+/).filter(Boolean));
			await new Promise((resolve, reject) => {
				child.once('spawn', resolve);
				child.once('error', () =>
					reject(new Error('The uninstaller of the standalone version did not start'))
				);
			});
			// it goes on in a copy of itself, the registry entry is gone when it is done
			const key = `${system.UNINSTALL_KEY}\\${legacy.uninstallKey}`;
			const end = Date.now() + LEGACY_UNINSTALL_TIMEOUT;
			while (await system.readRegistry(key, 'QuietUninstallString')) {
				if (Date.now() > end) {
					throw new Error('The standalone version was not uninstalled, do it in Windows Settings');
				}
				await system.sleep(500);
			}
		}
		// its uninstaller may already have removed it
		if (found.startup && (await system.readRegistry(system.RUN_KEY, legacy.startupEntry))) {
			await system.deleteRegistry(system.RUN_KEY, legacy.startupEntry);
		}
	}

	/** Closes and removes the other copy, then starts the one of the hub */
	replaceOtherCopy(id) {
		return this.run(id, 'Starting', async (entry) => {
			await this.removeOtherCopy(id);
			await this.launch(entry);
		});
	}

	// ---- installing

	async checkUpdates() {
		await Promise.all(
			[...this.entries.values()].map(async (entry) => {
				try {
					entry.latest = await this.github.latest(entry.manifest.repo);
					entry.checked = true;
					if (entry.checkError && entry.error === entry.checkError) entry.error = null;
					entry.checkError = null;
				} catch (error) {
					entry.checkError = error.message;
					if (!entry.busy) entry.error = error.message;
				}
			})
		);
		this.emit('change');
	}

	hasUpdate(entry) {
		const record = this.store.data.apps[entry.manifest.id];
		return !!record && !!entry.latest && compareVersions(entry.latest.version, record.version) > 0;
	}

	/** Installs the latest version, or updates to it. A new app is enabled and started. */
	install(id) {
		return this.run(id, 'Downloading', async (entry) => {
			const release = await this.github.latest(entry.manifest.repo);
			entry.latest = release;
			entry.checked = true;
			if (!release) throw new Error('No release with a hub package yet');
			const zip = path.join(this.appsDir, `.${id}.zip`);
			const staging = this.stagingDir(id);
			try {
				let shown = 0;
				await this.github.download(release, zip, {
					signal: this.abort.signal,
					onProgress: (ratio) => {
						entry.progress = ratio;
						if (Date.now() - shown < 100) return;
						shown = Date.now();
						this.emit('change');
					}
				});
				this.setBusy(entry, 'Installing');
				await this.removeDir(staging);
				await fs.promises.mkdir(staging);
				await system.unzip(zip, staging);
				this.readInstalledManifest(id, staging);
				await this.swapIn(entry, release.version);
			} finally {
				await fs.promises.rm(zip, { force: true }).catch(() => {});
				await this.removeDir(staging).catch(() => {});
			}
		});
	}

	/** Replaces the installed version by the unpacked one, and brings it back when that fails */
	async swapIn(entry, version) {
		const { id } = entry.manifest;
		const { apps } = this.store.data;
		const previous = apps[id];
		if (!previous) await this.removeOtherCopy(id);
		const wasRunning = !!entry.pid;
		await this.close(entry);

		const backup = this.backupDir(id);
		await this.removeDir(backup);
		const hasOld = fs.existsSync(this.dir(id));
		try {
			if (hasOld) await this.move(this.dir(id), backup);
			await this.move(this.stagingDir(id), this.dir(id));
		} catch (error) {
			if (fs.existsSync(backup) && !fs.existsSync(this.dir(id))) {
				await this.move(backup, this.dir(id));
			}
			if (wasRunning) await this.launch(entry).catch(() => {});
			throw new Error(`Can't replace the files of the app: ${error.message}`);
		}
		this.readInstalledManifest(id);
		apps[id] = { version, enabled: previous?.enabled ?? true };
		this.store.save();
		await this.removeDir(backup).catch(() => {});

		if (previous ? wasRunning : true) {
			this.setBusy(entry, 'Starting');
			await this.launch(entry);
		}
	}

	/** The settings and files the app made stay */
	uninstall(id) {
		return this.run(id, 'Uninstalling', async (entry) => {
			await this.close(entry);
			// moved first, so a file in use can't leave half an app
			const backup = this.backupDir(id);
			await this.removeDir(backup);
			if (fs.existsSync(this.dir(id))) await this.move(this.dir(id), backup);
			delete this.store.data.apps[id];
			this.store.save();
			await this.removeDir(backup);
		});
	}

	// ---- apps the user adds

	async fetchCustom(repo) {
		const manifest = parseManifest(await this.github.manifest(repo));
		if (manifest.repo.toLowerCase() !== repo.toLowerCase()) {
			throw new Error(`The hub-app.json of ${repo} is of another repository (${manifest.repo})`);
		}
		if (this.entries.has(manifest.id)) throw new Error(`${manifest.name} is already in the hub`);
		return manifest;
	}

	addCustom(manifest) {
		if (this.entries.has(manifest.id)) throw new Error(`${manifest.name} is already in the hub`);
		this.addEntry(manifest, false);
		this.store.data.custom.push(manifest);
		this.store.save();
		this.emit('change');
		this.checkUpdates();
	}

	/** Takes an app the user added, and that is not installed, off the list */
	removeCustom(id) {
		const entry = this.entry(id);
		if (entry.builtIn || entry.busy || this.store.data.apps[id]) {
			throw new Error('Uninstall the app first');
		}
		this.entries.delete(id);
		this.store.data.custom = this.store.data.custom.filter((manifest) => manifest.id !== id);
		this.store.save();
		this.emit('change');
	}

	/** What the window and the tray menu show */
	list() {
		return [...this.entries.values()].map((entry) => {
			const { id, name, description, repo, icon } = entry.manifest;
			const record = this.store.data.apps[id];
			return {
				id,
				name,
				description,
				repo,
				iconFile: record && icon ? path.join(this.dir(id), icon) : null,
				builtIn: entry.builtIn,
				installed: record?.version ?? null,
				enabled: !!record?.enabled,
				running: !!entry.pid,
				latest: entry.latest?.version ?? null,
				checked: entry.checked,
				update: this.hasUpdate(entry),
				busy: entry.busy,
				progress: entry.progress,
				error: entry.error
			};
		});
	}
}

module.exports = { AppManager, ForeignCopyError };
