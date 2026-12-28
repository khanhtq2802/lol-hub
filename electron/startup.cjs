// Start with Windows: the only startup entry, the apps are started by the hub
const { app } = require('electron');
const { APPROVED_KEY, RUN_KEY, readRegistry } = require('./system.cjs');

// the exe is the stock electron.exe, so name the entry explicitly (else "electron.app.Electron")
const ENTRY = { path: process.execPath, args: ['--hidden'], name: 'LOL Hub' };

// Read from the registry: app.getLoginItemSettings() fails to match an exe path with spaces
async function opensAtLogin() {
	const [command, approved] = await Promise.all([
		readRegistry(RUN_KEY, ENTRY.name),
		readRegistry(APPROVED_KEY, ENTRY.name)
	]);
	if (!command?.toLowerCase().includes(process.execPath.toLowerCase())) return false;
	// an odd first byte: turned off in Task Manager
	return !approved || parseInt(approved.slice(0, 2), 16) % 2 === 0;
}

function setOpenAtLogin(openAtLogin) {
	app.setLoginItemSettings({ ...ENTRY, openAtLogin, enabled: openAtLogin });
}

module.exports = { opensAtLogin, setOpenAtLogin };
