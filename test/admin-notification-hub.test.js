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
  assert.equal(logger.entries[0][0], "warn");
  await hub.stop();
});

test("admin notification events are delivered only to the matching inbox", async () => {
  class FakeClient extends EventEmitter {
    async connect() {}
    async query(statement) {
      assert.equal(statement, `LISTEN ${notificationChannel}`);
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

test("malformed notification events are not delivered", async () => {
  class FakeClient extends EventEmitter {
    async connect() {}
    async query() {}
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
