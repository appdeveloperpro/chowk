const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const test = require("node:test");
const {
  AdminNotificationHub,
  notificationChannel
} = require("../src/admin-notification-hub");

function createLogger() {
  const entries = [];
  return {
    entries,
    info: (...args) => entries.push(["info", ...args]),
    warn: (...args) => entries.push(["warn", ...args]),
    error: (...args) => entries.push(["error", ...args])
  };
}

test("admin notification realtime reports unavailable without a database URL", async () => {
  const logger = createLogger();
  const hub = new AdminNotificationHub({
    connectionString: "",
    logger,
    createClient: () => {
      throw new Error("A database client should not be created.");
    }
  });

  await hub.start();

  assert.equal(hub.isAvailable(), false);
  assert.equal(hub.getHealth().stale_reminders.status, "disabled");
  assert.equal(logger.entries[0][0], "warn");
  await hub.stop();
});

test("admin notification events are delivered only to the matching inbox", async () => {
  class FakeClient extends EventEmitter {
    async connect() {}
    async query(statement) {
      if (statement === `LISTEN ${notificationChannel}` || statement === "SELECT 1") {
        return { rows: [] };
      }
      if (statement === "SELECT public.chowk_cleanup_expired_reporter_application_drafts() AS deleted_count") {
        return { rows: [{ deleted_count: 0 }] };
      }
      if (statement === "SELECT * FROM public.chow_claim_reporter_document_cleanup_jobs()") {
        return { rows: [] };
      }
      if (statement === "SELECT public.chowk_enqueue_reporter_task_due_reminders() AS created_count") {
        return { rows: [{ created_count: 0 }] };
      }
      assert.equal(
        statement,
        "SELECT public.chowk_enqueue_stale_admin_notification_reminders() AS created_count"
      );
      return { rows: [{ created_count: 0 }] };
    }
    async end() {}
  }

  const client = new FakeClient();
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    createClient: () => client,
    logger: createLogger()
  });
  const firstUserEvents = [];
  const secondUserEvents = [];
  const firstUser = { write: (event) => firstUserEvents.push(event), end() {}, destroy() {} };
  const secondUser = { write: (event) => secondUserEvents.push(event), end() {}, destroy() {} };
  await hub.start();
  hub.subscribe("first-user", firstUser);
  hub.subscribe("second-user", secondUser);

  client.emit("notification", {
    channel: notificationChannel,
    payload: JSON.stringify({ notification_id: 17, recipient_id: "first-user" })
  });

  assert.equal(firstUserEvents.length, 1);
  assert.match(firstUserEvents[0], /"id":17/);
  assert.deepEqual(secondUserEvents, []);

  await hub.stop();
});

test("queue invalidations are delivered only to the matching admin", async () => {
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger: createLogger()
  });
  const firstUserEvents = [];
  const secondUserEvents = [];
  hub.subscribe("first-user", { write: (event) => firstUserEvents.push(event), end() {}, destroy() {} });
  hub.subscribe("second-user", { write: (event) => secondUserEvents.push(event), end() {}, destroy() {} });

  hub.handleNotification({
    channel: notificationChannel,
    payload: JSON.stringify({
      type: "queue_changed",
      recipient_id: "first-user",
      section_key: "applications",
      generation: 4
    })
  });

  assert.match(firstUserEvents[0], /^event: queue_changed/m);
  assert.match(firstUserEvents[0], /"section":"applications"/);
  assert.match(firstUserEvents[0], /"generation":4/);
  assert.deepEqual(secondUserEvents, []);
  await hub.stop();
});

