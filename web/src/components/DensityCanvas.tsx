import { useEffect, useRef } from 'react';

interface DensityCanvasProps {
  positions: ArrayLike<number>;
  start: number;
  end: number;
  color: string;
}

export function DensityCanvas({ positions, start, end, color }: DensityCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const n = positions.length;
    if (n === 0 || end <= start) return;

    const bins = 120;
    const counts = new Uint32Array(bins);
    const span = Math.max(1, end - start);
    let maxCount = 1;

    for (let i = 0; i < n; i++) {
      const b = Math.min(bins - 1, Math.max(0, Math.floor(((positions[i] - start) / span) * bins)));
      counts[b]++;
      if (counts[b] > maxCount) maxCount = counts[b];
    }

    const barW = w / bins;
    ctx.fillStyle = color;
    for (let b = 0; b < bins; b++) {
      if (counts[b] === 0) continue;
      const barH = Math.max(2, (counts[b] / maxCount) * (h - 6));
      ctx.fillRect(b * barW, h - barH, Math.max(1, barW - 1), barH);
    }
  }, [positions, start, end, color]);

  return (
    <div className="density-wrap">
      <div className="density-label">
        <span>chr17:{start.toLocaleString()}–{end.toLocaleString()}</span>
        <span>{positions.length.toLocaleString()} variants</span>
      </div>
      <canvas ref={canvasRef} width={600} height={54} className="density-canvas" />
    </div>
  );
}
