const { createHmac, timingSafeEqual } = require("node:crypto");

const fast2SmsApiUrl = "https://www.fast2sms.com/dev/bulkV2";
const webhookTimestampToleranceSeconds = 5 * 60;

function createFast2SmsOtpConfig(env = process.env) {
  const apiKey = env.FAST2SMS_API_KEY?.trim();
  const senderId = env.FAST2SMS_DLT_SENDER_ID?.trim().toUpperCase();
  const messageIdValue = env.FAST2SMS_DLT_MESSAGE_ID?.trim();
  const messageId = Number(messageIdValue);
  if (!apiKey
      || !/^[A-Z0-9]{3,6}$/.test(senderId)
      || !/^[0-9]+$/.test(messageIdValue)
      || !Number.isSafeInteger(messageId)
      || messageId < 1) {
    return null;
  }
  return { apiKey, senderId, messageId };
}

function verifySupabaseSmsHook(rawBody, headers, secret, now = Date.now()) {
  const webhookId = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signature = headers["webhook-signature"];
  if (typeof webhookId !== "string" || !webhookId
      || typeof timestamp !== "string" || !/^[0-9]+$/.test(timestamp)
      || typeof signature !== "string") {
    return false;
  }

  const timestampSeconds = Number(timestamp);
  if (!Number.isSafeInteger(timestampSeconds)
      || Math.abs(Math.floor(now / 1000) - timestampSeconds) > webhookTimestampToleranceSeconds) {
    return false;
  }

  const signatures = signature.split(/\s+/).flatMap((entry) => {
    const [version, encoded] = entry.split(",", 2);
    if (version !== "v1" || !encoded || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return [];
    return [Buffer.from(encoded, "base64")];
  });
  if (!signatures.length) return false;

  const secrets = typeof secret === "string" ? secret.split("|") : [];
  for (const candidate of secrets) {
    const match = candidate.trim().match(/^v1,whsec_([A-Za-z0-9+/]+={0,2})$/);
    if (!match) continue;
    const key = Buffer.from(match[1], "base64");
    if (!key.length) continue;
    const expected = createHmac("sha256", key)
      .update(`${webhookId}.${timestamp}.`)
      .update(rawBody)
      .digest();
    if (signatures.some((provided) => provided.length === expected.length
        && timingSafeEqual(provided, expected))) {
      return true;
    }
  }
  return false;
}

async function sendFast2SmsOtp({ apiKey, senderId, messageId, phone, otp }, fetchImpl = (...args) => fetch(...args)) {
  if (!/^\+91[0-9]{10}$/.test(phone) || !/^[0-9]{6}$/.test(otp)) {
    throw new Error("Supabase supplied an invalid Indian phone number or OTP.");
  }

  const response = await fetchImpl(fast2SmsApiUrl, {
    method: "POST",
    headers: {
      authorization: apiKey,
      "content-type": "application/json",
      accept: "application/json"
    },
    body: JSON.stringify({
      sender_id: senderId,
      message: messageId,
      variables_values: otp,
      route: "dlt",
      numbers: phone.slice(3)
    }),
    signal: AbortSignal.timeout(15_000)
  });

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error("Fast2SMS returned an invalid response.");
  }
  if (!response.ok || result?.return !== true) {
    throw new Error("Fast2SMS rejected the OTP delivery.");
  }
}

module.exports = {
  createFast2SmsOtpConfig,
  sendFast2SmsOtp,
  verifySupabaseSmsHook
};
