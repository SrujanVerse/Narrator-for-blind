/**
 * VoiceCommand.js – Universal voice input for navigation targeting.
 *
 * Accepts ANY spoken phrase as a navigation target.
 * Examples:
 *   "TV"                  → target = "tv"
 *   "find the chair"      → target = "chair"
 *   "navigate to the door"→ target = "door"
 *   "television"          → target = "tv"  (synonym mapping)
 *   "sofa"                → target = "couch"
 *
 * Synonym map aligns common spoken words to COCO-SSD class names.
 */

/** Maps spoken words → COCO-SSD class names */
const SYNONYM_MAP = {
    // Furniture
    'sofa': 'couch', 'settee': 'couch', 'loveseat': 'couch',
    'seat': 'chair', 'stool': 'chair', 'armchair': 'chair',
    'table': 'dining table', 'desk': 'dining table',
    'fridge': 'refrigerator',
    // Electronics
    'television': 'tv', 'telly': 'tv', 'screen': 'tv', 'monitor': 'tv',
    'computer': 'laptop', 'pc': 'laptop', 'notebook': 'laptop',
    'phone': 'cell phone', 'mobile': 'cell phone', 'smartphone': 'cell phone',
    'iphone': 'cell phone', 'android': 'cell phone',
    // People/animals
    'human': 'person', 'man': 'person', 'woman': 'person',
    'people': 'person', 'someone': 'person', 'somebody': 'person',
    // Everyday items
    'bag': 'backpack', 'rucksack': 'backpack', 'schoolbag': 'backpack',
    'handbag': 'handbag', 'purse': 'handbag',
    'cup': 'cup', 'mug': 'cup',
    'water bottle': 'bottle', 'flask': 'bottle',
    'garbage': 'trash can', 'bin': 'trash can',
    'bicycle': 'bicycle', 'bike': 'bicycle',
    'motorbike': 'motorcycle',
    'aeroplane': 'airplane', 'plane': 'airplane',
};

/** Filler/article words to strip from spoken command */
const STRIP_WORDS = ['the', 'a', 'an', 'my', 'that', 'this', 'some', 'nearest', 'closest', 'please'];

/** Trigger phrases to extract target from */
const TRIGGER_PHRASES = [
    'navigate to', 'navigate towards',
    'go to', 'go towards',
    'take me to', 'take me towards',
    'find', 'find me',
    'where is', 'where\'s', 'where are',
    'locate', 'look for',
    'search for',
    'lead me to',
];

export class VoiceCommand {
    /**
     * @param {(target: string) => void} onTargetSet  – Called with the resolved target class name.
     * @param {() => void}               onListening  – Called when mic opens (optional).
     * @param {() => void}               onDone       – Called when mic closes (optional).
     */
    constructor(onTargetSet, onListening = null, onDone = null) {
        this.onTargetSet = onTargetSet;
        this.onListening = onListening;
        this.onDone      = onDone;
        this.recognition = null;
        this._isListening = false;

        const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRecognition) {
            console.warn('SpeechRecognition API not supported on this browser.');
            return;
        }

        this.recognition = new SpeechRecognition();
        this.recognition.continuous      = false;
        this.recognition.interimResults  = false;
        this.recognition.lang            = 'en-US';
        this.recognition.maxAlternatives = 3; // try up to 3 alternatives

        this.recognition.onresult = (event) => {
            // Collect all alternatives and try to extract a target from each
            let target = null;
            for (let i = 0; i < event.results[0].length && !target; i++) {
                const transcript = event.results[0][i].transcript.toLowerCase().trim();
                console.log(`VoiceCommand heard (alt ${i}): "${transcript}"`);
                target = this._extractTarget(transcript);
            }

            if (target) {
                console.log(`VoiceCommand → target: "${target}"`);
                this.onTargetSet(target);
            } else {
                console.warn('VoiceCommand: could not extract target from speech.');
            }
            this._isListening = false;
            if (this.onDone) this.onDone();
        };

        this.recognition.onerror = (event) => {
            console.warn('VoiceCommand error:', event.error);
            this._isListening = false;
            if (this.onDone) this.onDone();
        };

        this.recognition.onend = () => {
            this._isListening = false;
            if (this.onDone) this.onDone();
        };
    }

    /**
     * Open the microphone and start listening.
     * Safe to call even if recognition is already running.
     */
    startListening() {
        if (!this.recognition) return;
        if (this._isListening) {
            try { this.recognition.stop(); } catch (_) {}
            this._isListening = false;
        }
        try {
            this.recognition.start();
            this._isListening = true;
            if (this.onListening) this.onListening();
        } catch (e) {
            console.warn('VoiceCommand: could not start recognition', e);
        }
    }

    /** Stop listening immediately. */
    stopListening() {
        if (this.recognition && this._isListening) {
            try { this.recognition.stop(); } catch (_) {}
            this._isListening = false;
        }
    }

    /* ══════════════════════════════════════════════════
       PRIVATE — Target extraction pipeline
    ══════════════════════════════════════════════════ */

    /**
     * Extract a COCO-SSD class name from a raw transcript.
     * Pipeline:
     *   1. Try stripping a known trigger phrase → take remainder as target
     *   2. Try treating the whole phrase as the target
     *   3. Apply synonym mapping
     * @param {string} transcript  Lowercase, trimmed.
     * @returns {string|null}
     */
    _extractTarget(transcript) {
        let raw = null;

        // 1. Try to strip a trigger phrase
        for (const trigger of TRIGGER_PHRASES) {
            if (transcript.includes(trigger)) {
                const after = transcript.split(trigger)[1];
                if (after && after.trim().length > 0) {
                    raw = after.trim();
                    break;
                }
            }
        }

        // 2. Fallback — use the whole phrase
        if (!raw) raw = transcript;

        // 3. Strip filler/article words
        const words = raw.split(/\s+/).filter(w => !STRIP_WORDS.includes(w));
        raw = words.join(' ').trim();

        if (!raw) return null;

        // 4. Apply synonym map (try full phrase, then last word, then first word)
        return this._resolveSynonym(raw)
            || this._resolveSynonym(words[words.length - 1])  // last word
            || this._resolveSynonym(words[0])                 // first word
            || raw;  // return as-is (NavigationEngine will do fuzzy matching)
    }

    /**
     * Apply the synonym map to a string.
     * @param {string} word
     * @returns {string|null}
     */
    _resolveSynonym(word) {
        if (!word) return null;
        return SYNONYM_MAP[word.toLowerCase()] || null;
    }
}
