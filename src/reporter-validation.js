function isReporterPersonName(value, minimum, maximum) {
  return typeof value === "string"
    && value.trim().length >= minimum
    && value.trim().length <= maximum
    && /^\p{L}[\p{L}\p{M}]*(?:[ .'\u2019-][\p{L}\p{M}]+)*$/u.test(value.trim());
}

module.exports = { isReporterPersonName };
