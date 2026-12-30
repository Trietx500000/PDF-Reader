function rgbToHex(r: number, g: number, b: number): string {
  return (
    '#' +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0'))
      .join('')
  );
}

export function sampleCanvasBackgroundHex(
  canvas: HTMLCanvasElement | null,
  normX: number,
  normY: number
): string {
  if (!canvas || canvas.width === 0 || canvas.height === 0) return '#FCFBF8';
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return '#FCFBF8';
  const px = Math.max(2, Math.min(canvas.width - 3, Math.round(normX * canvas.width)));
  const py = Math.max(2, Math.min(canvas.height - 3, Math.round(normY * canvas.height)));
  try {
    const data = ctx.getImageData(px - 2, py - 2, 5, 5).data;
    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let count = 0;
    for (let i = 0; i < data.length; i += 4) {
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
      if (lum > 140) {
        rSum += data[i];
        gSum += data[i + 1];
        bSum += data[i + 2];
        count++;
      }
    }
    if (count > 0) {
      return rgbToHex(rSum / count, gSum / count, bSum / count);
    }
    return rgbToHex(data[0], data[1], data[2]);
  } catch {
    return '#FCFBF8';
  }
}

export function findSnappedBaselineY(
  canvas: HTMLCanvasElement | null,
  normX: number,
  normY: number
): { y: number; snapped: boolean } {
  if (!canvas || canvas.width === 0 || canvas.height === 0) {
    return { y: normY, snapped: false };
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { y: normY, snapped: false };
  const centerX = Math.round(normX * canvas.width);
  const centerY = Math.round(normY * canvas.height);
  const scanHalfY = 16;
  const sampleW = 64;
  const startX = Math.max(0, Math.min(canvas.width - sampleW, centerX - sampleW / 2));
  const startY = Math.max(0, centerY - scanHalfY);
  const endY = Math.min(canvas.height - 1, centerY + scanHalfY);

  let bestY = centerY;
  let bestScore = 0;
  try {
    for (let y = startY; y <= endY; y++) {
      const row = ctx.getImageData(startX, y, sampleW, 1).data;
      let darkPixels = 0;
      for (let i = 0; i < row.length; i += 4) {
        const lum = (row[i] + row[i + 1] + row[i + 2]) / 3;
        if (lum < 150) darkPixels++;
      }
      if (darkPixels > sampleW * 0.52 && darkPixels > bestScore) {
        bestScore = darkPixels;
        bestY = y;
      }
    }
  } catch {
    return { y: normY, snapped: false };
  }

  if (bestScore > 0) {
    const snappedNormY = Math.max(0.02, (bestY - 14) / canvas.height);
    return { y: snappedNormY, snapped: true };
  }
  return { y: normY, snapped: false };
}
