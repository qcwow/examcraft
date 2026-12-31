import type { GraphViewport } from './viewportManager';

export interface GesturePoint {
  x: number;
  y: number;
}

export type GestureMode = 'idle' | 'single_pan' | 'single_node' | 'pinch' | 'pinch_cooldown';

export interface GestureState {
  mode: GestureMode;
  activePointers: Map<number, GesturePoint>;
  primaryPointerId: number | null;
  startPoint: GesturePoint;
  origViewport: GraphViewport;
  nodeId: string | null;
  origNodePos: GesturePoint | null;
  moved: boolean;
  wasPinching: boolean;
  pinchStartDist: number;
  pinchStartMid: GesturePoint;
  pinchStartViewport: GraphViewport;
}

export interface GestureUpOutcome {
  shouldEmitClick: boolean;
  clickPoint: GesturePoint | null;
  shouldPersistViewport: boolean;
  shouldPersistNodePos: boolean;
  draggedNodeId: string | null;
}

const MOVE_DEADZONE_PX = 5;
const MIN_SCALE = 0.35;
const MAX_SCALE = 2.8;

export function createGestureState(): GestureState {
  return {
    mode: 'idle',
    activePointers: new Map(),
    primaryPointerId: null,
    startPoint: { x: 0, y: 0 },
    origViewport: { x: 0, y: 0, scale: 1 },
    nodeId: null,
    origNodePos: null,
    moved: false,
    wasPinching: false,
    pinchStartDist: 1,
    pinchStartMid: { x: 0, y: 0 },
    pinchStartViewport: { x: 0, y: 0, scale: 1 },
  };
}

export function resetGestureState(state: GestureState): void {
  state.mode = 'idle';
  state.activePointers.clear();
  state.primaryPointerId = null;
  state.nodeId = null;
  state.origNodePos = null;
  state.moved = false;
  state.wasPinching = false;
}

