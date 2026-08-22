/**
 * SpatialReasoning.js – Spatial hazard classification with calibrated optical distance.
 *
 * Distance Model (improved):
 *   Distance (m) = (RealObjectHeight_m × FocalLength_px × CalibrationFactor) / BBoxHeight_px
 *
 * Key improvements over previous version:
 *   - Uses bbox HEIGHT as primary dimension (more stable than max(w,h) for wide objects)
 *   - Per-class calibration multipliers (COCO-SSD boxes are known to be loose for some classes)
 *   - Dynamic focal length derived from actual device pixel ratio instead of fixed 600/800
 *   - Extended clamp: 0.3m – 12m (was 0.2m – 8m)
 *   - Wider class coverage with corrected real-world heights for TV, bench, mouse
 */

export const TIER = { HAZARD: 1, CAUTION: 2, BG: 3 };

/**
 * Real-world HEIGHT dictionary (meters).
 * Heights represent the typical visible height from a standing person's perspective.
 */
const REAL_HEIGHTS = {
    // People & large animals
    person: 1.70, horse: 1.50, cow: 1.40, giraffe: 4.00, elephant: 3.00,
    bear: 1.00, zebra: 1.40, sheep: 1.00, dog: 0.50, cat: 0.35, bird: 0.25,

    // Vehicles
    car: 1.50, truck: 2.50, bus: 3.20, motorcycle: 1.10, bicycle: 1.00,
    airplane: 10.0, train: 3.00, boat: 2.00,

    // Road furniture
    'traffic light': 0.80, 'fire hydrant': 0.55, 'stop sign': 0.75,
    'parking meter': 1.20, bench: 0.50,   // bench: seat height ~0.5m when viewed from front

    // Furniture (indoors)
    chair: 0.90, couch: 0.85, bed: 0.60, 'dining table': 0.78, toilet: 0.42,
    'potted plant': 0.55,

    // Electronics — CORRECTED (COCO-SSD boxes tend to be 15-25% oversized for screens)
    tv: 0.65,        // typical 43" TV is ~55cm tall
    laptop: 0.28,    // open laptop screen ~28cm
    'cell phone': 0.14, phone: 0.14,
    keyboard: 0.04,  // very flat, use width not height → handled via HORIZONTAL flag
    mouse: 0.06,     // tiny, use width
    remote: 0.18,
    microwave: 0.30, oven: 0.80, toaster: 0.20, refrigerator: 1.80,
    sink: 0.25,

    // Small kitchen items
    bottle: 0.28, 'wine glass': 0.22, cup: 0.12,
    fork: 0.20, knife: 0.20, spoon: 0.18, bowl: 0.12,

    // Food (very small — distance estimate is for object-in-hand inspection)
    banana: 0.20, apple: 0.08, sandwich: 0.12, orange: 0.09,
    broccoli: 0.18, carrot: 0.18, 'hot dog': 0.15, pizza: 0.32,
    donut: 0.10, cake: 0.18,

    // Bags & accessories
    backpack: 0.45, umbrella: 1.00, handbag: 0.28, tie: 0.50,
    suitcase: 0.65, 'teddy bear': 0.40,

    // Sports
    frisbee: 0.25, skis: 1.50, snowboard: 1.50, 'sports ball': 0.22,
    kite: 1.00, 'baseball bat': 1.00, 'baseball glove': 0.30,
    skateboard: 0.15, surfboard: 0.45, 'tennis racket': 0.70,

    // Books & stationery
    book: 0.22, clock: 0.28, vase: 0.30, scissors: 0.18,
    'hair drier': 0.22, toothbrush: 0.18,

    // Wearables (inspection mode)
    watch: 0.05, glasses: 0.05, earbuds: 0.03, earphones: 0.03, keys: 0.08,

    // Fallback
    default: 0.45,
};

/**
 * Per-class calibration multipliers.
 * Corrects for known COCO-SSD bounding box looseness patterns.
 * distance_final = distance_raw * CALIBRATION[class]
 */
