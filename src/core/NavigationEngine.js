/**
 * NavigationEngine.js – Turn-by-Turn Walking Navigation for Blind Users.
 *
 * Two operating modes:
 *  1. TARGET MODE  – "Find the chair" → locks onto object and gives directional cues.
 *  2. NAV MODE     – Continuous walking guidance: detects blocked corridors,
 *                    gives dodge instructions, announces clear path.
 *
 * Path corridor layout (3 zones of camera frame width):
 *   LEFT  zone : 0% – 30%
 *   CENTER zone: 30% – 70%  ← the walking corridor
 *   RIGHT zone : 70% – 100%
 *
 * Guidance cadence: speaks at most every 2.5 s (walking pace).
 * Clear-path confirmation: speaks "Path clear" every 4 s during unobstructed walking.
 */

export class NavigationEngine {
    constructor(speechSynth) {
        // ── Target mode ──
        this.activeTarget = null;

        // ── Navigation mode ──
        this.navModeActive = false;

        // ── Shared ──
        this.speech = speechSynth;
        this.lastNavTime   = 0;   // last guidance spoken (ms)
        this.lastClearTime = 0;   // last "path clear" spoken (ms)
        this.lastBlockTime = 0;   // last "blocked" spoken (ms)
        this.wasBlocked    = false; // hysteresis: was path blocked last frame?

        // Thresholds
        this.PATH_THRESHOLD    = 2.5;  // meters — obstacles closer than this count as blocking
        this.GUIDANCE_COOLDOWN = 2500; // ms between spoken guidance
        this.CLEAR_COOLDOWN    = 4000; // ms between repeated "path clear" confirmations
        this.BLOCK_COOLDOWN    = 2500; // ms between repeated block/dodge instructions
    }

    /* ══════════════════════════════════════════════════════
       TARGET MODE  (say "Find the chair")
    ══════════════════════════════════════════════════════ */

    /**
     * Lock onto an object by name.
     * @param {string} targetName
     */
    setTarget(targetName) {
        this.activeTarget = targetName.toLowerCase();
        this.speech.speakT1(`Target lock: ${this.activeTarget}. Pan camera slowly.`);
    }

    /**
     * Target-mode update — called every frame when a target is active.
     * @param {Array}  detections  – Augmented predictions from SpatialReasoning.
     * @param {number} frameWidth  – Video frame width in pixels.
     */
    updateTargetMode(detections, frameWidth) {
        if (!this.activeTarget) return;
        const now = Date.now();
        if (now - this.lastNavTime < this.GUIDANCE_COOLDOWN) return;

        const matches = detections.filter(d =>
            d.class?.toLowerCase().includes(this.activeTarget) ||
            d.className?.toLowerCase().includes(this.activeTarget) ||
            this.activeTarget.includes(d.class?.toLowerCase()) ||
            this.activeTarget.includes(d.className?.toLowerCase())
        );

        if (matches.length === 0) return;

        if (matches.length > 1) {
            matches.sort((a, b) => a.distance - b.distance);
            this.speech.speakT2(`Multiple ${this.activeTarget}s. Closest is ${matches[0].distance.toFixed(1)} meters.`);
            this.lastNavTime = now;
            return;
        }

        const target  = matches[0];
        const [x, , w] = target.bbox;
        const centerX  = x + w / 2;
        const pos      = centerX / frameWidth;

        if (pos < 0.35) {
            this.speech.speakT2(`${this.activeTarget} on your left. Turn left.`);
        } else if (pos > 0.65) {
            this.speech.speakT2(`${this.activeTarget} on your right. Turn right.`);
        } else {
            this.speech.speakT2(`${this.activeTarget} ahead, ${target.distance.toFixed(1)} meters. Proceed.`);
        }
        this.lastNavTime = now;
    }

    /* ══════════════════════════════════════════════════════
       NAVIGATION MODE  (continuous walking guidance)
    ══════════════════════════════════════════════════════ */

    /**
     * Activate walking navigation mode.
     */
    startNavMode() {
        this.navModeActive = true;
        this.wasBlocked    = false;
        this.lastNavTime   = 0;
        this.lastClearTime = 0;
        this.speech.speakT1('Navigation mode on. Walking guidance active. Point camera forward.');
    }

    /**
     * Deactivate walking navigation mode.
     */
    stopNavMode() {
        this.navModeActive = false;
        this.speech.speakT2('Navigation mode off.');
    }

