// The tray icon, also with a red dot for when an app does something to be aware of, like recording
const { nativeImage } = require('electron');

function createTrayIcons(file) {
	const size = 32;
	const idle = nativeImage.createFromPath(file).resize({ width: size, height: size });
	const bitmap = Buffer.from(idle.toBitmap());
	const [cx, cy, r] = [23, 23, 9];
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
			if (d > r) continue;
			// BGRA, with a white border
			const other = d > r - 2 ? 255 : 40;
			bitmap.set([other, other, 255, 255], (y * size + x) * 4);
		}
	}
	return { idle, badge: nativeImage.createFromBitmap(bitmap, { width: size, height: size }) };
}

module.exports = { createTrayIcons };
