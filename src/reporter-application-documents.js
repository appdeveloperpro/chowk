const documentTypes = new Set([
  "profile_photo",
  "aadhaar_front",
  "aadhaar_back",
  "pan_card",
  "bank_proof"
]);

function inspectReporterApplicationDocument(documentType, file) {
  if (!documentTypes.has(documentType) || !Buffer.isBuffer(file)) return null;

  const isJpeg = file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
  const isPng = file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const isPdf = file.subarray(0, 5).toString("ascii") === "%PDF-";
  const mimeType = isJpeg ? "image/jpeg"
    : isPng ? "image/png"
      : isPdf ? "application/pdf"
        : null;

  if (!mimeType || (documentType === "profile_photo" && mimeType === "application/pdf")) {
    return null;
  }
  return {
    mimeType,
    extension: mimeType === "image/jpeg" ? "jpg"
      : mimeType === "image/png" ? "png" : "pdf"
  };
}

module.exports = { inspectReporterApplicationDocument };
