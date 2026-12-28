const $ = (selector, root = document) => root.querySelector(selector);

/** @type {Map<string, HTMLElement>} */
const rows = new Map();
let state = null;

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
	const status = app.running ? 'Running' : app.enabled ? 'Enabled, not running' : 'Disabled';
	return `${status}, version ${app.installed}`;
}

function createRow(id) {
	const row = $('#app').content.firstElementChild.cloneNode(true);
	const toggle = $('.switch', row);
	toggle.addEventListener('change', async () => {
		await run('setEnabled', { id, value: toggle.checked });
		render(await window.hub.getState());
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
	}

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

window.hub.onState(render);
window.hub.getState().then(render);