    /**
     * Main navigation frame update — call once per inference frame.
     * @param {Array}  detections  – Augmented predictions from SpatialReasoning.
     * @param {number} frameWidth  – Video frame width in pixels.
     */
    navigateWalking(detections, frameWidth) {
        if (!this.navModeActive) return;

        const now = Date.now();

        // ── Zone boundaries ──
        const LEFT_BOUND  = frameWidth * 0.30;
        const RIGHT_BOUND = frameWidth * 0.70;

        // Filter only nearby obstacles within path threshold
        const nearby = detections.filter(d =>
            d.distance !== undefined && d.distance <= this.PATH_THRESHOLD
        );

        // Classify into zones by center-x of bounding box
        const inZone = (pred, fromX, toX) => {
            const [x, , w] = pred.bbox;
            const cx = x + w / 2;
            return cx >= fromX && cx < toX;
        };

        const centerBlocking = nearby.filter(d => inZone(d, LEFT_BOUND, RIGHT_BOUND));
        const leftBlocking   = nearby.filter(d => inZone(d, 0, LEFT_BOUND));
        const rightBlocking  = nearby.filter(d => inZone(d, RIGHT_BOUND, frameWidth));

        const centerClear = centerBlocking.length === 0;
        const leftClear   = leftBlocking.length === 0;
        const rightClear  = rightBlocking.length === 0;

        // ── Check for fast-approaching objects (highest priority) ──
        const approaching = centerBlocking.find(d => d.isApproaching && d.distance < 2.0);
        if (approaching) {
            if (now - this.lastNavTime >= this.GUIDANCE_COOLDOWN) {
                this.speech.speakT1(`Warning — object approaching fast. Slow down.`);
                this.lastNavTime = now;
                this.wasBlocked  = true;
                this._updateNavUI('blocked');
            }
            return;
        }

        // ── Path is clear ──
        if (centerClear) {
            this._updateNavUI('clear');
            if (this.wasBlocked) {
                // Transition from blocked → clear: speak immediately
                this.speech.speakT2('Path now clear. Continue straight.');
                this.lastClearTime = now;
                this.lastNavTime   = now;
                this.wasBlocked    = false;
                return;
            }
            // Periodic "path clear" reminder while walking freely
            if (now - this.lastClearTime >= this.CLEAR_COOLDOWN) {
                this.speech.speakT2('Path clear. Continue straight.');
                this.lastClearTime = now;
                this.lastNavTime   = now;
            }
            return;
        }

        // ── Center corridor is blocked ──
        this.wasBlocked = true;

        if (now - this.lastBlockTime < this.BLOCK_COOLDOWN) return; // throttle

        // Find the closest obstacle in the center
        centerBlocking.sort((a, b) => a.distance - b.distance);
        const closest = centerBlocking[0];
        const dist    = closest.distance.toFixed(1);
        const name    = closest.className || closest.class || 'obstacle';
        const label   = this._friendlyName(name, dist);

        if (rightClear && leftClear) {
            // Both sides clear — prefer right (cultural default)
            this._updateNavUI('blocked');
            this.speech.speakT1(`${label} — step slightly right, then continue straight.`);
        } else if (rightClear) {
            this._updateNavUI('blocked');
            this.speech.speakT1(`${label} — step right to avoid, then continue straight.`);
        } else if (leftClear) {
            this._updateNavUI('blocked');
            this.speech.speakT1(`${label} — step left to avoid, then continue straight.`);
        } else {
            // All three zones blocked
            this._updateNavUI('allblocked');
            this.speech.speakT1(`Path blocked on all sides. Please stop and wait.`);
        }

        this.lastBlockTime = now;
        this.lastNavTime   = now;
    }

    /* ══════════════════════════════════════════════════════
       UNIFIED UPDATE (called every frame from App.js)
    ══════════════════════════════════════════════════════ */

    /**
     * Master update — runs both target mode and nav mode.
     * @param {Array}  detections
     * @param {number} frameWidth
     */
    update(detections, frameWidth) {
        if (this.activeTarget) {
            this.updateTargetMode(detections, frameWidth);
        }
        if (this.navModeActive) {
            this.navigateWalking(detections, frameWidth);
        }
    }

    /* ══════════════════════════════════════════════════════
       HELPERS
    ══════════════════════════════════════════════════════ */

    /**
     * Build a natural spoken obstacle description.
     * @param {string} className
     * @param {string} distStr  e.g. "1.5"
     * @returns {string}
     */
    _friendlyName(className, distStr) {
        const name = className.charAt(0).toUpperCase() + className.slice(1);
        return `${name} ${distStr} meters ahead`;
    }

    /**
     * Fire a custom DOM event so UIController can update the path-status strip.
     * @param {'clear'|'caution'|'blocked'|'allblocked'} status
     */
    _updateNavUI(status) {
        document.dispatchEvent(new CustomEvent('nav-status', { detail: { status } }));
    }

    /**
     * Is navigation mode currently active?
     * @returns {boolean}
     */
    get isNavActive() {
        return this.navModeActive;
    }
}
