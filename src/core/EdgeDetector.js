/**
 * EdgeDetector.js – High-Performance Long-Range Object Detection
 *
 * Upgraded to Google MediaPipe EfficientDet-Lite2 architecture.
 * This model uses BiFPN (Bi-directional Feature Pyramid Network) to detect
 * small and distant objects up to ~10-15 meters with high precision.
 */

import { FilesetResolver, ObjectDetector } from '@mediapipe/tasks-vision';

/**
 * Confidence thresholds for EfficientDet.
 * Because EfficientDet handles scale variance much better than MobileNet,
 * we can safely lower thresholds to detect distant objects without
 * suffering from massive hallucinations.
 */
const CLASS_THRESHOLDS = {
    person:       0.45,
    'cell phone': 0.45,
    tv:           0.45,
    laptop:       0.45,
    chair:        0.40,
    bench:        0.45,
    mouse:        0.65, // Increased significantly to prevent false positive (earpods)
    keyboard:     0.55,
    remote:       0.60, // Increased to prevent false positive
    book:         0.50,
    scissors:     0.50,
    toothbrush:   0.50,
    default:      0.40,
};

export class EdgeDetector {
    /**
     * @param {string} canvasId – DOM id of the overlay <canvas>.
     */
    constructor(canvasId) {
        this.canvas   = document.getElementById(canvasId);
        this.ctx      = this.canvas ? this.canvas.getContext('2d') : null;
        this.detector = null;
        this.isReady  = false;
    }

    async initialize() {
        try {
            console.log('Initializing MediaPipe Vision Tasks...');
            
            // Load WASM files required for MediaPipe
            const vision = await FilesetResolver.forVisionTasks(
                "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.12/wasm"
            );

            // EfficientDet-Lite2 model asset
            // This is significantly better for long-range object detection than MobileNet.
            const modelUrl = "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite2/float16/1/efficientdet_lite2.tflite";

            this.detector = await ObjectDetector.createFromOptions(vision, {
                baseOptions: {
                    modelAssetPath: modelUrl,
                    delegate: "GPU" // Hardware acceleration
                },
                scoreThreshold: 0.30, // Base fetch limit (filtered further in detect())
                runningMode: "VIDEO",
                maxResults: 20
            });

            this.isReady = true;
            console.log('Vision Engine: ONLINE (EfficientDet-Lite2)');
        } catch (error) {
            console.error('Vision Engine Failed (Lite2):', error);
            
            // Graceful Fallback to Lite0 if the device GPU rejects Lite2
            try {
                console.warn('Falling back to EfficientDet-Lite0...');
                const vision = await FilesetResolver.forVisionTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.12/wasm");
                const modelUrl = "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite";
                
                this.detector = await ObjectDetector.createFromOptions(vision, {
                    baseOptions: { modelAssetPath: modelUrl, delegate: "GPU" },
                    scoreThreshold: 0.30,
                    runningMode: "VIDEO",
                    maxResults: 20
                });
                
                this.isReady = true;
                console.log('Vision Engine: ONLINE (EfficientDet-Lite0)');
            } catch (fallbackError) {
                console.error('Total Vision Engine Failure:', fallbackError);
            }
        }
    }

    async load() { await this.initialize(); }

    /**
     * Detect objects in a video frame using MediaPipe.
     * @param {HTMLVideoElement} videoElement
     * @returns {Promise<Array>}
     */
    async detect(videoElement) {
        if (!this.isReady || !this.detector) return [];

        if (this.canvas && (this.canvas.width !== videoElement.videoWidth || this.canvas.height !== videoElement.videoHeight)) {
            this.canvas.width  = videoElement.videoWidth;
            this.canvas.height = videoElement.videoHeight;
        }

        const startTimeMs = performance.now();
        const results = this.detector.detectForVideo(videoElement, startTimeMs);

        if (!results || !results.detections) return [];

        return results.detections
            .map(d => {
                const cat = d.categories[0];
                const cls = cat.categoryName.toLowerCase();
                return {
                    class: cls,
                    className: cls, // Compatible with existing SpatialReasoning
                    score: cat.score,
                    // MediaPipe bbox: originX, originY, width, height
                    bbox: [d.boundingBox.originX, d.boundingBox.originY, d.boundingBox.width, d.boundingBox.height]
                };
            })
            .filter(p => {
                const threshold = CLASS_THRESHOLDS[p.class] ?? CLASS_THRESHOLDS.default;
                return p.score >= threshold;
            });
    }

    /**
     * Draw bounding boxes and AR HUD overlays on the canvas.
     */
    drawHUD(predictions, activeTargetName = null, navState = 'idle', lockedTrackId = null) {
        if (!this.ctx || !this.canvas) return;
        const ctx = this.ctx;

        ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);

        ctx.lineWidth = 2;
        ctx.font = '14px "Inter", sans-serif';

        for (const p of predictions) {
            if (p.className === 'motion') continue; // Hidden

            // Strictly check for lockedTrackId if navigating, otherwise check class name if searching
            let isTarget = false;
            if (lockedTrackId) {
                isTarget = (p.trackId === lockedTrackId);
            } else if (activeTargetName) {
                isTarget = (p.className === activeTargetName);
            }

            const [x, y, w, h] = p.bbox;
            const text = `${p.className} ${(p.distance ?? 0).toFixed(1)}m`;

            if (isTarget) {
                // 🎯 ACTIVE TARGET HIGHLIGHT
                let strokeColor = '#00f0ff'; // cyan for searching
                if (navState === 'navigating') strokeColor = '#00ff88'; // green for walking
                else if (navState === 'arrived') strokeColor = '#f59e0b'; // gold for arrived

                // Outer pulsing ring
                const pulse = Math.abs(Math.sin(performance.now() / 300)) * 10;
                ctx.strokeStyle = strokeColor;
                ctx.lineWidth = 4;
                ctx.strokeRect(x - pulse, y - pulse, w + pulse * 2, h + pulse * 2);

                // Inner box
                ctx.strokeStyle = strokeColor;
                ctx.lineWidth = 3;
                ctx.strokeRect(x, y, w, h);

                // Backdrop for text
                ctx.fillStyle = strokeColor;
                ctx.fillRect(x, y - 25, ctx.measureText(text).width + 16, 25);
                ctx.fillStyle = '#090d16';
                ctx.fillText(text, x + 8, y - 7);

            } else if (navState === 'idle') {
                // 🌫️ BACKGROUND OBJECTS (ONLY DRAWN WHEN NOT NAVIGATING)
                let color = 'rgba(255, 255, 255, 0.4)';
                let tierBadge = '';
                
                if (p.urgencyTier === 1) {
                    color = 'rgba(239, 68, 68, 0.9)'; // Red
                    tierBadge = ' [HAZARD]';
                } else if (p.urgencyTier === 2) {
                    color = 'rgba(245, 158, 11, 0.8)'; // Orange
                    tierBadge = ' [CAUTION]';
                }

                const label = `${text}${tierBadge}`;

                ctx.strokeStyle = color;
                ctx.lineWidth = 2;
                ctx.strokeRect(x, y, w, h);

                ctx.fillStyle = color;
                ctx.fillRect(x, y - 22, ctx.measureText(label).width + 12, 22);
                ctx.fillStyle = p.urgencyTier === 3 ? '#111' : '#fff';
                ctx.fillText(label, x + 6, y - 6);
            }
        }
    }
}
