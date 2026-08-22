/**
 * NavigationEngine.js – Google Maps-style Walking Navigation for Blind Users.
 *
 * ═══════════════════════════════════════════════════════════════════
 *  STATE MACHINE
 * ═══════════════════════════════════════════════════════════════════
 *
 *   IDLE
 *     │  startTargetNavigation(target)
 *     ▼
 *   SEARCHING  → "Searching for [target]. Pan camera slowly."
 *     │  target detected in frame
 *     ▼
 *   NAVIGATING → Continuous guidance every ~2s:
 *     │            - Direction: "ahead" / "slightly left" / "slightly right" / "turn left"
 *     │            - Distance: "3.2 meters to [target]"
 *     │            - Obstacle dodge: "Move right — obstacle on left"
 *     │            - Progress: "Getting closer…" / "Almost there!"
 *     │  target lost for >3s
 *     │    → SEARCHING  (with "Lost sight of [target], keep looking")
 *     │  distance < 0.8m
 *     ▼
 *   ARRIVED    → "You have reached the [target]!"
 *     │  auto-reset after 4s
 *     ▼
 *   IDLE
 *
 * ═══════════════════════════════════════════════════════════════════
 *  OBSTACLE AVOIDANCE (runs simultaneously during NAVIGATING)
 * ═══════════════════════════════════════════════════════════════════
 *
 *  Every frame, obstacles between the user and the target are detected.
 *  If an obstacle is within PATH_BLOCK_DIST and in the center corridor:
 *    → "Move right" / "Move left" / "Stop, path blocked"
 *
 * ═══════════════════════════════════════════════════════════════════
 *  WALKING-ONLY MODE (no specific target)
 * ═══════════════════════════════════════════════════════════════════
 *
 *  startNavMode() / stopNavMode() for obstacle-only guidance.
 */

export class NavigationEngine {

    /** Navigation states */
    static STATE = {
        IDLE:        'idle',
        SEARCHING:   'searching',
        NAVIGATING:  'navigating',
        ARRIVED:     'arrived',
    };

    constructor(speechSynth) {
        this.speech = speechSynth;

        // ── State ──
        this.state        = NavigationEngine.STATE.IDLE;
        this.target       = null;   // target class name (lowercase)
        this.targetFriendly = null; // display name (original case)

        // ── Navigation tracking ──
        this.startDistance   = null; // distance when navigation began (for % progress)
        this.lastDistance    = null; // distance at last announcement
        this.lastSeenTime    = 0;    // timestamp when target was last detected
        this.lastSpeakTime   = 0;    // timestamp of last navigation instruction
        this.lastObstTime    = 0;    // timestamp of last obstacle instruction
        this.lastClearTime   = 0;    // timestamp of last "path clear" announcement
        this.searchStart     = 0;    // when SEARCHING state began
        this.arrivedTimer    = null; // setTimeout handle for ARRIVED→IDLE reset

        // ── Walking mode (obstacle-only, no target) ──
        this.navModeActive = false;
        this.wasBlocked    = false;
        this.lastWalkTime  = 0;
        this.lastBlockTime = 0;

        // ── Thresholds ──
        this.ARRIVED_DIST      = 0.9;   // m — close enough = arrived
        this.PATH_BLOCK_DIST   = 3.0;   // m — obstacle this close blocks the path
        this.SEARCH_TIMEOUT    = 12000; // ms — give up searching and re-announce
        this.LOST_TIMEOUT      = 3500;  // ms — target lost if not seen for this long
        this.NAV_SPEAK_COOLDOWN = 2200; // ms — min gap between navigation instructions
        this.OBST_SPEAK_COOLDOWN = 2500;// ms — min gap between obstacle instructions
        this.CLEAR_COOLDOWN    = 4500;  // ms — min gap between "path clear" in walk mode
        this.WALK_COOLDOWN     = 4000;  // ms — min gap between walk mode clear announcements
        this.DIST_ANNOUNCE_STEP = 0.5;  // m — announce distance every 0.5m reduction
    }

