import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  applyResizeDelta,
  clampBallPosition,
  clampFloatingRect,
  computeDefaultFloatingRect,
} from '../../src/features/ai-agent/utils/windowGeometry.ts';

describe('Floating AI Teacher Window Geometry (Drag Clamp, 8-Way Resize & Viewport Shrink)', () => {
  it('1. Computes default 440x640 floating window cleanly inside 1440x900 desktop viewport', () => {
    const r = computeDefaultFloatingRect(1440, 900);
    assert.equal(r.width, 440);
    assert.equal(r.height, 640);
    assert.ok(r.x >= 12 && r.x + r.width <= 1440 - 12);
    assert.ok(r.y >= 12 && r.y + r.height <= 900 - 12);
  });

  it('2. Clamps out-of-bounds drag coordinates and shrinks safely when browser viewport shrinks', () => {
    // Dragged wildly off top-left and bottom-right
    const offTopLeft = clampFloatingRect({ x: -500, y: -300, width: 440, height: 640 }, 1440, 900);
    assert.equal(offTopLeft.x, 12);
    assert.equal(offTopLeft.y, 12);

    const offBottomRight = clampFloatingRect({ x: 3000, y: 2000, width: 440, height: 640 }, 1440, 900);
    assert.equal(offBottomRight.x, 1440 - 440 - 12);
    assert.equal(offBottomRight.y, 900 - 640 - 12);

    // Viewport shrinks from 1440x900 down to 800x500 -> window stays inside bounds & respects min size
    const shrunk = clampFloatingRect({ x: 950, y: 250, width: 600, height: 640 }, 800, 500);
    assert.ok(shrunk.width <= 800 - 24 && shrunk.width >= 340);
    assert.ok(shrunk.height <= 500 - 24 && shrunk.height >= 360);
    assert.ok(shrunk.x >= 12 && shrunk.x + shrunk.width <= 800 - 12);
    assert.ok(shrunk.y >= 12 && shrunk.y + shrunk.height <= 500 - 12);
  });

  it('3. 8-direction resize respects min (340x360), max viewport bounds, and anchors opposite edges', () => {
    const start = { x: 400, y: 150, width: 440, height: 500 };

    // Southeast grow (+120, +80) keeps top-left (400, 150) anchored
    const se = applyResizeDelta(start, 'se', 120, 80, 1440, 900);
    assert.equal(se.x, 400);
    assert.equal(se.y, 150);
    assert.equal(se.width, 560);
    assert.equal(se.height, 580);

    // Northwest grow (-100, -60) keeps bottom-right (840, 650) anchored
    const nw = applyResizeDelta(start, 'nw', -100, -60, 1440, 900);
    assert.equal(nw.x, 300);
    assert.equal(nw.y, 90);
    assert.equal(nw.x + nw.width, 840);
    assert.equal(nw.y + nw.height, 650);

    // Shrinking below minimum clamps strictly to 340x360 while keeping bottom-right anchored
    const tooSmall = applyResizeDelta(start, 'nw', 500, 500, 1440, 900);
    assert.equal(tooSmall.width, 340);
    assert.equal(tooSmall.height, 360);
    assert.equal(tooSmall.x + tooSmall.width, 840);
    assert.equal(tooSmall.y + tooSmall.height, 650);

    // Ball clamping keeps floating ball visible on screen
    const ball = clampBallPosition({ right: 5000, bottom: -50 }, 1200, 800);
    assert.equal(ball.right, 1200 - 68);
    assert.equal(ball.bottom, 16);
  });
});
