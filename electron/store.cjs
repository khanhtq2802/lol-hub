// What the hub remembers: the installed apps, which are enabled, and the apps the user added
const fs = require('node:fs');

class Store {
	constructor(file) {
		this.file = file;
		/** @type {{ apps: Record<string, { version: string, enabled: boolean }>, custom: any[], startupInitialized: boolean }} */
		this.data = { apps: {}, custom: [], startupInitialized: false };
		let text;
		try {
			text = fs.readFileSync(file, 'utf8');
		} catch {
			return; // first run
		}
		try {
			Object.assign(this.data, JSON.parse(text));
		} catch {
			// keep the unreadable file for inspection, start over
			fs.renameSync(file, `${file}.damaged`);
		}
	}

	save() {
		// a crash while writing must not lose the list of apps
		fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, '\t'));
		fs.renameSync(`${this.file}.tmp`, this.file);
	}
}

module.exports = { Store };