test("malformed notification events are not delivered", async () => {
  class FakeClient extends EventEmitter {
    async connect() {}
    async query() {
      return { rows: [{ created_count: 0 }] };
    }
    async end() {}
  }

  const logger = createLogger();
  const client = new FakeClient();
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    createClient: () => client,
    logger
  });
  const events = [];
  hub.subscribe("first-user", { write: (event) => events.push(event), end() {}, destroy() {} });
  await hub.start();

  client.emit("notification", {
    channel: notificationChannel,
    payload: "{invalid"
  });
  client.emit("notification", {
    channel: notificationChannel,
    payload: JSON.stringify({ notification_id: "17", recipient_id: "first-user" })
  });

  assert.deepEqual(events, []);
  assert.equal(logger.entries.filter(([level]) => level === "error").length, 2);
  await hub.stop();
});

test("the notification listener reconnects after a connection failure", async () => {
  class FakeClient extends EventEmitter {
    async connect() {}
    async query(statement) {
      if (statement === `LISTEN ${notificationChannel}` || statement === "SELECT 1") {
        return { rows: [] };
      }
      return { rows: [{ created_count: 0 }] };
    }
    async end() {}
  }

  const clients = [];
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    createClient: () => {
      const client = new FakeClient();
      clients.push(client);
      return client;
    },
    logger: createLogger()
  });
  await hub.start();
  clients[0].emit("error", new Error("temporary disconnect"));

  await new Promise((resolve) => setTimeout(resolve, 1_100));

  assert.equal(clients.length, 2);
  assert.equal(hub.isAvailable(), true);
  assert.equal(hub.getHealth().realtime.status, "connected");
  await hub.stop();
});

test("stale reminder worker health reports success and retryable failure", async () => {
  const logger = createLogger();
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger
  });
  hub.connected = true;
  await hub.runReminderCheck({
    async query(statement) {
      assert.equal(
        statement,
        "SELECT public.chowk_enqueue_stale_admin_notification_reminders() AS created_count"
      );
      return { rows: [{ created_count: 2 }] };
    }
  });

  assert.equal(hub.getHealth().stale_reminders.status, "healthy");
  assert.equal(hub.getHealth().stale_reminders.reminders_created, 2);

  await hub.runReminderCheck({
    async query() {
      throw new Error("temporary database failure");
    }
  });

  assert.equal(hub.getHealth().stale_reminders.status, "degraded");
  assert.equal(hub.getHealth().stale_reminders.consecutive_failures, 1);
  assert.ok(logger.entries.some(([level, message]) =>
    level === "error" && message.includes("will retry")
  ));
  await hub.stop();
});

test("overdue Reporter task reminder worker reports success and retryable failure", async () => {
  const logger = createLogger();
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger
  });
  hub.connected = true;
  await hub.runReporterTaskReminderCheck({
    async query(statement) {
      assert.equal(
        statement,
        "SELECT public.chowk_enqueue_reporter_task_due_reminders() AS created_count"
      );
      return { rows: [{ created_count: 2 }] };
    }
  });

  assert.equal(hub.getHealth().reporter_task_reminders.reminders_created, 2);
  assert.equal(hub.getHealth().reporter_task_reminders.consecutive_failures, 0);

  await hub.runReporterTaskReminderCheck({
    async query() {
      throw new Error("temporary database failure");
    }
  });

  assert.equal(hub.getHealth().reporter_task_reminders.consecutive_failures, 1);
  assert.ok(logger.entries.some(([level, message]) =>
    level === "error" && message.includes("Overdue Reporter task reminder check failed")
  ));
  await hub.stop();
});

test("heartbeat does not query while a reminder check is in flight", async () => {
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger: createLogger()
  });
  const queryCalls = [];
  let finishReminderCheck;
  const client = {
    query(statement) {
      queryCalls.push(statement);
      if (statement === "SELECT 1") return Promise.resolve({ rows: [] });
      return new Promise((resolve) => {
        finishReminderCheck = () => resolve({ rows: [{ created_count: 0 }] });
      });
    },
    async end() {}
  };
  hub.connected = true;
  hub.listener = client;

  const reminderCheck = hub.runReminderCheck(client);
  await hub.runHeartbeatCheck(client);
  assert.equal(queryCalls.length, 1);

  finishReminderCheck();
  await reminderCheck;
  await hub.runHeartbeatCheck(client);
  assert.deepEqual(queryCalls, [
    "SELECT public.chowk_enqueue_stale_admin_notification_reminders() AS created_count",
    "SELECT 1"
  ]);
  await hub.stop();
});

