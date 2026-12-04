'use strict';

// Pacing is punctuation. No provider voice endpoint in this sample exposes a rate, pause, or
// SSML control, so the only way to pace text-to-speech is the text itself.
//
// The separator brackets the passcode instead of only sitting between its digits: without a
// leading one the first digit runs straight into the preceding word ("code one") and is easy
// to miss, which is especially unforgiving when the message language is not the listener's.
const DIGIT_SEPARATOR = '. ';

function buildVoiceMessage(message, otp) {
    if (!otp) return `${message} ${message}`;
    const paced = message
        .replaceAll(otp, () => DIGIT_SEPARATOR + [...otp].join(DIGIT_SEPARATOR) + DIGIT_SEPARATOR.trimEnd())
        // Tidy the seams, because the inserted punctuation lands next to text this code did
        // not write. Drop whitespace ahead of it; collapse a run of separators to the
        // strongest mark in it, so a sentence never loses its own full stop; defer to
        // stronger punctuation already present; and never open on a stray pause.
        .replace(/\s+([.,])/g, '$1')
        .replace(/[.,](?:\s*[.,])+/g, (run) => (run.includes('.') ? '.' : ','))
        .replace(/([.,])([;:!?])/g, '$2')
        .replace(/^(\s*)[.,]\s*/, '$1');
    // No voice endpoint here has a loop parameter, so the sentence is repeated. Repeating the
    // caller's own text keeps this language-neutral: adding a word such as "again" would
    // hard-code English into a message whose language the caller chose.
    return `${paced} ${paced}`;
}

module.exports = { buildVoiceMessage };
