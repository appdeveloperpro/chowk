const maxProofBytes = 5 * 1024 * 1024;
const allowedProofTypes = {
  "image/jpeg": {
    extension: "jpg",
    signature: (file) => file[0] === 0xff && file[1] === 0xd8 && file[2] === 0xff
  },
  "image/png": {
    extension: "png",
    signature: (file) => file.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  },
  "image/webp": {
    extension: "webp",
    signature: (file) => file.subarray(0, 4).toString("ascii") === "RIFF"
      && file.subarray(8, 12).toString("ascii") === "WEBP"
  },
  "application/pdf": {
    extension: "pdf",
    signature: (file) => file.subarray(0, 5).toString("ascii") === "%PDF-"
  }
};

function validateArticleReport(reason, details) {
  if (typeof reason !== "string"
      || !["Factual error", "Misleading content", "Harmful or inappropriate",
        "Copyright or privacy concern", "Other"].includes(reason.trim())
      || (details !== undefined && (typeof details !== "string" || details.length > 2000))) {
    return { error: "Choose a valid report reason and keep details within 2,000 characters." };
  }
  const normalizedReason = reason.trim();
  const normalizedDetails = typeof details === "string" ? details.trim() : "";
  if (normalizedReason === "Other" && normalizedDetails.length < 5) {
    return { error: "Provide at least 5 characters of details when selecting Other." };
  }
  return { reason: normalizedReason, details: normalizedDetails };
}

function decodeArticleReportProof(attachment) {
  if (attachment === undefined || attachment === null) return { attachment: null };
  const contentType = typeof attachment.content_type === "string" ? attachment.content_type : "";
  const proofType = allowedProofTypes[contentType];
  const encoded = attachment.file_base64;
  const maxEncodedLength = Math.ceil(maxProofBytes / 3) * 4;
  if (!proofType || typeof encoded !== "string"
      || encoded.length > maxEncodedLength
      || encoded.length % 4 !== 0
      || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    return { error: "Attach a JPG, PNG, WebP, or PDF proof file of 5 MB or less." };
  }
  const file = Buffer.from(encoded, "base64");
  if (!file.length || file.length > maxProofBytes
      || file.toString("base64") !== encoded
      || !proofType.signature(file)) {
    return { error: "The proof file is invalid or exceeds the 5 MB limit." };
  }
  return {
    attachment: {
      contentType,
      extension: proofType.extension,
      file
    }
  };
}

module.exports = { decodeArticleReportProof, validateArticleReport };
