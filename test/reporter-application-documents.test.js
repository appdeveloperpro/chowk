const assert = require("node:assert/strict");
const test = require("node:test");
const { inspectReporterApplicationDocument } = require("../src/reporter-application-documents");

test("application document format is derived from file contents", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00]);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pdf = Buffer.from("%PDF-1.7");

  assert.deepEqual(inspectReporterApplicationDocument("bank_proof", jpeg), {
    mimeType: "image/jpeg",
    extension: "jpg"
  });
  assert.deepEqual(inspectReporterApplicationDocument("aadhaar_front", png), {
    mimeType: "image/png",
    extension: "png"
  });
  assert.deepEqual(inspectReporterApplicationDocument("pan_card", pdf), {
    mimeType: "application/pdf",
    extension: "pdf"
  });
  assert.equal(inspectReporterApplicationDocument("profile_photo", pdf), null);
  assert.equal(inspectReporterApplicationDocument("bank_proof", Buffer.from("not an image")), null);
  assert.equal(inspectReporterApplicationDocument("unknown", jpeg), null);
});
