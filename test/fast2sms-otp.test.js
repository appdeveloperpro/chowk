const assert = require("node:assert/strict");
const { createHmac } = require("node:crypto");
const test = require("node:test");
const {
  createFast2SmsOtpConfig,
  sendFast2SmsOtp,
  verifySupabaseSmsHook
} = require("../src/fast2sms-otp");

const env = {
  FAST2SMS_API_KEY: "test-api-key"
};

function signedHeaders(rawBody, secret) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const webhookId = "hook-test-id";
  const key = Buffer.from(secret.slice("v1,whsec_".length), "base64");
  const signature = createHmac("sha256", key)
    .update(`${webhookId}.${timestamp}.`)
    .update(rawBody)
    .digest("base64");
  return {
    "webhook-id": webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature}`
  };
}

test("Fast2SMS Quick SMS configuration requires only an API key", () => {
  assert.deepEqual(createFast2SmsOtpConfig(env), { apiKey: "test-api-key" });
  assert.equal(createFast2SmsOtpConfig({}), null);
  assert.equal(createFast2SmsOtpConfig({ FAST2SMS_API_KEY: " " }), null);
});

test("Supabase SMS hook verifies signed payloads and rejects stale or altered requests", () => {
  const rawBody = Buffer.from(JSON.stringify({ user: { phone: "+919876543210" }, sms: { otp: "123456" } }));
  const secret = `v1,whsec_${Buffer.from("hook-secret").toString("base64")}`;
  const headers = signedHeaders(rawBody, secret);

  assert.equal(verifySupabaseSmsHook(rawBody, headers, secret), true);
  assert.equal(verifySupabaseSmsHook(Buffer.from(`${rawBody} `), headers, secret), false);
  assert.equal(verifySupabaseSmsHook(rawBody, {
    ...headers,
    "webhook-timestamp": String(Math.floor(Date.now() / 1000) - 301)
  }, secret), false);
});

test("Fast2SMS Quick SMS receives Supabase's OTP in the message body", async () => {
  let request;
  await sendFast2SmsOtp({
    ...createFast2SmsOtpConfig(env),
    phone: "+919876543210",
    otp: "123456"
  }, async (url, options) => {
    request = { url, options };
    return { ok: true, json: async () => ({ return: true }) };
  });

  assert.equal(request.url, "https://www.fast2sms.com/dev/bulkV2");
  assert.equal(request.options.headers.authorization, "test-api-key");
  assert.deepEqual(JSON.parse(request.options.body), {
    message: "Your Chowk News verification code is 123456. Do not share this code.",
    route: "q",
    numbers: "9876543210"
  });
});

test("Fast2SMS delivery errors are surfaced and invalid OTP destinations are rejected", async () => {
  await assert.rejects(
    sendFast2SmsOtp({
      ...createFast2SmsOtpConfig(env),
      phone: "+14155550123",
      otp: "123456"
    }, async () => { throw new Error("provider should not be called"); }),
    /invalid Indian phone number or OTP/
  );
  await assert.rejects(
    sendFast2SmsOtp({
      ...createFast2SmsOtpConfig(env),
      phone: "+919876543210",
      otp: "123456"
    }, async () => ({ ok: false, json: async () => ({ return: false }) })),
    /Fast2SMS rejected the OTP delivery/
  );
});