const CALIBRATION = {
    tv:           0.82,   // COCO bbox is ~20% oversized → objects appear closer than they are
    laptop:       0.90,
    'cell phone': 0.85,
    phone:        0.85,
    chair:        1.10,   // COCO bbox clips chair legs → objects appear farther
    bench:        1.15,
    mouse:        0.75,   // tiny object, bbox is very loose relative to object size
    keyboard:     0.80,
    person:       1.00,   // generally accurate
    car:          0.95,
    default:      1.00,
};

/**
 * Classes where bbox WIDTH is more reliable than HEIGHT.
 * (Applies for objects that are wider than they are tall in typical camera view.)
 */
const USE_WIDTH = new Set(['keyboard', 'dining table', 'bench', 'car', 'truck', 'bus', 'couch', 'bed']);

export class SpatialReasoning {
    /**
     * @param {number} w – Frame width in pixels.
     * @param {number} h – Frame height in pixels.
     */
    constructor(w, h) {
        this.W = w;
        this.H = h;
        this._updateFocalLength();
        this.tracks   = new Map();
        this.nextId   = 0;
        this.COOLDOWN = 500;
    }

    resize(w, h) {
        this.W = w;
        this.H = h;
        this._updateFocalLength();
    }

    /** @private Derive focal length from actual device pixel ratio and screen geometry. */
    _updateFocalLength() {
        // Estimate horizontal FOV from device pixel ratio
        // Typical phone rear camera FOV ≈ 70°, front camera ≈ 80°
        // focalPx = frameWidth / (2 * tan(FOV/2))
        // For a 70° FOV: tan(35°) ≈ 0.70  →  focalPx ≈ frameWidth / 1.40
        // We compute this from actual frame width for accuracy.
        const frameW = this.W > 0 ? this.W : (window.innerWidth * (window.devicePixelRatio || 1));
        const isPortrait = window.innerHeight > window.innerWidth;

        // Portrait (mobile held upright): narrower horizontal FOV, taller vertical FOV
        // Landscape / desktop: wider horizontal FOV
        const fovTan = isPortrait ? 0.58 : 0.75; // tan(30°) vs tan(36.87°)
        this.focalPx = frameW / (2 * fovTan);

        // Clamp to reasonable range: [400, 1200]
        this.focalPx = Math.max(400, Math.min(1200, this.focalPx));
    }

    /* ──────────── Distance Estimation ──────────── */

    /**
     * Calibrated pinhole optical distance.
     * Uses bbox height for most classes; bbox width for flat/horizontal objects.
     *
     * @param {string} className
     * @param {number} bboxWidth   px
     * @param {number} bboxHeight  px
     * @returns {number} Distance in meters [0.3, 12.0], 1-decimal.
     */
    estimateDistance(className, bboxWidth, bboxHeight) {
        const realH = REAL_HEIGHTS[className] ?? REAL_HEIGHTS.default;
        const calib = CALIBRATION[className] ?? CALIBRATION.default;

        // Choose measurement dimension
        const dim = USE_WIDTH.has(className) ? bboxWidth : bboxHeight;
        if (dim < 2) return 12.0; // too small to measure

        const raw = (realH * this.focalPx) / dim;
        const calibrated = raw * calib;

        // Clamp 0.3m–12m, 1 decimal place
        return Math.round(Math.max(0.3, Math.min(12.0, calibrated)) * 10) / 10;
    }

    /* ──────────── Lateral Position ──────────── */

    /**
     * Divide frame into 5 zones for finer directional guidance.
     * @param {number} cx – Object center-x in pixels.
     * @returns {'far-left'|'left'|'ahead'|'right'|'far-right'}
     */
    lateralPosition(cx) {
        const norm = cx / this.W;
        if (norm < 0.20) return 'far-left';
        if (norm < 0.38) return 'left';
        if (norm > 0.80) return 'far-right';
        if (norm > 0.62) return 'right';
        return 'ahead';
    }

    /**
     * Simplified 3-zone lateral for obstacle avoidance.
     * @param {number} cx
     * @returns {'left'|'ahead'|'right'}
     */
    lateralZone(cx) {
        const norm = cx / this.W;
        if (norm < 0.33) return 'left';
        if (norm > 0.67) return 'right';
        return 'ahead';
    }

    /* ──────────── Main Processing ──────────── */

