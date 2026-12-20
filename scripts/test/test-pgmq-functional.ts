#!/usr/bin/env bun
/**
 * Comprehensive pgmq functional test suite
 * Tests complete message queue workflow with visibility timeouts and monitoring
 *
 * Coverage:
 * - Queue management (create, partitioned, unlogged, drop, list_queues)
 * - Message operations (send, send delayed, batch send, read, pop)
 * - Visibility timeout (read with timeout, set VT, polling)
 * - Message lifecycle (delete, batch delete, archive, batch archive)
 * - FIFO queues (v1.9.0+): read_grouped, read_grouped_rr, read_grouped_head, create_fifo_index
 * - Topic routing (v1.11.0): bind_topic, send_topic, unbind_topic, list_topic_bindings
 * - Queue management (purge, metrics)
 * - Error handling (non-existent queues, invalid operations)
 *
 * Usage:
 *   bun run scripts/test/test-pgmq-functional.ts --image=aza-pg:local
 *   bun run scripts/test/test-pgmq-functional.ts --container=existing-container (creates and drops an isolated database)
 */

import { $ } from "bun";
import { TIMEOUTS } from "../config/test-timeouts";
import { TEST_SERVER, generateUniqueContainerName, waitForPostgres } from "../utils/docker";
import { resolveImageTag, parseContainerName } from "./image-resolver";
import { psql, sqlOk } from "../utils/psql";
import { getErrorMessage } from "../utils/errors";

const existing = parseContainerName();
const container = existing ?? generateUniqueContainerName("aza-pg-pgmq");
// The suite purges and drops queues. Never let a matching name select a caller's queue.
const database = existing ? "pgmq_test_" + crypto.randomUUID().replaceAll("-", "") : "postgres";
const setup = (sql: string | string[]) => sqlOk(container, sql, { database });

interface TestResult {
  name: string;
  passed: boolean;
  duration: number;
  error?: string;
}

const results: TestResult[] = [];

async function runSQL(sql: string | string[]) {
  // Adjacent visibility reads must share one session so Docker startup cannot consume the visibility window.
  const { ok, out, err } = await psql(container, sql, { database });
  return { success: ok, stdout: out, stderr: err };
}

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  const start = Date.now();
  try {
    await fn();
    const duration = Date.now() - start;
    results.push({ name, passed: true, duration });
    console.log(`✅ ${name} (${duration}ms)`);
  } catch (error) {
    const duration = Date.now() - start;
    results.push({ name, passed: false, duration, error: String(error) });
    console.log(`❌ ${name} (${duration}ms)`);
    console.log(`   Error: ${getErrorMessage(error)}`);
  }
}