    /* ══════════════════════════════════════════════════════════
       PUBLIC API
    ══════════════════════════════════════════════════════════ */

    /**
     * Start navigating to a specific target object.
     * Transitions to SEARCHING state.
     * @param {string} targetName – e.g. "tv", "chair", "person"
     */
    startTargetNavigation(targetName) {
        if (this.arrivedTimer) { clearTimeout(this.arrivedTimer); this.arrivedTimer = null; }

        this.target         = targetName.toLowerCase().trim();
        this.targetFriendly = this._friendlyLabel(this.target);
        this.state          = NavigationEngine.STATE.SEARCHING;
        this.startDistance  = null;
        this.lastDistance   = null;
        this.lastSeenTime   = 0;
        this.searchStart    = Date.now();
        this.lastSpeakTime  = 0;

        this.speech.speakT1(`Searching for ${this.targetFriendly}. Point camera forward and pan slowly.`);
        this._emitNavStatus({ state: 'searching', target: this.targetFriendly, direction: null, distance: null, progress: 0 });

        // After SEARCH_TIMEOUT with no result, re-encourage
        setTimeout(() => {
            if (this.state === NavigationEngine.STATE.SEARCHING) {
                this.speech.speakT2(`Still searching for ${this.targetFriendly}. Keep panning the camera.`);
            }
        }, this.SEARCH_TIMEOUT);
    }

    /**
     * Cancel current navigation and return to IDLE.
     */
    cancelNavigation() {
        if (this.arrivedTimer) { clearTimeout(this.arrivedTimer); this.arrivedTimer = null; }
        const wasNavigating = this.state !== NavigationEngine.STATE.IDLE;
        this.state  = NavigationEngine.STATE.IDLE;
        this.target = null;
        this.targetFriendly = null;
        if (wasNavigating) this.speech.speakT2('Navigation cancelled.');
        this._emitNavStatus({ state: 'idle', target: null, direction: null, distance: null, progress: 0 });
    }

    /** Start walking-only obstacle avoidance mode. */
    startNavMode() {
        this.navModeActive = true;
        this.wasBlocked    = false;
        this.lastWalkTime  = 0;
        this.speech.speakT1('Navigation mode on. Walking guidance active. Point camera forward.');
    }

    /** Stop walking-only obstacle avoidance mode. */
    stopNavMode() {
        this.navModeActive = false;
        this.speech.speakT2('Navigation mode off.');
    }

    /** Is walk mode active? */
    get isNavActive() { return this.navModeActive; }

    /** Current active target name (for HUD display). */
    get activeTarget() { return this.target; }

    /** Current navigation state string. */
    get navState() { return this.state; }

    /* ══════════════════════════════════════════════════════════
       MASTER UPDATE — called every inference frame from App.js
    ══════════════════════════════════════════════════════════ */

    /**
     * Process detections and emit navigation instructions.
     * @param {Array}  detections  – Augmented preds from SpatialReasoning
     * @param {number} frameWidth  – Video frame width in pixels
     */
    update(detections, frameWidth) {
        // Always run target navigation if a target is set
        if (this.target && this.state !== NavigationEngine.STATE.IDLE) {
            this._runTargetNavigation(detections, frameWidth);
        }

        // Always run walk mode obstacle avoidance if enabled
        if (this.navModeActive) {
            this._runWalkingMode(detections, frameWidth);
        }
    }

    /* ══════════════════════════════════════════════════════════
       TARGET NAVIGATION LOGIC
    ══════════════════════════════════════════════════════════ */