    /**
     * Process raw detections: add distance, lateral, urgency tier, track history.
     * @param {Array} predictions
     * @returns {Array} Augmented predictions.
     */
    process(predictions) {
        const now  = performance.now();
        const used = new Set();

        for (const pred of predictions) {
            // ── Track matching (IoU) ──
            let bestId = null, bestIoU = 0.25;
            for (const [id, tr] of this.tracks) {
                if (used.has(id) || tr.cls !== pred.className) continue;
                const iou = this._iou(pred.bbox, tr.bbox);
                if (iou > bestIoU) { bestIoU = iou; bestId = id; }
            }

            let tr;
            if (bestId !== null) {
                tr = this.tracks.get(bestId);
                used.add(bestId);
            } else {
                const id = this.nextId++;
                tr = { id, cls: pred.className, history: [], tier: TIER.BG, lastChange: now };
                this.tracks.set(id, tr);
                used.add(id);
            }

            const [x, y, w, h] = pred.bbox;
            const cx   = x + w / 2;
            const area = w * h;

            const distance = this.estimateDistance(pred.className, w, h);
            pred.distance  = distance;
            pred.lateral   = this.lateralPosition(cx);
            pred.lateralZone = this.lateralZone(cx);

            tr.bbox = pred.bbox;
            tr.history.push({ t: now, cx, cy: y + h / 2, area, distance });
            if (tr.history.length > 30) tr.history.shift();

            // ── Approach Detection ──
            let isApproaching = false;
            if (tr.history.length > 3) {
                const old = tr.history[0];
                const dt  = now - old.t;
                if (dt > 100) {
                    const growthPer300 = ((area - old.area) / Math.max(old.area, 1)) * (300 / dt);
                    isApproaching = growthPer300 > 0.12;
                    tr.growthRate = growthPer300;
                }
            }
            pred.isApproaching = isApproaching;

            // ── Center Cone (40% middle) ──
            const inCenter = cx > this.W * 0.30 && cx < this.W * 0.70;

            // ── Tier Classification ──
            const isGadget = ['cell phone', 'phone', 'watch', 'glasses', 'earbuds', 'keys', 'mouse', 'remote'].includes(pred.className);
            let target = TIER.BG;

            if (inCenter && (distance < 1.8 || isApproaching)) {
                target = TIER.HAZARD;
            } else if (isGadget && distance < 0.8) {
                target = TIER.HAZARD;
            } else if ((inCenter && distance >= 1.8 && distance <= 4.0) || (!inCenter && distance < 4.0)) {
                target = TIER.CAUTION;
            }

            // Hysteresis
            if (target < tr.tier) {
                tr.tier = target; tr.lastChange = now;
            } else if (target > tr.tier && now - tr.lastChange >= this.COOLDOWN) {
                tr.tier = target; tr.lastChange = now;
            }

            const prioLabel = tr.tier === TIER.HAZARD ? 'HIGH PRIORITY' : (tr.tier === TIER.CAUTION ? 'CAUTION' : 'LOW');
            pred.urgencyTier   = tr.tier;
            pred.trackId       = tr.id;
            pred.priorityLabel = prioLabel;
        }

        // Prune stale tracks (>700ms unseen)
        for (const [id, tr] of this.tracks) {
            if (!used.has(id)) {
                const last = tr.history[tr.history.length - 1];
                if (last && now - last.t > 700) this.tracks.delete(id);
            }
        }

        return predictions;
    }

    /** Highest urgency tier across all active tracks. */
    highestTier() {
        let best = TIER.BG;
        for (const [, tr] of this.tracks) {
            if (tr.tier < best) best = tr.tier;
        }
        return best;
    }

    /** @private IoU for bbox matching. */
    _iou(a, b) {
        const [ax, ay, aw, ah] = a;
        const [bx, by, bw, bh] = b;
        const x1 = Math.max(ax, bx), y1 = Math.max(ay, by);
        const x2 = Math.min(ax + aw, bx + bw), y2 = Math.min(ay + ah, by + bh);
        if (x2 <= x1 || y2 <= y1) return 0;
        const i = (x2 - x1) * (y2 - y1);
        return i / (aw * ah + bw * bh - i);
    }
}