/** Re-run a read until it returns a row (or TIMEOUTS.health passes); the 250 ms sleep only paces the polling. */
async function pollUntilVisible(sql: string): Promise<string> {
  const deadline = Date.now() + TIMEOUTS.health * 1000;
  while (Date.now() < deadline) {
    const r = await runSQL(sql);
    if (!r.success) throw new Error(`Read failed: ${r.stderr}`);
    if (r.stdout !== "") return r.stdout;
    await Bun.sleep(250);
  }
  return "";
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

// One owner per run. Signals and normal completion share teardown, including a failed startup.
let cleanup: Promise<void> | undefined;
function dispose() {
  return (cleanup ??= removeFixture());
}

async function removeFixture() {
  // A signal during creation must wait for ownership before deleting anything.
  await created;
  if (existing) await sqlOk(container, `DROP DATABASE ${database} WITH (FORCE)`);
  else await $`docker rm -f -v ${container}`.quiet();
}

// Docker accepts local IDs as well as repository references. Let it parse the image once.
const created = existing
  ? sqlOk(container, `CREATE DATABASE ${database} TEMPLATE template0`)
  : $`docker run -d --name ${container} ${TEST_SERVER} -e POSTGRES_PASSWORD=postgres ${resolveImageTag()}`.quiet();
async function interrupt(code: number) {
  await dispose();
  process.exit(code);
}
process.once("SIGINT", () => void interrupt(130));
process.once("SIGTERM", () => void interrupt(143));
await created;
try {
  if (existing) {
    await setup([
      "CREATE SCHEMA partman",
      "CREATE EXTENSION pg_partman SCHEMA partman",
      "CREATE EXTENSION pgmq",
    ]);
  } else {
    // The image must supply pgmq itself. Creating it here would conceal a broken initdb.
    await waitForPostgres({ container, timeout: TIMEOUTS.startup });
  }
} catch (error) {
  await dispose();
  throw error;
}

// Test 1: Queue Creation
await test("Queue creation", async () => {
  // Create standard queue
  const create = await runSQL("SELECT pgmq.create('test_queue_standard')");
  assert(create.success, `Queue creation failed: ${create.stderr}`);

  // Verify queue exists by attempting to get metrics
  const metrics = await runSQL(
    "SELECT queue_name FROM pgmq.metrics('test_queue_standard') WHERE queue_name = 'test_queue_standard'"
  );
  assert(metrics.success && metrics.stdout === "test_queue_standard", "Queue not found in metrics");
});

// Test 2: Partitioned Queue Creation
await test("Partitioned queue creation", async () => {
  // Create partitioned queue with 1-day interval and 7-day retention
  const create = await runSQL(
    "SELECT pgmq.create_partitioned('test_queue_partitioned', '1 day'::text, '7 days'::text)"
  );
  assert(create.success, `Partitioned queue creation failed: ${create.stderr}`);

  // Verify partitioned queue exists
  const metrics = await runSQL(
    "SELECT queue_name FROM pgmq.metrics('test_queue_partitioned') WHERE queue_name = 'test_queue_partitioned'"
  );
  assert(
    metrics.success && metrics.stdout === "test_queue_partitioned",
    "Partitioned queue not found in metrics"
  );
});

// Test 3: Send Message
await test("Send single message", async () => {
  // Send a message and verify msg_id is returned
  const send = await runSQL(
    'SELECT pgmq.send(\'test_queue_standard\', \'{"user_id": 1, "action": "login", "timestamp": "2024-01-01T00:00:00Z"}\'::jsonb)'
  );
  assert(send.success, `Message send failed: ${send.stderr}`);

  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id returned: ${send.stdout}`);
});

// Test 4: Send Batch
await test("Send batch of messages", async () => {
  // Send multiple messages in a batch
  const batch = await runSQL(
    "SELECT pgmq.send_batch('test_queue_standard', ARRAY['{\"order_id\": 1}'::jsonb, '{\"order_id\": 2}'::jsonb, '{\"order_id\": 3}'::jsonb])"
  );
  assert(batch.success, `Batch send failed: ${batch.stderr}`);

  // Verify the output contains msg_ids (returns array of bigint)
  assert(batch.stdout.length > 0, "Batch send returned no msg_ids");
});

// Test 5: Read Messages
await test("Read messages with visibility timeout", async () => {
  // Read up to 5 messages with 30 second visibility timeout
  const read = await runSQL("SELECT msg_id FROM pgmq.read('test_queue_standard', 30, 5)");
  assert(read.success, `Read messages failed: ${read.stderr}`);

  // Should have messages from previous tests
  const msgIds = read.stdout.split("\n").filter((line) => line.length > 0);
  assert(msgIds.length >= 1, `Expected at least 1 message, got ${msgIds.length}`);

  // Verify msg_id is numeric
  const firstMsgId = parseInt(msgIds[0] || "");
  assert(firstMsgId > 0, `Invalid msg_id: ${msgIds[0]}`);
});

// Test 6: Read with Poll
await test("Read with polling", async () => {
  // First, send a message to a new queue
  await setup([
    "SELECT pgmq.create('test_queue_poll')",
    "SELECT pgmq.send('test_queue_poll', '{\"test\": \"poll_message\"}'::jsonb)",
  ]);

  // Read with poll (VT=30s, qty=1, max_poll=5s, poll_interval=100ms)
  const readPoll = await runSQL(
    "SELECT msg_id, message->>'test' as test_value FROM pgmq.read_with_poll('test_queue_poll', 30, 1, 5, 100)"
  );
  assert(readPoll.success, `Read with poll failed: ${readPoll.stderr}`);
  assert(
    readPoll.stdout.includes("poll_message"),
    `Expected poll_message in output, got: ${readPoll.stdout}`
  );
});

// Test 7: Pop Message (Atomic Read and Delete)
await test("Pop message (atomic read and delete)", async () => {
  // Send a message to pop
  await setup("SELECT pgmq.send('test_queue_standard', '{\"action\": \"pop_test\"}'::jsonb)");

  // Pop the message
  const pop = await runSQL(
    "SELECT msg_id, message->>'action' as action FROM pgmq.pop('test_queue_standard')"
  );
  assert(pop.success, `Pop message failed: ${pop.stderr}`);

  // Verify we got a message
  assert(pop.stdout.length > 0, "Pop returned no message");
  assert(pop.stdout.includes("pop_test"), `Expected pop_test in output, got: ${pop.stdout}`);
});

// Test 8: Delete Message
await test("Delete message by msg_id", async () => {
  // Send a message
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_standard', '{\"action\": \"delete_test\"}'::jsonb)"
  );
  assert(send.success, `Send failed: ${send.stderr}`);

  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id: ${send.stdout}`);

  // Delete the message
  const del = await runSQL(`SELECT pgmq.delete('test_queue_standard', ${msgId})`);
  assert(del.success, `Delete failed: ${del.stderr}`);
  assert(del.stdout === "t", `Delete returned ${del.stdout}, expected 't'`);
});