    /** @private */
    _runTargetNavigation(detections, frameWidth) {
        const now = Date.now();

        // Find matching detections for our target
        const matches = detections.filter(d => this._matchesTarget(d));

        // ── SEARCHING state ──
        if (this.state === NavigationEngine.STATE.SEARCHING) {
            if (matches.length > 0) {
                // Target found! Transition to NAVIGATING
                const best = this._closestDetection(matches);
                this.startDistance = best.distance;
                this.lastDistance  = best.distance;
                this.lastSeenTime  = now;
                this.state         = NavigationEngine.STATE.NAVIGATING;

                const dir = this._directionPhrase(best, frameWidth);
                this.speech.speakT1(`${this.targetFriendly} found! ${best.distance.toFixed(1)} meters ${dir}. Walk forward.`);
                this.lastSpeakTime = now;
                this._emitNavStatus({
                    state: 'navigating', target: this.targetFriendly,
                    direction: dir, distance: best.distance, progress: 0
                });
            }
            return;
        }

        // ── NAVIGATING state ──
        if (this.state === NavigationEngine.STATE.NAVIGATING) {
            if (matches.length > 0) {
                const best = this._closestDetection(matches);
                this.lastSeenTime = now;

                // ── ARRIVED? ──
                if (best.distance <= this.ARRIVED_DIST) {
                    this._triggerArrived();
                    return;
                }

                // ── Obstacle avoidance (between user and target) ──
                this._checkObstaclesDuringNav(detections, best, frameWidth, now);

                // ── Navigation instruction (throttled) ──
                if (now - this.lastSpeakTime >= this.NAV_SPEAK_COOLDOWN) {
                    this._speakNavigationStep(best, frameWidth, now);
                }

            } else {
                // Target not visible
                if (now - this.lastSeenTime > this.LOST_TIMEOUT) {
                    // Target lost — go back to SEARCHING
                    this.state = NavigationEngine.STATE.SEARCHING;
                    this.searchStart = now;
                    this.speech.speakT1(`Lost sight of ${this.targetFriendly}. Pan camera to find it again.`);
                    this.lastSpeakTime = now;
                    this._emitNavStatus({
                        state: 'searching', target: this.targetFriendly,
                        direction: null, distance: this.lastDistance, progress: this._progress()
                    });
                }
            }
        }
    }

    /** @private Speak a single navigation step instruction. */
    _speakNavigationStep(best, frameWidth, now) {
        const dist    = best.distance;
        const dir     = this._directionPhrase(best, frameWidth);
        const lateral = best.lateral || 'ahead';

        let instruction;

        // Progress-based announcements
        const progress = this._progress();
        if (progress >= 0.85 && this.lastDistance - dist > 0.1) {
            instruction = `Almost there! ${this.targetFriendly} is ${dist.toFixed(1)} meters ${dir}.`;
        } else if (progress >= 0.5 && this.lastDistance - dist > 0.2) {
            instruction = `Getting closer. ${dist.toFixed(1)} meters to ${this.targetFriendly}, keep going ${dir}.`;
        } else if (lateral === 'ahead') {
            // Target is straight ahead
            instruction = `${this.targetFriendly} ahead, ${dist.toFixed(1)} meters. Walk forward.`;
        } else if (lateral === 'left' || lateral === 'far-left') {
            const turn = lateral === 'far-left' ? 'Turn left' : 'Slightly left';
            instruction = `${turn} — ${this.targetFriendly} is ${dist.toFixed(1)} meters to your left.`;
        } else if (lateral === 'right' || lateral === 'far-right') {
            const turn = lateral === 'far-right' ? 'Turn right' : 'Slightly right';
            instruction = `${turn} — ${this.targetFriendly} is ${dist.toFixed(1)} meters to your right.`;
        } else {
            instruction = `${this.targetFriendly}, ${dist.toFixed(1)} meters, ${dir}. Keep going.`;
        }

        // Significant distance milestone (every 0.5m)
        const milestoneReached = this.lastDistance !== null &&
            (Math.floor(this.lastDistance * 2) > Math.floor(dist * 2));

        if (milestoneReached || now - this.lastSpeakTime >= this.NAV_SPEAK_COOLDOWN) {
            if (lateral === 'ahead' && !milestoneReached) {
                this.speech.speakT2(instruction);
            } else {
                this.speech.speakT1(instruction);
            }
            this.lastSpeakTime = now;
            this.lastDistance  = dist;
            this._emitNavStatus({
                state: 'navigating', target: this.targetFriendly,
                direction: dir, distance: dist, progress: this._progress()
            });
        }
    }

