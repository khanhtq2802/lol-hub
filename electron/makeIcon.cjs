// `npm run icon`: makes static/desktop-icon.ico from static/icon.svg
const { BrowserWindow, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const SIZES = [256, 64, 48, 32, 24, 16];
const STATIC = path.join(__dirname, '..', 'static');

async function makeIcon() {
	const svg = fs.readFileSync(path.join(STATIC, 'icon.svg')).toString('base64');
	const win = new BrowserWindow({ show: false });
	await win.loadURL('about:blank');
	const images = [];
	for (const size of SIZES) {
		const url = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
			const image = new Image(${size}, ${size});
			image.onerror = () => reject(new Error('unreadable svg'));
			image.onload = () => {
				const canvas = document.createElement('canvas');
				canvas.width = canvas.height = ${size};
				canvas.getContext('2d').drawImage(image, 0, 0, ${size}, ${size});
				resolve(canvas.toDataURL('image/png'));
			};
			image.src = 'data:image/svg+xml;base64,${svg}';
		})`);
		images.push(nativeImage.createFromDataURL(url).toPNG());
	}

	const header = Buffer.alloc(6 + 16 * images.length);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(images.length, 4);
	let offset = header.length;
	images.forEach((png, i) => {
		const at = 6 + 16 * i;
		// 0 stands for 256
		header.writeUInt8(SIZES[i] % 256, at);
		header.writeUInt8(SIZES[i] % 256, at + 1);
		header.writeUInt16LE(1, at + 4);
		header.writeUInt16LE(32, at + 6);
		header.writeUInt32LE(png.length, at + 8);
		header.writeUInt32LE(offset, at + 12);
		offset += png.length;
	});
	fs.writeFileSync(path.join(STATIC, 'desktop-icon.ico'), Buffer.concat([header, ...images]));
}

module.exports = { makeIcon };