// Test 9: Archive Message
await test("Archive message", async () => {
  // Send a message to archive
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_standard', '{\"action\": \"archive_test\"}'::jsonb)"
  );
  assert(send.success, `Send failed: ${send.stderr}`);

  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id: ${send.stdout}`);

  // Archive the message
  const archive = await runSQL(`SELECT pgmq.archive('test_queue_standard', ${msgId})`);
  assert(archive.success, `Archive failed: ${archive.stderr}`);
  assert(archive.stdout === "t", `Archive returned ${archive.stdout}, expected 't'`);
});

// Test 10: Archive to partitioned queue (v1.8.1 fix for time-based archive partitioning)
await test("Archive to partitioned queue (v1.8.1)", async () => {
  // Send message to partitioned queue (created in Test 2)
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_partitioned', '{\"action\": \"archive_partitioned_test\"}'::jsonb)"
  );
  assert(send.success, `Send to partitioned queue failed: ${send.stderr}`);

  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id: ${send.stdout}`);

  // Archive the message (v1.8.1 fixed time-based archive partitioning)
  const archive = await runSQL(`SELECT pgmq.archive('test_queue_partitioned', ${msgId})`);
  assert(archive.success, `Archive to partitioned queue failed: ${archive.stderr}`);
  assert(archive.stdout === "t", `Archive returned ${archive.stdout}, expected 't'`);

  // Verify archive table exists and contains the message
  // v1.8.1 fix: archive tables now properly support archived_at column partitioning
  const archiveCheck = await runSQL(
    `SELECT count(*) FROM pgmq.a_test_queue_partitioned WHERE msg_id = ${msgId}`
  );
  assert(archiveCheck.success, `Archive table check failed: ${archiveCheck.stderr}`);
  assert(
    parseInt(archiveCheck.stdout) === 1,
    `Expected 1 archived message, got ${archiveCheck.stdout}`
  );

  // Verify archived_at column is populated (key fix in v1.8.1)
  const archivedAt = await runSQL(
    `SELECT archived_at IS NOT NULL as has_timestamp FROM pgmq.a_test_queue_partitioned WHERE msg_id = ${msgId}`
  );
  assert(archivedAt.success, `Archived_at check failed: ${archivedAt.stderr}`);
  assert(
    archivedAt.stdout.trim() === "t",
    `Expected archived_at to be populated (v1.8.1 fix), got: ${archivedAt.stdout}`
  );
});

// Test 11: Visibility Timeout Behavior
await test("Visibility timeout behavior", async () => {
  // Create a new queue for VT testing
  await setup("SELECT pgmq.create('test_queue_vt')");

  // Send a message
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_vt', '{\"test\": \"vt_behavior\"}'::jsonb)"
  );
  assert(send.success, `Send failed: ${send.stderr}`);

  // Read with a 2 second visibility timeout, then read again at once: the message must be invisible.
  const reads = await runSQL([
    "SELECT 'first:' || coalesce(string_agg(msg_id::text, ','), '') FROM pgmq.read('test_queue_vt', 2, 1)",
    "SELECT 'second:' || coalesce(string_agg(msg_id::text, ','), '') FROM pgmq.read('test_queue_vt', 2, 1)",
  ]);
  assert(reads.success, `Reads failed: ${reads.stderr}`);
  const [first, second] = reads.stdout.split("\n");
  assert(/^first:\d+$/.test(first ?? ""), `No message read: ${reads.stdout}`);
  assert(second === "second:", `Expected no messages on the second read, got: ${second}`);

  // The message must reappear once the 2 s timeout lapses
  const read3 = await pollUntilVisible("SELECT msg_id FROM pgmq.read('test_queue_vt', 30, 1)");
  assert(read3.length > 0, "Message not visible after VT expiration");
});

// Test 12: Set Visibility Timeout
await test("Set visibility timeout", async () => {
  // Create queue and send message
  await setup("SELECT pgmq.create('test_queue_setvt')");
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_setvt', '{\"test\": \"set_vt\"}'::jsonb)"
  );
  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id: ${send.stdout}`);

  // Read with 30 second VT
  await setup("SELECT pgmq.read('test_queue_setvt', 30, 1)");

  // Set new VT to 0 seconds (make visible immediately)
  const setVt = await runSQL(`SELECT pgmq.set_vt('test_queue_setvt', ${msgId}, 0)`);
  assert(setVt.success, `Set VT failed: ${setVt.stderr}`);

  // Read again immediately (should be visible due to VT=0)
  const read = await runSQL("SELECT msg_id FROM pgmq.read('test_queue_setvt', 30, 1)");
  assert(read.success, `Read after set_vt failed: ${read.stderr}`);
  assert(read.stdout.includes(String(msgId)), `Expected msg_id ${msgId}, got: ${read.stdout}`);
});

// Test 12A: last_read_at tracking (v1.10.0)
await test("last_read_at column tracks message read times (v1.10.0)", async () => {
  // Create queue and send message
  await setup("SELECT pgmq.create('test_queue_last_read')");
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_last_read', '{\"test\": \"last_read_at\"}'::jsonb)"
  );
  assert(send.success, `Send failed: ${send.stderr}`);
  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id: ${send.stdout}`);

  // Read message and verify last_read_at is populated
  const read = await runSQL(
    "SELECT msg_id, last_read_at IS NOT NULL as has_last_read FROM pgmq.read('test_queue_last_read', 30, 1)"
  );
  assert(read.success, `Read failed: ${read.stderr}`);
  assert(
    read.stdout.includes(`${msgId}|t`),
    `Expected last_read_at to be populated, got: ${read.stdout}`
  );

  console.log("   📊 last_read_at column verified (v1.10.0 feature)");
});

