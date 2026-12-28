// Windows processes and registry entries
const { execFile, spawn } = require('node:child_process');
const path = require('node:path');

const SYSTEM32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
// where Task Manager and the Settings app keep what the user turned off
const APPROVED_KEY =
	'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const UNINSTALL_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @returns {Promise<string>} the output, rejects when the program fails */
function run(file, args, options = {}) {
	return new Promise((resolve, reject) => {
		execFile(
			file,
			args,
			{ windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options },
			(error, stdout, stderr) =>
				error ? reject(new Error(stderr?.trim() || error.message)) : resolve(stdout)
		);
	});
}

/** @returns {Promise<string | null>} */
async function readRegistry(key, name) {
	try {
		const out = await run(path.join(SYSTEM32, 'reg.exe'), ['query', key, '/v', name]);
		return /\sREG_\w+\s+(.*?)\r?$/m.exec(out)?.[1] ?? null;
	} catch {
		// no entry
		return null;
	}
}

async function deleteRegistry(key, name) {
	await run(path.join(SYSTEM32, 'reg.exe'), ['delete', key, '/v', name, '/f']);
}

const PROCESS_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$names = $env:HUB_PROCESS_NAMES -split '\\|'
$list = @(Get-CimInstance Win32_Process | Where-Object { $names -contains $_.Name } |
	ForEach-Object { @{ pid = $_.ProcessId; ppid = $_.ParentProcessId; path = $_.ExecutablePath } })
ConvertTo-Json -Compress -InputObject $list`;

/**
 * The main processes of the running programs with these exe names (Electron starts several
 * processes per app, the others are its children).
 * @param {string[]} names
 * @returns {Promise<{ pid: number, path: string }[]>}
 */
async function findProcesses(names) {
	if (!names.length) return [];
	const out = await run(
		path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
		['-NoProfile', '-NonInteractive', '-Command', PROCESS_SCRIPT],
		{ env: { ...process.env, HUB_PROCESS_NAMES: names.join('|') }, timeout: 30000 }
	);
	const all = JSON.parse(out.trim() || '[]').filter((p) => p.path);
	return all.filter((p) => !all.some((o) => o.pid === p.ppid && o.path === p.path));
}

function isAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return error.code === 'EPERM';
	}
}

/** @returns {Promise<boolean>} false when it is still running after the timeout */
async function waitForExit(pid, timeout) {
	const end = Date.now() + timeout;
	while (isAlive(pid)) {
		if (Date.now() > end) return false;
		await sleep(150);
	}
	return true;
}

/** Ends a process and its children */
async function killTree(pid) {
	await run(path.join(SYSTEM32, 'taskkill.exe'), ['/PID', String(pid), '/T', '/F']).catch(() => {});
	if (!(await waitForExit(pid, 5000))) throw new Error('Windows could not close the running app');
}

/** @param {Record<string, string>} [options.env] added to the environment of the hub */
function spawnDetached(file, args, { env: extra, ...options } = {}) {
	const env = { ...process.env, ...extra };
	// set by editors like VS Code, would make an Electron app run as plain Node
	delete env.ELECTRON_RUN_AS_NODE;
	return spawn(file, args, { detached: true, stdio: 'ignore', env, ...options });
}

/** Unpacks a zip with the tar.exe of Windows, which refuses paths that leave the folder */
async function unzip(file, dir) {
	await run(path.join(SYSTEM32, 'tar.exe'), ['-xf', file, '-C', dir]);
}

module.exports = {
	APPROVED_KEY,
	RUN_KEY,
	UNINSTALL_KEY,
	deleteRegistry,
	findProcesses,
	isAlive,
	killTree,
	readRegistry,
	sleep,
	spawnDetached,
	unzip,
	waitForExit
};
