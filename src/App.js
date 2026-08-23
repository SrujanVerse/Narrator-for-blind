/**
 * App.js – Application orchestrator.
 *
 * Wires together all core modules, manages the two-stage lifecycle
 * (landing → active HUD), and runs the real-time inference/render loop.
 */

import { CameraManager }     from './core/CameraManager.js';
import { EdgeDetector }       from './core/EdgeDetector.js';
import { SpatialReasoning, TIER } from './core/SpatialReasoning.js';
import { SpeechSynthesizer } from './core/SpeechSynthesizer.js';
import { SceneNarrator }     from './modules/SceneNarrator.js';
import { SubtitleManager }   from './modules/SubtitleManager.js';
import { UIController, syncCanvasDimensions } from './ui/UIController.js';
import { VoiceCommand }      from './core/VoiceCommand.js';
import { NavigationEngine }  from './core/NavigationEngine.js';
import { SpatialMemory }     from './core/SpatialMemory.js';

export class App {
    constructor() {
        this.ui        = new UIController();
        this.speech    = new SpeechSynthesizer();
        this.detector  = new EdgeDetector('overlay');
        this.subtitles = new SubtitleManager('subtitle-strip');
        this.camera    = null;
        this.urgency   = null;
        this.narrator  = null;
        this.spatialMemory = new SpatialMemory();
        this.navEngine = new NavigationEngine(this.speech, this.spatialMemory);

        // Voice command: any spoken word becomes a navigation target
        this.voice = new VoiceCommand(
            // onTargetSet — called with resolved class name
            (target) => {
                if (target && target.trim().length > 0) {
                    // Cancel any previous navigation before starting new one
                    this.navEngine.cancelNavigation();
                    this.navEngine.startTargetNavigation(target);
                    this.ui.updateTargetRadar(target);
                    this.ui.setNavMode(true);
                }
            },
            // onListening — mic opened
            () => {
                this.ui.setMicListening(true);
            },
            // onDone — mic closed
            () => {
                this.ui.setMicListening(false);
            }
        );

        this._isInspecting = false;
        this._bindEvents();
    }

    /* ─────────── Event Bindings ─────────── */

    /** @private */
    _bindEvents() {
        this.ui.onLaunch(() => this._launch());

        this.ui.onApiKeyChange((key) => {
            if (this.narrator) this.narrator.setKey(key);
        });

        this.ui.onTestButtons(
            () => this.speech.speakT1('Warning. Person 1.2 meters directly ahead.'),
            () => this.speech.speakT2('Chair on your right, about 2.5 meters away.')
        );

        // Mic FAB button
        const btnVoice = document.getElementById('voice-btn');
        if (btnVoice) {
            btnVoice.addEventListener('click', () => {
                this.speech.synth.cancel();
                this.voice.startListening();
            });
        }

        // Drawer mic button
        const btnFindObj = document.getElementById('btn-find-object');
        if (btnFindObj) {
            btnFindObj.addEventListener('click', () => {
                this.speech.synth.cancel();
                this.voice.startListening();
            });
        }

        // HUD voice cell (top bar)
        const btnHudVoice = document.getElementById('btn-voice');
        if (btnHudVoice) {
            btnHudVoice.addEventListener('click', () => {
                this.speech.synth.cancel();
                this.voice.startListening();
            });
        }

        // Navigation Mode Toggle
        this.ui.onNavToggle(() => {
            if (this.navEngine.isNavActive) {
                this.navEngine.stopNavMode();
                this.ui.setNavMode(false);
            } else {
                this.navEngine.startNavMode();
                this.ui.setNavMode(true);
            }
        });

        // Cancel navigation button
        const btnCancelNav = document.getElementById('btn-cancel-nav');
        if (btnCancelNav) {
            btnCancelNav.addEventListener('click', () => {
                this.navEngine.cancelNavigation();
                this.ui.updateTargetRadar(null);
                this.ui.setNavMode(false);
            });
        }
    }

    /* ─────────── Stage 1 → Stage 2 ─────────── */