// Test 12B: set_vt with TIMESTAMPTZ parameter (v1.10.0)
await test("set_vt accepts TIMESTAMPTZ for absolute timeout (v1.10.0)", async () => {
  // Create queue and send message
  await setup("SELECT pgmq.create('test_queue_setvt_ts')");
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_setvt_ts', '{\"test\": \"set_vt_timestamptz\"}'::jsonb)"
  );
  assert(send.success, `Send failed: ${send.stderr}`);
  const msgId = parseInt(send.stdout);
  assert(msgId > 0, `Invalid msg_id: ${send.stdout}`);

  // Read with 30 second VT
  await setup("SELECT pgmq.read('test_queue_setvt_ts', 30, 1)");

  // Set VT to NOW() (make visible immediately) using TIMESTAMPTZ
  const setVt = await runSQL(`SELECT pgmq.set_vt('test_queue_setvt_ts', ${msgId}, NOW())`);
  assert(setVt.success, `Set VT with TIMESTAMPTZ failed: ${setVt.stderr}`);

  // Read again immediately (should be visible)
  const read = await runSQL("SELECT msg_id FROM pgmq.read('test_queue_setvt_ts', 30, 1)");
  assert(read.success, `Read after set_vt failed: ${read.stderr}`);
  assert(read.stdout.includes(String(msgId)), `Expected msg_id ${msgId}, got: ${read.stdout}`);

  console.log("   📊 set_vt with TIMESTAMPTZ parameter verified (v1.10.0 feature)");
});

// Test 13: Queue Metrics
await test("Queue metrics", async () => {
  // Get metrics for specific queue
  const metrics = await runSQL(
    "SELECT queue_name, queue_length, newest_msg_age_sec, oldest_msg_age_sec, total_messages FROM pgmq.metrics('test_queue_standard')"
  );
  assert(metrics.success, `Metrics retrieval failed: ${metrics.stderr}`);
  assert(
    metrics.stdout.includes("test_queue_standard"),
    `Expected test_queue_standard in metrics, got: ${metrics.stdout}`
  );

  // Get all queue metrics
  const metricsAll = await runSQL("SELECT count(*) FROM pgmq.metrics_all()");
  assert(metricsAll.success, `Metrics all retrieval failed: ${metricsAll.stderr}`);

  const queueCount = parseInt(metricsAll.stdout);
  assert(queueCount >= 5, `Expected at least 5 queues, got ${queueCount}`);
});

// Test 14: Purge Queue
await test("Purge queue", async () => {
  // Create queue and add messages
  await setup("SELECT pgmq.create('test_queue_purge')");
  for (let i = 0; i < 10; i++) {
    await runSQL(`SELECT pgmq.send('test_queue_purge', '{"item": ${i + 1}}'::jsonb)`);
  }

  // Verify messages exist
  const before = await runSQL("SELECT queue_length FROM pgmq.metrics('test_queue_purge')");
  assert(before.success, `Metrics before purge failed: ${before.stderr}`);
  const lengthBefore = parseInt(before.stdout);
  assert(lengthBefore >= 10, `Expected at least 10 messages, got ${lengthBefore}`);

  // Purge queue
  const purge = await runSQL("SELECT pgmq.purge_queue('test_queue_purge')");
  assert(purge.success, `Purge failed: ${purge.stderr}`);

  // Verify queue is empty
  const after = await runSQL("SELECT queue_length FROM pgmq.metrics('test_queue_purge')");
  assert(after.success, `Metrics after purge failed: ${after.stderr}`);
  const lengthAfter = parseInt(after.stdout);
  assert(lengthAfter === 0, `Expected 0 messages after purge, got ${lengthAfter}`);
});

// Test 15: FIFO Queue - read_grouped (v1.9.0)
await test("FIFO read_grouped fills the batch from the oldest group first (v1.9.0)", async () => {
  await setup("SELECT pgmq.create('test_queue_fifo')");

  // Create FIFO index for message headers
  const createIndex = await runSQL("SELECT pgmq.create_fifo_index('test_queue_fifo')");
  assert(createIndex.success, `create_fifo_index failed: ${createIndex.stderr}`);

  // Send messages to different groups via x-pgmq-group header
  // Group A: messages 1, 3
  // Group B: messages 2, 4
  const msg1 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo', '{"order": 1}'::jsonb, '{"x-pgmq-group": "group_a"}'::jsonb)`
  );
  assert(msg1.success, `Send msg1 failed: ${msg1.stderr}`);

  const msg2 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo', '{"order": 2}'::jsonb, '{"x-pgmq-group": "group_b"}'::jsonb)`
  );
  assert(msg2.success, `Send msg2 failed: ${msg2.stderr}`);

  const msg3 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo', '{"order": 3}'::jsonb, '{"x-pgmq-group": "group_a"}'::jsonb)`
  );
  assert(msg3.success, `Send msg3 failed: ${msg3.stderr}`);

  const msg4 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo', '{"order": 4}'::jsonb, '{"x-pgmq-group": "group_b"}'::jsonb)`
  );
  assert(msg4.success, `Send msg4 failed: ${msg4.stderr}`);

  // A batch of 2 takes both group_a messages; a plain FIFO read would take orders 1 and 2. The function returns
  // rows in no defined order, so they are sorted by msg_id.
  const read = await runSQL(`
    SELECT string_agg((message->>'order') || ':' || (headers->>'x-pgmq-group'), ',' ORDER BY msg_id)
    FROM pgmq.read_grouped('test_queue_fifo', 30, 2)
  `);
  assert(read.success, `read_grouped failed: ${read.stderr}`);
  assert(read.stdout === "1:group_a,3:group_a", `Unexpected batch: ${read.stdout}`);
});

