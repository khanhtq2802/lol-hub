// The apps connect here to show their status and settings in the hub, instead of in a tray icon of
// their own. The other side is hubLink.cjs in the apps.
const { EventEmitter } = require('node:events');
const net = require('node:net');

const RETRY_INTERVAL = 1000;
const MAX_MESSAGE = 256 * 1024;
const MAX_ITEMS = 100;

const text = (value, max = 200) => (typeof value === 'string' ? value.slice(0, max) : '');
const id = (value) => (typeof value === 'string' && /^[\w:.-]{1,60}$/.test(value) ? value : null);
const isKey = (key) => Number.isInteger(key?.vk) && Number.isInteger(key?.mods);
const parseKey = ({ vk, mods, label }) => ({ vk, mods, label: text(label, 40) });

/** @returns the item with only the known fields, null when it is not valid */
function parseItem(raw) {
	const item = { type: raw?.type, label: text(raw?.label), hint: text(raw?.hint) };
	if (!item.label) return null;
	if (item.type === 'text' || item.type === 'heading') return item;
	if (item.type === 'keys') {
		const keys = Array.isArray(raw.keys) ? raw.keys.slice(0, 6) : [];
		if (!keys.length || !keys.every((key) => id(key?.id) && isKey(key.value))) return null;
		return {
			...item,
			keys: keys.map((key) => ({
				id: key.id,
				label: text(key.label),
				value: parseKey(key.value)
			}))
		};
	}
	if (!id(raw.id)) return null;
	const { value } = raw;
	switch (item.type) {
		case 'action':
			return { ...item, id: raw.id };
		case 'toggle':
			return { ...item, id: raw.id, value: value === true };
		case 'number':
			if (![value, raw.min, raw.max].every(Number.isFinite)) return null;
			return { ...item, id: raw.id, value, min: raw.min, max: raw.max };
		case 'folder':
			return { ...item, id: raw.id, value: text(value, 1000) };
		case 'choice': {
			const options = Array.isArray(raw.options) ? raw.options.slice(0, MAX_ITEMS) : [];
			const valid = (v) => typeof v === 'string' || Number.isFinite(v);
			if (!options.every((option) => valid(option?.value))) return null;
			return {
				...item,
				id: raw.id,
				value,
				options: options.map((option) => ({ value: option.value, label: text(option.label) }))
			};
		}
		default:
			// of a newer version of the hub
			return null;
	}
}

function parsePanel(raw) {
	const items = Array.isArray(raw?.items) ? raw.items.slice(0, MAX_ITEMS) : [];
	return {
		status: text(raw?.status, 80),
		badge: raw?.badge === true,
		since: Number.isFinite(raw?.since) ? raw.since : null,
		items: items.map(parseItem).filter(Boolean)
	};
}

/** Emits 'change' when a panel changes, and 'open' with the app id when an app asks for its settings */
class Links extends EventEmitter {
	/** @param {{ pipe: string, isKnown: (app: string) => boolean }} options */
	constructor({ pipe, isKnown }) {
		super();
		this.pipe = pipe;
		this.isKnown = isKnown;
		/** @type {Map<string, { socket: net.Socket, panel: ReturnType<typeof parsePanel> | null }>} */
		this.apps = new Map();
		this.server = net.createServer((socket) => this.accept(socket));
		// the hub before this one may still be closing
		this.server.on('error', () => setTimeout(() => this.listen(), RETRY_INTERVAL));
		this.listen();
	}

	listen() {
		this.server.listen(this.pipe);
	}

	accept(socket) {
		/** @type {string | null} */
		let app = null;
		let buffer = '';
		socket.setEncoding('utf8');
		socket.on('error', () => {});
		socket.on('data', (chunk) => {
			const lines = (buffer + chunk).split('\n');
			buffer = lines.pop();
			if (buffer.length > MAX_MESSAGE) return socket.destroy();
			for (const line of lines) {
				let message;
				try {
					message = JSON.parse(line);
				} catch {
					continue;
				}
				if (message?.type === 'hello' && !app && this.isKnown(message.app)) {
					app = message.app;
					this.apps.get(app)?.socket.destroy();
					this.apps.set(app, { socket, panel: null });
				} else if (app && this.apps.get(app)?.socket === socket) {
					if (message?.type === 'panel') {
						this.apps.get(app).panel = parsePanel(message.panel);
						this.emit('change');
					} else if (message?.type === 'open') {
						this.emit('open', app);
					}
				}
			}
		});
		socket.on('close', () => {
			if (!app || this.apps.get(app)?.socket !== socket) return;
			this.apps.delete(app);
			this.emit('change');
		});
	}

	panel(app) {
		return this.apps.get(app)?.panel ?? null;
	}

	/** Tells the app that the user changed a setting or clicked an action */
	set(app, itemId, value) {
		const link = this.apps.get(app);
		if (!link) throw new Error('The app is not connected to the hub');
		link.socket.write(`${JSON.stringify({ type: 'set', id: itemId, value })}\n`);
	}
}

module.exports = { Links, parsePanel };
