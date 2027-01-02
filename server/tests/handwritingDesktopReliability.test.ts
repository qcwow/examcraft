import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  computeToolCursorGeometry,
  isHoverCursorPointerType,
} from '../../src/features/handwriting/engine/cursorMetrics.ts';
import { getEraserRadiusLogical } from '../../src/features/handwriting/engine/partialEraser.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

describe('Desktop Handwriting Workbench: Eraser Cursor Precision & Black-Screen Root-Cause Regression Suite', () => {
  test('1. Eraser cursor diameter matches actual erasing radius 1:1 across canvas zooms (50%/100%/200%), eraser sizes, and orientations', () => {
    const pageWidths = [1000, 1414];
    const eraserWidths = [10, 16, 28, 40];
    const zoomRatios = [0.5, 0.8, 1.0, 1.25, 1.5, 2.0];

    for (const pw of pageWidths) {
      for (const ew of eraserWidths) {
        const expectedLogicalRadius = getEraserRadiusLogical(ew, pw);
        for (const z of zoomRatios) {
          const renderedW = Math.round(800 * z);
          const geom = computeToolCursorGeometry({
            tool: 'eraser_stroke',
            eraserWidth: ew,
            strokeWidth: 2.6,
            pageWidth: pw,
            renderedPageWidthCss: renderedW,
            customDomCursorVisible: true,
          });
          const expectedCssDiameter = Math.max(8, Math.round(expectedLogicalRadius * 2 * (renderedW / pw) * 10) / 10);
          assert.equal(geom.kind, 'eraser_stroke');
          assert.equal(
            geom.diameterCssPx,
            expectedCssDiameter,
            `Diameter mismatch for pageW=${pw}, eraserW=${ew}, zoom=${z}`
          );
          assert.equal(geom.hideNativeCursor, true);
          assert.equal(geom.nativeCursor, 'none');
        }
      }
    }
  });

  test('2. Fail-safe native cursor guard: native mouse NEVER disappears when custom DOM cursor is unavailable or hidden', () => {
    for (const eraserTool of ['eraser_stroke', 'eraser_pixel'] as const) {
      const hidden = computeToolCursorGeometry({
        tool: eraserTool,
        eraserWidth: 16,
        strokeWidth: 2.6,
        pageWidth: 1000,
        renderedPageWidthCss: 800,
        customDomCursorVisible: false,
      });
      assert.equal(hidden.hideNativeCursor, false, 'Must NOT hide native cursor until custom DOM cursor is visible');
      assert.equal(hidden.nativeCursor, 'crosshair', 'Must keep visible crosshair fallback before DOM cursor mounts');

      const visible = computeToolCursorGeometry({
        tool: eraserTool,
        eraserWidth: 16,
        strokeWidth: 2.6,
        pageWidth: 1000,
        renderedPageWidthCss: 800,
        customDomCursorVisible: true,
      });
      assert.equal(visible.hideNativeCursor, true);
      assert.equal(visible.nativeCursor, 'none');
    }
  });

  test('3. Desktop hover pointer detection supports BOTH mouse and pen while excluding touch fingers', () => {
    assert.equal(isHoverCursorPointerType('mouse'), true);
    assert.equal(isHoverCursorPointerType('pen'), true);
    assert.equal(isHoverCursorPointerType('touch'), false);
    assert.equal(isHoverCursorPointerType(''), false);
    assert.equal(isHoverCursorPointerType(null), false);
  });

  test('4. All desktop tools expose distinct, accurate cursor states (pan grab/grabbing, text, lasso, shape, brushes, readOnly)', () => {
    const panIdle = computeToolCursorGeometry({
      tool: 'pan',
      eraserWidth: 16,
      strokeWidth: 2.6,
      pageWidth: 1000,
      renderedPageWidthCss: 800,
      isPanning: false,
      customDomCursorVisible: false,
    });
    assert.equal(panIdle.nativeCursor, 'grab');

    const panActive = computeToolCursorGeometry({
      tool: 'pan',
      eraserWidth: 16,
      strokeWidth: 2.6,
      pageWidth: 1000,
      renderedPageWidthCss: 800,
      isPanning: true,
      customDomCursorVisible: false,
    });
    assert.equal(panActive.nativeCursor, 'grabbing');

    const textTool = computeToolCursorGeometry({
      tool: 'text',
      eraserWidth: 16,
      strokeWidth: 2.6,
      pageWidth: 1000,
      renderedPageWidthCss: 800,
      customDomCursorVisible: false,
    });
    assert.equal(textTool.nativeCursor, 'text');

    const lassoTool = computeToolCursorGeometry({
      tool: 'lasso',
      eraserWidth: 16,
      strokeWidth: 2.6,
      pageWidth: 1000,
      renderedPageWidthCss: 800,
      customDomCursorVisible: false,
    });
    assert.equal(lassoTool.nativeCursor, 'crosshair');

    const penTool = computeToolCursorGeometry({
      tool: 'pen',
      eraserWidth: 16,
      strokeWidth: 2.6,
      pageWidth: 1000,
      renderedPageWidthCss: 800,
      customDomCursorVisible: true,
    });
    assert.equal(penTool.kind, 'brush_tip');
    assert.equal(penTool.nativeCursor, 'crosshair');
    assert.equal(penTool.hideNativeCursor, false);

    const readOnlyMode = computeToolCursorGeometry({
      tool: 'eraser_stroke',
      eraserWidth: 16,
      strokeWidth: 2.6,
      pageWidth: 1000,
      renderedPageWidthCss: 800,
      readOnly: true,
      customDomCursorVisible: true,
    });
    assert.equal(readOnlyMode.nativeCursor, 'default');
    assert.equal(readOnlyMode.hideNativeCursor, false);
  });

  test('5. Black-screen prevention invariants: ZERO dark Suspense overlays, local ErrorBoundary, idle preloading, canvas context-loss & GPU cleanup, IDB timeout guards', () => {
    const drillSrc = fs.readFileSync(path.join(ROOT, 'src/components/DrillView.tsx'), 'utf8');
    const mockSrc = fs.readFileSync(path.join(ROOT, 'src/components/MockExamView.tsx'), 'utf8');
    const barSrc = fs.readFileSync(path.join(ROOT, 'src/features/handwriting/components/HandwritingAnswerBar.tsx'), 'utf8');
    const hostSrc = fs.readFileSync(path.join(ROOT, 'src/features/handwriting/components/HandwritingWorkbenchHost.tsx'), 'utf8');
    const stageSrc = fs.readFileSync(path.join(ROOT, 'src/features/handwriting/components/HandwritingCanvasStage.tsx'), 'utf8');
    const storageSrc = fs.readFileSync(path.join(ROOT, 'src/features/handwriting/storage/handwritingStorage.ts'), 'utf8');

    // No sudden full-screen dark Suspense fallbacks in any workbench host!
    assert.equal(drillSrc.includes('bg-slate-950/60'), false, 'DrillView must NOT render dark full-screen Suspense overlay');
    assert.equal(mockSrc.includes('bg-slate-950/60'), false, 'MockExamView must NOT render dark full-screen Suspense overlay');
    assert.equal(barSrc.includes('加载手写板'), false, 'HandwritingAnswerBar must use unified HandwritingWorkbenchHost');

    // Unified Host with ErrorBoundary, stale-chunk detection, theme-aware skeleton & preloader
    assert.ok(hostSrc.includes('HandwritingWorkbenchErrorBoundary'));
    assert.ok(hostSrc.includes('isChunkLoadError'));
    assert.ok(hostSrc.includes('正在打开草稿纸'));
    assert.ok(hostSrc.includes('preloadHandwritingWorkbench'));
    assert.ok(hostSrc.includes('eyecare'));
    assert.ok(drillSrc.includes('preloadHandwritingWorkbench'));
    assert.ok(mockSrc.includes('preloadHandwritingWorkbench'));

    // Canvas stage has rAF DOM cursor, contextlost/contextrestored, GPU buffer release on unmount, and mouse+pen hover
    assert.ok(stageSrc.includes('hw-custom-cursor'));
    assert.ok(stageSrc.includes('isHoverCursorPointerType'));
    assert.ok(stageSrc.includes("'contextlost'"));
    assert.ok(stageSrc.includes("'contextrestored'"));
    assert.ok(stageSrc.includes('base.width = 0'));
    assert.ok(stageSrc.includes('live.width = 0'));

    // IndexedDB open & read have timeout + onblocked + corrupt pages sanitization
    assert.ok(storageSrc.includes('IDB_OPEN_TIMEOUT_MS'));
    assert.ok(storageSrc.includes('req.onblocked'));
    assert.ok(storageSrc.includes('sanitizedPages'));
  });
});