// Test 15b: FIFO Queue - read_grouped_head (v1.11.1)
await test("FIFO read_grouped_head returns one visible head per group (v1.11.1)", async () => {
  const create = await runSQL("SELECT pgmq.create('test_queue_fifo_head')");
  assert(create.success, `Create queue failed: ${create.stderr}`);

  const msg1 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo_head', '{"order": 1}'::jsonb, '{"x-pgmq-group": "group_a"}'::jsonb)`
  );
  assert(msg1.success, `Send msg1 failed: ${msg1.stderr}`);

  const msg2 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo_head', '{"order": 2}'::jsonb, '{"x-pgmq-group": "group_b"}'::jsonb)`
  );
  assert(msg2.success, `Send msg2 failed: ${msg2.stderr}`);

  const msg3 = await runSQL(
    `SELECT pgmq.send('test_queue_fifo_head', '{"order": 3}'::jsonb, '{"x-pgmq-group": "group_a"}'::jsonb)`
  );
  assert(msg3.success, `Send msg3 failed: ${msg3.stderr}`);

  const read = await runSQL(`
    SELECT string_agg((message->>'order') || ':' || (headers->>'x-pgmq-group'), ',' ORDER BY msg_id)
    FROM pgmq.read_grouped_head('test_queue_fifo_head', 30, 10)
  `);
  assert(read.success, `read_grouped_head failed: ${read.stderr}`);
  assert(read.stdout === "1:group_a,2:group_b", `Unexpected grouped heads: ${read.stdout}`);
});

// Test 16: FIFO Queue - read_grouped_rr (v1.9.0)
await test("FIFO read_grouped_rr alternates between groups (v1.9.0)", async () => {
  await setup([
    "SELECT pgmq.create('test_queue_fifo_rr')",
    "SELECT pgmq.create_fifo_index('test_queue_fifo_rr')",
  ]);

  // All of group_a is sent before group_b, so only round robin interleaves them; a plain FIFO read returns 1–6.
  for (const [order, group] of [
    [1, "group_a"],
    [2, "group_a"],
    [3, "group_a"],
    [4, "group_b"],
    [5, "group_b"],
    [6, "group_b"],
  ] as const) {
    const sent = await runSQL(
      `SELECT pgmq.send('test_queue_fifo_rr', '{"order": ${order}}'::jsonb, '{"x-pgmq-group": "${group}"}'::jsonb)`
    );
    assert(sent.success, `Send ${order} failed: ${sent.stderr}`);
  }

  // The function's own row order is the round-robin order.
  const read = await runSQL(`
    SELECT string_agg((message->>'order') || ':' || (headers->>'x-pgmq-group'), ',' ORDER BY ordinality)
    FROM pgmq.read_grouped_rr('test_queue_fifo_rr', 30, 6) WITH ORDINALITY
  `);
  assert(read.success, `read_grouped_rr failed: ${read.stderr}`);
  assert(
    read.stdout === "1:group_a,4:group_b,2:group_a,5:group_b,3:group_a,6:group_b",
    `Unexpected order: ${read.stdout}`
  );
});

// Test 17: FIFO index verification (v1.9.0)
await test("FIFO create_fifo_index creates GIN index (v1.9.0)", async () => {
  await setup([
    "SELECT pgmq.create('test_queue_fifo_index')",
    "SELECT pgmq.create_fifo_index('test_queue_fifo_index')",
  ]);

  // Verify index exists on headers column
  const indexCheck = await runSQL(`
    SELECT indexname FROM pg_indexes
    WHERE tablename = 'q_test_queue_fifo_index'
    AND indexdef LIKE '%headers%'
  `);
  assert(indexCheck.success, `Index check failed: ${indexCheck.stderr}`);
  assert(indexCheck.stdout.length > 0, "FIFO index not created on headers column");

  console.log(`   📊 FIFO GIN index verified: ${indexCheck.stdout}`);
});

// Test 18: Delayed message send
await test("Delayed message send", async () => {
  await setup("SELECT pgmq.create('test_queue_delay')");

  // Send with a 2 second delay and read at once: the message must not be visible yet.
  const immediate = await runSQL([
    "SELECT 'sent:' || pgmq.send('test_queue_delay', '{\"delayed\": true}'::jsonb, 2)",
    "SELECT 'read:' || coalesce(string_agg(msg_id::text, ','), '') FROM pgmq.read('test_queue_delay', 30, 1)",
  ]);
  assert(immediate.success, `Delayed send or immediate read failed: ${immediate.stderr}`);
  const [sent, read] = immediate.stdout.split("\n");
  assert(/^sent:\d+$/.test(sent ?? ""), `Delayed send returned no id: ${immediate.stdout}`);
  assert(read === "read:", `Message visible before delay: ${read}`);

  const delayed = await pollUntilVisible("SELECT msg_id FROM pgmq.read('test_queue_delay', 30, 1)");
  assert(delayed.length > 0, "Message not visible after delay expired");
});

