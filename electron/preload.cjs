const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('hub', {
	getState: () => ipcRenderer.invoke('hub:state'),
	/** @returns {Promise<{ error?: string, confirm?: { title: string, lines: string[], action: string } }>} */
	run: (name, payload) => ipcRenderer.invoke('hub:run', name, payload),
	onState: (callback) => ipcRenderer.on('hub:state', (_event, state) => callback(state))
});
