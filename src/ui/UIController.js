/**
 * UIController.js – HUD state management, drawer controls, and DOM bindings.
 *
 * Manages:
 *   - Landing → App view transition
 *   - Bottom drawer (expand/collapse)
 *   - Proximity slider
 *   - API key persistence
 *   - Urgency dot indicator
 *   - FPS counter
 *   - Test buttons
 */

import { TIER } from '../core/SpatialReasoning.js';

export class UIController {
    constructor() {
        // Landing
        this.$land   = document.getElementById('landing-page');
        this.$app    = document.getElementById('app-view');
        this.$launch = document.getElementById('launch-btn');

        // Drawer
        this.$drawer  = document.getElementById('controls-drawer');
        this.$handle  = document.getElementById('drawer-handle');
        this.$key     = document.getElementById('api-key');
        this.$prox    = document.getElementById('proximity');
        this.$proxTag = document.getElementById('prox-tag');

        // HUD
        this.$dot     = document.getElementById('urgency-dot');
        this.$dotLbl  = document.getElementById('urgency-label');
        this.$fps     = document.getElementById('fps-counter');
        this.$subText = document.getElementById('sub-text');
        this.$radar   = document.getElementById('target-radar'); // Target Lock UI

        // Navigation Mode
        this.$navBtn    = document.getElementById('nav-toggle-btn');
        this.$navLabel  = document.getElementById('nav-mode-label');
        this.$pathStrip = document.getElementById('path-status-strip');
        this.$pathIcon  = document.getElementById('path-status-icon');
        this.$pathText  = document.getElementById('path-status-text');

        // Test buttons
        this.$testT1  = document.getElementById('test-t1');
        this.$testT2  = document.getElementById('test-t2');

        // Drawer state
        this._drawerOpen = false;

        this._initDrawer();
        this._initSlider();
        this._restoreApiKey();
        this._initNavStatusListener();
    }

    /* ──────── HUD Target Lock ──────── */
    updateTargetRadar(targetName) {
        if (!this.$radar) return;
        if (targetName) {
            this.$radar.textContent = `[ TARGET LOCK: ${targetName.toUpperCase()} ]`;
            this.$radar.classList.remove('hidden');
            this.$radar.classList.add('radar-active');
        } else {
            this.$radar.classList.add('hidden');
            this.$radar.classList.remove('radar-active');
        }
    }

    /* ──────── Navigation Mode ──────── */

    /**
     * Register a callback for the navigation mode toggle button.
     * @param {() => void} cb
     */
    onNavToggle(cb) {
        if (this.$navBtn) this.$navBtn.addEventListener('click', (e) => {
            e.stopPropagation(); // prevent drawer from opening
            cb();
        });
    }

    /**
     * Update the nav button appearance to show active/inactive state.
     * @param {boolean} isActive
     */
    setNavMode(isActive) {
        if (!this.$navBtn) return;
        if (isActive) {
            this.$navBtn.classList.add('nav-active');
            this.$navLabel.textContent = 'ON';
            if (this.$pathStrip) this.$pathStrip.classList.remove('hidden');
        } else {
            this.$navBtn.classList.remove('nav-active');
            this.$navLabel.textContent = 'Nav';
            if (this.$pathStrip) this.$pathStrip.classList.add('hidden');
        }
    }

    /**
     * Update the path status strip color and label.
     * @param {'clear'|'caution'|'blocked'|'allblocked'} status
     */
    updateNavStatus(status) {
        if (!this.$pathStrip) return;
        this.$pathStrip.className = 'path-status-strip';
        switch (status) {
            case 'clear':
                this.$pathStrip.classList.add('path-clear');
                this.$pathIcon.textContent = '🟢';
                this.$pathText.textContent = 'PATH CLEAR';
                break;
            case 'caution':
                this.$pathStrip.classList.add('path-caution');
                this.$pathIcon.textContent = '🟡';
                this.$pathText.textContent = 'CAUTION — OBSTACLE';
                break;
            case 'blocked':
                this.$pathStrip.classList.add('path-blocked');
                this.$pathIcon.textContent = '🔴';
                this.$pathText.textContent = 'BLOCKED — STEP ASIDE';
                break;
            case 'allblocked':
                this.$pathStrip.classList.add('path-blocked');
                this.$pathIcon.textContent = '🛑';
                this.$pathText.textContent = 'STOP — ALL PATHS BLOCKED';
                break;
        }
    }