// Test 19: Batch delete multiple messages
await test("Batch delete multiple messages", async () => {
  await setup("SELECT pgmq.create('test_queue_batch_delete')");

  // Send 5 messages, collect IDs
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    const send = await runSQL(
      `SELECT pgmq.send('test_queue_batch_delete', '{"item": ${i + 1}}'::jsonb)`
    );
    assert(send.success, `Send ${i + 1} failed: ${send.stderr}`);
    ids.push(parseInt(send.stdout));
  }

  // Batch delete first 3
  const del = await runSQL(
    `SELECT pgmq.delete('test_queue_batch_delete', ARRAY[${ids.slice(0, 3).join(",")}])`
  );
  assert(del.success, `Batch delete failed: ${del.stderr}`);

  // Verify only 2 remain
  const metrics = await runSQL("SELECT queue_length FROM pgmq.metrics('test_queue_batch_delete')");
  assert(metrics.success, `Metrics failed: ${metrics.stderr}`);
  const remaining = parseInt(metrics.stdout);
  assert(remaining === 2, `Expected 2 remaining, got ${remaining}`);

  console.log(`   📊 Batch delete: removed 3 of 5, ${remaining} remaining`);
});

// Test 20: Batch archive multiple messages
await test("Batch archive multiple messages", async () => {
  await setup("SELECT pgmq.create('test_queue_batch_archive')");

  // Send 5 messages, collect IDs
  const ids: number[] = [];
  for (let i = 0; i < 5; i++) {
    const send = await runSQL(
      `SELECT pgmq.send('test_queue_batch_archive', '{"item": ${i + 1}}'::jsonb)`
    );
    assert(send.success, `Send ${i + 1} failed: ${send.stderr}`);
    ids.push(parseInt(send.stdout));
  }

  // Batch archive first 3
  const archive = await runSQL(
    `SELECT pgmq.archive('test_queue_batch_archive', ARRAY[${ids.slice(0, 3).join(",")}])`
  );
  assert(archive.success, `Batch archive failed: ${archive.stderr}`);

  // Verify archive table has 3 messages
  const archiveCount = await runSQL("SELECT count(*) FROM pgmq.a_test_queue_batch_archive");
  assert(archiveCount.success, `Archive count failed: ${archiveCount.stderr}`);
  assert(parseInt(archiveCount.stdout) === 3, `Expected 3 archived, got ${archiveCount.stdout}`);

  // Verify 2 remain in queue
  const metrics = await runSQL("SELECT queue_length FROM pgmq.metrics('test_queue_batch_archive')");
  assert(metrics.success, `Metrics failed: ${metrics.stderr}`);
  assert(parseInt(metrics.stdout) === 2, `Expected 2 remaining, got ${metrics.stdout}`);

  console.log("   📊 Batch archive: archived 3 of 5, 2 remaining in queue");
});

// Test 21: Create unlogged queue for high throughput
await test("Create unlogged queue for high throughput", async () => {
  await setup("SELECT pgmq.create_unlogged('test_queue_unlogged')");

  // Verify table is unlogged (relpersistence = 'u')
  const check = await runSQL(`
    SELECT relpersistence FROM pg_class
    WHERE relname = 'q_test_queue_unlogged'
  `);
  assert(check.success, `Persistence check failed: ${check.stderr}`);
  assert(check.stdout === "u", `Expected unlogged table (u), got: ${check.stdout}`);

  // Basic operations should work
  const send = await runSQL(
    "SELECT pgmq.send('test_queue_unlogged', '{\"unlogged\": true}'::jsonb)"
  );
  assert(send.success, `Send to unlogged queue failed: ${send.stderr}`);

  const read = await runSQL("SELECT msg_id FROM pgmq.read('test_queue_unlogged', 30, 1)");
  assert(read.success, `Read from unlogged queue failed: ${read.stderr}`);
  assert(read.stdout.length > 0, "No message read from unlogged queue");

  console.log("   📊 Unlogged queue verified: relpersistence='u', send/read working");
});

// Test 22: list_queues returns all queues
await test("list_queues returns all queues", async () => {
  // Create some test queues with unique names
  await setup(["SELECT pgmq.create('test_list_1')", "SELECT pgmq.create('test_list_2')"]);

  const list = await runSQL(
    "SELECT queue_name FROM pgmq.list_queues() WHERE queue_name LIKE 'test_list_%' ORDER BY queue_name"
  );
  assert(list.success, `list_queues failed: ${list.stderr}`);
  assert(list.stdout.includes("test_list_1"), "test_list_1 not found in list");
  assert(list.stdout.includes("test_list_2"), "test_list_2 not found in list");

  console.log(`   📊 list_queues verified: found test_list_1 and test_list_2`);
});