    /** @private Check for obstacles between user and target and issue dodge commands. */
    _checkObstaclesDuringNav(detections, target, frameWidth, now) {
        if (now - this.lastObstTime < this.OBST_SPEAK_COOLDOWN) return;

        // Obstacles: anything that is NOT the target AND is in the center corridor AND closer than target
        const obstacles = detections.filter(d => {
            if (this._matchesTarget(d)) return false;
            if (d.distance === undefined) return false;
            if (d.distance >= (target.distance - 0.3)) return false; // behind or beside target
            if (d.distance > this.PATH_BLOCK_DIST) return false;
            const [x, , w] = d.bbox;
            const cx = x + w / 2;
            const norm = cx / frameWidth;
            return norm >= 0.25 && norm <= 0.75; // center 50%
        });

        if (obstacles.length === 0) return;

        obstacles.sort((a, b) => a.distance - b.distance);
        const blocker = obstacles[0];
        const [x, , w] = blocker.bbox;
        const cx  = x + w / 2;
        const pos = cx / frameWidth;

        let dodge;
        if (pos < 0.45) {
            dodge = `Obstacle on your left — move slightly right to continue.`;
        } else if (pos > 0.55) {
            dodge = `Obstacle on your right — move slightly left to continue.`;
        } else {
            // Dead center
            dodge = `Obstacle directly ahead, ${blocker.distance.toFixed(1)} meters — slow down, move right.`;
        }

        this.speech.speakT1(dodge);
        this.lastObstTime = now;
    }

    /** @private Trigger the ARRIVED state and reset after delay. */
    _triggerArrived() {
        this.state = NavigationEngine.STATE.ARRIVED;
        this.speech.speakT1(`You have reached the ${this.targetFriendly}!`);
        this._emitNavStatus({ state: 'arrived', target: this.targetFriendly, direction: null, distance: 0, progress: 1 });

        this.arrivedTimer = setTimeout(() => {
            this.state  = NavigationEngine.STATE.IDLE;
            this.target = null;
            this.targetFriendly = null;
            this.arrivedTimer = null;
            this._emitNavStatus({ state: 'idle', target: null, direction: null, distance: null, progress: 0 });
        }, 4000);
    }

    /* ══════════════════════════════════════════════════════════
       WALKING MODE (obstacle avoidance only, no target)
    ══════════════════════════════════════════════════════════ */

