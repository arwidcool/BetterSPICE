// Help > Suggest a feature: a picture the user chose is shrunk in the browser before it is shown and sent. The longest side is
// at most 1920 px; the result is a JPEG (quality about 0.85, lower only when the picture is still over 1 MB), or the PNG as it
// is when that is already under 1 MB. The output is always PNG or JPEG: the report Worker takes nothing else, and a D1 value
// holds at most 2 MB (base64 adds a third). The checks that need no canvas are in reportSend.ts.
import { SUGGEST_LIMITS, fitSize, jpegName, type Picture } from './reportSend';

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function blobOf(c: HTMLCanvasElement, type: string, q: number): Promise<Blob | null> {
  return new Promise(res => c.toBlob(res, type, q));
}

/** The chosen file as a picture to send, or an Error with the message to show. */
export async function shrinkPicture(file: File): Promise<Picture> {
  let bmp: ImageBitmap;
  try { bmp = await createImageBitmap(file); } catch { throw new Error(`${file.name} could not be read as a picture.`); }
  try {
    const fits = Math.max(bmp.width, bmp.height) <= SUGGEST_LIMITS.pictureSide;
    if (file.type === 'image/png' && fits && file.size < SUGGEST_LIMITS.pictureShrunk) {
      return { type: 'image/png', data: toBase64(new Uint8Array(await file.arrayBuffer())), width: bmp.width, height: bmp.height, name: file.name };
    }
    let { width, height } = fitSize(bmp.width, bmp.height);
    for (let round = 0; round < 6; round++) {
      const c = document.createElement('canvas');
      c.width = width; c.height = height;
      const g = c.getContext('2d')!;
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, width, height); // JPEG has no transparency
      g.drawImage(bmp, 0, 0, width, height);
      for (const q of [0.85, 0.7, 0.55, 0.4]) {
        const b = await blobOf(c, 'image/jpeg', q);
        if (b && b.size < SUGGEST_LIMITS.pictureShrunk) {
          return { type: 'image/jpeg', data: toBase64(new Uint8Array(await b.arrayBuffer())), width, height, name: jpegName(file.name) };
        }
      }
      width = Math.max(1, Math.round(width * 0.75)); height = Math.max(1, Math.round(height * 0.75));
    }
    throw new Error(`${file.name} is too detailed to shrink below 1 MB. Choose a smaller picture.`);
  } finally { bmp.close(); }
}