    /** @private Listen for nav-status events dispatched by NavigationEngine. */
    _initNavStatusListener() {
        document.addEventListener('nav-status', (e) => {
            this.updateNavStatus(e.detail.status);
        });
    }


    /** @private */
    _initDrawer() {
        this.$drawer.addEventListener('click', (e) => {
            if (!this._drawerOpen) {
                this._drawerOpen = true;
                this.$drawer.classList.add('expanded');
            } else if (e.target.closest('#drawer-handle')) {
                this._drawerOpen = false;
                this.$drawer.classList.remove('expanded');
            }
        });
    }

    /** @private */
    _initSlider() {
        this.$prox.addEventListener('input', () => {
            this.$proxTag.textContent = this.$prox.value;
        });
    }

    /** @private Restore persisted Gemini API key. */
    _restoreApiKey() {
        const saved = localStorage.getItem('geminiApiKey');
        if (saved) this.$key.value = saved;
    }

    /**
     * Register a callback for API key changes.
     * @param {(key: string) => void} cb
     */
    onApiKeyChange(cb) {
        this.$key.addEventListener('input', () => {
            const v = this.$key.value.trim();
            localStorage.setItem('geminiApiKey', v);
            cb(v);
        });
    }

    /**
     * Get the current API key value.
     * @returns {string}
     */
    getApiKey() {
        return this.$key.value.trim();
    }

    /**
     * Register the launch button click handler.
     * @param {() => Promise<void>} cb
     */
    onLaunch(cb) {
        this.$launch.addEventListener('click', cb);
    }

    /**
     * Register test button click handlers.
     * @param {() => void} onT1
     * @param {() => void} onT2
     */
    onTestButtons(onT1, onT2) {
        this.$testT1.addEventListener('click', onT1);
        this.$testT2.addEventListener('click', onT2);
    }

    /* ──────── Transitions ──────── */

    /** Show calibrating state on the launch button. */
    showCalibrating() {
        this.$launch.disabled = true;
        this.$launch.textContent = 'CALIBRATING CAMERA…';
    }

    /** Show camera-denied error and allow retry. */
    showError() {
        this.$launch.textContent = 'CAMERA DENIED – TAP TO RETRY';
        this.$launch.disabled = false;
        this.$launch.onclick = () => location.reload();
    }

    /** Transition from landing page to the active HUD view. */
    transitionToApp() {
        this.$land.classList.add('out');
        this.$app.classList.remove('hidden');
        // Do not force the drawer open anymore to keep mobile view clean
    }

    /* ──────── HUD Updates ──────── */

    /**
     * Update the urgency dot indicator.
     * @param {number} tier – TIER.HAZARD, TIER.CAUTION, or TIER.BG.
     */
    updateUrgencyDot(tier) {
        this.$dot.className = 'urgency-dot';
        if (tier === TIER.HAZARD)       { this.$dot.classList.add('hazard'); this.$dotLbl.textContent = 'Hazard'; }
        else if (tier === TIER.CAUTION) { this.$dot.classList.add('warn');   this.$dotLbl.textContent = 'Caution'; }
        else                            { this.$dotLbl.textContent = 'Clear'; }
    }

    /**
     * Update the FPS counter display.
     * @param {number} fps
     */
    updateFPS(fps) {
        this.$fps.textContent = Math.round(fps);
    }

    /**
     * Update mic button appearance when listening.
     * @param {boolean} isListening
     */
    setMicListening(isListening) {
        const btn = document.getElementById('voice-btn');
        if (!btn) return;
        if (isListening) {
            btn.textContent  = '🔴 Listening…';
            btn.style.background = 'rgba(239,68,68,0.85)';
            btn.style.color      = '#fff';
        } else {
            btn.textContent  = '🎤 Find Target';
            btn.style.background = '';
            btn.style.color      = '';
        }
    }
}

export function syncCanvasDimensions(video, canvas) {
  if (video.videoWidth > 0 && canvas.width !== video.videoWidth) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    // Ensure CSS forces it to cover the screen
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.objectFit = 'cover';
  }
}
