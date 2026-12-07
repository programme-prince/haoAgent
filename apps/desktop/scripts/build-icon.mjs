import fs from 'node:fs/promises';
import { app, BrowserWindow } from 'electron';

// Keep the executable and shortcut artwork derived from the accepted web logo.
const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
const logo = await fs.readFile(new URL('../../../packages/web-ui/public/haoagent-logo.svg', import.meta.url), 'utf8');
const svg = logo.replace('<svg ', '<svg width="256" height="256" ');
const svgUrl = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');
void app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false });
  await window.loadURL('about:blank');
  const encoded = await window.webContents.executeJavaScript(`(async () => {
    const image = new Image();
    image.src = ${JSON.stringify(svgUrl)};
    await image.decode();
    return ${JSON.stringify(sizes)}.map((size) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      canvas.getContext('2d').drawImage(image, 0, 0, size, size);
      return canvas.toDataURL('image/png').split(',')[1];
    });
  })()`);
  const frames = encoded.map((frame) => Buffer.from(frame, 'base64'));
  const directory = Buffer.alloc(6 + 16 * frames.length);
  directory.writeUInt16LE(1, 2); // ICO type
  directory.writeUInt16LE(frames.length, 4);
  let offset = directory.length;
  for (const [index, frame] of frames.entries()) {
    const entry = 6 + 16 * index;
    directory[entry] = directory[entry + 1] = sizes[index] === 256 ? 0 : sizes[index];
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(frame.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += frame.length;
  }
  await fs.writeFile(new URL('../assets/haoagent.ico', import.meta.url), Buffer.concat([directory, ...frames]));
  app.quit();
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
