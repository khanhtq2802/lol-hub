const $ = (selector, root = document) => root.querySelector(selector);

/** @type {Map<string, HTMLElement>} */
const rows = new Map();
let state = null;
// the app whose settings are shown, and the last request to show them that was followed
let expanded = null;
let openedCount = 0;
/** @type {{ app: string, id: string } | null} the key button waiting for a key press */
let capturing = null;

/** Shows a question of the hub, resolves to true when the user agrees */
function ask({ title, lines, action }) {
	const dialog = $('#confirm');
	$('h2', dialog).textContent = title;
	$('ul', dialog).replaceChildren(
		...lines.map((line) => Object.assign(document.createElement('li'), { textContent: line }))
	);
	const [cancel, ok] = dialog.querySelectorAll('button');
	ok.textContent = action;
	return new Promise((resolve) => {
		cancel.onclick = () => dialog.close('cancel');
		ok.onclick = () => dialog.close('ok');
		// Esc closes it without a value
		dialog.returnValue = '';
		dialog.onclose = () => resolve(dialog.returnValue === 'ok');
		dialog.showModal();
	});
}

async function run(name, payload = {}) {
	const result = await window.hub.run(name, payload);
	if (!result.confirm) return result;
	if (!(await ask(result.confirm))) return { cancelled: true };
	return run(result.confirm.run ?? name, { ...payload, confirmed: true });
}

function statusText(app) {
	if (app.busy) {
		const percent = app.progress === null ? '' : ` ${Math.round(app.progress * 100)}%`;
		return `${app.busy}...${percent}`;
	}
	if (!app.installed) {
		if (app.latest) return `Not installed, version ${app.latest} available`;
		return app.checked ? 'Not installed, no release for the hub yet' : 'Not installed';
	}
	const elapsed = app.panel?.since ? ` ${formatElapsed(Date.now() - app.panel.since)}` : '';
	const status = app.running
		? (app.panel?.status || 'Running') + elapsed
		: app.enabled
		? 'Enabled, not running'
		: 'Disabled';
	return `${status}, version ${app.installed}`;
}

