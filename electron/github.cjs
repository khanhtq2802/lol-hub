// Reads the releases of the apps on GitHub and downloads their packages
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { compareVersions } = require('./manifest.cjs');

const PACKAGE = /-hub\.zip$/i;
const REQUEST_TIMEOUT = 20000;
// a download is given up when nothing arrives for this long
const STALL_TIMEOUT = 60000;

/**
 * The newest stable release that has a file with this name.
 * @param {any[]} releases as the GitHub API lists them
 * @param {RegExp} pattern
 */
function pickRelease(releases, pattern = PACKAGE) {
	const found = [];
	for (const release of Array.isArray(releases) ? releases : []) {
		if (release.draft || release.prerelease) continue;
		const asset = release.assets?.find((a) => pattern.test(a.name) && a.state !== 'starter');
		if (!asset) continue;
		found.push({
			version: String(release.tag_name).replace(/^v/i, ''),
			url: asset.browser_download_url,
			size: asset.size,
			sha256: /^sha256:([0-9a-f]{64})$/i.exec(asset.digest ?? '')?.[1].toLowerCase() ?? null
		});
	}
	return found.sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

class GitHub {
	/** @param {{ fetch: typeof fetch, api?: string, raw?: string }} options */
	constructor({ fetch, api, raw }) {
		this.fetch = fetch;
		this.api = api ?? 'https://api.github.com';
		this.raw = raw ?? 'https://raw.githubusercontent.com';
	}

	async get(url, headers) {
		let res;
		try {
			res = await this.fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
		} catch {
			throw new Error("Can't reach GitHub, check your internet connection");
		}
		if (res.ok) return res;
		if (res.status === 403 || res.status === 429) {
			throw new Error('GitHub limits how often it can be asked, try again in an hour');
		}
		throw Object.assign(new Error(`GitHub answered ${res.status}`), { status: res.status });
	}

	/** @returns the newest release with a hub package, null when there is none */
	async latest(repo, pattern) {
		try {
			const res = await this.get(`${this.api}/repos/${repo}/releases?per_page=30`, {
				accept: 'application/vnd.github+json'
			});
			return pickRelease(await res.json(), pattern);
		} catch (error) {
			if (error.status === 404) return null;
			throw error;
		}
	}

	async manifest(repo) {
		let res;
		try {
			res = await this.get(`${this.raw}/${repo}/HEAD/hub-app.json`);
		} catch (error) {
			if (error.status === 404) {
				throw new Error(`${repo} is not a public repository with a hub-app.json file`);
			}
			throw error;
		}
		try {
			return JSON.parse((await res.text()).replace(/^\uFEFF/, ''));
		} catch {
			throw new Error(`The hub-app.json of ${repo} is not valid JSON`);
		}
	}

	/**
	 * Downloads a release file and checks it against the SHA-256 GitHub publishes for it.
	 * @param {{ url: string, size: number, sha256: string | null }} release
	 * @param {string} file
	 * @param {{ signal: AbortSignal, onProgress: (ratio: number) => void }} options
	 */
	async download(release, file, { signal, onProgress }) {
		if (!release.sha256) throw new Error('GitHub has no checksum for this file, not installing it');
		const stall = new AbortController();
		let timer = null;
		const alive = () => {
			clearTimeout(timer);
			timer = setTimeout(() => stall.abort(), STALL_TIMEOUT);
		};
		const hash = createHash('sha256');
		let received = 0;
		try {
			alive();
			const anySignal = AbortSignal.any([signal, stall.signal]);
			const res = await this.fetch(release.url, { signal: anySignal });
			if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
			await pipeline(
				Readable.fromWeb(res.body),
				new Transform({
					transform(chunk, _encoding, done) {
						alive();
						hash.update(chunk);
						received += chunk.length;
						onProgress(release.size ? Math.min(received / release.size, 1) : 0);
						done(null, chunk);
					}
				}),
				fs.createWriteStream(file),
				{ signal: anySignal }
			);
		} catch (error) {
			if (signal.aborted) throw new Error('Download cancelled');
			throw new Error(
				`Download failed: ${stall.signal.aborted ? 'no data received' : error.message}`
			);
		} finally {
			clearTimeout(timer);
		}
		if (hash.digest('hex') !== release.sha256) {
			throw new Error('The downloaded file is damaged (wrong checksum), try again');
		}
	}
}

module.exports = { GitHub, pickRelease };
