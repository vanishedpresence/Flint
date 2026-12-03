import { TEXTURE_SIZE } from './rivalsColorShift';

/** Loads an image URL and extracts its native RGBA dimensions & pixel buffer. */
export async function loadImageToNativeRGBA(
  url: string,
): Promise<{ width: number; height: number; pixels: Uint8ClampedArray }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const w = Math.max(1, img.naturalWidth || img.width || TEXTURE_SIZE);
      const h = Math.max(1, img.naturalHeight || img.height || TEXTURE_SIZE);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('2D context unavailable'));
        return;
      }
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;
      resolve({ width: w, height: h, pixels: new Uint8ClampedArray(data) });
    };
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

/** Loads an image URL and extracts a 64x64 RGBA Uint8ClampedArray. */
export async function loadImageTo64RGBA(url: string): Promise<Uint8ClampedArray> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const canvas = document.createElement('canvas');
      canvas.width = TEXTURE_SIZE;
      canvas.height = TEXTURE_SIZE;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        reject(new Error('2D context unavailable'));
        return;
      }
      ctx.imageSmoothingEnabled = false;
      ctx.clearRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
      ctx.drawImage(img, 0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
      const data = ctx.getImageData(0, 0, TEXTURE_SIZE, TEXTURE_SIZE).data;
      resolve(new Uint8ClampedArray(data));
    };
    img.onerror = () => reject(new Error(`Failed to load image: ${url}`));
    img.src = url;
  });
}

/** Converts an RGBA Uint8ClampedArray at arbitrary width/height into a PNG data URL. */
export function rgbaToPngDataUrl(
  rgba: Uint8ClampedArray,
  width = TEXTURE_SIZE,
  height = TEXTURE_SIZE,
): string {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  const imgData = new ImageData(new Uint8ClampedArray(rgba), w, h);
  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

/** Backward-compatible 64x64 helper */
export function rgba64ToPngDataUrl(rgba: Uint8ClampedArray): string {
  return rgbaToPngDataUrl(rgba, TEXTURE_SIZE, TEXTURE_SIZE);
}


export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