function formatElapsed(ms) {
	const s = Math.max(0, Math.floor(ms / 1000));
	const pad = (n) => String(n).padStart(2, '0');
	const minutes = `${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
	return s >= 3600 ? `${Math.floor(s / 3600)}:${minutes}` : minutes;
}

const element = (tag, props = {}, ...children) => {
	const node = Object.assign(document.createElement(tag), props);
	node.append(...children);
	return node;
};

/** The input of a setting of an app. The app answers a change with its new settings. */
function createInput(app, item) {
	const set = (value) => run('setItem', { id: app.id, item: item.id, value });
	const common = { ariaLabel: item.label };
	switch (item.type) {
		case 'action':
			return element('button', { textContent: item.label, onclick: () => set() });
		case 'toggle':
			return element('input', {
				...common,
				type: 'checkbox',
				className: 'switch',
				checked: item.value,
				onchange: (e) => set(e.target.checked)
			});
		case 'number':
			return element('input', {
				...common,
				type: 'number',
				min: item.min,
				max: item.max,
				value: item.value,
				onchange: (e) => {
					const input = e.target;
					if (input.value !== '' && input.checkValidity()) set(input.valueAsNumber);
					else input.value = item.value;
				}
			});
		case 'choice': {
			const select = element(
				'select',
				{ ...common, onchange: () => set(item.options[select.selectedIndex].value) },
				...item.options.map((option) => new Option(option.label))
			);
			select.selectedIndex = item.options.findIndex((option) => option.value === item.value);
			return select;
		}
		case 'folder':
			return element('button', {
				textContent: 'Change...',
				ariaLabel: `Change ${item.label}`,
				onclick: () => run('chooseFolder', { id: app.id, item: item.id, value: item.value })
			});
		case 'keys':
			return element(
				'div',
				{ className: 'keys' },
				...item.keys.map((key) => {
					const active = capturing?.app === app.id && capturing.id === key.id;
					const button = element('button', {
						textContent: active ? 'Press a key...' : key.value.label,
						ariaLabel: `${key.label}: ${key.value.label}`,
						title: 'Click, then press a key. Backspace turns it off, Esc cancels.',
						className: active ? 'capturing' : '',
						onclick: () => {
							capturing = active ? null : { app: app.id, id: key.id };
							render(state);
						}
					});
					button.dataset.item = key.id;
					return button;
				})
			);
		default:
			return null;
	}
}

function renderPanel(row, app) {
	const panel = $('.panel', row);
	const items = app.panel?.items ?? [];
	const open = expanded === app.id && items.length > 0;
	const button = $('.settings', row);
	button.hidden = !items.length;
	button.setAttribute('aria-expanded', open);
	panel.hidden = !open;
	const key = open ? JSON.stringify([items, capturing]) : '';
	if (panel.dataset.key === key) return;
	panel.dataset.key = key;

	const focused = panel.contains(document.activeElement) && document.activeElement.dataset.item;
	const nodes = [];
	for (const item of items) {
		const input = createInput(app, item);
		if (input && item.id) input.dataset.item = item.id;
		if (item.type === 'action') {
			// buttons that follow each other share a line
			const last = nodes.at(-1);
			if (last?.className === 'item-actions') last.append(input);
			else nodes.push(element('div', { className: 'item-actions' }, input));
			continue;
		}
		const label = element('div', { className: 'label' }, item.label);
		const hint = item.type === 'folder' ? item.value : item.hint;
		if (hint) label.append(element('small', { textContent: hint }));
		nodes.push(
			element('div', { className: `item ${item.type}` }, label, ...(input ? [input] : []))
		);
	}
	panel.replaceChildren(...(open ? nodes : []));
	if (focused) panel.querySelector(`[data-item="${CSS.escape(focused)}"]`)?.focus();
}

function createRow(id) {
	const row = $('#app').content.firstElementChild.cloneNode(true);
	const toggle = $('.switch', row);
	toggle.addEventListener('change', async () => {
		await run('setEnabled', { id, value: toggle.checked });
		render(await window.hub.getState());
	});
	$('.settings', row).addEventListener('click', () => {
		expanded = expanded === id ? null : id;
		capturing = null;
		render(state);
	});
	for (const button of row.querySelectorAll('[data-action]')) {
		button.addEventListener('click', () => run(button.dataset.action, { id }));
	}
	return row;
}

function renderRow(row, app, locked) {
	const disabled = locked || !!app.busy;
	row.classList.toggle('running', app.running);
	$('h2', row).textContent = app.name;
	$('.description', row).textContent = app.description;
	$('.status .text', row).textContent = statusText(app);
	$('.error', row).textContent = app.error ?? '';

	const icon = $('.icon', row);
	if (row.dataset.icon !== String(app.icon)) {
		row.dataset.icon = String(app.icon);
		if (app.icon) icon.replaceChildren(Object.assign(new Image(), { src: app.icon, alt: '' }));
		else icon.textContent = app.name[0];
	}

	const progress = $('progress', row);
	progress.hidden = app.progress === null;
	progress.value = app.progress ?? 0;

	const toggle = $('.switch', row);
	$('.enable', row).hidden = !app.installed;
	$('.enable span', row).textContent = app.enabled ? 'Enabled' : 'Disabled';
	toggle.checked = app.enabled;
	toggle.disabled = disabled;
	toggle.setAttribute('aria-label', `Enable ${app.name}`);

	const button = (action) => $(`[data-action="${action}"]`, row);
	button('install').textContent = app.installed ? `Update to ${app.latest}` : 'Install';
	button('install').hidden = app.installed ? !app.update : false;
	button('start').hidden = !app.installed || !app.enabled || app.running;
	button('uninstall').hidden = !app.installed;
	button('removeApp').hidden = !!app.installed || app.builtIn;
	for (const b of row.querySelectorAll('[data-action]')) b.disabled = disabled;
	if (!app.installed && app.checked && !app.latest) button('install').disabled = true;
}

function render(next) {
	state = next;
	const { opened } = state;
	const follow = opened.count > openedCount;
	if (follow) {
		openedCount = opened.count;
		expanded = opened.app;
	}
	const { hub, apps } = state;
	const closing = hub.busy === 'Closing the apps';

	const login = $('#open-at-login');
	login.checked = hub.openAtLogin;
	login.disabled = !hub.packaged;
	$('#open-at-login-hint').textContent = !hub.packaged
		? 'Only in the installed hub'
		: hub.openAtLogin
		? 'The enabled apps start with it'
		: 'No app starts until you open the hub';

	$('#check').disabled = hub.checking || closing;
	$('#check').textContent = hub.checking ? 'Checking...' : 'Check for updates';
	$('#update-all').hidden = apps.filter((app) => app.update).length < 2;
	$('#update-all').disabled = closing;

	for (const [id, row] of rows) {
		if (apps.some((app) => app.id === id)) continue;
		row.remove();
		rows.delete(id);
	}
	for (const app of apps) {
		if (!rows.has(app.id)) {
			rows.set(app.id, createRow(app.id));
			$('#apps').append(rows.get(app.id));
		}
		renderRow(rows.get(app.id), app, closing);
		renderPanel(rows.get(app.id), app);
	}
	if (follow) rows.get(opened.app)?.scrollIntoView({ block: 'nearest' });

	const percent = hub.progress === null ? '' : ` ${Math.round(hub.progress * 100)}%`;
	$('#hub-version').textContent = hub.busy ? `${hub.busy}...${percent}` : `LOL Hub ${hub.version}`;
	$('#hub-error').textContent = hub.error ?? '';
	$('#update-hub').hidden = !hub.update;
	$('#update-hub').disabled = !!hub.busy;
	$('#update-hub').textContent = `Update the hub to ${hub.update}`;
}

$('#open-at-login').addEventListener('change', (event) =>
	run('setOpenAtLogin', { value: event.target.checked })
);
$('#check').addEventListener('click', () => run('checkUpdates'));
$('#update-hub').addEventListener('click', () => run('updateHub'));
$('#update-all').addEventListener('click', () => {
	for (const app of state.apps) if (app.update && !app.busy) run('install', { id: app.id });
});
$('#add').addEventListener('submit', async (event) => {
	event.preventDefault();
	const fields = [$('#repo'), $('#add button')];
	for (const field of fields) field.disabled = true;
	$('#add-error').textContent = '';
	const result = await run('addApp', { repo: $('#repo').value });
	for (const field of fields) field.disabled = false;
	$('#add-error').textContent = result.error ?? '';
	if (!result.error && !result.cancelled) $('#repo').value = '';
});

const MODIFIERS = ['Control', 'Shift', 'Alt', 'Meta'];
window.addEventListener(
	'keydown',
	(event) => {
		if (!capturing || MODIFIERS.includes(event.key)) return;
		event.preventDefault();
		event.stopPropagation();
		const { app: id, id: item } = capturing;
		capturing = null;
		let value = null;
		if (event.key === 'Backspace' || event.key === 'Delete') {
			value = { vk: 0, mods: 0, label: 'Off' };
		} else if (event.key !== 'Escape') {
			// Windows virtual-key code, mods: 1 ctrl, 2 shift, 4 alt
			const mods = (event.ctrlKey ? 1 : 0) | (event.shiftKey ? 2 : 0) | (event.altKey ? 4 : 0);
			const { code, key } = event;
			const name =
				!/^F\d+$/.test(code) && key.length === 1 && key !== ' ' ? key.toUpperCase() : code;
			const label = [
				event.ctrlKey && 'Ctrl',
				event.shiftKey && 'Shift',
				event.altKey && 'Alt',
				name
			];
			value = { vk: event.keyCode, mods, label: label.filter(Boolean).join('+') };
		}
		if (value) run('setItem', { id, item, value });
		render(state);
	},
	true
);
// the time a recording runs
setInterval(() => {
	for (const app of state?.apps ?? []) {
		if (app.panel?.since) $('.status .text', rows.get(app.id)).textContent = statusText(app);
	}
}, 1000);

window.hub.onState(render);
window.hub.getState().then(render);