    /** @private */
    _runWalkingMode(detections, frameWidth) {
        const now = Date.now();

        const LEFT_BOUND  = frameWidth * 0.30;
        const RIGHT_BOUND = frameWidth * 0.70;
        const WALK_BLOCK  = 2.8;

        const nearby = detections.filter(d => d.distance !== undefined && d.distance <= WALK_BLOCK);

        const inZone = (pred, fromX, toX) => {
            const [x, , w] = pred.bbox;
            const cx = x + w / 2;
            return cx >= fromX && cx < toX;
        };

        const centerBlock = nearby.filter(d => inZone(d, LEFT_BOUND, RIGHT_BOUND));
        const leftBlock   = nearby.filter(d => inZone(d, 0, LEFT_BOUND));
        const rightBlock  = nearby.filter(d => inZone(d, RIGHT_BOUND, frameWidth));

        const centerClear = centerBlock.length === 0;
        const leftClear   = leftBlock.length === 0;
        const rightClear  = rightBlock.length === 0;

        // Fast-approaching object — top priority
        const rushing = centerBlock.find(d => d.isApproaching && d.distance < 2.0);
        if (rushing) {
            if (now - this.lastBlockTime >= this.OBST_SPEAK_COOLDOWN) {
                this.speech.speakT1('Warning — object approaching fast. Slow down!');
                this.lastBlockTime = now;
                this.wasBlocked    = true;
                this._emitWalkStatus('allblocked');
            }
            return;
        }

        if (centerClear) {
            this._emitWalkStatus('clear');
            if (this.wasBlocked) {
                this.speech.speakT2('Path now clear. Continue straight.');
                this.lastWalkTime = now;
                this.wasBlocked   = false;
                return;
            }
            if (now - this.lastWalkTime >= this.WALK_COOLDOWN) {
                this.speech.speakT2('Path clear. Continue straight.');
                this.lastWalkTime = now;
            }
            return;
        }

        this.wasBlocked = true;
        if (now - this.lastBlockTime < this.OBST_SPEAK_COOLDOWN) return;

        centerBlock.sort((a, b) => a.distance - b.distance);
        const closest = centerBlock[0];
        const name  = this._friendlyLabel(closest.className || closest.class || 'obstacle');
        const dist  = closest.distance.toFixed(1);

        if (rightClear && leftClear) {
            this._emitWalkStatus('blocked');
            this.speech.speakT1(`${name} ${dist} meters ahead — step slightly right, then continue.`);
        } else if (rightClear) {
            this._emitWalkStatus('blocked');
            this.speech.speakT1(`${name} ${dist} meters ahead — move right to avoid.`);
        } else if (leftClear) {
            this._emitWalkStatus('blocked');
            this.speech.speakT1(`${name} ${dist} meters ahead — move left to avoid.`);
        } else {
            this._emitWalkStatus('allblocked');
            this.speech.speakT1('Path blocked on all sides. Please stop and wait.');
        }

        this.lastBlockTime = now;
    }

    /* ══════════════════════════════════════════════════════════
       HELPERS
    ══════════════════════════════════════════════════════════ */

    /** @private Does a detection match our current target? */
    _matchesTarget(d) {
        if (!this.target) return false;
        const cn = (d.className || d.class || '').toLowerCase();
        const tg = this.target.toLowerCase();
        return cn === tg || cn.includes(tg) || tg.includes(cn);
    }

    /** @private Closest detection by distance. */
    _closestDetection(detections) {
        return detections.reduce((best, d) =>
            (d.distance ?? 99) < (best.distance ?? 99) ? d : best
        );
    }

    /**
     * @private Build a direction phrase from the detection's lateral position.
     * @param {Object} detection
     * @param {number} frameWidth
     */
    _directionPhrase(detection, frameWidth) {
        const [x, , w] = detection.bbox;
        const cx   = x + w / 2;
        const norm  = cx / frameWidth;

        if (norm < 0.22) return 'to your far left';
        if (norm < 0.40) return 'to your left';
        if (norm > 0.78) return 'to your far right';
        if (norm > 0.60) return 'to your right';
        return 'ahead';
    }

    /** @private % of journey completed (0–1). */
    _progress() {
        if (!this.startDistance || !this.lastDistance) return 0;
        if (this.startDistance <= this.ARRIVED_DIST) return 1;
        const pct = 1 - (this.lastDistance - this.ARRIVED_DIST) / (this.startDistance - this.ARRIVED_DIST);
        return Math.max(0, Math.min(1, pct));
    }

    /** @private Pretty display label. */
    _friendlyLabel(name) {
        if (!name) return 'object';
        return name.charAt(0).toUpperCase() + name.slice(1);
    }

    /** @private Dispatch DOM event with nav state for UIController. */
    _emitNavStatus(detail) {
        document.dispatchEvent(new CustomEvent('nav-target-status', { detail }));
    }

    /** @private Dispatch walk mode status event. */
    _emitWalkStatus(status) {
        document.dispatchEvent(new CustomEvent('nav-status', { detail: { status } }));
    }
}