    async _launch() {
        this.speech.unlockAudio();
        this.spatialMemory.requestPermission(); // Request orientation access
        this.ui.showCalibrating();

        try {
            this.camera = new CameraManager('webcam');
            await this.camera.start();

            // Populate Camera Dropdown
            const camSelect = document.getElementById('camera-select');
            if (camSelect) {
                const devices = await this.camera.getAvailableCameras();
                devices.forEach(d => {
                    const opt = document.createElement('option');
                    opt.value = d.deviceId;
                    opt.text  = d.label || `Camera ${camSelect.length}`;
                    camSelect.appendChild(opt);
                });
                camSelect.addEventListener('change', async (e) => {
                    const devId = e.target.value || null;
                    await this.camera.startCamera(devId);
                });
            }

            const video = this.camera.video;
            this.urgency  = new SpatialReasoning(video.videoWidth, video.videoHeight);
            this.narrator = new SceneNarrator(this.speech, this.urgency);
            this.narrator.setKey(this.ui.getApiKey());

            await this.detector.load();

            this.camera.syncCanvasOnResize((w, h) => {
                this.detector.canvas.width  = w;
                this.detector.canvas.height = h;
                if (this.urgency) this.urgency.resize(w, h);
            });

            this.ui.transitionToApp();
            this.narrator.start(video);
            this._runCoreLoop(video);

        } catch (e) {
            console.error('Launch error:', e);
            this.ui.showError();
        }
    }

    /* ─────────── Core Loop ─────────── */

    _runCoreLoop(video) {
        let inferring = false;
        let lastInfer = 0;
        const THROTTLE = 1000 / 12; // 12 FPS inference cap
        let preds = [];
        const spoken = new Map();
        let fpsCnt = 0, fpsT = performance.now();

        const loop = (t) => {
            requestAnimationFrame(loop);
            if (video.readyState < 2) return;

            // FPS counter
            fpsCnt++;
            if (t - fpsT >= 500) {
                this.ui.updateFPS(fpsCnt / ((t - fpsT) / 1000));
                fpsCnt = 0; fpsT = t;
            }

            // Async inference (throttled to 12 FPS)
            if (!inferring && t - lastInfer > THROTTLE) {
                inferring = true;
                lastInfer = t;

                this.detector.detect(video).then(raw => {
                    if (raw) {
                        preds = this.urgency.process(raw);

                        // Close-up inspection trigger (object held < 0.4m)
                        let triggeredInspect = false;
                        for (const p of preds) {
                            const [x, , w] = p.bbox;
                            const cx = x + w / 2;
                            const isCenter = cx > video.videoWidth * 0.40 && cx < video.videoWidth * 0.60;
                            if (p.distance < 0.4 && isCenter && !this._isInspecting) {
                                this._isInspecting = true;
                                triggeredInspect   = true;
                                this.narrator.inspectItem(video).then(item => {
                                    this._isInspecting = false;
                                    if (item) {
                                        const cleanItem = item.replace(/[\r\n.]/g, '');
                                        this.speech.speakT1(`Holding: ${cleanItem}`);
                                        this.subtitles.showSpoken(`Holding: ${cleanItem}`);
                                    }
                                });
                                break;
                            }
                        }

                        if (!triggeredInspect) {
                            this._dispatchSpeech(preds, spoken);
                        }

                        // Spatial Memory tracking
                        this.spatialMemory.record(preds);

                        // Navigation engine update
                        this.navEngine.update(preds, video.videoWidth);

                        // HUD + subtitles update
                        this._updateHUD(preds);
                        this.subtitles.update(preds);
                    }
                    inferring = false;
                }).catch(() => { inferring = false; });
            }

            // 60 FPS render
            syncCanvasDimensions(video, this.detector.canvas);
            this.detector.drawHUD(
                preds, 
                this.navEngine.activeTarget, 
                this.navEngine.navState, 
                this.navEngine.lockedTrackId
            );
        };

        requestAnimationFrame(loop);
    }

    /* ─────────── HUD & Speech Helpers ─────────── */

    _updateHUD(_preds) {
        const best = this.urgency.highestTier();
        this.ui.updateUrgencyDot(best);
    }

    _dispatchSpeech(preds, spoken) {
        // Suppress ambient speech alerts during active navigation (nav engine handles speech)
        if (this.navEngine.navState === NavigationEngine.STATE.NAVIGATING ||
            this.navEngine.navState === NavigationEngine.STATE.SEARCHING) {
            return;
        }

        const now = performance.now();
        for (const p of preds) {
            if (p.trackId === undefined || p.className === 'motion') continue;
            const last = spoken.get(p.trackId) || 0;
            if (now - last < 4000) continue;

            const text = SpeechSynthesizer.formatAlert(
                p.className,
                p.distance ?? 3.0,
                p.lateral   ?? 'ahead',
                p.urgencyTier
            );

            if (p.urgencyTier === TIER.HAZARD) {
                this.speech.speakT1(text);
                spoken.set(p.trackId, now);
            } else if (p.urgencyTier === TIER.CAUTION) {
                this.speech.speakT2(text);
                spoken.set(p.trackId, now);
            }
        }
    }
}
