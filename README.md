# LOL Hub

Desktop app (Electron, system tray) that installs, updates, removes and starts a set of small Windows apps. It comes with [LOL Chat Timer](https://github.com/khanhtq2802/lol-chat-timer), [LOL Match Recorder](https://github.com/khanhtq2802/lol-match-recorder) and [LOL Left Stick Controller](https://github.com/khanhtq2802/lol-left-stick-controller), others can be added.

## Install

1. Download `LOL-Hub-Setup-<version>.exe` from the [latest release](https://github.com/khanhtq2802/lol-hub/releases/latest) and run it (no admin rights needed).
2. Windows may show "Windows protected your PC" because the installer is not signed: click `More info`, then `Run anyway`.
3. Click `Install` next to the apps you want.

If an app is already on the computer from before the hub, the hub asks to replace it: it closes that copy, uninstalls it and removes its own "Start with Windows" entry. The settings are kept.

Uninstalling the hub (`Settings > Apps > Installed apps`) also closes and removes its apps. Their settings and files, like recordings, stay.

## How it works

- **Start with Windows** is one switch, for the hub. The hub then starts in the tray, and starts the enabled apps.
- **Enabled / Disabled** is per app. Enabling an app starts it now and every time the hub starts, disabling closes it.
- **Updates** are looked up when the hub starts and every 6 hours. You are told about them, they are installed when you click `Update`. The hub updates itself the same way.
- **One tray icon**: the apps have none of their own. Their status, actions and settings are in the window (`Settings`) and in the tray menu of the hub. The icon gets a red dot while a match is recorded.
- Closing the window keeps the hub in the tray. `Quit and close the apps` in the tray menu ends everything, a running recording is saved first.

Updating or disabling LOL Match Recorder during a match ends the recording there (it is saved). Better do it between matches.

Everything is in `%LOCALAPPDATA%\lol-hub`: `hub.json` (what is installed and enabled) and `apps\<id>`.

## Make an app for the hub

1. Put a `hub-app.json` in the root of a public GitHub repository, on the default branch:

   ```json
   {
   	"schema": 1,
   	"id": "my-app",
   	"name": "My App",
   	"description": "What it does, in one sentence",
   	"repo": "owner/my-app",
   	"exe": "My App.exe",
   	"icon": "hub-icon.svg"
   }
   ```

   Optional: `args` (list of arguments the exe is started with) and `quitTimeoutSeconds` (1 to 600, default 20).

2. Publish releases with a file named `<anything>-hub.zip`: the program without an installer, with the exe, `hub-app.json` and the icon in the root of the zip. The version is the tag of the release (`v1.2.3`). Drafts and pre-releases are ignored.
3. The app must not start with Windows by itself, and must handle `--hub-quit`: started a second time with this argument, it tells the running copy to close. The hub ends the app when it is still running after `quitTimeoutSeconds`. In Electron:

   ```js
   if (!app.requestSingleInstanceLock() || process.argv.includes('--hub-quit')) {
   	app.quit();
   } else {
   	app.on('second-instance', (_event, argv) => {
   		if (argv.includes('--hub-quit')) app.quit();
   	});
   	// ...
   }
   ```

### Settings in the hub

An app can show its status and settings in the hub instead of in a tray icon. Copy [hubLink.cjs](https://github.com/khanhtq2802/lol-chat-timer/blob/main/electron/hubLink.cjs) into the app:

```js
const hub = connectHub({
	// the user changed a setting or clicked an action: apply it, then show() the new state
	onSet: (id, value) => {},
	// false: started without the hub, or the hub is gone for 30 seconds
	onChange: (connected) => (connected ? removeTrayIcon() : createTrayIcon())
});
hub.show({
	status: 'Waiting for a match',
	badge: false, // true: red dot on the icon of the hub
	since: null, // a Date.now() from which the hub counts the time next to the status
	items: [
		{ type: 'toggle', id: 'sound', label: 'Sound', hint: 'Optional explanation', value: true }
	]
});
hub.open(); // opens these settings in the window of the hub
```

| `type` | Fields besides `label` and `hint` | `value` in `onSet` |
| --- | --- | --- |
| `heading`, `text` | | |
| `action` | `id` | |
| `toggle` | `id`, `value` | `true` or `false` |
| `number` | `id`, `value`, `min`, `max` | number |
| `choice` | `id`, `value`, `options: [{ value, label }]` | the `value` of the option |
| `folder` | `id`, `value` (path) | path |
| `keys` | `keys: [{ id, label, value: { vk, mods, label } }]` | `{ vk, mods, label }`, `vk` 0 is off |

Actions, toggles and choices are also in the tray menu of the hub.

Users add it with `Add another app` and `owner/my-app`. To have it in the hub from the start, add its `hub-app.json` to `catalog/catalog.json` and its icon as `catalog/<id>.svg`.

The hub checks every download against the SHA-256 that GitHub publishes for it. That catches damaged downloads, it doesn't make an app trustworthy: apps run with your rights.

## Getting started

Requires Node >= 18 and Windows.

```sh
npm i

# start the hub ("Start with Windows" only works in the installed hub)
npm start

npm test

# build the installer (dist/LOL-Hub-Setup-<version>.exe)
npm run release

# make static/desktop-icon.ico from static/icon.svg
npm run icon
```

If `npm start` fails with "Electron failed to install correctly" on a recent Node version, unpack the `electron-v*-win32-x64.zip` from `%LOCALAPPDATA%\electron\Cache` into `node_modules\electron\dist` and write `electron.exe` into `node_modules\electron\path.txt`.

To publish: raise the version in `package.json`, run `npm run release`, and make a GitHub release tagged `v<version>` with the setup file.
