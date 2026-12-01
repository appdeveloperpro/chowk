const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  decodeArticleReportProof,
  validateArticleReport
} = require("../src/article-report-validation");

function proofFile(type, signature) {
  return {
    content_type: type,
    file_base64: Buffer.from(signature).toString("base64")
  };
}

test("validates supported report reasons and requires detail for Other", () => {
  assert.deepEqual(validateArticleReport("Factual error", "  Correction needed  "), {
    reason: "Factual error",
    details: "Correction needed"
  });
  assert.equal(validateArticleReport("Other", "no").error !== undefined, true);
  assert.equal(validateArticleReport("Unknown reason", "").error !== undefined, true);
  assert.equal(validateArticleReport("Other", "Please review").error, undefined);
  assert.equal(validateArticleReport("Factual error", "x".repeat(2001)).error !== undefined, true);
});

test("accepts supported proof formats and rejects spoofed or oversized files", () => {
  const validProofs = [
    proofFile("image/jpeg", [0xff, 0xd8, 0xff, 0x00]),
    proofFile("image/png", [137, 80, 78, 71, 13, 10, 26, 10]),
    proofFile("image/webp", "RIFF0000WEBP"),
    proofFile("application/pdf", "%PDF-")
  ];
  validProofs.forEach((proof) => {
    assert.equal(decodeArticleReportProof(proof).error, undefined);
  });

  assert.ok(decodeArticleReportProof(proofFile("image/png", "not a PNG")).error);
  assert.ok(decodeArticleReportProof({
    content_type: "image/png",
    file_base64: "%%%not-base64%%%"
  }).error);
  const oversizedPng = Buffer.alloc(5 * 1024 * 1024 + 1);
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(oversizedPng);
  assert.ok(decodeArticleReportProof({
    content_type: "image/png",
    file_base64: oversizedPng.toString("base64")
  }).error);
});

test("reader interaction migration uses explicit like state and bounds public comments", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "../supabase/migrations/0093_article_reader_interactions.sql"),
    "utf8"
  );
  assert.match(migration, /chowk_set_article_like\(target_article bigint, target_liked boolean\)/);
  assert.match(migration, /on conflict \(article_id, user_id\) do nothing/);
  assert.match(migration, /limit 50/);
  assert.match(migration, /and comment\.is_approved/);
  assert.match(migration, /reporter_name text not null/);
});
