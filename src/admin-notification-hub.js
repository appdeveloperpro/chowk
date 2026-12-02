const { Client } = require("pg");

const notificationChannel = "chowk_admin_notifications";

class AdminNotificationHub {
  constructor({
    connectionString = process.env.DATABASE_URL,
    createClient = (options) => new Client(options),
    logger = console
  } = {}) {
    this.connectionString = connectionString;
    this.createClient = createClient;
    this.logger = logger;
    this.listener = null;
    this.connected = false;
    this.stopped = false;
    this.retryDelay = 1000;
    this.retryTimer = null;
    this.heartbeatTimer = null;
    this.subscribers = new Map();
  }

  isAvailable() {
    return this.connected;
  }

  start() {
    if (!this.connectionString) {
      this.logger.warn("Admin notification realtime is disabled: DATABASE_URL is not configured.");
      return Promise.resolve();
    }
    return this.connect();
  }

  async connect() {
    if (this.stopped || this.listener) return;
    let client;
    try {
      client = this.createClient({
        connectionString: this.connectionString,
        connectionTimeoutMillis: 10_000,
        keepAlive: true
      });
    } catch (error) {
      this.logger.error("Could not create the admin notification database listener:", error.message);
      this.scheduleReconnect();
      return;
    }
    this.listener = client;
    client.on("notification", (notification) => this.handleNotification(notification));
    client.on("error", (error) => this.handleDisconnect(client, error));
    client.on("end", () => this.handleDisconnect(client));

    try {
      await client.connect();
      if (this.stopped || this.listener !== client) {
        await client.end();
        return;
      }
      await client.query(`LISTEN ${notificationChannel}`);
      if (this.stopped || this.listener !== client) return;
      this.connected = true;
      this.retryDelay = 1000;
      this.heartbeatTimer = setInterval(() => {
        Promise.resolve()
          .then(() => client.query("SELECT 1"))
          .catch((error) => this.handleDisconnect(client, error));
      }, 30_000);
      this.heartbeatTimer.unref();
      this.logger.info("Admin notification realtime listener connected.");
    } catch (error) {
      this.handleDisconnect(client, error);
    }
  }

  handleDisconnect(client, error) {
    if (this.listener !== client) return;
    this.listener = null;
    this.connected = false;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (error) this.logger.error("Admin notification realtime listener disconnected:", error.message);
    Promise.resolve()
      .then(() => client.end())
      .catch((closeError) => {
        this.logger.error("Could not close the admin notification database listener:", closeError.message);
      });
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped || this.retryTimer || !this.connectionString) return;
    const delay = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref();
  }

  handleNotification(notification) {
    if (notification.channel !== notificationChannel) return;
    let payload;
    try {
      payload = JSON.parse(notification.payload);
    } catch {
      this.logger.error("Admin notification realtime received malformed JSON.");
      return;
    }
    if (!Number.isSafeInteger(payload.notification_id)
        || typeof payload.recipient_id !== "string"
        || !payload.recipient_id) {
      this.logger.error("Admin notification realtime received an invalid event.");
      return;
    }

    const recipients = this.subscribers.get(payload.recipient_id);
    if (!recipients) return;
    const frame = `event: notification\ndata: ${JSON.stringify({ id: payload.notification_id })}\n\n`;
    for (const response of [...recipients]) {
      try {
        response.write(frame);
      } catch (error) {
        this.logger.error("Could not deliver an admin notification event:", error.message);
        this.unsubscribe(payload.recipient_id, response);
        response.destroy();
      }
    }
  }

  subscribe(userId, response) {
    if (!this.subscribers.has(userId)) this.subscribers.set(userId, new Set());
    this.subscribers.get(userId).add(response);
    return () => this.unsubscribe(userId, response);
  }

  unsubscribe(userId, response) {
    const recipients = this.subscribers.get(userId);
    if (!recipients) return;
    recipients.delete(response);
    if (!recipients.size) this.subscribers.delete(userId);
  }

  async stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    const client = this.listener;
    this.listener = null;
    this.connected = false;
    for (const responses of this.subscribers.values()) {
      for (const response of responses) response.end();
    }
    this.subscribers.clear();
    if (!client) return;
    try {
      await client.end();
    } catch (error) {
      this.logger.error("Could not stop the admin notification database listener:", error.message);
    }
  }
}

module.exports = { AdminNotificationHub, notificationChannel };