// Test 23: list_queues metadata verification (is_partitioned, is_unlogged)
await test("list_queues returns correct metadata columns", async () => {
  // Create three queue types to verify metadata columns
  await setup([
    "SELECT pgmq.create('test_meta_standard')",
    "SELECT pgmq.create_partitioned('test_meta_part', '1 day'::text, '7 days'::text)",
    "SELECT pgmq.create_unlogged('test_meta_unlogged')",
  ]);

  // Query list_queues with metadata columns
  const list = await runSQL(`
    SELECT queue_name, is_partitioned, is_unlogged
    FROM pgmq.list_queues()
    WHERE queue_name LIKE 'test_meta_%'
    ORDER BY queue_name
  `);
  assert(list.success, `list_queues with metadata failed: ${list.stderr}`);

  // Parse results (format: queue_name|is_partitioned|is_unlogged)
  const lines = list.stdout.split("\n").filter((l) => l.length > 0);
  assert(lines.length === 3, `Expected 3 queues, got ${lines.length}`);

  // Verify each queue's metadata
  const partLine = lines.find((l) => l.includes("test_meta_part"));
  const stdLine = lines.find((l) => l.includes("test_meta_standard"));
  const unlogLine = lines.find((l) => l.includes("test_meta_unlogged"));

  assert(partLine !== undefined, "test_meta_part not found");
  assert(stdLine !== undefined, "test_meta_standard not found");
  assert(unlogLine !== undefined, "test_meta_unlogged not found");

  // Standard queue: is_partitioned=f, is_unlogged=f
  assert(
    stdLine.includes("|f|f"),
    `Standard queue should have is_partitioned=f, is_unlogged=f. Got: ${stdLine}`
  );

  // Partitioned queue: is_partitioned=t, is_unlogged=f
  assert(
    partLine.includes("|t|f"),
    `Partitioned queue should have is_partitioned=t. Got: ${partLine}`
  );

  // Unlogged queue: is_partitioned=f, is_unlogged=t
  assert(unlogLine.includes("|f|t"), `Unlogged queue should have is_unlogged=t. Got: ${unlogLine}`);

  console.log(
    "   📊 list_queues metadata verified: is_partitioned and is_unlogged columns correct"
  );
});

// Test 24: Error - read from non-existent queue (renumbered from Test 23)
await test("Error: read from non-existent queue", async () => {
  const read = await runSQL("SELECT pgmq.read('nonexistent_queue_xyz_123', 30, 1)");
  // Should error - queue doesn't exist
  assert(
    !read.success &&
      read.stderr.includes("does not exist") &&
      read.stderr.includes("nonexistent_queue_xyz_123"),
    `Expected a missing queue error, got: ${read.stderr || read.stdout}`
  );

  console.log("   📊 Error handling verified: non-existent queue raises error");
});

// Test 25: Error - delete non-existent message returns false
await test("Error: delete non-existent message returns false", async () => {
  await setup("SELECT pgmq.create('test_queue_error_delete')");

  // Delete msg_id that doesn't exist - should return false, not error
  const del = await runSQL("SELECT pgmq.delete('test_queue_error_delete', 999999999)");
  assert(del.success, `Delete should not error: ${del.stderr}`);
  assert(del.stdout === "f", `Expected 'f' for non-existent msg, got: ${del.stdout}`);

  console.log("   📊 Error handling verified: delete non-existent msg returns 'f'");
});

// Test 26: Error - send to dropped queue fails
await test("Error: send to dropped queue fails", async () => {
  await setup([
    "SELECT pgmq.create('test_queue_drop_send')",
    "SELECT pgmq.drop_queue('test_queue_drop_send')",
  ]);

  const send = await runSQL("SELECT pgmq.send('test_queue_drop_send', '{}'::jsonb)");
  // Should error - queue was dropped
  assert(
    !send.success &&
      send.stderr.includes("does not exist") &&
      send.stderr.includes("test_queue_drop_send"),
    `Expected a missing queue error, got: ${send.stderr || send.stdout}`
  );

  console.log("   📊 Error handling verified: send to dropped queue fails");
});

// Test 27a: Topic routing - bind patterns and fan-out (v1.11.0)
await test("Topic routing - bind_topic and send_topic fan-out (v1.11.0)", async () => {
  // Create two queues that will receive topic messages
  await setup([
    "SELECT pgmq.create('topic_queue_all_logs')",
    "SELECT pgmq.create('topic_queue_errors')",
  ]);

  // Bind AMQP-style wildcard patterns:
  // '#' matches zero or more dot-separated segments
  // '*' matches exactly one segment
  const bindAll = await runSQL("SELECT pgmq.bind_topic('logs.#', 'topic_queue_all_logs')");
  assert(bindAll.success, `bind_topic failed: ${bindAll.stderr}`);

  const bindErrors = await runSQL("SELECT pgmq.bind_topic('logs.*.error', 'topic_queue_errors')");
  assert(bindErrors.success, `bind_topic for errors failed: ${bindErrors.stderr}`);

  // Send to 'logs.api.error' — matches both patterns
  const send = await runSQL(
    `SELECT pgmq.send_topic('logs.api.error', '{"message": "API failed"}'::jsonb)`
  );
  assert(send.success, `send_topic failed: ${send.stderr}`);
  // Returns the count of queues the message was fanned out to (should be 2)
  const fanOutCount = parseInt(send.stdout);
  assert(fanOutCount === 2, `Expected fan-out to 2 queues, got ${fanOutCount}`);

  // Verify both queues received the message
  const allLogs = await runSQL("SELECT count(*) FROM pgmq.read('topic_queue_all_logs', 30, 10)");
  assert(
    allLogs.success && parseInt(allLogs.stdout) === 1,
    "topic_queue_all_logs should have 1 message"
  );

  const errors = await runSQL("SELECT count(*) FROM pgmq.read('topic_queue_errors', 30, 10)");
  assert(
    errors.success && parseInt(errors.stdout) === 1,
    "topic_queue_errors should have 1 message"
  );

  console.log(`   📊 Topic fan-out verified: 1 message → ${fanOutCount} queues`);
});

