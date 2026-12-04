'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { OUTCOME } = require('../src/functions/providerResult');
const { OtpDelivery } = require('../src/functions/delivery');
const { selectProvider } = require('../src/functions/providers');

const smstools = selectProvider('smstools');
const credential = { mode: 'apiKey', identity: 'client-id-value', secret: 'client-secret-value' };
const endpoint = 'https://api.smsgatewayapi.com/v1/message/send';

const makeDelivery = (overrides = {}) => new OtpDelivery({
    phoneNumber: '+31612345678',
    message: 'Your code is 001234',
    otp: '001234',
    channel: 'sms',
    messageId: 'message-id',
    correlationId: 'correlation-id',
    locale: 'nl-NL',
    ...overrides,
});

const build = (overrides = {}) => {
    const { env = { SMSTOOLS_SMS_SENDER: 'Contoso' }, channel = 'sms', delivery = makeDelivery() } = overrides;
    return smstools.createRequest({ channel, endpoint, delivery, credential, env });
};
const bodyOf = (request) => JSON.parse(request.body);

const response = (json, providerHttpStatus = 200, validJson = true) => ({
    json,
    providerHttpStatus,
    ok: providerHttpStatus >= 200 && providerHttpStatus < 300,
    validJson,
    elapsedMs: 1,
});

test('adapter identity matches apiKey mode and the deployment profile', () => {
    const profilePath = path.join(__dirname, '../../setup/providers/smstools.json');
    const { deployment } = JSON.parse(readFileSync(profilePath, 'utf8'));
    assert.equal(smstools.name, 'smstools');
    assert.equal(smstools.authenticationMode, 'apiKey');
    assert.equal(smstools.authenticationMode, deployment.authentication.mode);
    // Setup creates the Key Vault secrets from the profile; the runtime reads them from
    // credentialSpec. Drift between the two files resolves no credential at runtime.
    assert.equal(smstools.credentialSpec.keyVaultSecretName, deployment.authentication.keyVaultSecretName);
    assert.equal(smstools.credentialSpec.identityKeyVaultSecretName,
        deployment.authentication.identityKeyVaultSecretName);
    assert.notEqual(smstools.credentialSpec.keyVaultSecretName,
        smstools.credentialSpec.identityKeyVaultSecretName);
});

test('sms request sends the passcode verbatim with credentials in headers', () => {
    const request = build();
    const body = bodyOf(request);
    assert.equal(request.method, 'POST');
    assert.equal(request.url, endpoint);
    assert.equal(request.headers['X-Client-Id'], 'client-id-value');
    assert.equal(request.headers['X-Client-Secret'], 'client-secret-value');
    // Leading zeros must survive, and the template parameter must never be used.
    assert.equal(body.message, 'Your code is 001234');
    assert.equal(body.template, undefined);
    assert.equal(body.sender, 'Contoso');
    // Documented destination format is international without a leading plus.
    assert.equal(body.to, '31612345678');
    assert.equal(body.reference, 'correlation-id');
});

test('sms request rejects a missing sender and a non-E.164 recipient', () => {
    assert.throws(() => build({ env: {} }), /SMSTOOLS_SMS_SENDER is required/);
    assert.throws(() => build({ env: { SMSTOOLS_SMS_SENDER: '   ' } }), /SMSTOOLS_SMS_SENDER is required/);
    for (const phoneNumber of ['0612345678', '+0612345678', 'not-a-number', '+', '']) {
        assert.throws(() => build({ delivery: makeDelivery({ phoneNumber }) }), /invalid recipient/);
    }
    for (const channel of ['whatsapp', '', 'SMS']) {
        assert.throws(() => build({ channel }), /unsupported channel/);
    }
});

test('voice request paces the passcode, carries no sender, and maps the locale', () => {
    const body = bodyOf(build({ channel: 'voice', env: {} }));
    // The voice endpoint has no loop parameter, so the text is paced and repeated.
    assert.equal(body.message, 'Your code is. 0. 0. 1. 2. 3. 4. Your code is. 0. 0. 1. 2. 3. 4.');
    assert.equal(body.language, 'nl-NL');
    assert.equal(body.sender, undefined);
    assert.equal(body.gender, undefined);
    assert.equal(body.to, '31612345678');
    const withGender = bodyOf(build({ channel: 'voice', env: { SMSTOOLS_VOICE_GENDER: 'Male' } }));
    assert.equal(withGender.gender, 'Male');
});

