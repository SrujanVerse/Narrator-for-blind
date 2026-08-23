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
 *     │  target detected in frame -> locks onto closest specific instance ID
 *     ▼
 *   NAVIGATING → Continuous guidance every ~2s (strict routing):
 *     │            - Direction: "Turn slightly right." / "Walk straight ahead."
 *     │            - Distance: "3.2 meters to [target]"
 *     │            - Obstacle dodge: "Obstacle in path, step left to route around."
 *     │            - Progress: "Getting closer…" / "Almost there!"
 *     │  target ID lost for >3s
 *     │    → SEARCHING  (with "Lost sight of [target], keep looking")
 *     │  distance < 0.8m
 *     ▼
 *   ARRIVED    → "You have reached the [target]!"
 *     │  auto-reset after 4s
 *     ▼
 *   IDLE
 */

export class NavigationEngine {

    /** Navigation states */
    static STATE = {
        IDLE:        'idle',
        SEARCHING:   'searching',
        NAVIGATING:  'navigating',
        ARRIVED:     'arrived',
    };

    constructor(speechSynth, spatialMemory = null) {
        this.speech = speechSynth;
        this.spatialMemory = spatialMemory;

        // ── State ──
        this.state          = NavigationEngine.STATE.IDLE;
        this.target         = null;   // target class name (lowercase)
        this.targetFriendly = null; // display name (original case)
        this.lockedTrackId  = null; // The specific instance we are tracking (ignores clones)

        // ── Navigation tracking ──
        this.startDistance   = null; // distance when navigation began (for % progress)
        this.lastDistance    = null; // distance at last announcement
        this.lastSeenTime    = 0;    // timestamp when target was last detected
        this.lastSpeakTime   = 0;    // timestamp of last navigation instruction
        this.lastObstTime    = 0;    // timestamp of last obstacle instruction
        this.lastClearTime   = 0;    // timestamp of last "path clear" announcement
        this.searchStart     = 0;    // when SEARCHING state began
        this.arrivedTimer    = null; // setTimeout handle for ARRIVED→IDLE reset
        
        // ── Anti-Spam (Stationary Tracking) ──
        this.warnedObstacles = new Map(); // trackId -> { count: number, distance: number }

        // ── Walking mode (obstacle-only, no target) ──
        this.navModeActive = false;
        this.wasBlocked    = false;
        this.lastWalkTime  = 0;
        this.lastBlockTime = 0;

        // ── Thresholds ──
        this.ARRIVED_DIST      = 0.9;   // m — close enough = arrived
        this.PATH_BLOCK_DIST   = 3.0;   // m — obstacle this close blocks the path
        this.SEARCH_TIMEOUT    = 15000; // ms — give up searching and re-announce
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
        this.lockedTrackId  = null; // reset lock
        this.startDistance  = null;
        this.lastDistance   = null;
        this.lastSeenTime   = 0;
        this.searchStart    = Date.now();
        this.lastSpeakTime  = 0;

        // 1. Initial greeting
        this.speech.speakT1(`Searching for ${this.targetFriendly}.`);
        this._emitNavStatus({ state: 'searching', target: this.targetFriendly, direction: null, distance: null, progress: 0 });

        // 2. Immediate Spatial Memory Check
        setTimeout(() => {
            if (this.state === NavigationEngine.STATE.SEARCHING && this.spatialMemory) {
                const mem = this.spatialMemory.getMemory(this.target);
                if (mem) {
                    const dir = this.spatialMemory.getTurnInstruction(mem.heading);
                    if (dir) {
                        this.speech.speakT2(`I remember the ${this.targetFriendly} is ${dir}.`);
                        return; // Memory handled it
                    }
                }
                this.speech.speakT2(`Pan camera slowly to find it.`);
            }
        }, 2000);
        
        // 3. Fallback reminder
        setTimeout(() => {
            if (this.state === NavigationEngine.STATE.SEARCHING) {
                this.speech.speakT2(`Still searching for ${this.targetFriendly}. Keep panning.`);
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
        this.lockedTrackId = null;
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

        // ── SEARCHING state ──
        if (this.state === NavigationEngine.STATE.SEARCHING) {
            const matches = detections.filter(d => this._matchesTarget(d));
            
            if (matches.length > 0) {
                // Target found! Lock onto the instance closest to the center of the camera.
                // This prevents confusion if multiple people/chairs are in the frame.
                matches.sort((a, b) => {
                    const cxA = a.bbox[0] + a.bbox[2] / 2;
                    const cxB = b.bbox[0] + b.bbox[2] / 2;
                    return Math.abs(cxA - frameWidth / 2) - Math.abs(cxB - frameWidth / 2);
                });
                
                const best = matches[0];
                this.lockedTrackId = best.trackId; // LOCK acquired
                
                this.startDistance = best.distance;
                this.lastDistance  = best.distance;
                this.lastSeenTime  = now;
                this.state         = NavigationEngine.STATE.NAVIGATING;

                const dir = this._directionPhrase(best, frameWidth);
                this.speech.speakT1(`${this.targetFriendly} found! ${best.distance.toFixed(1)} meters ${dir}.`);
                this.lastSpeakTime = now;
                this._emitNavStatus({
                    state: 'navigating', target: this.targetFriendly,
                    direction: dir, distance: best.distance, progress: 0
                });
            } else {
                // Not on screen. Check memory if it's been a while since we spoke.
                if (now - this.lastSpeakTime >= this.NAV_SPEAK_COOLDOWN) {
                    if (this.spatialMemory) {
                        const mem = this.spatialMemory.getMemory(this.target);
                        if (mem) {
                            const dir = this.spatialMemory.getTurnInstruction(mem.heading);
                            if (dir) {
                                this.speech.speakT2(`The ${this.targetFriendly} is ${dir}.`);
                                this.lastSpeakTime = now;
                                return;
                            }
                        }
                    }
                }
            }
            return;
        }

        // ── NAVIGATING state ──
        if (this.state === NavigationEngine.STATE.NAVIGATING) {
            // Find our strictly locked target
            let active = detections.find(d => d.trackId === this.lockedTrackId);
            
            // Fallback: If SpatialReasoning dropped the ID (lost frame), find the closest matching class
            // to recover the lock immediately without bouncing back to SEARCHING.
            if (!active) {
                const matches = detections.filter(d => this._matchesTarget(d));
                if (matches.length > 0) {
                    active = this._closestDetection(matches);
                    this.lockedTrackId = active.trackId; // Re-lock
                }
            }

            if (active) {
                this.lastSeenTime = now;

                // ── ARRIVED? ──
                if (active.distance <= this.ARRIVED_DIST) {
                    this._triggerArrived();
                    return;
                }

                // ── Obstacle avoidance (strictly blocking the path to target) ──
                this._checkObstaclesDuringNav(detections, active, frameWidth, now);

                // ── Navigation instruction (throttled) ──
                if (now - this.lastSpeakTime >= this.NAV_SPEAK_COOLDOWN) {
                    this._speakNavigationStep(active, frameWidth, now);
                }

            } else {
                // Target completely gone
                if (now - this.lastSeenTime > this.LOST_TIMEOUT) {
                    // Target lost — go back to SEARCHING
                    this.state = NavigationEngine.STATE.SEARCHING;
                    this.lockedTrackId = null;
                    this.searchStart = now;
                    
                    // Try to use memory immediately on loss
                    if (this.spatialMemory) {
                        const mem = this.spatialMemory.getMemory(this.target);
                        if (mem) {
                            const dir = this.spatialMemory.getTurnInstruction(mem.heading);
                            if (dir) {
                                this.speech.speakT1(`Lost sight of ${this.targetFriendly}. It is ${dir}.`);
                                this.lastSpeakTime = now;
                            } else {
                                this.speech.speakT1(`Lost sight of ${this.targetFriendly}. Pan camera to find it again.`);
                                this.lastSpeakTime = now;
                            }
                        } else {
                            this.speech.speakT1(`Lost sight of ${this.targetFriendly}. Pan camera to find it again.`);
                            this.lastSpeakTime = now;
                        }
                    } else {
                        this.speech.speakT1(`Lost sight of ${this.targetFriendly}. Pan camera to find it again.`);
                        this.lastSpeakTime = now;
                    }
                    
                    this._emitNavStatus({
                        state: 'searching', target: this.targetFriendly,
                        direction: null, distance: this.lastDistance, progress: this._progress()
                    });
                }
            }
        }
    }

    /** @private Speak a Google Maps-style navigation instruction. */
    _speakNavigationStep(target, frameWidth, now) {
        const dist = target.distance;
        const [x, , w] = target.bbox;
        const cx = x + w / 2;
        const norm = cx / frameWidth;
        const dir = this._directionPhrase(target, frameWidth);

        let instruction;

        // Progress-based announcements
        const progress = this._progress();
        
        // Strict routing guidance
        if (norm < 0.35) {
            instruction = `Turn left to face ${this.targetFriendly}. ${dist.toFixed(1)} meters.`;
        } else if (norm > 0.65) {
            instruction = `Turn right to face ${this.targetFriendly}. ${dist.toFixed(1)} meters.`;
        } else {
            instruction = `Walk straight ahead. ${dist.toFixed(1)} meters to ${this.targetFriendly}.`;
        }

        if (progress >= 0.85 && this.lastDistance - dist > 0.1) {
            instruction = `Almost there! ${dist.toFixed(1)} meters ahead.`;
        }

        // Significant distance milestone (every 0.5m)
        const milestoneReached = this.lastDistance !== null &&
            (Math.floor(this.lastDistance * 2) > Math.floor(dist * 2));

        if (milestoneReached || now - this.lastSpeakTime >= this.NAV_SPEAK_COOLDOWN) {
            // Give forward guidance on T2 (queued), turn guidance on T1 (barge-in)
            if (norm >= 0.35 && norm <= 0.65 && !milestoneReached) {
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

    /** @private Check for obstacles strictly blocking the path between user and target. */
    _checkObstaclesDuringNav(detections, target, frameWidth, now) {
        if (now - this.lastObstTime < this.OBST_SPEAK_COOLDOWN) return;

        // Target position
        const [tx, , tw] = target.bbox;
        const tcx = tx + tw / 2;
        const tNorm = tcx / frameWidth;

        // Obstacles: anything that is NOT the target AND is closer than the target
        const obstacles = detections.filter(d => {
            if (d.trackId === target.trackId) return false;
            if (d.distance === undefined) return false;
            if (d.distance >= (target.distance - 0.3)) return false; // behind or beside target
            if (d.distance > this.PATH_BLOCK_DIST) return false;
            
            const [x, , w] = d.bbox;
            const cx = x + w / 2;
            const oNorm = cx / frameWidth;
            
            // STRICT ROUTING: Obstacle must be physically blocking the corridor 
            // between the user (camera center) and the target object.
            const pathMin = Math.min(0.4, tNorm - 0.15);
            const pathMax = Math.max(0.6, tNorm + 0.15);
            
            return oNorm >= pathMin && oNorm <= pathMax;
        });

        if (obstacles.length === 0) return;

        obstacles.sort((a, b) => a.distance - b.distance);
        const blocker = obstacles[0];
        
        // --- ANTI-SPAM LOGIC ---
        // If we've already warned about this specific obstacle and we haven't moved significantly closer, don't repeat endlessly.
        const warnInfo = this.warnedObstacles.get(blocker.trackId) || { count: 0, distance: 99 };
        if (warnInfo.count >= 2 && Math.abs(warnInfo.distance - blocker.distance) < 0.4) {
            return; // Already warned twice while stationary
        }
        
        const [x, , w] = blocker.bbox;
        const cx  = x + w / 2;
        const pos = cx / frameWidth;

        let dodge;
        if (pos < 0.5) {
            dodge = `Obstacle in path, step right to route around.`;
        } else {
            dodge = `Obstacle in path, step left to route around.`;
        }

        this.speech.speakT1(dodge);
        this.lastObstTime = now;
        
        // Update warning tracker
        this.warnedObstacles.set(blocker.trackId, {
            count: warnInfo.count + 1,
            distance: blocker.distance
        });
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
            this.lockedTrackId = null;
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
        
        // --- ANTI-SPAM LOGIC ---
        const warnInfo = this.warnedObstacles.get(closest.trackId) || { count: 0, distance: 99 };
        if (warnInfo.count >= 2 && Math.abs(warnInfo.distance - closest.distance) < 0.4) {
            this.lastBlockTime = now;
            return; // Already warned twice while stationary
        }
        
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
        this.warnedObstacles.set(closest.trackId, {
            count: warnInfo.count + 1,
            distance: closest.distance
        });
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
