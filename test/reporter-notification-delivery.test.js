const assert = require("node:assert/strict");
const test = require("node:test");
const {
  ReporterNotificationDelivery,
  createEmailTransport,
  createSmsConfig,
  normalizeReporterPhone
} = require("../src/reporter-notification-delivery");

const twilioEnv = {
  REPORTER_TWILIO_ACCOUNT_SID: `AC${"a".repeat(32)}`,
  REPORTER_TWILIO_AUTH_TOKEN: "private-token",
  REPORTER_TWILIO_FROM: "+14155550123"
};

test("delivery channels require complete provider configuration", () => {
  assert.equal(createEmailTransport({ REPORTER_SMTP_HOST: "smtp.example.test" }), null);
  assert.equal(createSmsConfig({ ...twilioEnv, REPORTER_TWILIO_FROM: "not-a-number" }), null);
  assert.ok(createSmsConfig(twilioEnv));
  assert.equal(normalizeReporterPhone("9876543210"), "+919876543210");
  assert.equal(normalizeReporterPhone("919876543210"), "+919876543210");
  assert.equal(normalizeReporterPhone("+447700900123"), "+447700900123");
  assert.equal(normalizeReporterPhone("123"), null);
});

test("delivery worker sends only configured channels and records successful SMS delivery", async () => {
  const calls = [];
  const client = {
    async connect() {},
    async end() {},
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("chowk_claim_reporter_notification_deliveries")) {
        return { rows: [{
          delivery_id: 17,
          channel: "sms",
          phone_number: "9876543210",
          notification_title: "Task assigned",
          notification_message: "A new task is ready."
        }] };
      }
      return { rows: [] };
    }
  };
  const requests = [];
  const worker = new ReporterNotificationDelivery({
    connectionString: "postgres://test",
    createClient: () => client,
    env: twilioEnv,
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: true };
    },
    logger: { warn() {}, error() {} }
  });

  await worker.runCycle();

  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /\/Messages\.json$/);
  assert.match(requests[0].options.headers.Authorization, /^Basic /);
  assert.equal(new URLSearchParams(requests[0].options.body).get("To"), "+919876543210");
  assert.match(calls[0].sql, /chowk_claim_reporter_notification_deliveries/);
  assert.match(calls[1].sql, /SET status = 'sent'/);
  assert.equal(worker.getHealth().delivered, 1);
});

test("failed SMS delivery is queued for retry without exposing provider response details", async () => {
  const calls = [];
  const client = {
    async connect() {},
    async end() {},
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes("chowk_claim_reporter_notification_deliveries")) {
        return { rows: [{
          delivery_id: 21,
          channel: "sms",
          phone_number: "+919876543210",
          notification_title: "Task assigned",
          notification_message: "A new task is ready."
        }] };
      }
      return { rows: [] };
    }
  };
  const worker = new ReporterNotificationDelivery({
    connectionString: "postgres://test",
    createClient: () => client,
    env: twilioEnv,
    fetchImpl: async () => ({ ok: false, status: 401 }),
    logger: { warn() {}, error() {} }
  });

  await worker.runCycle();

  assert.match(calls[1].sql, /SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'queued' END/);
  assert.equal(calls[1].params[1], "Twilio rejected the SMS delivery.");
  assert.equal(worker.getHealth().failed, 1);
});