test('voice language falls back through region, configuration, then en-GB', () => {
    const language = (locale, env = {}) => bodyOf(build({
        channel: 'voice', env, delivery: makeDelivery({ locale }),
    })).language;
    assert.equal(language('fr-CA'), 'fr-CA');
    // An unsupported region resolves to the first supported variant of the same language.
    assert.equal(language('nl-SR'), 'nl-NL');
    assert.equal(language('en'), 'en-GB');
    assert.equal(language('de'), 'de-DE');
    // An unsupported language uses the configured default, and an invalid default is ignored.
    assert.equal(language('ja-JP', { SMSTOOLS_VOICE_LANGUAGE: 'sv-SE' }), 'sv-SE');
    assert.equal(language('ja-JP', { SMSTOOLS_VOICE_LANGUAGE: 'xx-XX' }), 'en-GB');
    assert.equal(language(null), 'en-GB');
    assert.equal(language('  '), 'en-GB');
});

test('an identifier is the only accepted response', () => {
    const single = smstools.interpretResponse(response({ messageid: 'abc123' }));
    assert.equal(single.outcome, OUTCOME.CONTINUE);
    assert.equal(single.httpStatus, 200);
    assert.equal(single.providerMessageId, 'abc123');
    assert.equal(single.statusRecognized, true);
    assert.equal(single.failureReason, null);
    const many = smstools.interpretResponse(response({ messageids: ['first', 'second'] }));
    assert.equal(many.outcome, OUTCOME.CONTINUE);
    assert.equal(many.providerMessageId, 'first');
});

test('the opt-out code blocks even though it arrives with a 4xx status', () => {
    // Errors are returned with a 4xx status, so a policy block must not be downgraded.
    const blocked = smstools.interpretResponse(response({ error: 131, errorMsg: 'opt-out' }, 400));
    assert.equal(blocked.outcome, OUTCOME.BLOCK);
    assert.equal(blocked.httpStatus, 422);
    assert.equal(blocked.statusRecognized, true);
    assert.equal(blocked.providerMessageId, null);
    const onOk = smstools.interpretResponse(response({ error: '131' }, 200));
    assert.equal(onOk.outcome, OUTCOME.BLOCK);
    assert.equal(onOk.httpStatus, 422);
    assert.equal(onOk.failureReason, 'provider_blocked');
});

test('documented failures map onto the contract status codes', () => {
    const cases = [
        // [error, providerHttpStatus, expected endpoint status]
        [108, 400, 400],  // not enough credits
        [104, 401, 400],  // invalid credentials
        [200, 403, 400],  // IP not allowed: misconfiguration, not a policy block
        [1002, 429, 429], // auth lockout surfaces as throttling
        [105, 500, 502],  // provider server error
    ];
    for (const [error, providerHttpStatus, expected] of cases) {
        const result = smstools.interpretResponse(response({ error }, providerHttpStatus));
        assert.equal(result.outcome, OUTCOME.FAIL, `error ${error} must fail`);
        assert.equal(result.httpStatus, expected, `error ${error} status`);
        assert.equal(result.statusRecognized, true, `error ${error} is documented`);
        assert.equal(result.providerStatusCode, String(error));
    }
});

test('undocumented and unparsable responses fail as unrecognized', () => {
    const unknown = smstools.interpretResponse(response({ error: 9999 }, 400));
    assert.equal(unknown.outcome, OUTCOME.FAIL);
    assert.equal(unknown.statusRecognized, false);
    // The error field is a bare sentence in at least one documented response.
    const parsing = smstools.interpretResponse(response({ error: 'error parsing json' }, 400));
    assert.equal(parsing.outcome, OUTCOME.FAIL);
    assert.equal(parsing.statusRecognized, false);
    assert.equal(parsing.providerStatusCode, 'error parsing json');
    for (const payload of [{}, { messageid: '' }, { messageids: [] }, { messageid: 42 }, null]) {
        const result = smstools.interpretResponse(response(payload, 200));
        assert.equal(result.outcome, OUTCOME.FAIL);
        assert.equal(result.statusRecognized, false);
        assert.equal(result.failureReason, 'unrecognized_provider_status');
    }
    const broken = smstools.interpretResponse(response(null, 200, false));
    assert.equal(broken.failureReason, 'invalid_provider_json');
    assert.equal(broken.outcome, OUTCOME.FAIL);
});

test('an identifier returned with a failing status is not an acceptance', () => {
    const result = smstools.interpretResponse(response({ messageid: 'abc123' }, 502));
    assert.equal(result.outcome, OUTCOME.FAIL);
    assert.equal(result.httpStatus, 502);
    assert.equal(result.failureReason, 'provider_http_error');
});