// Test 27b: Topic routing - pattern selectivity (v1.11.0)
await test("Topic routing - pattern selectivity (* vs #) (v1.11.0)", async () => {
  await setup("SELECT pgmq.create('topic_queue_deep')");
  // 'logs.#' matches anything under logs (already bound above to topic_queue_all_logs)
  await setup("SELECT pgmq.bind_topic('logs.#', 'topic_queue_deep')");

  // 'logs.info' — matches 'logs.*' (one segment) but NOT 'logs.*.error'
  const sendInfo = await runSQL(`SELECT pgmq.send_topic('logs.info', '{"level": "info"}'::jsonb)`);
  assert(sendInfo.success, `send_topic info failed: ${sendInfo.stderr}`);
  // Should reach topic_queue_all_logs and topic_queue_deep, but NOT topic_queue_errors
  const infoCount = parseInt(sendInfo.stdout);
  assert(infoCount === 2, `Expected info to reach 2 queues (not errors), got ${infoCount}`);

  // Verify validate helpers work
  const validKey = await runSQL("SELECT pgmq.validate_routing_key('logs.api.error')");
  assert(validKey.success && validKey.stdout === "t", "Valid routing key should return true");

  const validPattern = await runSQL("SELECT pgmq.validate_topic_pattern('logs.#')");
  assert(validPattern.success && validPattern.stdout === "t", "Valid pattern should return true");

  console.log(
    `   📊 Pattern selectivity verified: info reached ${infoCount} queues (not error queue)`
  );
});

// Test 27c: Topic routing - list and unbind (v1.11.0)
await test("Topic routing - list_topic_bindings and unbind_topic (v1.11.0)", async () => {
  // List all bindings — should see our bound patterns
  const bindings = await runSQL(
    "SELECT pattern, queue_name FROM pgmq.list_topic_bindings() WHERE queue_name LIKE 'topic_queue_%' ORDER BY queue_name, pattern"
  );
  assert(bindings.success, `list_topic_bindings failed: ${bindings.stderr}`);
  assert(bindings.stdout.length > 0, "Should have topic bindings");

  // Unbind the error pattern
  const unbind = await runSQL("SELECT pgmq.unbind_topic('logs.*.error', 'topic_queue_errors')");
  assert(unbind.success, `unbind_topic failed: ${unbind.stderr}`);
  assert(unbind.stdout === "t", `unbind_topic should return true, got: ${unbind.stdout}`);

  // After unbinding, send should no longer reach errors queue
  const sendAfter = await runSQL(
    `SELECT pgmq.send_topic('logs.api.error', '{"after": "unbind"}'::jsonb)`
  );
  assert(sendAfter.success, `send_topic after unbind failed: ${sendAfter.stderr}`);
  // Now only reaches topic_queue_all_logs and topic_queue_deep (not topic_queue_errors)
  const afterCount = parseInt(sendAfter.stdout);
  assert(afterCount === 2, `Expected 2 queues after unbind (not 3), got ${afterCount}`);

  console.log(`   📊 Unbind verified: after unbind, message reaches ${afterCount} queues`);
});

// Test 27: Drop Queue (cleanup)
await test("Drop queue", async () => {
  // Both targets are disposable. Exercise every queue type without a second inventory or one exec per queue.
  const remaining = await setup([
    "SELECT bool_and(pgmq.drop_queue(queue_name)) FROM pgmq.list_queues()",
    "SELECT count(*) FROM pgmq.metrics_all()",
  ]);
  assert(
    remaining === "t\n0",
    `Expected successful drops and no remaining queues, got: ${remaining}`
  );
});

// Print Summary
console.log("\n" + "=".repeat(80));
console.log("PGMQ FUNCTIONAL TEST SUMMARY");
console.log("=".repeat(80));

const passed = results.filter((r) => r.passed).length;
const failed = results.filter((r) => !r.passed).length;
const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);

console.log(`Total: ${results.length} tests`);
console.log(`Passed: ${passed}`);
console.log(`Failed: ${failed}`);
console.log(`Total Duration: ${totalDuration}ms`);

if (failed > 0) {
  console.log("\nFailed Tests:");
  results
    .filter((r) => !r.passed)
    .forEach((r) => {
      console.log(`  - ${r.name}: ${r.error}`);
    });
}

console.log("\n" + "=".repeat(80));

await dispose();

process.exit(failed > 0 ? 1 : 0);
