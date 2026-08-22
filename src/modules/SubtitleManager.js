/**
 * SubtitleManager.js – Live AR subtitle and Navigation HUD rendering.
 *
 * Two display modes:
 *  1. DETECTION MODE (default): Shows top-3 detected objects as tier badges.
 *     [ PERSON | 1.4m | TIER 1 ]  [ CHAIR | 3.2m | TIER 2 ]
 *
 *  2. NAVIGATION MODE: Shows a navigation strip with direction, distance, and progress.
 *     🧭 Navigating to: TV   |   2.3m   |   ← Slightly Left   ████░░░ 65%
 */

export class SubtitleManager {
    /**
     * @param {string} subtitleElementId – DOM id of the subtitle container.
     */
    constructor(subtitleElementId) {
        this.$strip = document.getElementById(subtitleElementId);
        this._navState = null; // latest nav state from NavigationEngine events

        // Listen for navigation status events
        document.addEventListener('nav-target-status', (e) => {
            this._navState = e.detail;
        });
    }

    /**
     * Update subtitle HUD each frame.
     * If navigation is active, shows navigation UI; otherwise shows detection badges.
     * @param {Array} preds – Augmented predictions from SpatialReasoning.
     */
    update(preds) {
        if (!this.$strip) return;

        const ns = this._navState;
        if (ns && ns.state !== 'idle') {
            this._renderNavStrip(ns);
        } else {
            this._renderDetections(preds);
        }
    }

    /**
     * Show raw spoken text (called externally for item inspection, etc.)
     * @param {string} text
     */
    showSpoken(text) {
        if (this.$strip) {
            this.$strip.innerHTML = `<span class="spoken">${text}</span>`;
        }
    }

    /* ──────────── Private Renderers ──────────── */

    /**
     * Render navigation mode strip.
     * @param {{ state, target, direction, distance, progress }} ns
     */
    _renderNavStrip(ns) {
        const { state, target, direction, distance, progress } = ns;

        let html = '';

        if (state === 'searching') {
            html = `
                <div class="nav-strip nav-strip--searching">
                    <span class="nav-icon">🔍</span>
                    <span class="nav-label">Searching for <strong>${target || '...'}</strong></span>
                    <span class="nav-hint">Pan camera slowly</span>
                </div>`;

        } else if (state === 'navigating') {
            const distStr = distance != null ? `${Number(distance).toFixed(1)}m` : '...';
            const dirStr  = direction || 'ahead';
            const pct     = Math.round((progress || 0) * 100);
            const barFill = Math.round((progress || 0) * 20); // 20 blocks
            const bar     = '█'.repeat(barFill) + '░'.repeat(20 - barFill);
            const dirIcon = this._dirIcon(dirStr);

            html = `
                <div class="nav-strip nav-strip--navigating">
                    <span class="nav-icon">🧭</span>
                    <span class="nav-label">Navigating to <strong>${target}</strong></span>
                    <span class="nav-sep">|</span>
                    <span class="nav-dist">${distStr}</span>
                    <span class="nav-sep">|</span>
                    <span class="nav-dir">${dirIcon} ${dirStr}</span>
                    <span class="nav-sep">|</span>
                    <span class="nav-progress">${bar} ${pct}%</span>
                </div>`;

        } else if (state === 'arrived') {
            html = `
                <div class="nav-strip nav-strip--arrived">
                    <span class="nav-icon">✅</span>
                    <span class="nav-label">Arrived at <strong>${target}</strong>!</span>
                </div>`;
        }

        this.$strip.innerHTML = html;
    }

    /**
     * Render standard detection badges (non-navigation mode).
     * @param {Array} preds
     */
    _renderDetections(preds) {
        if (!preds || !preds.length) {
            this.$strip.innerHTML = '<span style="color:var(--text-3); font-weight:500;">Scanning environment…</span>';
            return;
        }

        const sorted = [...preds]
            .filter(p => p.className !== 'motion')
            .sort((a, b) => (a.urgencyTier - b.urgencyTier) || ((a.distance || 8) - (b.distance || 8)));

        const parts = sorted.slice(0, 3).map(p => {
            const d       = p.distance ?? 0;
            const tStr    = p.urgencyTier === 1 ? 'TIER 1' : (p.urgencyTier === 2 ? 'TIER 2' : 'TIER 3');
            const clsName = p.className.toUpperCase();
            const badgeCls = p.urgencyTier === 1 ? 'badge-t1' : (p.urgencyTier === 2 ? 'badge-t2' : 'badge-t3');
            return `<span class="sub-badge ${badgeCls}">[ ${clsName} | ${d.toFixed(1)}m | ${tStr} ]</span>`;
        });

        this.$strip.innerHTML = parts.join('');
    }

    /** @private Map direction string to arrow icon. */
    _dirIcon(dir) {
        if (!dir) return '↑';
        const d = dir.toLowerCase();
        if (d.includes('far left'))  return '⬅';
        if (d.includes('left'))      return '↖';
        if (d.includes('far right')) return '➡';
        if (d.includes('right'))     return '↗';
        return '↑';
    }
}
