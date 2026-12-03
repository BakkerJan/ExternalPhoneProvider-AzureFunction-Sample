'use strict';

const { OUTCOME, ProviderResult, classifyFailure } = require('../providerResult');
const { buildVoiceMessage } = require('../voiceMessage');

// Languages accepted by POST /v1/voice/send. Order matters: the first entry for a
// language is the fallback when Entra sends a locale whose region is not supported.
const VOICE_LANGUAGES = [
    'en-GB', 'en-US', 'en-CA', 'en-IE', 'en-AU',
    'nl-NL', 'nl-BE',
    'fr-FR', 'fr-BE', 'fr-CH', 'fr-CA',
    'de-DE', 'de-AT', 'de-CH',
    'es-ES', 'it-IT', 'pt-PT', 'pt-BR', 'pl-PL',
    'da-DK', 'fi-FI', 'nb-NO', 'sv-SE', 'tr-TR', 'cs-CZ', 'sr-RS',
];
const DEFAULT_VOICE_LANGUAGE = 'en-GB';

// Recipient-level policy refusal: the number is on the account opt-out list. This is the
// only documented code that means "the provider deliberately refused this recipient", so
// it is the only one mapped to Block (HTTP 422). Code 200 ("IP address is not allowed")
// is a deployment misconfiguration, not a recipient policy block, so it stays a failure.
const BLOCKED = new Set(['131']);

// Every error code documented at /en/sms-gateway-api/handling_errors. Membership only
// decides statusRecognized: an undocumented code still fails, but is reported as
// unrecognized_provider_status so a provider-side change is visible in telemetry.
const KNOWN_ERRORS = new Set([
    '102', '103', '104', '105', '106', '108', '109', '110', '111', '112', '113', '114',
    '116', '118', '121', '122', '123', '124', '125', '126', '128', '129', '131', '132',
    '133', '134', '135', '136', '137', '138', '139', '140', '143', '144', '145', '146',
    '147', '148', '149', '150', '151', '152', '153', '154', '155', '156', '157', '158',
    '159', '160', '161', '162', '163', '164', '165', '166', '167', '168', '169', '200',
    '1002', '1403',
]);

// The error field is a number in some documented responses and a string in others.
function errorCode(payload) {
    const value = payload.error;
    if (value == null) return null;
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'UNKNOWN';
    if (typeof value === 'string') return value.trim() || 'UNKNOWN';
    return 'UNKNOWN';
}

// Acceptance is signalled only by the presence of an identifier: single sends return
// messageid, multi-recipient sends return messageids. There is no status field.
function acceptedMessageId(payload) {
    if (typeof payload.messageid === 'string' && payload.messageid.trim()) {
        return payload.messageid.trim();
    }
    if (Array.isArray(payload.messageids)) {
        const first = payload.messageids.find((value) => typeof value === 'string' && value.trim());
        return first ? first.trim() : null;
    }
    return null;
}

function voiceLanguage(locale, env) {
    const configured = typeof env.SMSTOOLS_VOICE_LANGUAGE === 'string'
        ? env.SMSTOOLS_VOICE_LANGUAGE.trim() : '';
    const fallback = VOICE_LANGUAGES.includes(configured) ? configured : DEFAULT_VOICE_LANGUAGE;
    const requested = typeof locale === 'string' ? locale.trim() : '';
    if (VOICE_LANGUAGES.includes(requested)) return requested;
    const base = requested.split('-')[0].toLowerCase();
    if (base) {
        const related = VOICE_LANGUAGES.find((value) => value.toLowerCase().startsWith(`${base}-`));
        if (related) return related;
    }
    return fallback;
}

const provider = Object.freeze({
    name: 'smstools',
    authenticationMode: 'apiKey',
    // These names must stay identical to deployment.authentication in setup/providers/smstools.json:
    // setup creates the Key Vault secrets from the profile, the runtime reads them from here.
    credentialSpec: Object.freeze({
        mode: 'apiKey',
        identityKeyVaultSecretName: 'smstools-client-id',
        keyVaultSecretName: 'smstools-client-secret',
    }),

    createRequest({ channel, endpoint, delivery, credential, env }) {
        if (!['sms', 'voice'].includes(channel)) throw new Error('unsupported channel');
        if (typeof delivery.phoneNumber !== 'string'
            || !/^\+[1-9][0-9]{1,14}$/.test(delivery.phoneNumber)) {
            throw new Error('invalid recipient');
        }
        // Documented destination format is international without a leading plus (324xx, 316xx).
        const body = { to: delivery.phoneNumber.slice(1) };
        const reference = delivery.correlationId || delivery.messageId;
        if (typeof reference === 'string' && reference.trim()) {
            body.reference = reference.trim().slice(0, 255);
        }
        if (channel === 'voice') {
            // No loop parameter exists on the voice endpoint, so the shared helper paces the
            // digits and repeats the sentence before the text reaches text-to-speech.
            body.message = buildVoiceMessage(delivery.message, delivery.otp);
            body.language = voiceLanguage(delivery.locale, env);
            const gender = typeof env.SMSTOOLS_VOICE_GENDER === 'string'
                ? env.SMSTOOLS_VOICE_GENDER.trim() : '';
            if (gender) body.gender = gender;
        } else {
            const sender = typeof env.SMSTOOLS_SMS_SENDER === 'string'
                ? env.SMSTOOLS_SMS_SENDER.trim() : '';
            if (!sender) throw new Error('SMSTOOLS_SMS_SENDER is required for sms');
            // Never route the passcode through the template parameter: placeholders would
            // rewrite the text and the contract requires the Entra message verbatim.
            body.message = delivery.message;
            body.sender = sender;
        }
        return {
            url: endpoint,
            method: 'POST',
            headers: {
                'X-Client-Id': credential.identity,
                'X-Client-Secret': credential.secret,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(body),
        };
    },

    interpretResponse(response) {
        const payload = response.json && typeof response.json === 'object' && !Array.isArray(response.json)
            ? response.json : {};
        const code = errorCode(payload);
        const providerMessageId = code === null ? acceptedMessageId(payload) : null;
        const accepted = providerMessageId !== null;
        const recognized = accepted || (code !== null && KNOWN_ERRORS.has(code));
        let mappedOutcome = OUTCOME.FAIL;
        if (accepted) mappedOutcome = OUTCOME.CONTINUE;
        if (code !== null && BLOCKED.has(code)) mappedOutcome = OUTCOME.BLOCK;
        // Errors arrive with a 4xx status, so a Block must survive a non-ok response.
        // Only an acceptance is downgraded when the transport reports failure.
        const outcome = !response.ok && mappedOutcome === OUTCOME.CONTINUE
            ? OUTCOME.FAIL : mappedOutcome;
        return new ProviderResult({
            outcome,
            statusRecognized: recognized,
            providerHttpStatus: response.providerHttpStatus,
            providerMessageId,
            providerStatusCode: code,
            failureReason: classifyFailure({
                providerHttpStatus: response.providerHttpStatus,
                outcome,
                statusRecognized: recognized,
                validJson: response.validJson,
            }),
        });
    },
});

module.exports = provider;