function getTwoPointerMetrics(pointers: Map<number, GesturePoint>): { dist: number; mid: GesturePoint } | null {
  if (pointers.size < 2) return null;
  const iter = pointers.values();
  const p1 = iter.next().value as GesturePoint;
  const p2 = iter.next().value as GesturePoint;
  return {
    dist: Math.max(10, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
    mid: { x: (p1.x + p2.x) * 0.5, y: (p1.y + p2.y) * 0.5 },
  };
}

/**
 * Handle pointerdown in unified Pointer Events gesture machine.
 * - 1st pointer starts single_pan or single_node (if dragging an editable node).
 * - 2nd pointer IMMEDIATELY transitions to pinch, suspending single-finger pan/node-drag and suppressing tap!
 */
export function gesturePointerDown(
  state: GestureState,
  pointerId: number,
  point: GesturePoint,
  currentViewport: GraphViewport,
  nodeHit?: { nodeId: string; x: number; y: number } | null
): { enteredPinch: boolean } {
  state.activePointers.set(pointerId, { x: point.x, y: point.y });

  if (state.activePointers.size >= 2) {
    const metrics = getTwoPointerMetrics(state.activePointers)!;
    state.mode = 'pinch';
    state.wasPinching = true;
    state.moved = true;
    state.nodeId = null;
    state.origNodePos = null;
    state.pinchStartDist = metrics.dist;
    state.pinchStartMid = metrics.mid;
    state.pinchStartViewport = { ...currentViewport };
    return { enteredPinch: true };
  }

  // First finger / mouse button down
  state.primaryPointerId = pointerId;
  state.startPoint = { x: point.x, y: point.y };
  state.origViewport = { ...currentViewport };
  state.moved = false;
  state.wasPinching = false;

  if (nodeHit) {
    state.mode = 'single_node';
    state.nodeId = nodeHit.nodeId;
    state.origNodePos = { x: nodeHit.x, y: nodeHit.y };
  } else {
    state.mode = 'single_pan';
    state.nodeId = null;
    state.origNodePos = null;
  }

  return { enteredPinch: false };
}

export type GestureMoveAction =
  | { kind: 'none' }
  | { kind: 'hover'; point: GesturePoint }
  | { kind: 'viewport'; viewport: GraphViewport }
  | { kind: 'node_move'; nodeId: string; worldPos: GesturePoint };

/**
 * Handle pointermove cleanly across hover, single pan, single node drag, and two-finger pinch+pan.
 */
export function gesturePointerMove(
  state: GestureState,
  pointerId: number,
  point: GesturePoint,
  currentViewport: GraphViewport
): GestureMoveAction {
  if (!state.activePointers.has(pointerId)) {
    if (state.mode === 'idle') {
      return { kind: 'hover', point };
    }
    return { kind: 'none' };
  }

  state.activePointers.set(pointerId, { x: point.x, y: point.y });

  if (state.mode === 'pinch') {
    const metrics = getTwoPointerMetrics(state.activePointers);
    if (!metrics) return { kind: 'none' };

    const rawScale = state.pinchStartViewport.scale * (metrics.dist / Math.max(10, state.pinchStartDist));
    const nextScale = Math.max(MIN_SCALE, Math.min(MAX_SCALE, rawScale));
    const ratio = nextScale / state.pinchStartViewport.scale;

    // Scale around initial pinch midpoint AND translate smoothly with live midpoint delta!
    const nextX =
      metrics.mid.x - (state.pinchStartMid.x - state.pinchStartViewport.x) * ratio;
    const nextY =
      metrics.mid.y - (state.pinchStartMid.y - state.pinchStartViewport.y) * ratio;

    return {
      kind: 'viewport',
      viewport: { x: nextX, y: nextY, scale: nextScale },
    };
  }

  // While cooling down after a 2-finger pinch (1 finger still resting on glass), do NOT pan wildly or click!
  if (state.mode === 'pinch_cooldown') {
    return { kind: 'none' };
  }

  if (pointerId !== state.primaryPointerId) {
    return { kind: 'none' };
  }

  const dx = point.x - state.startPoint.x;
  const dy = point.y - state.startPoint.y;
  if (!state.moved && Math.hypot(dx, dy) > MOVE_DEADZONE_PX) {
    state.moved = true;
  }

  if (!state.moved) return { kind: 'none' };

  if (state.mode === 'single_pan') {
    return {
      kind: 'viewport',
      viewport: {
        ...currentViewport,
        x: state.origViewport.x + dx,
        y: state.origViewport.y + dy,
      },
    };
  }

  if (state.mode === 'single_node' && state.nodeId && state.origNodePos) {
    return {
      kind: 'node_move',
      nodeId: state.nodeId,
      worldPos: {
        x: state.origNodePos.x + dx / currentViewport.scale,
        y: state.origNodePos.y + dy / currentViewport.scale,
      },
    };
  }

  return { kind: 'none' };
}

/**
 * Handle pointerup:
 * - Lifting 1 of 2 pinch fingers moves into pinch_cooldown (NO accidental jump or cluster tap!).
 * - Lifting the final finger after a pinch resets cleanly without emitting a click.
 * - Single-finger tap without exceeding deadzone emits a click.
 */
export function gesturePointerUp(
  state: GestureState,
  pointerId: number,
  point: GesturePoint
): GestureUpOutcome {
  const wasTracked = state.activePointers.has(pointerId);
  state.activePointers.delete(pointerId);

  if (!wasTracked) {
    return {
      shouldEmitClick: false,
      clickPoint: null,
      shouldPersistViewport: false,
      shouldPersistNodePos: false,
      draggedNodeId: null,
    };
  }

  // Transitioning from 2+ fingers down to 1 finger still touching: enter cooldown!
  if (state.mode === 'pinch' || state.mode === 'pinch_cooldown') {
    if (state.activePointers.size > 0) {
      state.mode = 'pinch_cooldown';
      return {
        shouldEmitClick: false,
        clickPoint: null,
        shouldPersistViewport: false,
        shouldPersistNodePos: false,
        draggedNodeId: null,
      };
    }
    // All fingers lifted after pinch -> persist viewport cleanly and reset!
    resetGestureState(state);
    return {
      shouldEmitClick: false,
      clickPoint: null,
      shouldPersistViewport: true,
      shouldPersistNodePos: false,
      draggedNodeId: null,
    };
  }

  if (state.activePointers.size > 0) {
    return {
      shouldEmitClick: false,
      clickPoint: null,
      shouldPersistViewport: false,
      shouldPersistNodePos: false,
      draggedNodeId: null,
    };
  }

  const prevMode = state.mode;
  const moved = state.moved;
  const wasPinching = state.wasPinching;
  const draggedNodeId = state.nodeId;
  resetGestureState(state);

  if (!moved && !wasPinching) {
    return {
      shouldEmitClick: true,
      clickPoint: { x: point.x, y: point.y },
      shouldPersistViewport: false,
      shouldPersistNodePos: false,
      draggedNodeId: null,
    };
  }

  return {
    shouldEmitClick: false,
    clickPoint: null,
    shouldPersistViewport: prevMode === 'single_pan' && moved,
    shouldPersistNodePos: prevMode === 'single_node' && moved && Boolean(draggedNodeId),
    draggedNodeId,
  };
}

/**
 * Handle pointercancel or lostpointercapture safely:
 * removes cancelled pointer (or resets fully when capture is lost) and NEVER triggers accidental click.
 */
export function gesturePointerCancel(
  state: GestureState,
  pointerId?: number
): { shouldPersistViewport: boolean } {
  const hadMovement = state.moved || state.wasPinching;
  if (pointerId !== undefined) {
    state.activePointers.delete(pointerId);
  }
  if (pointerId === undefined || state.activePointers.size === 0) {
    resetGestureState(state);
    return { shouldPersistViewport: hadMovement };
  }
  // One finger cancelled during multi-touch -> move remaining finger to pinch_cooldown
  state.mode = 'pinch_cooldown';
  state.wasPinching = true;
  return { shouldPersistViewport: false };
}
