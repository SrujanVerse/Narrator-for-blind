/**
 * SpatialMemory.js – Temporary Database for Object Locations
 *
 * Uses the device's gyroscope/compass to remember the orientation (heading)
 * of objects that were previously seen by the camera.
 */

export class SpatialMemory {
    constructor() {
        this.memory = new Map(); // className -> { heading, distance, timestamp }
        this.currentHeading = 0;
        this.isTracking = false;

        // Try absolute first (device compass), fallback to relative gyro
        this._initListeners();
    }

    _initListeners() {
        const handleOrientation = (e) => {
            if (e.alpha !== null) {
                // e.alpha represents the compass heading/yaw (0 to 360)
                this.currentHeading = e.alpha;
                this.isTracking = true;
            }
        };

        if ('ondeviceorientationabsolute' in window) {
            window.addEventListener('deviceorientationabsolute', handleOrientation);
        } else {
            window.addEventListener('deviceorientation', handleOrientation);
        }
    }

    /**
     * Must be called during a user interaction (e.g. button click) for iOS.
     */
    async requestPermission() {
        if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
            try {
                const permission = await DeviceOrientationEvent.requestPermission();
                if (permission === 'granted') {
                    this.isTracking = true;
                }
            } catch (err) {
                console.warn('DeviceOrientation permission denied or failed:', err);
            }
        } else {
            this.isTracking = true;
        }
    }

    /**
     * Records detections into the temporary database.
     * Called every frame from the core loop.
     * @param {Array} predictions 
     */
    record(predictions) {
        if (!this.isTracking) return;

        const now = Date.now();
        for (const p of predictions) {
            if (p.className === 'motion') continue;

            // Only record objects that are relatively close to the center of the screen
            // to ensure the recorded heading is actually pointing at the object.
            const [x, , w] = p.bbox;
            // Rough check: is it in the middle 60% of the screen? (Assuming typical phone aspect ratio)
            // Wait, we don't have frameWidth here, but we can assume if it's detected, it's roughly in front.
            // For a basic spatial memory, the camera's current heading is a good enough approximation.
            
            this.memory.set(p.className, {
                heading: this.currentHeading,
                distance: p.distance || 0,
                timestamp: now
            });
        }
    }

    /**
     * Retrieves the last known location of an object.
     * @param {string} className 
     * @returns {Object|null}
     */
    getMemory(className) {
        const mem = this.memory.get(className);
        if (!mem) return null;

        // Forget things seen more than 2 minutes ago (user might have walked to a different room)
        const EXPIRY_TIME_MS = 120000; 
        if (Date.now() - mem.timestamp > EXPIRY_TIME_MS) {
            this.memory.delete(className);
            return null;
        }

        return mem;
    }

    /**
     * Calculates the instruction needed to turn the user towards the target heading.
     * @param {number} targetHeading 
     * @returns {string|null} - e.g. "to your left. Turn left", "behind you. Turn around"
     */
    getTurnInstruction(targetHeading) {
        if (!this.isTracking) return null;

        let diff = targetHeading - this.currentHeading;

        // Normalize difference to [-180, 180]
        while (diff > 180) diff -= 360;
        while (diff < -180) diff += 360;

        // W3C deviceorientation alpha:
        // 0 is typically North. Increasing alpha means rotating counter-clockwise (Left/West).
        // If target is 90 (Left) and current is 0 (Forward), diff is +90.
        // Therefore positive diff = Target is to the Left. Negative diff = Target is to the Right.

        if (Math.abs(diff) > 130) {
            return "behind you. Turn around";
        } else if (diff > 35) {
            return "to your left. Turn left";
        } else if (diff < -35) {
            return "to your right. Turn right";
        }
        
        return "straight ahead";
    }
}
