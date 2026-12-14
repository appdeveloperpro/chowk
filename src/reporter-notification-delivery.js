const { Client } = require("pg");
const nodemailer = require("nodemailer");

const deliveryIntervalMs = 30_000;

function createEmailTransport(env = process.env) {
  const host = env.REPORTER_SMTP_HOST?.trim();
  const user = env.REPORTER_SMTP_USER?.trim();
  const pass = env.REPORTER_SMTP_PASS?.trim();
  const from = env.REPORTER_SMTP_FROM?.trim();
  const port = Number(env.REPORTER_SMTP_PORT || 587);
  if (!host || !user || !pass || !from || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return {
    from,
    transport: nodemailer.createTransport({
      host,
      port,
      secure: env.REPORTER_SMTP_SECURE === "true" || port === 465,
      auth: { user, pass }
    })
  };
}

function createSmsConfig(env = process.env) {
  const accountSid = env.REPORTER_TWILIO_ACCOUNT_SID?.trim();
  const authToken = env.REPORTER_TWILIO_AUTH_TOKEN?.trim();
  const from = env.REPORTER_TWILIO_FROM?.trim();
  if (!/^AC[a-f0-9]{32}$/i.test(accountSid)
      || !authToken
      || !/^\+[1-9]\d{6,14}$/.test(from)) return null;
  return { accountSid, authToken, from };
}

function normalizeReporterPhone(value) {
  const phone = typeof value === "string" ? value.trim() : "";
  if (/^\+[1-9]\d{6,14}$/.test(phone)) return phone;
  if (/^91[0-9]{10}$/.test(phone)) return `+${phone}`;
  if (/^[0-9]{10}$/.test(phone)) return `+91${phone}`;
  return null;
}

class ReporterNotificationDelivery {
  constructor({
    connectionString = process.env.DATABASE_URL,
    createClient = (options) => new Client(options),
    env = process.env,
    fetchImpl = (...args) => fetch(...args),
    logger = console,
    intervalMs = deliveryIntervalMs
  } = {}) {
    this.connectionString = connectionString;
    this.createClient = createClient;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.intervalMs = intervalMs;
    this.email = createEmailTransport(env);
    this.sms = createSmsConfig(env);
    this.timer = null;
    this.inFlight = false;
    this.stopped = false;
    this.health = {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      delivered: 0,
      failed: 0
    };
  }

  isConfigured(channel) {
    return channel === "email" ? Boolean(this.email) : channel === "sms" ? Boolean(this.sms) : false;
  }

  getHealth() {
    return {
      email_configured: Boolean(this.email),
      sms_configured: Boolean(this.sms),
      last_attempt_at: this.health.lastAttemptAt,
      last_success_at: this.health.lastSuccessAt,
      last_error_at: this.health.lastErrorAt,
      delivered: this.health.delivered,
      failed: this.health.failed
    };
  }

  start() {
    if (!this.connectionString) {
      this.logger.warn("Reporter notification delivery is disabled: DATABASE_URL is not configured.");
      return Promise.resolve();
    }
    if (!this.email && !this.sms) {
      this.logger.warn("Reporter email and SMS delivery are waiting for SMTP and Twilio configuration.");
    }
    if (!this.timer) {
      this.timer = setInterval(() => { void this.runCycle(); }, this.intervalMs);
      this.timer.unref();
    }
    return this.runCycle();
  }

  async sendEmail(delivery) {
    if (!this.email) throw new Error("SMTP delivery is not configured.");
    if (typeof delivery.email_address !== "string" || !delivery.email_address.includes("@")) {
      throw new Error("Reporter email address is unavailable.");
    }
    await this.email.transport.sendMail({
      from: this.email.from,
      to: delivery.email_address,
      subject: delivery.notification_title,
      text: delivery.notification_message
    });
  }

  async sendSms(delivery) {
    if (!this.sms) throw new Error("Twilio delivery is not configured.");
    const phoneNumber = normalizeReporterPhone(delivery.phone_number);
    if (!phoneNumber) throw new Error("A verified mobile number in international format is unavailable.");
    const body = new URLSearchParams({
      To: phoneNumber,
      From: this.sms.from,
      Body: `${delivery.notification_title}\n${delivery.notification_message}`.slice(0, 1500)
    });
    const authorization = Buffer.from(
      `${this.sms.accountSid}:${this.sms.authToken}`,
      "utf8"
    ).toString("base64");
    const response = await this.fetchImpl(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.sms.accountSid)}/Messages.json`,
      {
        method: "POST",
        headers: {
          Authorization: `Basic ${authorization}`,
          "Content-Type": "application/x-www-form-urlencoded"
        },
        body,
        signal: AbortSignal.timeout(15_000)
      }
    );
    if (!response.ok) throw new Error("Twilio rejected the SMS delivery.");
  }

  async runCycle() {
    if (!this.connectionString || this.inFlight || this.stopped) return;
    const channels = ["email", "sms"].filter((channel) => this.isConfigured(channel));
    if (!channels.length) return;
    this.inFlight = true;
    this.health.lastAttemptAt = new Date().toISOString();
    let client;
    let cycleHadError = false;
    try {
      client = this.createClient({
        connectionString: this.connectionString,
        connectionTimeoutMillis: 10_000,
        keepAlive: true
      });
      await client.connect();
      const { rows } = await client.query(
        "SELECT * FROM public.chowk_claim_reporter_notification_deliveries($1::text[], $2::integer)",
        [channels, 20]
      );
      for (const delivery of rows || []) {
        try {
          if (delivery.channel === "email") await this.sendEmail(delivery);
          else if (delivery.channel === "sms") await this.sendSms(delivery);
          else throw new Error("Unsupported notification channel.");
          await client.query(
            `UPDATE public.reporter_notification_deliveries
             SET status = 'sent', sent_at = now(), last_error = ''
             WHERE id = $1 AND status = 'sending'`,
            [delivery.delivery_id]
          );
          this.health.delivered += 1;
        } catch (error) {
          cycleHadError = true;
          this.health.failed += 1;
          this.health.lastErrorAt = new Date().toISOString();
          await client.query(
            `UPDATE public.reporter_notification_deliveries
             SET status = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'queued' END,
                 next_attempt_at = now() + interval '5 minutes',
                 last_error = $2
             WHERE id = $1 AND status = 'sending'`,
            [
              delivery.delivery_id,
              delivery.channel === "email" ? "SMTP email delivery failed." : "Twilio rejected the SMS delivery."
            ]
          );
          this.logger.warn(
            `Reporter ${delivery.channel} notification ${delivery.delivery_id} could not be delivered:`,
            error.message
          );
        }
      }
      this.health.lastSuccessAt = new Date().toISOString();
      if (!cycleHadError) this.health.lastErrorAt = null;
    } catch (error) {
      this.health.lastErrorAt = new Date().toISOString();
      this.logger.error("Reporter notification delivery cycle failed; it will retry:", error.message);
    } finally {
      if (client) {
        try {
          await client.end();
        } catch (error) {
          this.logger.error("Could not close the Reporter notification delivery connection:", error.message);
        }
      }
      this.inFlight = false;
    }
  }

  async stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.email?.transport.close();
  }
}

module.exports = {
  ReporterNotificationDelivery,
  createEmailTransport,
  normalizeReporterPhone,
  createSmsConfig,
  deliveryIntervalMs
};
