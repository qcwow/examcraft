import type {
  HandwritingDocument,
  HandwritingPage,
  HandwritingShapeElement,
  HandwritingStroke,
  HandwritingTextElement,
  PaperTemplateStyle,
} from '../../../../shared/contracts/index.ts';
import { computeAnswerExportCropRect, isPageNonBlank, type NormalizedCropRect } from './geometry.ts';
export { computeAnswerExportCropRect, type NormalizedCropRect };

export function drawPaperBackground(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  template: PaperTemplateStyle,
  options?: { darkPaper?: boolean; exportMode?: boolean }
): void {
  const dark = Boolean(options?.darkPaper && !options?.exportMode);
  ctx.save();
  ctx.fillStyle = dark ? '#1e293b' : '#ffffff';
  ctx.fillRect(0, 0, width, height);

  if (template === 'blank') {
    ctx.restore();
    return;
  }

  // Calm, low-contrast paper guide lines (#E1E6EF in light mode) so ink stays effortlessly legible;
  // gently faded even further during HD export for AI vision clarity.
  const lineColor = options?.exportMode
    ? 'rgba(203, 213, 225, 0.24)'
    : dark
      ? 'rgba(148, 163, 184, 0.18)'
      : '#E1E6EF';
  const step = Math.max(20, Math.round(width / 26));

  ctx.strokeStyle = lineColor;
  ctx.fillStyle = lineColor;
  ctx.lineWidth = Math.max(1, width / 1100);

  if (template === 'ruled') {
    const topMargin = Math.round(step * 1.8);
    for (let y = topMargin; y < height - step * 0.5; y += step) {
      ctx.beginPath();
      ctx.moveTo(step * 0.8, y);
      ctx.lineTo(width - step * 0.8, y);
      ctx.stroke();
    }
    // Subtle left margin rule
    ctx.strokeStyle = dark ? 'rgba(248, 113, 113, 0.22)' : `rgba(244, 63, 94, ${options?.exportMode ? 0.12 : 0.24})`;
    ctx.beginPath();
    ctx.moveTo(step * 2.1, 0);
    ctx.lineTo(step * 2.1, height);
    ctx.stroke();
  } else if (template === 'grid') {
    for (let x = step; x < width; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.stroke();
    }
    for (let y = step; y < height; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
      ctx.stroke();
    }
  } else if (template === 'dot') {
    const r = Math.max(1, width / 700);
    for (let x = step; x < width; x += step) {
      for (let y = step; y < height; y += step) {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  ctx.restore();
}

/**
 * Returns true if the turn at `cur` between `prev -> cur -> next` is a sharp corner (> ~60 deg),
 * so math symbols (7, Z, <, >, Σ, arrowheads, tiny brackets) stay crisp instead of getting rounded off.
 */
function isSharpCorner(
  prev: [number, number, number],
  cur: [number, number, number],
  next: [number, number, number]
): boolean {
  const ax = cur[0] - prev[0];
  const ay = cur[1] - prev[1];
  const bx = next[0] - cur[0];
  const by = next[1] - cur[1];
  const la = Math.hypot(ax, ay);
  const lb = Math.hypot(bx, by);
  if (la < 1e-6 || lb < 1e-6) return false;
  const cos = (ax * bx + ay * by) / (la * lb);
  return cos < 0.45;
}

/**
 * Computes pressure-modulated line width with configurable sensitivity (0.25..1.0).
 */
function computePressureWidth(baseWidth: number, pressure: number, sensitivity = 0.72): number {
  const sens = Math.max(0.2, Math.min(1, sensitivity));
  const minMul = 1 - 0.55 * sens;
  const spanMul = 1.15 * sens;
  return Math.max(0.85, baseWidth * (minMul + Math.max(0.05, Math.min(1, pressure)) * spanMul));
}

/**
 * O(1) incremental live segment renderer for zero-lag Apple Pencil writing.
 * Draws only newly arrived points `[fromIndex .. pts.length - 1]` directly onto the live overlay canvas
 * without clearing or re-stroking earlier segments!
 */
export function drawIncrementalStrokeSegments(
  ctx: CanvasRenderingContext2D,
  stroke: HandwritingStroke,
  fromIndex: number,
  width: number,
  height: number,
  options?: { darkPaper?: boolean }
): void {
  const pts = stroke.points;
  if (pts.length === 0) return;
  const scale = width / 1000;
  const baseWidth = Math.max(0.9, stroke.width * scale);
  const smoothing = stroke.smoothing ?? 0.5;
  const sensitivity = stroke.pressureSensitivity ?? 0.72;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (stroke.tool === 'eraser_pixel') {
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.globalAlpha = 1;
  } else {
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.globalAlpha = stroke.opacity ?? 1;
  }

  // Initial tap / decimal point / dot
  if (pts.length === 1 && fromIndex === 0) {
    const [nx, ny, p] = pts[0];
    const r =
      (stroke.tool === 'pen' && stroke.pressureEnabled
        ? computePressureWidth(baseWidth, p, sensitivity)
        : stroke.tool === 'highlighter'
          ? baseWidth * 3.8
          : baseWidth) / 2;
    ctx.beginPath();
    ctx.arc(nx * width, ny * height, Math.max(1.25, r), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  const startIdx = Math.max(1, fromIndex);
  for (let i = startIdx; i < pts.length; i++) {
    const prev = pts[i - 1];
    const cur = pts[i];
    const prevPrev = i >= 2 ? pts[i - 2] : null;
    const avgP = (prev[2] + cur[2]) / 2;
    ctx.lineWidth =
      stroke.tool === 'pen' && stroke.pressureEnabled
        ? computePressureWidth(baseWidth, avgP, sensitivity)
        : stroke.tool === 'highlighter'
          ? baseWidth * 3.8
          : baseWidth;

    ctx.beginPath();
    if (!prevPrev || smoothing <= 0.08) {
      ctx.moveTo(prev[0] * width, prev[1] * height);
      ctx.lineTo(
        smoothing <= 0.08 ? cur[0] * width : ((prev[0] + cur[0]) / 2) * width,
        smoothing <= 0.08 ? cur[1] * height : ((prev[1] + cur[1]) / 2) * height
      );
    } else if (isSharpCorner(prevPrev, prev, cur)) {
      ctx.moveTo(((prevPrev[0] + prev[0]) / 2) * width, ((prevPrev[1] + prev[1]) / 2) * height);
      ctx.lineTo(prev[0] * width, prev[1] * height);
      ctx.lineTo(((prev[0] + cur[0]) / 2) * width, ((prev[1] + cur[1]) / 2) * height);
    } else {
      const p1x = ((prevPrev[0] + prev[0]) / 2) * width;
      const p1y = ((prevPrev[1] + prev[1]) / 2) * height;
      const p2x = ((prev[0] + cur[0]) / 2) * width;
      const p2y = ((prev[1] + cur[1]) / 2) * height;
      ctx.moveTo(p1x, p1y);
      ctx.quadraticCurveTo(prev[0] * width, prev[1] * height, p2x, p2y);
    }
    ctx.stroke();
  }

  ctx.restore();
}

export function drawStroke(
  ctx: CanvasRenderingContext2D,
  stroke: HandwritingStroke,
  width: number,
  height: number,
  options?: { darkPaper?: boolean; selected?: boolean }
): void {
  const pts = stroke.points;
  if (pts.length === 0) return;
  const scale = width / 1000;
  const baseWidth = Math.max(0.9, stroke.width * scale);
  const smoothing = stroke.smoothing ?? 0.5;
  const sensitivity = stroke.pressureSensitivity ?? 0.72;

  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (stroke.tool === 'eraser_pixel') {
    // Legacy stroke compatibility: erase ink transparently rather than painting over grid paper!
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,1)';
    ctx.fillStyle = 'rgba(0,0,0,1)';
    ctx.globalAlpha = 1;
  } else if (stroke.tool === 'highlighter') {
    ctx.strokeStyle = stroke.color;
    ctx.globalAlpha = stroke.opacity ?? 0.34;
    ctx.globalCompositeOperation = options?.darkPaper ? 'screen' : 'multiply';
  } else {
    ctx.strokeStyle = stroke.color;
    ctx.globalAlpha = stroke.opacity ?? 1;
  }

  if (pts.length === 1) {
    const [nx, ny, p] = pts[0];
    const r =
      (stroke.tool === 'pen' && stroke.pressureEnabled
        ? computePressureWidth(baseWidth, p, sensitivity)
        : stroke.tool === 'highlighter'
          ? baseWidth * 3.8
          : baseWidth) / 2;
    ctx.fillStyle = ctx.strokeStyle;
    ctx.beginPath();
    ctx.arc(nx * width, ny * height, Math.max(1.25, r), 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    return;
  }

  if (stroke.tool === 'pen' && stroke.pressureEnabled) {
    // Variable-pressure smooth quadratic segments with sharp-corner preservation
    for (let i = 1; i < pts.length; i++) {
      const prev = pts[i - 1];
      const cur = pts[i];
      const next = pts[i + 1] || cur;
      const startX = i === 1 || smoothing <= 0.08 ? prev[0] * width : ((prev[0] + cur[0]) / 2) * width;
      const startY = i === 1 || smoothing <= 0.08 ? prev[1] * height : ((prev[1] + cur[1]) / 2) * height;
      const endX = i === pts.length - 1 || smoothing <= 0.08 ? cur[0] * width : ((cur[0] + next[0]) / 2) * width;
      const endY = i === pts.length - 1 || smoothing <= 0.08 ? cur[1] * height : ((cur[1] + next[1]) / 2) * height;
      const avgP = (prev[2] + cur[2]) / 2;
      ctx.lineWidth = computePressureWidth(baseWidth, avgP, sensitivity);
      ctx.beginPath();
      ctx.moveTo(startX, startY);
      if (smoothing <= 0.08 || (i < pts.length - 1 && isSharpCorner(prev, cur, next))) {
        ctx.lineTo(cur[0] * width, cur[1] * height);
        ctx.lineTo(endX, endY);
      } else {
        ctx.quadraticCurveTo(cur[0] * width, cur[1] * height, endX, endY);
      }
      ctx.stroke();
    }
  } else {
    // Single-path stroke: guarantees ZERO self-overlap darkening on translucent highlighters!
    ctx.lineWidth = stroke.tool === 'highlighter' ? baseWidth * 3.8 : baseWidth;
    ctx.beginPath();
    ctx.moveTo(pts[0][0] * width, pts[0][1] * height);
    if (smoothing <= 0.08) {
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i][0] * width, pts[i][1] * height);
      }
    } else {
      for (let i = 1; i < pts.length - 1; i++) {
        const prev = pts[i - 1];
        const cur = pts[i];
        const next = pts[i + 1];
        const mx = ((cur[0] + next[0]) / 2) * width;
        const my = ((cur[1] + next[1]) / 2) * height;
        if (isSharpCorner(prev, cur, next)) {
          ctx.lineTo(cur[0] * width, cur[1] * height);
          ctx.lineTo(mx, my);
        } else {
          ctx.quadraticCurveTo(cur[0] * width, cur[1] * height, mx, my);
        }
      }
      const last = pts[pts.length - 1];
      ctx.lineTo(last[0] * width, last[1] * height);
    }
    ctx.stroke();
  }

  if (options?.selected) {
    const [minX, minY, maxX, maxY] = stroke.bbox;
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = Math.max(1.2, 1.5 * scale);
    ctx.setLineDash([6 * scale, 4 * scale]);
    ctx.strokeRect(
      minX * width - 4 * scale,
      minY * height - 4 * scale,
      Math.max(8 * scale, (maxX - minX) * width + 8 * scale),
      Math.max(8 * scale, (maxY - minY) * height + 8 * scale)
    );
  }

  ctx.restore();
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  headLen: number,
  style: 'open' | 'hollow_triangle' | 'hollow_diamond' | 'filled_diamond'
): void {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  ctx.save();
  ctx.setLineDash([]);
  if (style === 'open') {
    ctx.beginPath();
    ctx.moveTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2, y2);
    ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
    ctx.stroke();
  } else if (style === 'hollow_triangle') {
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - headLen * 1.15 * Math.cos(angle - Math.PI / 6), y2 - headLen * 1.15 * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - headLen * 1.15 * Math.cos(angle + Math.PI / 6), y2 - headLen * 1.15 * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.stroke();
  } else {
    const dLen = headLen * 0.9;
    const midX = x2 - dLen * Math.cos(angle);
    const midY = y2 - dLen * Math.sin(angle);
    const backX = x2 - dLen * 2 * Math.cos(angle);
    const backY = y2 - dLen * 2 * Math.sin(angle);
    const perpX = -Math.sin(angle) * (dLen * 0.55);
    const perpY = Math.cos(angle) * (dLen * 0.55);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(midX + perpX, midY + perpY);
    ctx.lineTo(backX, backY);
    ctx.lineTo(midX - perpX, midY - perpY);
    ctx.closePath();
    ctx.fillStyle = style === 'filled_diamond' ? ctx.strokeStyle : '#ffffff';
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

export function drawShape(
  ctx: CanvasRenderingContext2D,
  shape: HandwritingShapeElement,
  width: number,
  height: number,
  options?: { selected?: boolean }
): void {
  const scale = width / 1000;
  const x1 = shape.x1 * width;
  const y1 = shape.y1 * height;
  const x2 = shape.x2 * width;
  const y2 = shape.y2 * height;
  const minX = Math.min(x1, x2);
  const minY = Math.min(y1, y2);
  const w = Math.abs(x2 - x1);
  const h = Math.abs(y2 - y1);
  const headLen = Math.max(10 * scale, shape.strokeWidth * 4.2 * scale);

  ctx.save();
  ctx.strokeStyle = shape.color;
  ctx.fillStyle = shape.fillColor || 'transparent';
  ctx.lineWidth = Math.max(1.2, shape.strokeWidth * scale);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const drawLabel = (text: string, cx: number, cy: number, fontSizeMul = 15) => {
    if (!text) return;
    ctx.save();
    ctx.setLineDash([]);
    ctx.fillStyle = shape.color;
    ctx.font = `600 ${Math.max(11, Math.round(fontSizeMul * scale))}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, cx, cy);
    ctx.restore();
  };

  switch (shape.kind) {
    case 'line':
    case 'uml_association':
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      if (shape.label) drawLabel(shape.label, (x1 + x2) / 2, (y1 + y2) / 2 - 12 * scale, 13);
      break;

    case 'dashed_line':
      ctx.setLineDash([8 * scale, 6 * scale]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      break;

    case 'arrow':
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawArrowHead(ctx, x1, y1, x2, y2, headLen, 'open');
      if (shape.label) drawLabel(shape.label, (x1 + x2) / 2, (y1 + y2) / 2 - 12 * scale, 13);
      break;

    case 'double_arrow':
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawArrowHead(ctx, x1, y1, x2, y2, headLen, 'open');
      drawArrowHead(ctx, x2, y2, x1, y1, headLen, 'open');
      break;

    case 'rect':
      ctx.beginPath();
      ctx.rect(minX, minY, w, h);
      if (shape.fillColor) ctx.fill();
      ctx.stroke();
      if (shape.label) drawLabel(shape.label, minX + w / 2, minY + h / 2);
      break;

    case 'round_rect': {
      const r = Math.min(16 * scale, w / 4, h / 4);
      ctx.beginPath();
      ctx.roundRect(minX, minY, w, h, r);
      if (shape.fillColor) ctx.fill();
      ctx.stroke();
      if (shape.label) drawLabel(shape.label, minX + w / 2, minY + h / 2);
      break;
    }

    case 'circle': {
      const rad = Math.hypot(w, h) / 2;
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, rad, 0, Math.PI * 2);
      if (shape.fillColor) ctx.fill();
      ctx.stroke();
      if (shape.label) drawLabel(shape.label, cx, cy);
      break;
    }

    case 'ellipse':
    case 'uml_usecase': {
      const cx = minX + w / 2;
      const cy = minY + h / 2;
      ctx.beginPath();
      ctx.ellipse(cx, cy, Math.max(4, w / 2), Math.max(4, h / 2), 0, 0, Math.PI * 2);
      if (shape.fillColor) ctx.fill();
      ctx.stroke();
      drawLabel(shape.label || (shape.kind === 'uml_usecase' ? '用例' : ''), cx, cy, 14);
      break;
    }

    case 'diamond': {
      const cx = minX + w / 2;
      const cy = minY + h / 2;
      ctx.beginPath();
      ctx.moveTo(cx, minY);
      ctx.lineTo(minX + w, cy);
      ctx.lineTo(cx, minY + h);
      ctx.lineTo(minX, cy);
      ctx.closePath();
      if (shape.fillColor) ctx.fill();
      ctx.stroke();
      if (shape.label) drawLabel(shape.label, cx, cy);
      break;
    }

    case 'triangle': {
      ctx.beginPath();
      ctx.moveTo(minX + w / 2, minY);
      ctx.lineTo(minX + w, minY + h);
      ctx.lineTo(minX, minY + h);
      ctx.closePath();
      if (shape.fillColor) ctx.fill();
      ctx.stroke();
      break;
    }

    case 'polyline': {
      const pts = shape.points && shape.points.length >= 2 ? shape.points : [[shape.x1, shape.y1], [shape.x2, shape.y1], [shape.x2, shape.y2]];
      ctx.beginPath();
      ctx.moveTo(pts[0][0] * width, pts[0][1] * height);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i][0] * width, pts[i][1] * height);
      }
      ctx.stroke();
      break;
    }

    // === UML Dedicated Tools (Chapter 7) ===
    case 'uml_actor': {
      const cx = minX + w / 2;
      const headR = Math.max(8 * scale, Math.min(w * 0.28, h * 0.14));
      const headY = minY + headR + 2 * scale;
      const bodyTop = headY + headR;
      const bodyBottom = minY + h * 0.64;
      const armY = bodyTop + (bodyBottom - bodyTop) * 0.28;
      const legBottom = minY + h * 0.86;
      ctx.beginPath();
      ctx.arc(cx, headY, headR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cx, bodyTop);
      ctx.lineTo(cx, bodyBottom);
      ctx.moveTo(cx - Math.max(14 * scale, w * 0.38), armY);
      ctx.lineTo(cx + Math.max(14 * scale, w * 0.38), armY);
      ctx.moveTo(cx, bodyBottom);
      ctx.lineTo(cx - Math.max(12 * scale, w * 0.32), legBottom);
      ctx.moveTo(cx, bodyBottom);
      ctx.lineTo(cx + Math.max(12 * scale, w * 0.32), legBottom);
      ctx.stroke();
      drawLabel(shape.label || '参与者', cx, minY + h * 0.95, 13);
      break;
    }

    case 'uml_boundary': {
      ctx.beginPath();
      ctx.rect(minX, minY, w, h);
      ctx.stroke();
      drawLabel(shape.label || '系统边界', minX + w / 2, minY + 18 * scale, 14);
      break;
    }

    case 'uml_class': {
      const headerH = Math.max(26 * scale, h * 0.26);
      const midH = Math.max(26 * scale, h * 0.36);
      ctx.beginPath();
      ctx.rect(minX, minY, w, h);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(minX, minY + headerH);
      ctx.lineTo(minX + w, minY + headerH);
      ctx.moveTo(minX, minY + headerH + midH);
      ctx.lineTo(minX + w, minY + headerH + midH);
      ctx.stroke();
      drawLabel(shape.label || 'ClassName', minX + w / 2, minY + headerH / 2, 14);
      if (shape.subLabels?.[0]) drawLabel(shape.subLabels[0], minX + w / 2, minY + headerH + midH / 2, 12);
      if (shape.subLabels?.[1]) drawLabel(shape.subLabels[1], minX + w / 2, minY + headerH + midH + (h - headerH - midH) / 2, 12);
      break;
    }

    case 'uml_dependency':
    case 'uml_include':
    case 'uml_extend': {
      ctx.setLineDash([8 * scale, 6 * scale]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawArrowHead(ctx, x1, y1, x2, y2, headLen, 'open');
      const stereo =
        shape.kind === 'uml_include' ? '«include»' : shape.kind === 'uml_extend' ? '«extend»' : shape.label || '';
      if (stereo) drawLabel(stereo, (x1 + x2) / 2, (y1 + y2) / 2 - 12 * scale, 13);
      break;
    }

    case 'uml_generalization':
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawArrowHead(ctx, x1, y1, x2, y2, headLen, 'hollow_triangle');
      break;

    case 'uml_aggregation':
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawArrowHead(ctx, x1, y1, x2, y2, headLen, 'hollow_diamond');
      break;

    case 'uml_composition':
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      drawArrowHead(ctx, x1, y1, x2, y2, headLen, 'filled_diamond');
      break;

    case 'uml_lifeline': {
      const boxH = Math.max(30 * scale, Math.min(48 * scale, h * 0.22));
      const boxW = Math.max(68 * scale, w);
      const boxX = minX + (w - boxW) / 2;
      ctx.beginPath();
      ctx.rect(boxX, minY, boxW, boxH);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.stroke();
      drawLabel(shape.label || ':Object', boxX + boxW / 2, minY + boxH / 2, 13);
      ctx.setLineDash([7 * scale, 6 * scale]);
      ctx.beginPath();
      ctx.moveTo(boxX + boxW / 2, minY + boxH);
      ctx.lineTo(boxX + boxW / 2, minY + Math.max(h, boxH + 80 * scale));
      ctx.stroke();
      break;
    }
  }

  if (options?.selected) {
    ctx.setLineDash([6 * scale, 4 * scale]);
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = Math.max(1.2, 1.5 * scale);
    ctx.strokeRect(minX - 5 * scale, minY - 5 * scale, Math.max(10 * scale, w + 10 * scale), Math.max(10 * scale, h + 10 * scale));
  }

  ctx.restore();
}

export function drawTextElement(
  ctx: CanvasRenderingContext2D,
  textEl: HandwritingTextElement,
  width: number,
  height: number,
  options?: { selected?: boolean }
): void {
  const scale = width / 1000;
  const px = textEl.x * width;
  const py = textEl.y * height;
  const fontPx = Math.max(12, Math.round(textEl.fontSize * scale));

  ctx.save();
  ctx.fillStyle = textEl.color;
  ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
  ctx.textBaseline = 'alphabetic';
  const lines = textEl.text.split('\n');
  let maxW = 0;
  lines.forEach((line, i) => {
    const m = ctx.measureText(line);
    if (m.width > maxW) maxW = m.width;
    ctx.fillText(line, px, py + i * fontPx * 1.35);
  });

  if (options?.selected) {
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = Math.max(1.2, 1.4 * scale);
    ctx.setLineDash([5 * scale, 4 * scale]);
    ctx.strokeRect(px - 4 * scale, py - fontPx, Math.max(30 * scale, maxW + 8 * scale), lines.length * fontPx * 1.35 + 6 * scale);
  }
  ctx.restore();
}

export function renderPageToContext(
  ctx: CanvasRenderingContext2D,
  page: HandwritingPage,
  width: number,
  height: number,
  options?: {
    darkPaper?: boolean;
    exportMode?: boolean;
    backgroundImage?: HTMLImageElement | null;
    selectedStrokeIds?: Set<string>;
    selectedShapeIds?: Set<string>;
    selectedTextIds?: Set<string>;
  }
): void {
  drawPaperBackground(ctx, width, height, page.template, {
    darkPaper: options?.darkPaper,
    exportMode: options?.exportMode,
  });

  // Render immutable question diagram background if annotating on original image (Chapter 10)
  if (options?.backgroundImage && options.backgroundImage.complete && options.backgroundImage.naturalWidth > 0) {
    const img = options.backgroundImage;
    const pad = width * 0.03;
    const availW = width - pad * 2;
    const availH = height - pad * 2;
    const scale = Math.min(availW / img.naturalWidth, availH / img.naturalHeight);
    const drawW = img.naturalWidth * scale;
    const drawH = img.naturalHeight * scale;
    const dx = (width - drawW) / 2;
    const dy = (height - drawH) / 2;
    ctx.drawImage(img, dx, dy, drawW, drawH);
  }

  // If any legacy `eraser_pixel` strokes exist in historical docs, composite ink on a
  // transparent offscreen canvas so `destination-out` erases ONLY ink and NEVER erases grid/ruled paper!
  const hasLegacyEraserStrokes = page.strokes.some((s) => s.tool === 'eraser_pixel');

  if (hasLegacyEraserStrokes && typeof document !== 'undefined') {
    const inkCanvas = document.createElement('canvas');
    inkCanvas.width = width;
    inkCanvas.height = height;
    const inkCtx = inkCanvas.getContext('2d');
    if (inkCtx) {
      for (const s of page.strokes) {
        if (s.tool === 'highlighter') {
          drawStroke(inkCtx, s, width, height, {
            darkPaper: options?.darkPaper && !options?.exportMode,
            selected: options?.selectedStrokeIds?.has(s.id),
          });
        }
      }
      for (const sh of page.shapes) {
        drawShape(inkCtx, sh, width, height, { selected: options?.selectedShapeIds?.has(sh.id) });
      }
      for (const s of page.strokes) {
        if (s.tool !== 'highlighter') {
          drawStroke(inkCtx, s, width, height, {
            darkPaper: options?.darkPaper && !options?.exportMode,
            selected: options?.selectedStrokeIds?.has(s.id),
          });
        }
      }
      ctx.drawImage(inkCanvas, 0, 0);
    }
  } else {
    // Fast direct path (all vector-split partial erases leave zero eraser_pixel strokes!)
    for (const s of page.strokes) {
      if (s.tool === 'highlighter') {
        drawStroke(ctx, s, width, height, {
          darkPaper: options?.darkPaper && !options?.exportMode,
          selected: options?.selectedStrokeIds?.has(s.id),
        });
      }
    }
    for (const sh of page.shapes) {
      drawShape(ctx, sh, width, height, { selected: options?.selectedShapeIds?.has(sh.id) });
    }
    for (const s of page.strokes) {
      if (s.tool !== 'highlighter') {
        drawStroke(ctx, s, width, height, {
          darkPaper: options?.darkPaper && !options?.exportMode,
          selected: options?.selectedStrokeIds?.has(s.id),
        });
      }
    }
  }
  for (const t of page.texts) {
    drawTextElement(ctx, t, width, height, { selected: options?.selectedTextIds?.has(t.id) });
  }
}

/**
 * Draws a crisp live eraser ring (real proportional radius!) on the overlay canvas during erasing/hover.
 */
export function drawEraserCursor(
  ctx: CanvasRenderingContext2D,
  nx: number,
  ny: number,
  eraserWidth: number,
  mode: 'eraser_stroke' | 'eraser_pixel',
  width: number,
  height: number
): void {
  const scale = width / 1000;
  const r = Math.max(5, (eraserWidth * scale) / 2);
  const cx = nx * width;
  const cy = ny * height;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  if (mode === 'eraser_stroke') {
    ctx.fillStyle = 'rgba(244, 63, 94, 0.12)';
    ctx.strokeStyle = 'rgba(225, 29, 72, 0.85)';
    ctx.setLineDash([4, 3]);
  } else {
    ctx.fillStyle = 'rgba(99, 102, 241, 0.12)';
    ctx.strokeStyle = 'rgba(79, 70, 229, 0.88)';
    ctx.setLineDash([]);
  }
  ctx.lineWidth = Math.max(1.4, 1.6 * scale);
  ctx.fill();
  ctx.stroke();
  ctx.restore();
}

/**
 * Draws a subtle Apple Pencil / stylus hover preview dot at the tip position.
 */
export function drawStylusHoverCursor(
  ctx: CanvasRenderingContext2D,
  nx: number,
  ny: number,
  color: string,
  strokeWidth: number,
  isHighlighter: boolean,
  width: number,
  height: number
): void {
  const scale = width / 1000;
  const r = Math.max(2.5, ((isHighlighter ? strokeWidth * 3.8 : strokeWidth) * scale) / 2);
  const cx = nx * width;
  const cy = ny * height;
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.globalAlpha = isHighlighter ? 0.25 : 0.45;
  ctx.fill();
  ctx.globalAlpha = 0.85;
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.restore();
}

async function loadImageForExport(url: string): Promise<HTMLImageElement | null> {
  if (!url) return null;
  try {
    const resp = await fetch(url, { credentials: 'include' });
    if (!resp.ok) return null;
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = objUrl;
      await img.decode();
      return img;
    } finally {
      // keep objUrl until image decoded; browser keeps decoded bitmap in HTMLImageElement
      setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
    }
  } catch {
    return null;
  }
}

/**
 * Exports all NON-BLANK formal answer sheet pages in exact page order into crisp HD data URLs
 * for AI vision grading (Chapter 12).
 * - Clean white background, subtle faded guide lines, composited original diagram background, ZERO UI chrome.
 * - Auto-crops excess blank margins with generous safe padding so fine subscripts, minus signs, decimal points,
 *   formula edges, and UML labels render at maximum clarity!
 * - Prefers lossless PNG (zero JPEG mosquito artifacts around ink) with high-quality JPEG fallback for huge drawings.
 * - Strictly refuses to export `scratchpad` documents!
 */
export async function exportAnswerDocToHdImages(
  doc: HandwritingDocument,
  options?: { maxPages?: number; maxEdgePx?: number; autoCrop?: boolean }
): Promise<string[]> {
  if (doc.sheetKind !== 'answer') return [];
  const maxPages = options?.maxPages ?? 6;
  const maxEdgePx = options?.maxEdgePx ?? 1920;
  const autoCrop = options?.autoCrop !== false;
  const nonBlank = doc.pages
    .filter((p) => isPageNonBlank(p))
    .sort((a, b) => a.order - b.order)
    .slice(0, maxPages);

  const outputs: string[] = [];
  for (const page of nonBlank) {
    const crop = autoCrop ? computeAnswerExportCropRect(page) : { x: 0, y: 0, width: 1, height: 1, cropped: false };
    const cropLogicalW = Math.max(100, page.width * crop.width);
    const cropLogicalH = Math.max(100, page.height * crop.height);

    // Choose high-DPI scale so cropped region reaches crisp readability (at least 1.5x logical density, capped at maxEdgePx)
    const desiredScale = Math.min(maxEdgePx / Math.max(cropLogicalW, cropLogicalH), 2.4);
    const effectiveScale = Math.max(1.25, desiredScale);
    const fullW = Math.round(page.width * effectiveScale);
    const fullH = Math.round(page.height * effectiveScale);

    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = fullW;
    fullCanvas.height = fullH;
    const fullCtx = fullCanvas.getContext('2d');
    if (!fullCtx) continue;

    const bgImg = page.backgroundImageUrl ? await loadImageForExport(page.backgroundImageUrl) : null;
    renderPageToContext(fullCtx, page, fullW, fullH, {
      darkPaper: false,
      exportMode: true,
      backgroundImage: bgImg,
    });

    const sx = Math.max(0, Math.floor(crop.x * fullW));
    const sy = Math.max(0, Math.floor(crop.y * fullH));
    const sw = Math.max(320, Math.min(fullW - sx, Math.ceil(crop.width * fullW)));
    const sh = Math.max(240, Math.min(fullH - sy, Math.ceil(crop.height * fullH)));

    const footerPad = nonBlank.length > 1 || page.label ? 34 : 0;
    const outCanvas = document.createElement('canvas');
    outCanvas.width = sw;
    outCanvas.height = sh + footerPad;
    const outCtx = outCanvas.getContext('2d');
    if (!outCtx) continue;

    outCtx.fillStyle = '#ffffff';
    outCtx.fillRect(0, 0, outCanvas.width, outCanvas.height);
    outCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

    // Subtle page footer tag for AI multi-page ordering clarity
    if (footerPad > 0) {
      outCtx.save();
      outCtx.fillStyle = 'rgba(71, 85, 105, 0.78)';
      outCtx.font = `600 ${Math.max(14, Math.round(sw * 0.015))}px -apple-system, BlinkMacSystemFont, sans-serif`;
      outCtx.textAlign = 'right';
      outCtx.fillText(
        `${page.label ? `${page.label} · ` : ''}第 ${outputs.length + 1} / ${nonBlank.length} 页`,
        outCanvas.width - 20,
        outCanvas.height - 10
      );
      outCtx.restore();
    }

    // Prefer lossless PNG for razor-sharp thin ink, subscripts, minus signs & decimal points!
    let dataUrl = outCanvas.toDataURL('image/png');
    if (dataUrl.length > 1_350_000) {
      for (const q of [0.94, 0.86, 0.76]) {
        const candidate = outCanvas.toDataURL('image/jpeg', q);
        if (candidate.length < 1_050_000) {
          dataUrl = candidate;
          break;
        }
        dataUrl = candidate;
      }
    }
    if (dataUrl.startsWith('data:image/')) {
      outputs.push(dataUrl);
    }
  }
  return outputs;
}