test("listener queries are serialized on the dedicated database client", async () => {
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger: createLogger()
  });
  const queries = [];
  let activeQueries = 0;
  let maxActiveQueries = 0;
  let finishFirstQuery;
  const client = {
    query(statement) {
      queries.push(statement);
      activeQueries += 1;
      maxActiveQueries = Math.max(maxActiveQueries, activeQueries);
      return new Promise((resolve) => {
        const finish = () => {
          activeQueries -= 1;
          resolve({ rows: [] });
        };
        if (statement === "SELECT first") finishFirstQuery = finish;
        else finish();
      });
    }
  };

  const firstQuery = hub.queryListener(client, "SELECT first");
  const secondQuery = hub.queryListener(client, "SELECT second");
  await Promise.resolve();

  assert.deepEqual(queries, ["SELECT first"]);
  finishFirstQuery();
  await Promise.all([firstQuery, secondQuery]);

  assert.deepEqual(queries, ["SELECT first", "SELECT second"]);
  assert.equal(maxActiveQueries, 1);
  await hub.stop();
});

test("expired reporter draft cleanup validates and logs deleted rows", async () => {
  const logger = createLogger();
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger,
    getStorageConfig: () => ({})
  });
  hub.connected = true;

  await hub.runReporterDraftCleanup({
    async query(statement) {
      assert.equal(
        statement,
        "SELECT public.chowk_cleanup_expired_reporter_application_drafts() AS deleted_count"
      );
      return { rows: [{ deleted_count: 3 }] };
    }
  });

  assert.ok(logger.entries.some(([level, message]) =>
    level === "info" && message.includes("Deleted 3 expired reporter application draft(s)")
  ));
  await hub.stop();
});

test("expired reporter document cleanup records storage success and failure", async () => {
  const logger = createLogger();
  const ownerId = "9a7c7b9b-0b1c-4c7a-8e54-33c4bf940733";
  const queries = [];
  const requests = [];
  const hub = new AdminNotificationHub({
    connectionString: "postgresql://local/test",
    logger,
    getStorageConfig: () => ({
      url: "https://supabase.example",
      serviceRoleKey: "test-key"
    }),
    fetchStorageObject: async (url, options) => {
      requests.push([url, options]);
      return { ok: requests.length === 1, status: requests.length === 1 ? 200 : 503 };
    }
  });
  hub.connected = true;

  await hub.runReporterDraftCleanup({
    async query(statement, values) {
      queries.push([statement, values]);
      if (statement === "SELECT public.chow_cleanup_expired_reporter_application_drafts() AS deleted_count") {
        return { rows: [{ deleted_count: 1 }] };
      }
      if (statement === "SELECT * FROM public.chow_claim_reporter_document_cleanup_jobs()") {
        return {
          rows: [
            {
              cleanup_id: 1,
              owner_user_id: ownerId,
              storage_path: `applications/${ownerId}/aadhaar_front/11111111-1111-4111-8111-111111111111.pdf`
            },
            {
              cleanup_id: 2,
              owner_user_id: ownerId,
              storage_path: `applications/${ownerId}/bank_proof/22222222-2222-4222-8222-222222222222.pdf`
            }
          ]
        };
      }
      return { rows: [] };
    }
  });

  assert.equal(requests.length, 2);
  assert.match(requests[0][0], /aadhaar_front/);
  assert.equal(requests[0][1].headers.Authorization, "Bearer test-key");
  assert.ok(queries.some(([statement, values]) =>
    statement.includes("SET status = $2") && values[1] === "completed"
  ));
  assert.ok(queries.some(([statement, values]) =>
    statement.includes("SET status = $2") && values[1] === "failed"
  ));
  await hub.stop();
});
