const { Client } = require("pg");

const notificationChannel = "chowk_admin_notifications";
const reminderIntervalMs = 5 * 60_000;
const reporterDraftCleanupIntervalMs = 24 * 60 * 60_000;

class AdminNotificationHub {
  constructor({
    connectionString = process.env.DATABASE_URL,
    createClient = (options) => new Client(options),
    getStorageConfig = () => ({
      url: process.env.SUPABASE_URL?.trim().replace(/\/+$/, ""),
      serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
    }),
    fetchStorageObject = (...args) => fetch(...args),
    logger = console
  } = {}) {
    this.connectionString = connectionString;
    this.createClient = createClient;
    this.getStorageConfig = getStorageConfig;
    this.fetchStorageObject = fetchStorageObject;
    this.logger = logger;
    this.listener = null;
    this.connected = false;
    this.stopped = false;
    this.retryDelay = 1000;
    this.retryTimer = null;
    this.heartbeatTimer = null;
    this.reminderTimer = null;
    this.reporterDraftCleanupTimer = null;
    this.reporterDraftCleanupInFlight = false;
    this.reporterTaskReminderInFlight = false;
    this.listenerQueryTails = new WeakMap();
    this.lastConnectedAt = null;
    this.lastDisconnectedAt = null;
    this.listenerQueryInFlight = null;
    this.reminderRunInFlight = false;
    this.reminderHealth = {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      consecutiveFailures: 0,
      remindersCreated: 0
    };
    this.reporterTaskReminderHealth = {
      lastSuccessAt: null,
      lastErrorAt: null,
      consecutiveFailures: 0,
      remindersCreated: 0
    };
    this.subscribers = new Map();
  }

  isAvailable() {
    return this.connected;
  }

