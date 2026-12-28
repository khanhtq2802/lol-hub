// The description of an app: hub-app.json, in the root of its repository and of its package.
// @see README.md, "Make an app for the hub"

const SCHEMA = 1;
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]*\/(?!\.{1,2}$)[A-Za-z0-9._-]+$/;
const DEFAULT_QUIT_TIMEOUT = 20;

function text(value, name, max) {
	if (typeof value !== 'string' || !value.trim() || value.length > max) {
		throw new Error(`hub-app.json: "${name}" must be a text of 1 to ${max} characters`);
	}
	return value.trim();
}

/**
 * Checks a manifest and keeps only the known fields.
 * @param {any} raw
 * @param {{ trusted?: boolean }} [options] trusted: from the catalog of the hub, the only one that may
 * name the startup entry and uninstaller of an older standalone version
 */
function parseManifest(raw, { trusted = false } = {}) {
	if (!raw || typeof raw !== 'object') throw new Error('hub-app.json is not an object');
	if (raw.schema !== SCHEMA) {
		throw new Error(
			`hub-app.json: schema ${raw.schema} is not supported by this version of the hub`
		);
	}
	const id = text(raw.id, 'id', 50);
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) {
		throw new Error('hub-app.json: "id" may only have a-z, 0-9 and single dashes');
	}
	const repo = text(raw.repo, 'repo', 140);
	if (!REPO.test(repo)) throw new Error('hub-app.json: "repo" must be "owner/name"');
	const exe = text(raw.exe, 'exe', 100);
	if (!/^[^<>:"/\\|?*\x00-\x1f]+\.exe$/i.test(exe)) {
		throw new Error('hub-app.json: "exe" must be the name of an .exe in the root of the package');
	}
	const args = raw.args ?? [];
	if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
		throw new Error('hub-app.json: "args" must be a list of texts');
	}
	const icon = raw.icon === undefined ? null : text(raw.icon, 'icon', 200);
	if (icon && (!/^[\w. /-]+\.(svg|png|ico)$/i.test(icon) || /(^\/|\.\.)/.test(icon))) {
		throw new Error('hub-app.json: "icon" must be the relative path of an .svg, .png or .ico');
	}
	const timeout = raw.quitTimeoutSeconds ?? DEFAULT_QUIT_TIMEOUT;
	if (!Number.isFinite(timeout) || timeout < 1 || timeout > 600) {
		throw new Error('hub-app.json: "quitTimeoutSeconds" must be between 1 and 600');
	}
	return {
		schema: SCHEMA,
		id,
		name: text(raw.name, 'name', 60),
		description: text(raw.description, 'description', 300),
		repo,
		exe,
		args,
		icon,
		quitTimeoutSeconds: timeout,
		legacy: (trusted && raw.legacy) || null
	};
}

/** "owner/name" from that text or a GitHub address, or null */
function parseRepo(input) {
	const repo = String(input ?? '')
		.trim()
		.replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '')
		.replace(/[?#].*$/, '')
		.split('/')
		.slice(0, 2)
		.join('/')
		.replace(/\.git$/i, '');
	return REPO.test(repo) ? repo : null;
}

/** @returns {number} above 0 when a is newer than b */
function compareVersions(a, b) {
	const parts = (version) => (String(version).match(/\d+/g) ?? []).map(Number);
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < Math.max(x.length, y.length); i++) {
		const d = (x[i] ?? 0) - (y[i] ?? 0);
		if (d) return d;
	}
	return 0;
}

module.exports = { parseManifest, parseRepo, compareVersions };