  getHealth() {
    let reminderStatus = "checking";
    if (!this.connectionString) {
      reminderStatus = "disabled";
    } else if (!this.connected) {
      reminderStatus = "waiting";
    } else if (this.reminderHealth.consecutiveFailures
        && (!this.reminderHealth.lastSuccessAt
          || Date.parse(this.reminderHealth.lastErrorAt)
            >= Date.parse(this.reminderHealth.lastSuccessAt))) {
      reminderStatus = "degraded";
    } else if (!this.reminderHealth.lastSuccessAt) {
      reminderStatus = "checking";
    } else if (Date.now() - Date.parse(this.reminderHealth.lastSuccessAt) > reminderIntervalMs * 2) {
      reminderStatus = "delayed";
    } else {
      reminderStatus = "healthy";
    }

    return {
      realtime: {
        status: !this.connectionString ? "disabled" : this.connected ? "connected" : "reconnecting",
        last_connected_at: this.lastConnectedAt,
        last_disconnected_at: this.lastDisconnectedAt
      },
      stale_reminders: {
        status: reminderStatus,
        interval_seconds: reminderIntervalMs / 1000,
        last_attempt_at: this.reminderHealth.lastAttemptAt,
        last_success_at: this.reminderHealth.lastSuccessAt,
        last_error_at: this.reminderHealth.lastErrorAt,
        consecutive_failures: this.reminderHealth.consecutiveFailures,
        reminders_created: this.reminderHealth.remindersCreated
      },
      reporter_task_reminders: {
        interval_seconds: reminderIntervalMs / 1000,
        last_success_at: this.reporterTaskReminderHealth.lastSuccessAt,
        last_error_at: this.reporterTaskReminderHealth.lastErrorAt,
        consecutive_failures: this.reporterTaskReminderHealth.consecutiveFailures,
        reminders_created: this.reporterTaskReminderHealth.remindersCreated
      }
    };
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
      await this.queryListener(client, `LISTEN ${notificationChannel}`);
      if (this.stopped || this.listener !== client) return;
      this.connected = true;
      this.lastConnectedAt = new Date().toISOString();
      this.retryDelay = 1000;
      this.heartbeatTimer = setInterval(() => {
        void this.runHeartbeatCheck(client);
      }, 30_000);
      this.heartbeatTimer.unref();
      this.reminderTimer = setInterval(() => {
        void this.runReminderCheck(client).then(() => this.runReporterTaskReminderCheck(client));
      }, reminderIntervalMs);
      this.reminderTimer.unref();
      this.reporterDraftCleanupTimer = setInterval(() => {
        void this.runReporterDraftCleanup(client);
      }, reporterDraftCleanupIntervalMs);
      this.reporterDraftCleanupTimer.unref();
      await this.runReporterDraftCleanup(client);
      if (this.stopped || this.listener !== client) return;
      void this.runReminderCheck(client).then(() => this.runReporterTaskReminderCheck(client));
      this.logger.info("Admin notification realtime listener connected.");
    } catch (error) {
      this.handleDisconnect(client, error);
    }
  }

  handleDisconnect(client, error) {
    if (this.listener !== client) return;
    this.listener = null;
    this.connected = false;
    this.lastDisconnectedAt = new Date().toISOString();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.reminderTimer) clearInterval(this.reminderTimer);
    this.reminderTimer = null;
    if (this.reporterDraftCleanupTimer) clearInterval(this.reporterDraftCleanupTimer);
    this.reporterDraftCleanupTimer = null;
    if (error) this.logger.error("Admin notification realtime listener disconnected:", error.message);
    Promise.resolve()
      .then(() => client.end())
      .catch((closeError) => {
        this.logger.error("Could not close the admin notification database listener:", closeError.message);
      });
    this.scheduleReconnect();
  }

  queryListener(client, ...args) {
    const previousQuery = this.listenerQueryTails.get(client) || Promise.resolve();
    const query = previousQuery.then(() => client.query(...args));
    this.listenerQueryTails.set(client, query.then(() => undefined, () => undefined));
    return query;
  }

  async runReminderCheck(client = this.listener) {
    if (!client || !this.connected
        || this.reminderRunInFlight
        || this.listenerQueryInFlight === client) return;
    this.reminderRunInFlight = true;
    this.listenerQueryInFlight = client;
    this.reminderHealth.lastAttemptAt = new Date().toISOString();
    try {
      const result = await this.queryListener(client,
        "SELECT public.chowk_enqueue_stale_admin_notification_reminders() AS created_count"
      );
      const createdCount = Number(result.rows?.[0]?.created_count ?? 0);
      if (!Number.isSafeInteger(createdCount) || createdCount < 0) {
        throw new Error("The stale reminder worker returned an invalid count.");
      }

      this.reminderHealth.lastSuccessAt = new Date().toISOString();
      this.reminderHealth.lastErrorAt = null;
      this.reminderHealth.consecutiveFailures = 0;
      this.reminderHealth.remindersCreated += createdCount;
      if (createdCount) {
        this.logger.info(`Queued ${createdCount} stale admin review reminder(s).`);
      }
    } catch (error) {
      this.reminderHealth.lastErrorAt = new Date().toISOString();
      this.reminderHealth.consecutiveFailures += 1;
      this.logger.error("Stale admin review reminder check failed; it will retry:", error.message);
    } finally {
      this.reminderRunInFlight = false;
      if (this.listenerQueryInFlight === client) this.listenerQueryInFlight = null;
    }
  }

  async runReporterTaskReminderCheck(client = this.listener) {
    if (!client || !this.connected || this.reporterTaskReminderInFlight
        || this.listenerQueryInFlight === client) return;
    this.reporterTaskReminderInFlight = true;
    this.listenerQueryInFlight = client;
    try {
      const result = await this.queryListener(
        client,
        "SELECT public.chowk_enqueue_reporter_task_due_reminders() AS created_count"
      );
      const createdCount = Number(result.rows?.[0]?.created_count ?? 0);
      if (!Number.isSafeInteger(createdCount) || createdCount < 0) {
        throw new Error("The Reporter task reminder worker returned an invalid count.");
      }
      this.reporterTaskReminderHealth.lastSuccessAt = new Date().toISOString();
      this.reporterTaskReminderHealth.lastErrorAt = null;
      this.reporterTaskReminderHealth.consecutiveFailures = 0;
      this.reporterTaskReminderHealth.remindersCreated += createdCount;
      if (createdCount) this.logger.info(`Queued ${createdCount} overdue Reporter task reminder(s).`);
    } catch (error) {
      this.reporterTaskReminderHealth.lastErrorAt = new Date().toISOString();
      this.reporterTaskReminderHealth.consecutiveFailures += 1;
      this.logger.error("Overdue Reporter task reminder check failed; it will retry:", error.message);
    } finally {
      this.reporterTaskReminderInFlight = false;
      if (this.listenerQueryInFlight === client) this.listenerQueryInFlight = null;
    }
  }

  async runHeartbeatCheck(client = this.listener) {
    if (!client || !this.connected || this.listenerQueryInFlight === client) return;
    this.listenerQueryInFlight = client;
    try {
      await this.queryListener(client, "SELECT 1");
    } catch (error) {
      this.handleDisconnect(client, error);
    } finally {
      if (this.listenerQueryInFlight === client) this.listenerQueryInFlight = null;
    }
  }

  async runReporterDraftCleanup(client = this.listener) {
    if (!client || !this.connected || this.reporterDraftCleanupInFlight
        || this.listenerQueryInFlight === client) return;
    this.reporterDraftCleanupInFlight = true;
    this.listenerQueryInFlight = client;
    try {
      const result = await this.queryListener(client,
        "SELECT public.chowk_cleanup_expired_reporter_application_drafts() AS deleted_count"
      );
      const deletedCount = Number(result.rows?.[0]?.deleted_count ?? 0);
      if (!Number.isSafeInteger(deletedCount) || deletedCount < 0) {
        throw new Error("The reporter draft cleanup returned an invalid count.");
      }
      if (deletedCount) {
        this.logger.info(`Deleted ${deletedCount} expired reporter application draft(s).`);
      }
      const { url: supabaseUrl, serviceRoleKey } = this.getStorageConfig();
      if (!supabaseUrl || !serviceRoleKey) {
        this.logger.warn("Reporter document cleanup is queued until SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are configured.");
        return;
      }
      let parsedSupabaseUrl;
      try {
        parsedSupabaseUrl = new URL(supabaseUrl);
      } catch {
        this.logger.error("Reporter document cleanup is disabled because SUPABASE_URL is invalid.");
        return;
      }
      const isLocal = ["localhost", "127.0.0.1", "[::1]"].includes(parsedSupabaseUrl.hostname);
      if (parsedSupabaseUrl.protocol !== "https:" && !isLocal) {
        this.logger.error("Reporter document cleanup is disabled because SUPABASE_URL must use HTTPS.");
        return;
      }
      const tasks = await this.queryListener(client,
        "SELECT * FROM public.chow_claim_reporter_document_cleanup_jobs()"
      );
      for (const task of tasks.rows || []) {
        let cleanupError = "";
        const pathPattern = new RegExp(
          `^applications/${task.owner_user_id}/(profile_photo|masked_aadhaar|aadhaar_front|aadhaar_back|pan_card|bank_proof)/[0-9a-f-]{36}\\.(jpg|png|pdf)$`,
          "i"
        );
        if (typeof task.owner_user_id !== "string"
            || !/^[0-9a-f-]{36}$/i.test(task.owner_user_id)
            || typeof task.storage_path !== "string"
            || !pathPattern.test(task.storage_path)) {
          cleanupError = "The queued reporter document reference is invalid.";
        } else {
          try {
            const objectPath = task.storage_path.split("/").map(encodeURIComponent).join("/");
            const response = await this.fetchStorageObject(
              `${supabaseUrl}/storage/v1/object/chowk-reporter-applications/${objectPath}`,
              {
                method: "DELETE",
                headers: {
                  apikey: serviceRoleKey,
                  Authorization: `Bearer ${serviceRoleKey}`
                },
                signal: AbortSignal.timeout(20_000),
                cache: "no-store"
              }
            );
            if (!response.ok && response.status !== 404) {
              cleanupError = `Storage returned HTTP ${response.status}.`;
            }
          } catch (error) {
            cleanupError = error.message || "Storage deletion failed.";
          }
        }
        try {
          await this.queryListener(client,
            `UPDATE public.reporter_application_document_cleanup
             SET status = $2,
                 last_error = $3,
                 updated_at = now(),
                 completed_at = CASE WHEN $2 = 'completed' THEN now() ELSE NULL END
             WHERE id = $1 AND status = 'processing'`,
            [
              task.cleanup_id,
              cleanupError ? "failed" : "completed",
              cleanupError.slice(0, 500)
            ]
          );
        } catch (error) {
          this.logger.error(
            `Could not record reporter document cleanup task ${task.cleanup_id}:`,
            error.message
          );
          continue;
        }
        if (cleanupError) {
          this.logger.error(
            `Reporter document cleanup task ${task.cleanup_id} failed; it will retry:`,
            cleanupError
          );
        }
      }
    } catch (error) {
      this.logger.error("Expired reporter draft cleanup failed; it will retry:", error.message);
    } finally {
      this.reporterDraftCleanupInFlight = false;
      if (this.listenerQueryInFlight === client) this.listenerQueryInFlight = null;
    }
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
    if (typeof payload.recipient_id !== "string"
        || !payload.recipient_id) {
      this.logger.error("Admin notification realtime received an invalid event.");
      return;
    }

    const recipients = this.subscribers.get(payload.recipient_id);
    if (!recipients) return;
    let frame;
    if (payload.type === "queue_changed") {
      const validSections = new Set([
        "applications", "articles", "opinion-submissions", "comments", "reports"
      ]);
      if (!validSections.has(payload.section_key)
          || !Number.isSafeInteger(payload.generation)
          || payload.generation < 1) {
        this.logger.error("Admin notification realtime received an invalid queue event.");
        return;
      }
      frame = `event: queue_changed\ndata: ${JSON.stringify({
        section: payload.section_key,
        generation: payload.generation
      })}\n\n`;
    } else {
      if (!Number.isSafeInteger(payload.notification_id)) {
        this.logger.error("Admin notification realtime received an invalid event.");
        return;
      }
      frame = `event: notification\ndata: ${JSON.stringify({ id: payload.notification_id })}\n\n`;
    }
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
    if (this.reminderTimer) clearInterval(this.reminderTimer);
    this.reminderTimer = null;
    if (this.reporterDraftCleanupTimer) clearInterval(this.reporterDraftCleanupTimer);
    this.reporterDraftCleanupTimer = null;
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
