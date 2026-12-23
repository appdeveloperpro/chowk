require("dotenv").config({ quiet: true });

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { createHash, randomUUID } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const QRCode = require("qrcode");
const {
  createReporterAgreementPdf,
  createReporterAgreementReceiptPdf,
  defaultReporterAgreementTemplate,
  normalizeReporterServiceAgreementTemplate,
  reporterAgreementTemplateFields,
  unknownTemplateTokens
} = require("./reporter-agreement");
const validateHeadline = require("../public/headline-validation");
const { validateAssetRegistration, validateAssetMetadataChanges } = require("./newsroom-assets");
const { decodeArticleReportProof, validateArticleReport } = require("./article-report-validation");
const { inspectReporterApplicationDocument } = require("./reporter-application-documents");
const { AdminNotificationHub } = require("./admin-notification-hub");
const { ReporterNotificationDelivery } = require("./reporter-notification-delivery");
const {
  createFast2SmsOtpConfig,
  sendFast2SmsOtp,
  verifySupabaseSmsHook
} = require("./fast2sms-otp");
const { listActiveCategories } = require("./prisma-database");
const { prismaPostgrestRequest, rememberVerifiedToken } = require("./prisma-postgrest");
const { isReporterPersonName } = require("./reporter-validation");

const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT) || 3000;
const publicDirectory = path.resolve(__dirname, "..", "public");
const credentialCardLogo = `data:image/png;base64,${fs.readFileSync(path.join(publicDirectory, "chowk-logo.png")).toString("base64")}`;
const maxRequestBodyBytes = 1024 * 1024;
const apiTimeoutMs = 20_000;
const categoryIconKeys = new Set([
  "newspaper", "siren", "sprout", "trophy", "cpu", "leaf", "chart", "clapperboard",
  "landmark", "globe", "book", "heart", "map-pin", "cloud", "briefcase"
]);
const userCookie = "chowk_user_session";
const adminCookie = "chowk_admin_session";
const sessionMaxAge = 60 * 60;
const reporterJobAgreementDefaultTemplate = fs.readFileSync(
  path.join(__dirname, "reporter-job-agreement-template.txt"),
  "utf8"
);
const adminNotificationPermissions = [
  "reporters.applications.review",
  "reporters.manage",
  "newsroom.people.manage",
  "newsroom.articles.read",
  "newsroom.opinion.review",
  "newsroom.comments.moderate",
  "newsroom.reports.manage"
];
const registrationPolicyVersion = "registration-policy-notice-v1";
const requestContext = new AsyncLocalStorage();
const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png"
};

function staffAgreementValues(profile, onboarding, organization = {}) {
  const address = [
    onboarding.permanent_address_line1,
    onboarding.permanent_address_line2,
    onboarding.permanent_address_city,
    onboarding.permanent_address_district,
    onboarding.permanent_address_state,
    onboarding.permanent_address_postal_code
  ].map((value) => String(value || "").trim()).filter(Boolean).join(", ");
  const dateOfBirth = String(onboarding.date_of_birth || "").match(/^\d{4}-\d{2}-\d{2}/)?.[0] || "";
  const verifiedOrganization = organization.is_verified === true;
  const companyValue = (key, fallback) => {
    const value = String(organization[key] || "").replace(/^ +| +$/g, "");
    return verifiedOrganization && value ? value : fallback;
  };
  return {
    "staff.full_name": profile.full_name || "",
    "staff.email": profile.email || "",
    "staff.phone": profile.phone || "",
    "staff.role": onboarding.staff_role_name || onboarding.requested_role || "",
    "staff.address": address,
    "staff.address_line1": onboarding.permanent_address_line1 || "",
    "staff.address_line2": onboarding.permanent_address_line2 || "",
    "staff.city": onboarding.permanent_address_city || "",
    "staff.district": onboarding.permanent_address_district || "",
    "staff.state": onboarding.permanent_address_state || "",
    "staff.postal_code": onboarding.permanent_address_postal_code || "",
    "staff.date_of_birth": dateOfBirth,
    "company.legal_name": companyValue("legal_name", "Publisher legal identity pending verification"),
    "company.trade_name": companyValue("trade_name", "Chowk News (platform brand)"),
    "company.entity_type": companyValue("entity_type", "Pending verification"),
    "company.registered_address": companyValue("registered_address", "Pending verification"),
    "company.registration_number": companyValue("registration_number", "Pending verification"),
    "company.official_email": companyValue("official_email", "Not provided"),
    "company.official_phone": companyValue("official_phone", "Not provided"),
    "company.website_url": companyValue("website_url", "Not provided"),
    "company.identity_status": verifiedOrganization
      ? "Verified organization profile"
      : "Organization legal details pending admin verification"
  };
}

function renderStaffAgreement(template, terms, profile, onboarding, organization = {}) {
  const values = staffAgreementValues(profile, onboarding, organization);
  const allowedTokens = new Set(Object.keys(values));
  const rendered = template.replace(/\{\{([^{}]+)\}\}/g, (token, key) => {
    if (key.startsWith("terms.")) {
      const termKey = key.slice("terms.".length);
      if (!/^[a-z][a-z0-9_]{0,49}$/.test(termKey)
          || !Object.hasOwn(terms, termKey)
          || typeof terms[termKey] !== "string"
          || !terms[termKey].trim()) {
        throw new Error(`Agreement contains an unknown or unresolved term placeholder: ${token}`);
      }
      return terms[termKey];
    }
    if (!allowedTokens.has(key)) {
      throw new Error(`Agreement contains an unknown placeholder: ${token}`);
    }
    return String(values[key] ?? "");
  });
  if (rendered.includes("{{") || rendered.includes("}}")) {
    throw new Error("Agreement contains an unresolved or malformed placeholder.");
  }
  if (rendered.length > 200000) {
    throw new Error("The personalized agreement exceeds the maximum supported size.");
  }
  return rendered;
}

function normalizeAgreementVersionLabel(value) {
  return typeof value === "string" ? value.trim().replace(/\s+/g, "-") : "";
}

function isCurrentReporterAgreementAcceptance(acceptance, agreement) {
  if (!acceptance
      || acceptance.role !== "reporter"
      || acceptance.agreement_version_id !== agreement?.id
      || acceptance.agreement_sha256 !== agreement?.sha256
      || typeof acceptance.rendered_content !== "string"
      || !acceptance.rendered_content.trim()
      || typeof acceptance.rendered_sha256 !== "string") {
    return false;
  }
  const renderedHash = createHash("sha256").update(acceptance.rendered_content, "utf8").digest("hex");
  return acceptance.rendered_sha256 === renderedHash;
}

function reporterAuthPhone(mobileNumber) {
  const digits = String(mobileNumber || "").replace(/\D/g, "");
  if (!/^[0-9]{10}$/.test(digits)) {
    throw Object.assign(
      new Error("The application must contain a valid 10-digit mobile number before OTP verification."),
      { statusCode: 400 }
    );
  }
  return `+91${digits}`;
}

function sendJson(response, statusCode, data) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(data));
}

function sendPdf(response, pdf, filename, download = false, extraHeaders = {}) {
  const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, "-");
  response.writeHead(200, {
    "Content-Type": "application/pdf",
    "Content-Length": pdf.length,
    "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${safeFilename}"`,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  });
  response.end(pdf);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[character]);
}

function requestOrigin(request) {
  return request.headers.origin
    || `${request.headers["x-forwarded-proto"]?.split(",")[0].trim() || (request.socket.encrypted ? "https" : "http")}://${request.headers["x-forwarded-host"]?.split(",")[0].trim() || request.headers.host}`;
}

function publicAppOrigin(request) {
  const configuredUrl = process.env.PUBLIC_APP_URL?.trim();
  if (!configuredUrl) {
    if (process.env.NODE_ENV === "production") {
      const error = new Error("Set PUBLIC_APP_URL to the canonical HTTPS site origin before enabling production signup.");
      error.statusCode = 503;
      throw error;
    }
    return requestOrigin(request);
  }

  let url;
  try {
    url = new URL(configuredUrl);
  } catch {
    const error = new Error("PUBLIC_APP_URL must be an absolute site origin such as https://chowknews.com.");
    error.statusCode = 503;
    throw error;
  }
  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const isLocalHttp = process.env.NODE_ENV !== "production"
    && url.protocol === "http:"
    && localHosts.has(url.hostname);
  if ((!isLocalHttp && url.protocol !== "https:")
      || url.username
      || url.password
      || url.pathname !== "/"
      || url.search
      || url.hash) {
    const error = new Error("PUBLIC_APP_URL must be an HTTPS site origin, or an HTTP localhost origin for development.");
    error.statusCode = 503;
    throw error;
  }
  return url.origin;
}

async function credentialCardDetails(credential, token) {
  const userId = credential.subject_user_id_snapshot;
  if (typeof userId !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
    return {
      coverageArea: "", district: "", rtoCode: "", state: "", memberSince: "—", photo: "",
      companyAddress: "", companyPhone: "", companyEmail: "", companyName: "", companyLegalName: "",
      companyEntityType: "", companyRegistrationNumber: "", companyWebsite: ""
    };
  }

  const detailsSnapshot = credential.details_snapshot
    && typeof credential.details_snapshot === "object"
    && !Array.isArray(credential.details_snapshot)
    ? credential.details_snapshot
    : {};
  const organizationSnapshot = credential.organization_snapshot
    && typeof credential.organization_snapshot === "object"
    && !Array.isArray(credential.organization_snapshot)
    ? credential.organization_snapshot
    : {};
  const hasDetailsSnapshot = detailsSnapshot.snapshot_version === 1;
  const hasOrganizationSnapshot = organizationSnapshot.snapshot_version === 1;
  const [organizationResult, profileResult] = await Promise.all([
    hasOrganizationSnapshot
      ? Promise.resolve({ response: { ok: true }, payload: [] })
      : supabaseRequest(
        "/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registration_number,registered_address,official_email,official_phone,website_url,is_verified&id=eq.true&limit=1",
        { token }
      ),
    credential.member_since_snapshot
      ? Promise.resolve({ response: { ok: true }, payload: [] })
      : supabaseRequest(`/rest/v1/profiles?select=created_at&id=eq.${encodeURIComponent(userId)}&limit=1`, { token })
  ]);
  if (!organizationResult.response.ok || !profileResult.response.ok) {
    const failedResult = !organizationResult.response.ok ? organizationResult : profileResult;
    throw Object.assign(
      new Error(apiErrorMessage(failedResult.payload, "ID card details could not be loaded.")),
      { statusCode: failedResult.response.status }
    );
  }
  const organization = hasOrganizationSnapshot
    ? organizationSnapshot
    : organizationResult.payload?.[0] || {};
  const memberSinceValue = credential.member_since_snapshot || profileResult.payload?.[0]?.created_at || "";
  const fields = {
    coverageArea: "", district: "", rtoCode: "", state: "",
    photo: "",
    memberSince: memberSinceValue && !Number.isNaN(Date.parse(memberSinceValue))
      ? new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(memberSinceValue))
      : "—",
    companyAddress: organization.is_verified ? organization.registered_address || "" : "",
    companyPhone: organization.is_verified ? organization.official_phone || "" : "",
    companyEmail: organization.is_verified ? organization.official_email || "" : "",
    companyName: organization.is_verified ? organization.trade_name || organization.legal_name || "" : "",
    companyLegalName: organization.is_verified ? organization.legal_name || "" : "",
    companyEntityType: organization.is_verified ? organization.entity_type || "" : "",
    companyRegistrationNumber: organization.is_verified ? organization.registration_number || "" : "",
    companyWebsite: organization.is_verified ? organization.website_url || "" : ""
  };
  let photoPath = credential.avatar_url_snapshot || "";
  let coverageAreaId = "";
  let applicationCoverageAreaId = "";
  const scopeSnapshot = credential.scope || credential.scope_snapshot || {};
  if (credential.role_snapshot === "reporter") {
    if (Object.keys(scopeSnapshot).length) {
      fields.coverageArea = scopeSnapshot.coverage_area_name || scopeSnapshot.city_name || scopeSnapshot.coverage_name || "";
      fields.district = scopeSnapshot.district_name || "";
      fields.rtoCode = scopeSnapshot.rto_code || "";
      fields.state = scopeSnapshot.state_name || "";
    }
    if (!hasDetailsSnapshot) {
      const application = await supabaseRequest(
        `/rest/v1/reporter_applications?select=id&user_id=eq.${encodeURIComponent(userId)}&status=in.(approved,active)&order=reviewed_at.desc.nullslast,created_at.desc&limit=1`,
        { token }
      );
      if (!application.response.ok) {
        throw Object.assign(
          new Error(apiErrorMessage(application.payload, "Reporter identity details could not be loaded for the ID card.")),
          { statusCode: application.response.status }
        );
      }
      const approvedApplication = application.payload?.[0];
      if (approvedApplication) {
        const [privateDetails, documents] = await Promise.all([
          supabaseRequest(
            `/rest/v1/reporter_application_private_details?select=coverage_area_id&application_id=eq.${encodeURIComponent(approvedApplication.id)}&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
            { token }
          ),
          supabaseRequest(
            `/rest/v1/reporter_application_documents?select=storage_path&application_id=eq.${encodeURIComponent(approvedApplication.id)}&user_id=eq.${encodeURIComponent(userId)}&document_type=eq.profile_photo&limit=1`,
            { token }
          )
        ]);
        if (!privateDetails.response.ok || !documents.response.ok) {
          const failed = !privateDetails.response.ok ? privateDetails : documents;
          throw Object.assign(
            new Error(apiErrorMessage(failed.payload, "Reporter ID card details could not be loaded.")),
            { statusCode: failed.response.status }
          );
        }
        const details = privateDetails.payload?.[0] || {};
        applicationCoverageAreaId = details.coverage_area_id || "";
        photoPath ||= documents.payload?.[0]?.storage_path || "";
      }
    }
  } else {
    if (!hasDetailsSnapshot) {
      const onboarding = await supabaseRequest(
        `/rest/v1/staff_onboarding?select=profile_photo_path&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
        { token }
      );
      if (!onboarding.response.ok) {
        throw Object.assign(
          new Error(apiErrorMessage(onboarding.payload, "Staff ID card details could not be loaded.")),
          { statusCode: onboarding.response.status }
        );
      }
      const details = onboarding.payload?.[0] || {};
      photoPath ||= details.profile_photo_path || "";
    }
  }

  if (!Object.keys(scopeSnapshot).length) {
    const assignment = await supabaseRequest(
      `/rest/v1/user_coverage_assignments?select=coverage_area_id,district_id,city_id,zone_id&user_id=eq.${encodeURIComponent(userId)}&valid_to=is.null&order=valid_from.desc&limit=1`,
      { token }
    );
    if (!assignment.response.ok) {
      throw Object.assign(
        new Error(apiErrorMessage(assignment.payload, "Assigned coverage could not be loaded for the ID card.")),
        { statusCode: assignment.response.status }
      );
    }
    const assignedLocation = assignment.payload?.[0];
    coverageAreaId = assignedLocation?.coverage_area_id
      || applicationCoverageAreaId
      || assignedLocation?.district_id
      || assignedLocation?.city_id
      || assignedLocation?.zone_id;

    let locationId = coverageAreaId;
    for (let depth = 0; locationId && depth < 8; depth += 1) {
      const location = await supabaseRequest(
        `/rest/v1/locations?select=id,name,location_type,parent_id&id=eq.${encodeURIComponent(locationId)}&limit=1`,
        { token }
      );
      if (!location.response.ok) {
        throw Object.assign(
          new Error(apiErrorMessage(location.payload, "Coverage location details could not be loaded for the ID card.")),
          { statusCode: location.response.status }
        );
      }
      const row = location.payload?.[0];
      if (!row) break;
      if (row.location_type === "coverage_area") fields.coverageArea = row.name || "";
      if (row.location_type === "district") fields.district = row.name || "";
      if (row.location_type === "state") fields.state = row.name || "";
      locationId = row.parent_id || "";
    }
  }

  if (photoPath) {
    try {
      const imageUrl = credential.role_snapshot === "reporter"
        ? await signedReporterApplicationDocumentUrl(photoPath, token)
        : await signedStaffProfilePhotoUrl(photoPath, userId, token);
      const imageResponse = await fetch(imageUrl, {
        signal: AbortSignal.timeout(apiTimeoutMs),
        cache: "no-store"
      });
      const contentType = imageResponse.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
      if (!imageResponse.ok || !["image/jpeg", "image/png"].includes(contentType)) {
        throw new Error("The ID card photo could not be downloaded as a JPEG or PNG image.");
      }
      const image = Buffer.from(await imageResponse.arrayBuffer());
      if (image.length > 5 * 1024 * 1024) {
        throw new Error("The ID card photo is larger than the allowed 5 MB.");
      }
      fields.photo = `data:${contentType};base64,${image.toString("base64")}`;
    } catch (error) {
      console.error("ID card photo fallback used:", error instanceof Error ? error.message : "Photo unavailable");
      fields.photo = "";
    }
  }

  return fields;
}

async function credentialPrintPage(credential, request, token) {
  const verificationUrl = new URL("/credential", publicAppOrigin(request));
  verificationUrl.searchParams.set("token", credential.verification_token);
  const qrImage = await QRCode.toDataURL(verificationUrl.toString(), {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 256
  });
  const scope = credential.scope || credential.scope_snapshot || {};
  const cardDetails = credential.credential_type === "id_card"
    ? await credentialCardDetails(credential, token)
    : {
      coverageArea: "", district: "", rtoCode: "", state: "", memberSince: "—", photo: "",
      companyAddress: "", companyPhone: "", companyEmail: "", companyName: "", companyLegalName: "",
      companyEntityType: "", companyRegistrationNumber: "", companyWebsite: ""
    };
  const isAuthorityLetter = credential.credential_type === "authority_letter";
  const organizationSnapshot = credential.organization_snapshot
    && typeof credential.organization_snapshot === "object"
    && !Array.isArray(credential.organization_snapshot)
    ? credential.organization_snapshot
    : {};
  const organizationIsVerified = organizationSnapshot.is_verified === true;
  const organizationLegalName = organizationIsVerified
    ? organizationSnapshot.legal_name || "CHOWK NEWSROOM"
    : "CHOWK NEWSROOM";
  const organizationTradeName = organizationIsVerified
    ? organizationSnapshot.trade_name || organizationLegalName
    : "CHOWK NEWSROOM";
  const organizationEntityType = organizationIsVerified ? organizationSnapshot.entity_type || "" : "";
  const organizationRegistrationNumber = organizationIsVerified
    ? organizationSnapshot.registration_number || ""
    : "";
  const organizationAddress = organizationIsVerified ? organizationSnapshot.registered_address || "" : "";
  const organizationEmail = organizationIsVerified ? organizationSnapshot.official_email || "" : "";
  const organizationPhone = organizationIsVerified ? organizationSnapshot.official_phone || "" : "";
  const organizationWebsite = organizationIsVerified ? organizationSnapshot.website_url || "" : "";
  if (isAuthorityLetter) {
    if (scope.state_name || scope.rto_code || scope.city_name || scope.coverage_name) {
      cardDetails.coverageArea = scope.coverage_area_name || scope.city_name || scope.coverage_name || "";
      cardDetails.district = scope.district_name || "";
      cardDetails.rtoCode = scope.rto_code || "";
      cardDetails.state = scope.state_name || "";
    } else {
      const application = await supabaseRequest(
        `/rest/v1/reporter_applications?select=id&user_id=eq.${encodeURIComponent(credential.subject_user_id_snapshot)}&status=in.(approved,active)&limit=1`,
        { token }
      );
      if (!application.response.ok) {
        throw Object.assign(
          new Error(apiErrorMessage(application.payload, "Reporter assignment details could not be loaded for the authority letter.")),
          { statusCode: application.response.status }
        );
      }
      const applicationId = application.payload?.[0]?.id;
      if (applicationId) {
        const details = await supabaseRequest(
          `/rest/v1/reporter_application_private_details?select=coverage_area_id&application_id=eq.${encodeURIComponent(applicationId)}&user_id=eq.${encodeURIComponent(credential.subject_user_id_snapshot)}&limit=1`,
          { token }
        );
        if (!details.response.ok) {
          throw Object.assign(
            new Error(apiErrorMessage(details.payload, "Reporter coverage could not be loaded for the authority letter.")),
            { statusCode: details.response.status }
          );
        }
        let locationId = details.payload?.[0]?.coverage_area_id || "";
        for (let depth = 0; locationId && depth < 8; depth += 1) {
          const location = await supabaseRequest(
            `/rest/v1/locations?select=id,name,location_type,parent_id&id=eq.${encodeURIComponent(locationId)}&limit=1`,
            { token }
          );
          if (!location.response.ok) {
            throw Object.assign(
              new Error(apiErrorMessage(location.payload, "Reporter coverage hierarchy could not be loaded for the authority letter.")),
              { statusCode: location.response.status }
            );
          }
          const row = location.payload?.[0];
          if (!row) break;
          if (row.location_type === "coverage_area") cardDetails.coverageArea = row.name || "";
          if (row.location_type === "district") cardDetails.district = row.name || "";
          if (row.location_type === "state") cardDetails.state = row.name || "";
          locationId = row.parent_id || "";
        }
      }
    }
  }
  const authorityPending = credential.status === "pending_acceptance";
  const authorityStatusLabel = authorityPending
    ? "PENDING REPORTER ACKNOWLEDGMENT — THIS AUTHORITY IS NOT YET EFFECTIVE"
    : credential.status === "active"
      ? "STATUS: ACTIVE"
      : `STATUS: ${String(credential.status || "UNKNOWN").replaceAll("_", " ").toUpperCase()}`;
  const authorityDescription = authorityPending
    ? "being issued this authority, subject to the reporter’s acknowledgment"
    : credential.status === "active"
      ? "authorized"
      : `issued this authority, but it is currently ${String(credential.status || "unknown").replaceAll("_", " ")}`;
  const validFrom = escapeHtml(credential.valid_from);
  const validUntil = escapeHtml(credential.valid_until);
  const issuer = escapeHtml(credential.issued_by_name || credential.issued_by_name_snapshot || "CHOWK NEWSROOM");
  const signatoryName = escapeHtml(credential.authorized_signer_name || credential.issued_by_name_snapshot || "Authorized signatory");
  const signatoryDesignation = escapeHtml(credential.authorized_signer_designation || "Authorized signatory");
  const issuedDate = credential.issued_at && !Number.isNaN(Date.parse(credential.issued_at))
    ? escapeHtml(new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeZone: "UTC" }).format(new Date(credential.issued_at)))
    : "—";
  const photo = cardDetails.photo
    ? `<img class="portrait" src="${cardDetails.photo}" alt="${escapeHtml(credential.name || credential.name_snapshot)}">`
    : `<div class="portrait portrait-empty" aria-label="Profile photo unavailable">CHOWK</div>`;
  const printStyles = isAuthorityLetter
    ? `@media print{body{padding:0;background:#fff}.card{width:100%;height:auto;min-height:0;margin:0;overflow:visible;border-radius:0;box-shadow:none}.actions{display:none}}`
    : `@page{size:54mm 85.6mm;margin:0}@media print{
      body{padding:0;background:#fff}
      .card{width:54mm;height:85.6mm;min-height:0;aspect-ratio:auto;margin:0;border:1mm solid #c9141d;border-radius:3mm;box-shadow:none;print-color-adjust:exact;-webkit-print-color-adjust:exact}
      .topline{height:1.5mm;flex-shrink:0;background:#c9141d}
      .card>header,.back-header{background:#c9141d;color:#fff}
      .card-front>header{position:relative;height:11.5mm;flex-shrink:0;padding:1mm 2.5mm;justify-content:flex-start;text-align:left}
      .card-front>header>div{display:flex;height:100%;flex-direction:column;justify-content:center;transform:translateY(-.75mm)}
      .card-front>header h1{font-size:8pt}
      .card-front>header p{font-size:3.5pt;margin-top:.4mm;letter-spacing:.1em}
      .card-front>header .reference{position:absolute;right:2.5mm}
      .card-brand{height:12.5mm;padding:1.5mm 2mm 0}
      .card-brand img{max-width:36mm;max-height:10mm}
      .reference{max-width:22mm;font-size:4pt;overflow-wrap:anywhere}
      .card-front>.body{height:51mm;grid-template-columns:18mm minmax(0,1fr);grid-template-areas:"photo details" "bottom bottom";grid-template-rows:auto auto;align-content:space-between;gap:1mm;padding:1.5mm 2.5mm}
      .body>.portrait{grid-area:photo;width:18mm;height:27mm;border-width:.5mm;border-radius:1mm}
      .portrait-empty{font-size:5pt}
      .details{grid-area:details}
      .staff-name{font-size:7.5pt;margin-bottom:.5mm}
      .staff-role{font-size:4.2pt;margin-bottom:1.2mm}
      dl{grid-template-columns:13mm minmax(0,1fr);gap:.8mm .5mm}
      dt{font-size:4.1pt}
      dd{font-size:4.2pt;line-height:1.2}
      .card-bottom{grid-area:bottom;display:grid;grid-template-columns:minmax(0,1fr) 15mm;align-items:start;gap:1.5mm;min-height:0;padding:1.5mm;border:1px solid #f0c4c6;border-radius:1.5mm;background:#fff}
      .card-meta{grid-template-columns:13mm minmax(0,1fr);align-content:start;align-self:start;gap:.8mm .5mm}
      .qr-wrap{justify-self:end;align-self:start}
      .qr{width:15mm;height:15mm;padding:.5mm;border-radius:1mm}
      .qr-label{font-size:3.5pt;margin-top:.5mm}
      .footer{margin:auto 2.5mm 2mm;padding-top:1mm;border-color:#f0c4c6;font-size:3.8pt;line-height:1.25}
      .back-header{height:13mm;min-height:0;padding:2mm 2.5mm}
      .back-header h1{font-size:8pt}
      .back-header p{font-size:3.8pt;margin-top:.7mm}
      .back-card{display:flex;flex-direction:column}
      .terms{height:53mm;flex:none;grid-template-columns:1fr;align-content:start;gap:1.5mm;padding:2.5mm}
      .terms p{font-size:5.2pt;line-height:1.25}
      .terms b{margin-right:.5mm}
      .back-contact{height:14mm;grid-template-columns:1fr 1fr;grid-template-rows:auto auto;gap:1mm;margin:0 2.5mm 1mm;padding-top:1mm;border-color:#f0c4c6}
      .contact-details,.signature-block,.issue-details{gap:.4mm;font-size:4pt;line-height:1.15}
      .contact-details strong,.signature-block strong{font-size:4pt}
      .signature-line{width:20mm;margin-bottom:.3mm;background:#c9141d}
      .issue-details{text-align:left}
      .issue-details strong{font-size:4pt}
      .actions{display:none}
    }`;
  const authorityContent = isAuthorityLetter
    ? `<article class="authority-letter">
        <header class="authority-header">
          <div><p class="authority-brand">${escapeHtml(organizationTradeName)}</p><p class="authority-subtitle">${escapeHtml(organizationLegalName)} · OFFICIAL REPORTER AUTHORIZATION</p></div>
          <div class="authority-qr"><img src="${qrImage}" alt="Scan to verify authority letter"><span>SCAN TO VERIFY</span></div>
        </header>
        <section class="authority-title">
          <h1>LETTER OF AUTHORITY</h1>
          <p>Reference: <strong>${escapeHtml(credential.reference_code)}</strong></p>
        </section>
        <p class="authority-alert${credential.status === "active" ? " authority-active" : ""}">${escapeHtml(authorityStatusLabel)}</p>
        <p class="authority-date">Issued: <strong>${issuedDate}</strong></p>
        <p>To whom it may concern,</p>
        <p><strong>${escapeHtml(organizationLegalName)}</strong>${organizationEntityType ? `, a ${escapeHtml(organizationEntityType)}` : ""} confirms that <strong>${escapeHtml(credential.name || credential.name_snapshot)}</strong>${credential.reporter_code_snapshot ? ` (Reporter ID <strong>${escapeHtml(credential.reporter_code_snapshot)}</strong>)` : ""} is ${escapeHtml(authorityDescription)} to carry out reporting duties on behalf of ${escapeHtml(organizationTradeName)}, subject to the applicable Reporter job agreement and the limits below.</p>
        <p class="authority-organization">${escapeHtml(organizationAddress)}${organizationRegistrationNumber ? ` · Registration: ${escapeHtml(organizationRegistrationNumber)}` : ""}${organizationPhone ? ` · ${escapeHtml(organizationPhone)}` : ""}${organizationEmail ? ` · ${escapeHtml(organizationEmail)}` : ""}${organizationWebsite ? ` · ${escapeHtml(organizationWebsite)}` : ""}</p>
        <section class="authority-scope">
          <h2>ASSIGNED COVERAGE</h2>
          <dl>
            <dt>Coverage area</dt><dd>${escapeHtml(scope.coverage_area_name || "Not separately specified")}</dd>
            <dt>City</dt><dd>${escapeHtml(scope.city_name || cardDetails.coverageArea || "Not recorded")}</dd>
            <dt>District</dt><dd>${escapeHtml(cardDetails.district || "Not recorded")}</dd>
            <dt>RTO code</dt><dd>${escapeHtml(cardDetails.rtoCode || "Not recorded")}</dd>
            <dt>State</dt><dd>${escapeHtml(cardDetails.state || scope.state_name || "Not recorded")}</dd>
            <dt>Reporter position</dt><dd>${escapeHtml(scope.reporter_position || scope.reporter_type || scope.reporter_designation || scope.designation || "Reporter")}</dd>
            <dt>Agreement version on record</dt><dd>${escapeHtml(credential.service_agreement_version_snapshot || credential.service_agreement_version || "Not recorded")}</dd>
          </dl>
        </section>
        <p>This authority is valid from <strong>${validFrom}</strong> through <strong>${validUntil}</strong>, only while its status is active, and may be withdrawn or superseded by CHOWK NEWSROOM. It is not government accreditation, does not grant police, administrative or legal powers, and does not confer any special privilege.</p>
        <p>The holder must not seek or accept money, gifts or favours in exchange for coverage. Report any such request to the newsroom. Return this letter on request or when the engagement ends.</p>
        <p>Verify the current status by scanning the QR code. This letter is not proof of identity; confirm the holder’s identity using an independently verified newsroom contact channel.</p>
        <section class="authority-signature">
          <div><span class="authority-signature-line"></span><strong>${escapeHtml(credential.authorized_signer_name || "—")}</strong><span>${escapeHtml(credential.authorized_signer_designation || "Authorized signatory")}</span></div>
          <div class="authority-office"><strong>${escapeHtml(organizationTradeName)}</strong><span>${escapeHtml(credential.return_address || organizationAddress || "—")}</span></div>
        </section>
      </article>`
    : "";
  const backCard = isAuthorityLetter ? "" : `<article class="card back-card">
      <header class="back-header"><div><h1>Terms of this card</h1><p>${escapeHtml(cardDetails.companyName || "CHOWK NEWSROOM")}</p></div><strong class="reference">${escapeHtml(credential.reference_code)}</strong></header>
      <section class="terms">
        <p><b>1.</b> This card is issued to the person named on the front for news gathering only within the assigned area.</p>
        <p><b>2.</b> This is not government accreditation. It grants no police, administrative or legal powers, and no special privilege.</p>
        <p><b>3.</b> Chowk News does not sell coverage. Never ask for money, gifts or favours. Report such requests using the newsroom contact below.</p>
        <p><b>4.</b> The card is valid only while its status is Active. Scan the QR code on the front to check its current status.</p>
        <p><b>5.</b> Return the card on request or when the engagement ends. Misuse may lead to appropriate action.</p>
        <p><b>6.</b> If found, return it to the address or contact Chowk News using the details below.</p>
      </section>
      <section class="back-contact">
        <div class="contact-details">
          <strong>RETURN / NEWSROOM CONTACT</strong>
          <span>${escapeHtml(cardDetails.companyAddress || "Organization address not verified")}</span>
          <span>${escapeHtml(cardDetails.companyPhone || "Phone not available")}${cardDetails.companyEmail ? ` · ${escapeHtml(cardDetails.companyEmail)}` : ""}</span>
          ${cardDetails.companyLegalName ? `<span>${escapeHtml(cardDetails.companyLegalName)}${cardDetails.companyEntityType ? ` · ${escapeHtml(cardDetails.companyEntityType)}` : ""}${cardDetails.companyRegistrationNumber ? ` · Reg. ${escapeHtml(cardDetails.companyRegistrationNumber)}` : ""}${cardDetails.companyWebsite ? ` · ${escapeHtml(cardDetails.companyWebsite)}` : ""}</span>` : ""}
        </div>
        <div class="signature-block"><span class="signature-line"></span><strong>Authorised signatory</strong><span>${signatoryName} · ${signatoryDesignation}</span></div>
        <div class="issue-details"><strong>Card no. ${escapeHtml(credential.reference_code)}</strong><span>Issued ${issuedDate}</span></div>
      </section>
    </article>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CHOWK credential ${escapeHtml(credential.reference_code)}</title>
    <style>
      *{box-sizing:border-box}body{margin:0;padding:32px;background:#eef1f5;color:#18253d;font:14px Arial,sans-serif}
      .card{width:min(360px,100%);height:auto;min-height:0;aspect-ratio:54/85.6;margin:24px auto;overflow:hidden;border:2px solid #c9141d;border-radius:16px;background:#fff;box-shadow:0 18px 48px #14233b20}
      .topline{height:8px;background:#c9141d}
      header{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:14px 16px;background:#12213a;color:#fff}
      .card>header,.back-header{background:#c9141d;color:#fff}
      h1{margin:0;font-size:18px;letter-spacing:.045em}header p{margin:5px 0 0;color:#d4dbe6;font-size:9px;font-weight:700;letter-spacing:.12em}
      .reference{max-width:145px;font-size:9px;font-weight:700;letter-spacing:.04em;text-align:right;overflow-wrap:anywhere}
      .card-front{display:flex;flex-direction:column}
      .card-front>header{position:relative;height:60px;flex-shrink:0;padding:8px 14px;justify-content:flex-start;text-align:left}
      .card-front>header>div{display:flex;height:100%;flex-direction:column;justify-content:center;transform:translateY(-4px)}
      .card-front>header .reference{position:absolute;right:14px}
      .card-front>header p{margin:3px 0 0;color:#fff;font-size:8px;letter-spacing:.1em}
      .card-brand{display:flex;justify-content:center;align-items:center;height:100px;padding:10px 12px 0;background:#fff}
      .card-brand img{display:block;width:260px;max-width:100%;height:auto;max-height:86px;object-fit:contain}
      .card-front>.body{display:grid;flex:1;grid-template-columns:110px minmax(0,1fr);grid-template-areas:"photo details" "bottom bottom";grid-template-rows:auto auto;align-content:start;align-items:stretch;gap:12px;padding:14px}
      .body>.portrait{grid-area:photo;display:block;width:110px;height:135px;object-fit:cover;border:3px solid #c9141d;border-radius:10px;background:#f4f5f7}
      .portrait-empty{display:grid;place-items:center;color:#8b96a8;font-size:13px;font-weight:800;letter-spacing:.08em}
      .details{grid-area:details;min-width:0}.staff-name{margin:0 0 4px;color:#17233a;font-size:18px;font-weight:800}
      .staff-role{margin:0 0 9px;color:#c9141d;font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:.06em}
      dl{display:grid;grid-template-columns:66px minmax(0,1fr);gap:6px 6px;margin:0}
      dt{color:#68758a;font-size:8px}dd{margin:0;overflow-wrap:anywhere;font-size:8px;line-height:1.25;font-weight:700}
      .card-bottom{grid-area:bottom;display:grid;grid-template-columns:minmax(0,1fr) 82px;align-items:start;gap:12px;min-height:160px;padding:14px;border:1px solid #f0c4c6;border-radius:10px;background:#fff}
      .card-meta{grid-template-columns:92px minmax(0,1fr);align-content:start;align-self:start;gap:8px}
      .qr-wrap{justify-self:end;align-self:start;text-align:center}.qr{width:82px;height:82px;padding:5px;border:1px solid #e1e6ed;border-radius:8px}
      .qr-label{margin:5px 0 0;color:#68758a;font-size:8px;font-weight:700;letter-spacing:.08em}
      .footer{margin:auto 14px 14px;padding-top:9px;border-top:1px solid #f0c4c6;color:#68758a;font-size:8px;line-height:1.4}
      .back-header{min-height:68px}.back-header h1{font-size:16px}.back-header p{margin-top:4px}
      .back-card{display:flex;flex-direction:column}
      .terms{display:grid;grid-template-columns:1fr;gap:9px;padding:16px 18px 10px}
      .back-card .terms{flex:1;align-content:space-evenly}
      .terms p{margin:0;color:#354258;font-size:10px;line-height:1.35}.terms b{color:#c9141d;margin-right:3px}
      .back-contact{display:grid;grid-template-columns:1fr 1fr;gap:12px;align-items:end;margin:0 18px 14px;padding-top:10px;border-top:1px solid #f0c4c6}
      .contact-details,.signature-block,.issue-details{display:grid;gap:4px;min-width:0;color:#526078;font-size:9px;line-height:1.3}
      .contact-details{grid-column:1/-1}
      .contact-details strong,.signature-block strong{color:#18253d;font-size:8px;letter-spacing:.04em}
      .contact-details span,.signature-block span,.issue-details span{overflow-wrap:anywhere}
      .signature-line{width:125px;height:1px;margin-bottom:3px;background:#c9141d}
      .issue-details{text-align:right;white-space:normal}.issue-details strong{color:#18253d;font-size:9px}
      .authority-letter{width:min(820px,100%);min-height:920px;margin:24px auto;padding:52px 60px;background:#fff;border:1px solid #dfe4ec;border-top:8px solid #ef6b2e;box-shadow:0 18px 48px #14233b20;font-size:14px;line-height:1.7}
      .authority-header{display:flex;justify-content:space-between;align-items:center;padding:0 0 18px;border-bottom:2px solid #e8ebf0;background:#fff;color:#18253d}
      .authority-brand{margin:0;color:#12213a;font-size:22px;font-weight:800;letter-spacing:.04em}
      .authority-subtitle{margin:3px 0 0;color:#68758a;font-size:10px;font-weight:700;letter-spacing:.14em}
      .authority-qr{display:grid;justify-items:center;gap:4px}.authority-qr img{width:88px;height:88px;padding:4px;border:1px solid #e1e6ed;border-radius:6px}.authority-qr span{font-size:8px;font-weight:700;letter-spacing:.08em;color:#68758a}
      .authority-title{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin-top:28px}
      .authority-title h1{color:#12213a;font-size:20px;letter-spacing:.06em}.authority-title p,.authority-date{color:#526078;font-size:11px}
      .authority-alert{margin:18px 0;padding:10px 12px;border-left:4px solid #df5f28;background:#fff3ec;color:#9a3914;font-size:11px;font-weight:800;letter-spacing:.04em}
      .authority-active{border-color:#238253;background:#eef8f1;color:#17633f}
      .authority-organization{color:#526078;font-size:10px;overflow-wrap:anywhere}
      .authority-scope{margin:20px 0;padding:16px 18px;border:1px solid #dfe4ec;border-radius:8px;background:#f8f9fb}
      .authority-scope h2{margin:0 0 10px;color:#df5f28;font-size:11px;letter-spacing:.1em}
      .authority-scope dl{grid-template-columns:145px 1fr;gap:8px 14px}.authority-scope dt{font-size:12px}.authority-scope dd{font-size:12px}
      .authority-signature{display:grid;grid-template-columns:1fr 1fr;gap:36px;margin-top:44px}
      .authority-signature>div{display:grid;align-content:start;gap:3px;color:#526078;font-size:11px}
      .authority-signature strong{color:#18253d}.authority-signature-line{width:220px;max-width:100%;height:1px;margin:0 0 7px;background:#526078}
      .authority-office{padding-top:8px}
      .actions{display:flex;justify-content:center;margin:18px auto}.actions button{padding:12px 18px;border:0;border-radius:8px;background:#ed6b2e;color:#fff;font-weight:700;cursor:pointer}
      @media screen and (max-width:640px){body{padding:10px}.card{width:min(360px,calc(100vw - 20px));margin:10px auto}.card-front>.body{grid-template-columns:88px minmax(0,1fr);gap:10px;padding:12px}.body>.portrait{width:88px;height:108px}.card-bottom{min-height:145px;gap:8px;padding:10px}.card-meta{grid-template-columns:82px minmax(0,1fr);gap:8px 5px}.staff-name{font-size:16px}header{padding:13px 14px}.reference{max-width:125px}}
      ${isAuthorityLetter ? `@media screen and (max-width:640px){.authority-letter{min-height:0;margin:10px auto;padding:24px 20px}.authority-title{display:block}.authority-title p{margin-bottom:0}.authority-scope dl{grid-template-columns:110px 1fr}.authority-signature{grid-template-columns:1fr;gap:24px}}
      @page{size:A4;margin:16mm}@media print{body{padding:0;background:#fff}.authority-letter{width:100%;min-height:0;margin:0;padding:0;border:0;border-top:5px solid #ef6b2e;box-shadow:none;font-size:10pt;line-height:1.55;print-color-adjust:exact;-webkit-print-color-adjust:exact}.authority-header{padding-bottom:10px}.authority-brand{font-size:18pt}.authority-subtitle{font-size:8pt}.authority-qr img{width:22mm;height:22mm}.authority-title{margin-top:18px}.authority-title h1{font-size:15pt}.authority-title p,.authority-date{font-size:8pt}.authority-alert{margin:12px 0;padding:7px 9px;font-size:8pt}.authority-scope{margin:14px 0;padding:10px 12px}.authority-scope h2{font-size:8pt}.authority-scope dl{grid-template-columns:36mm 1fr;gap:5px 10px}.authority-scope dt,.authority-scope dd{font-size:9pt}.authority-signature{margin-top:34px}.authority-signature>div{font-size:8pt}.actions{display:none}}`
        : printStyles}
      ${isAuthorityLetter ? "" : `@media print{.card-front{break-after:page;page-break-after:always}.back-card{break-after:auto;page-break-after:auto}.back-header{height:13mm;min-height:0;padding:2mm 2.5mm}.back-header h1{font-size:8pt}.back-header p{font-size:3.8pt}.terms{height:53mm;grid-template-columns:1fr;gap:1.5mm;padding:2.5mm}.terms p{font-size:5.2pt;line-height:1.25}.terms b{margin-right:.5mm}.back-contact{height:14mm;grid-template-columns:1fr 1fr;grid-template-rows:auto auto;gap:1mm;margin:0 2.5mm 1mm;padding-top:1mm}.contact-details,.signature-block,.issue-details{gap:.4mm;font-size:4pt;line-height:1.15}.contact-details strong,.signature-block strong{font-size:4pt}.signature-line{width:20mm;margin-bottom:.3mm}.issue-details{text-align:left}.issue-details strong{font-size:4pt}}`}
    </style></head><body>${isAuthorityLetter ? authorityContent : `<article class="card card-front">
      <div class="topline"></div>
      <header><div><h1>PRESS</h1><p>OFFICIAL STAFF ID CARD</p></div><strong class="reference">${escapeHtml(credential.reference_code)}</strong></header>
      <div class="card-brand"><img src="${credentialCardLogo}" alt="CHOWK News logo"></div>
      <section class="body">${photo}<div class="details">
        <h2 class="staff-name">${escapeHtml(credential.name || credential.name_snapshot)}</h2>
        <p class="staff-role">${escapeHtml(String(credential.role || credential.role_snapshot).replaceAll("_", " "))}${scope.reporter_position || scope.reporter_type || scope.reporter_designation || scope.designation ? ` · ${escapeHtml(scope.reporter_position || scope.reporter_type || scope.reporter_designation || scope.designation)}` : ""}</p>
        <dl>
          <dt>Reporter ID</dt><dd>${escapeHtml(credential.reporter_code || credential.reporter_code_snapshot || "—")}</dd>
          <dt>Area / city</dt><dd>${escapeHtml(cardDetails.coverageArea || "—")}</dd>
          <dt>District / RTO</dt><dd>${escapeHtml([cardDetails.district, cardDetails.rtoCode].filter(Boolean).join(" · ") || "—")}</dd>
          <dt>State</dt><dd>${escapeHtml(cardDetails.state || scope.state_name || "—")}</dd>
        </dl></div><div class="card-bottom"><dl class="card-meta">
          <dt>Member since</dt><dd>${escapeHtml(cardDetails.memberSince || "—")}</dd>
          <dt>Valid</dt><dd>${validFrom} – ${validUntil}</dd>
          <dt>Status</dt><dd>${escapeHtml(String(credential.status).replaceAll("_", " "))}</dd>
        </dl><div class="qr-wrap"><img class="qr" src="${qrImage}" alt="Credential verification QR code"><p class="qr-label">SCAN TO VERIFY</p></div></div></section>
      <p class="footer">Credential status: ${escapeHtml(String(credential.status).replaceAll("_", " "))} · Issued by ${issuer}. Scan the QR code to verify current status; this ID card does not by itself establish the holder’s identity.</p>
    </article>${backCard}`}<div class="actions"><button type="button" onclick="window.print()">Print / Save ${isAuthorityLetter ? "Authority Letter" : "Both Sides"}</button></div></body></html>`;
}

async function renderVerifiedCredentialPrintPage(credential, request, token) {
  const verification = await supabaseRequest("/rest/v1/rpc/chowk_verify_staff_credential", {
    method: "POST",
    token,
    body: { verification_code: credential.verification_token }
  });
  if (!verification.response.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(verification.payload, "Credential status could not be verified for printing.")),
      { statusCode: verification.response.status }
    );
  }
  if (!verification.payload) {
    throw Object.assign(new Error("Credential verification record was not found."), { statusCode: 404 });
  }
  return credentialPrintPage({
    ...credential,
    status: verification.payload.status,
    scope: verification.payload.scope || credential.scope || credential.scope_snapshot
  }, request, token);
}

async function credentialEffectiveStatuses(credentials, token) {
  if (!Array.isArray(credentials) || !credentials.length) return [];
  const verified = await Promise.all(credentials.map(async (credential) => {
    if (!credential?.verification_token) return credential;
    try {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_verify_staff_credential", {
        method: "POST",
        token,
        body: { verification_code: credential.verification_token }
      });
      if (result.response.ok && result.payload?.status) {
        return { ...credential, effective_status: result.payload.status };
      }
    } catch (error) {
      console.error("Effective credential status could not be resolved:", error instanceof Error ? error.message : "Status unavailable");
    }
    return { ...credential, effective_status: credential.status };
  }));
  return verified;
}

function supabaseConfig() {
  const url = process.env.SUPABASE_URL?.trim().replace(/\/+$/, "");
  const key = (
    process.env.SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    ""
  ).trim();
  if (!url || !key) throw new Error("Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in the local environment.");
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new Error("SUPABASE_URL must use HTTPS outside localhost.");
  }
  return { url, key };
}

async function supabaseRequest(endpoint, options = {}) {
  const { url, key } = supabaseConfig();
  const auditContext = requestContext.getStore();
  if (endpoint.startsWith("/rest/v1/")) {
    const result = await prismaPostgrestRequest(endpoint, options, {
      url,
      apiKey: key,
      requestContext: auditContext || {}
    });
    const text = await result.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`Prisma returned an invalid response (HTTP ${result.status}).`);
      }
    }
    return { response: result, payload };
  }
  const headers = {
    apikey: key,
    Authorization: `Bearer ${options.token || key}`,
    Accept: "application/json",
    ...(auditContext ? {
      "X-Chowk-Request-Id": auditContext.requestId,
      "X-Chowk-Client-IP": auditContext.ipAddress,
      "X-Chowk-User-Agent": auditContext.userAgent
    } : {}),
    ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
    ...(options.prefer ? { Prefer: options.prefer } : {})
  };
  const result = await fetch(`${url}${endpoint}`, {
    method: options.method || "GET",
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const text = await result.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`Supabase returned an invalid response (HTTP ${result.status}).`);
    }
  }
  return { response: result, payload };
}

async function supabaseRequestAll(endpoint, options = {}, pageSize = 500) {
  const rows = [];
  let offset = 0;
  let lastResult;
  const separator = endpoint.includes("?") ? "&" : "?";
  const prefer = [options.prefer, "count=exact"].filter(Boolean).join(",");

  while (true) {
    const result = await supabaseRequest(
      `${endpoint}${separator}limit=${pageSize}&offset=${offset}`,
      { ...options, prefer }
    );
    if (!result.response.ok) return result;
    if (!Array.isArray(result.payload)) {
      throw new Error("Supabase returned an unexpected response while loading paginated records.");
    }
    lastResult = result;
    rows.push(...result.payload);

    const rangeTotal = result.response.headers.get("content-range")?.split("/").at(-1);
    const total = rangeTotal && rangeTotal !== "*" ? Number(rangeTotal) : null;
    if (Number.isSafeInteger(total) && rows.length >= total) break;
    if (!result.payload.length) {
      if (Number.isSafeInteger(total) && rows.length < total) {
        throw new Error("Supabase records changed while loading pages. Refresh and try again.");
      }
      break;
    }
    if (total === null && result.payload.length < pageSize) break;
    offset += result.payload.length;
  }

  return { ...lastResult, payload: rows };
}

function chunksOf(values, size) {
  const chunks = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

async function deleteSupabaseAuthUser(userId) {
  const { url } = supabaseConfig();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceRoleKey) {
    throw Object.assign(
      new Error("User deletion is not configured. Set SUPABASE_SERVICE_ROLE_KEY in the server environment."),
      { statusCode: 503 }
    );
  }
  const result = await fetch(`${url}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const text = await result.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw Object.assign(
        new Error(`Supabase Auth returned an invalid response (HTTP ${result.status}).`),
        { statusCode: result.status }
      );
    }
  }

  if (!result.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(payload, "The Supabase login account could not be deleted.")),
      { statusCode: result.status }
    );
  }
}

async function inviteSupabaseUser(email, requestedRole, redirectTo, accountKind = "staff") {
    const { url } = supabaseConfig();
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
    if (!serviceRoleKey) {
      throw Object.assign(
        new Error("Account invitations require SUPABASE_SERVICE_ROLE_KEY in the server environment."),
        { statusCode: 503 }
      );
    }
    const endpoint = new URL("/auth/v1/invite", url);
    endpoint.searchParams.set("redirect_to", redirectTo);
    const result = await fetch(endpoint, {
      method: "POST",
      headers: {
        apikey: serviceRoleKey,
        Authorization: `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify({
        email,
        data: accountKind === "employee"
          ? { account_type: "employee_invitation", requested_employee_role: requestedRole }
          : { account_type: "staff_invitation", requested_staff_role: requestedRole }
      }),
      signal: AbortSignal.timeout(apiTimeoutMs),
      cache: "no-store"
    });
    const text = await result.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        throw Object.assign(
          new Error(`Supabase Auth returned an invalid response (HTTP ${result.status}).`),
          { statusCode: result.status }
        );
      }
    }
    if (!result.ok || typeof (payload?.user?.id || payload?.id) !== "string") {
      throw Object.assign(
        new Error(apiErrorMessage(payload, "The staff invitation could not be sent.")),
        { statusCode: result.status || 502 }
      );
    }
    return payload.user || payload;
  }

async function uploadStaffProfilePhoto(body, userId, token) {
    if (typeof body.mime_type !== "string"
        || !["image/jpeg", "image/png"].includes(body.mime_type)
        || typeof body.file_base64 !== "string"
        || body.file_base64.length > Math.ceil(5 * 1024 * 1024 / 3) * 4 + 4
        || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.file_base64)) {
      throw Object.assign(new Error("Choose a JPG or PNG profile photo no larger than 5 MB."), { statusCode: 400 });
    }
    const file = Buffer.from(body.file_base64, "base64");
    const isJpeg = file.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    const isPng = file.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (!file.length || file.length > 5 * 1024 * 1024
        || (body.mime_type === "image/jpeg" && !isJpeg)
        || (body.mime_type === "image/png" && !isPng)) {
      throw Object.assign(new Error("The profile photo contents do not match its file type."), { statusCode: 400 });
    }
    const extension = body.mime_type === "image/jpeg" ? "jpg" : "png";
    const objectPath = `staff/${userId}/profile/${randomUUID()}.${extension}`;
    const { url, key } = supabaseConfig();
    const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
    const result = await fetch(`${url}/storage/v1/object/chowk-staff-profiles/${encodedPath}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `****** || key}`,
        "Content-Type": body.mime_type,
        "x-upsert": "false"
      },
      body: file,
      signal: AbortSignal.timeout(apiTimeoutMs),
      cache: "no-store"
    });
    const payload = await result.json().catch(() => ({}));
    if (!result.ok) {
      throw Object.assign(
        new Error(apiErrorMessage(payload, "The staff profile photo could not be uploaded.")),
        { statusCode: result.status }
      );
    }
    return objectPath;
  }

async function signedStaffProfilePhotoUrl(objectPath, userId, token) {
    if (typeof objectPath !== "string"
        || !objectPath.startsWith(`staff/${userId}/profile/`)
        || !/^staff\/[0-9a-f-]{36}\/profile\/[0-9a-f-]{36}\.(jpg|png)$/.test(objectPath)) {
      throw new Error("The staff profile photo reference is invalid.");
    }
    const { url, key } = supabaseConfig();
    const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
    const result = await fetch(`${url}/storage/v1/object/sign/chowk-staff-profiles/${encodedPath}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `****** || key}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ expiresIn: 300 }),
      signal: AbortSignal.timeout(apiTimeoutMs),
      cache: "no-store"
    });
    const payload = await result.json().catch(() => ({}));
    if (!result.ok || typeof payload.signedURL !== "string") {
      throw new Error(apiErrorMessage(payload, "The staff profile photo could not be authorized for preview."));
    }
    return /^https?:\/\//i.test(payload.signedURL)
      ? payload.signedURL
      : `${url}/storage/v1${payload.signedURL.startsWith("/") ? "" : "/"}${payload.signedURL}`;
  }
async function signedMediaUrl(value, token) {
  if (typeof value !== "string"
      || !/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(?:jpg|png|webp|avif|mp4|webm|mp3|m4a|ogg|wav)$/.test(value)) {
    return value;
  }
  const { url, key } = supabaseConfig();
  const encodedPath = value.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/sign/chowk-newsroom/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token || key}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ expiresIn: 3600 }),
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || typeof payload.signedURL !== "string") {
    throw new Error(apiErrorMessage(payload, "A newsroom media file could not be authorized."));
  }
  if (/^https?:\/\//i.test(payload.signedURL)) return payload.signedURL;
  return `${url}/storage/v1${payload.signedURL.startsWith("/") ? "" : "/"}${payload.signedURL}`;
}

async function signArticleMedia(article, token, publicResponse = false) {
  const fields = ["image_url", "video_url", "audio_url", "thumbnail_url"];
  const values = await Promise.all(fields.map((field) => signedMediaUrl(article[field], token)));
  fields.forEach((field, index) => {
    article[`${field}_display_url`] = values[index];
    if (publicResponse) article[field] = values[index];
  });
  return article;
}

async function signArticlesMedia(articles, token, publicResponse = false) {
  return Promise.all(articles.map((article) => signArticleMedia(article, token, publicResponse)));
}

function apiErrorMessage(payload, fallback) {
  return payload?.msg || payload?.message || payload?.error_description ||
    payload?.error || fallback;
}

function databaseErrorReference(payload) {
  const code = payload?.database_code || payload?.code;
  if (typeof code !== "string" || !/^[A-Z0-9]{5}$/.test(code)) return "";
  const constraint = payload?.database_constraint;
  const safeConstraint = typeof constraint === "string"
      && /^[a-z_][a-z0-9_]{0,62}$/i.test(constraint)
    ? `, constraint: ${constraint}`
    : "";
  return ` (error code: ${code}${safeConstraint})`;
}

function dedupeReporterNotifications(notifications) {
  const seen = new Set();
  return notifications.filter((notification) => {
    const title = String(notification.title || "").trim().toLowerCase();
    const message = String(notification.message || "").trim().replace(/\s+/g, " ").toLowerCase();
    const key = `${title}\u0000${message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function validateReporterPositionRecord(record, isCreate) {
  if (isCreate || record.name !== undefined) {
    if (typeof record.name !== "string" || record.name.trim().length < 2 || record.name.trim().length > 80) {
      return "Reporter position must contain between 2 and 80 characters.";
    }
    record.name = record.name.trim();
  }
  if (!isCreate && record.position_code !== undefined) {
    return "A reporter position code cannot be changed after creation because it is embedded in Reporter IDs.";
  }
  if (isCreate || record.position_code !== undefined) {
    if (typeof record.position_code !== "string" || !/^\d{2}$/.test(record.position_code.trim())) {
      return "Reporter ID position code must contain exactly 2 digits.";
    }
    record.position_code = record.position_code.trim();
  }
  if (record.description !== undefined) {
    if (typeof record.description !== "string" || record.description.trim().length > 300) {
      return "Reporter position description must be 300 characters or fewer.";
    }
    record.description = record.description.trim();
  }
  if (record.is_active !== undefined && typeof record.is_active !== "boolean") {
    return "Choose whether this reporter position is active.";
  }
  return null;
}

function getCookie(request, name) {
  const cookieHeader = request.headers.cookie || "";
  const cookie = cookieHeader.split(";").map((item) => item.trim())
    .find((item) => item.startsWith(`${name}=`));
  if (!cookie) return "";
  try {
    return decodeURIComponent(cookie.slice(name.length + 1));
  } catch {
    return "";
  }
}

function setSessionCookies(response, name, token, refreshToken) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    [
      `${name}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionMaxAge}${secure}`,
      `${name}_refresh=${encodeURIComponent(refreshToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}`
    ]
  );
}

function clearSessionCookies(response, name) {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  response.setHeader(
    "Set-Cookie",
    [
      `${name}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`,
      `${name}_refresh=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`
    ]
  );
}

async function getIdentity(token, { requireConfirmedEmail = false } = {}) {
  const { response, payload } = await supabaseRequest("/auth/v1/user", { token });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error(apiErrorMessage(payload, `Supabase Auth returned HTTP ${response.status}.`));
  if (typeof payload?.id !== "string") return null;
  rememberVerifiedToken(token, payload);
  if (requireConfirmedEmail && !payload.email_confirmed_at && !payload.confirmed_at) return null;

  const query = new URLSearchParams({
    select: "id,full_name,phone,role,created_at",
    id: `eq.${payload.id}`,
    limit: "1"
  });
  const profile = await supabaseRequest(`/rest/v1/profiles?${query}`, { token });
  if (!profile.response.ok || !Array.isArray(profile.payload) || !profile.payload[0]) {
    throw new Error(apiErrorMessage(profile.payload, "The Supabase profile is missing. Apply the Chowk schema migration."));
  }
  return {
    ...profile.payload[0],
    email: payload.email,
    name: profile.payload[0].full_name || payload.user_metadata?.full_name || payload.email
  };
}

async function getSession(request, response, cookieName) {
  const token = getCookie(request, cookieName);
  if (token) {
    const identity = await getIdentity(token);
    if (identity) return { identity, token };
  }
  const refreshToken = getCookie(request, `${cookieName}_refresh`);
  if (!refreshToken) return null;
  const refreshed = await supabaseRequest("/auth/v1/token?grant_type=refresh_token", {
    method: "POST",
    body: { refresh_token: refreshToken }
  });
  if (!refreshed.response.ok || !refreshed.payload?.access_token || !refreshed.payload?.refresh_token) {
    clearSessionCookies(response, cookieName);
    return null;
  }
  const identity = await getIdentity(refreshed.payload.access_token);
  if (!identity) {
    clearSessionCookies(response, cookieName);
    return null;
  }
  setSessionCookies(response, cookieName, refreshed.payload.access_token, refreshed.payload.refresh_token);
  return { identity, token: refreshed.payload.access_token };
}

async function hasHrConsoleAccess(token) {
  const result = await supabaseRequest("/rest/v1/rpc/chowk_user_has_permission", {
    method: "POST",
    token,
    body: { target_permission: "hr.console.access" }
  });
  return result.response.ok && result.payload === true;
}

async function hasOrganizationAdminAccess(token) {
  const permissions = [
    "hr.console.access",
    "newsroom.articles.read",
    "newsroom.articles.create",
    "newsroom.articles.edit",
    "newsroom.articles.review",
    "newsroom.articles.publish",
    "newsroom.categories.manage",
    "newsroom.comments.moderate",
    "newsroom.reports.manage",
    "newsroom.media.manage",
    "newsroom.locations.manage",
    "newsroom.people.manage",
    "reporters.manage",
    "reporters.applications.review",
    "people.directory.read",
    "organization.workflows.approve"
  ];
  const result = await supabaseRequest("/rest/v1/rpc/chowk_org_my_permissions", {
    method: "POST", token, body: {}
  });
  return result.response.ok
    && Array.isArray(result.payload)
    && result.payload.some((permission) => permissions.includes(permission));
}

async function userHasOrganizationPermission(token, permission) {
  const result = await supabaseRequest("/rest/v1/rpc/chowk_org_user_has_permission", {
    method: "POST",
    token,
    body: { target_permission: permission }
  });
  return result.response.ok && result.payload === true;
}

async function organizationModuleEnabled(token, moduleKey) {
  const result = await supabaseRequest("/rest/v1/rpc/chowk_org_module_is_enabled", {
    method: "POST",
    token,
    body: { target_module: moduleKey }
  });
  if (!result.response.ok) {
    throw new Error(apiErrorMessage(result.payload, "Organization module configuration could not be verified."));
  }
  return result.payload === true;
}

async function userHasOrganizationCapability(token, permission) {
  const result = await supabaseRequest("/rest/v1/rpc/chowk_org_user_has_capability", {
    method: "POST",
    token,
    body: { target_permission: permission }
  });
  if (!result.response.ok) {
    throw new Error(apiErrorMessage(result.payload, "Organization permissions could not be verified."));
  }
  return result.payload === true;
}

async function userHasActiveReporterAccess(token, userId) {
  const result = await supabaseRequest("/rest/v1/rpc/chowk_user_has_active_reporter_access", {
    method: "POST",
    token,
    body: { target_user: userId }
  });
  if (!result.response.ok) {
    throw new Error(apiErrorMessage(result.payload, "Reporter access could not be verified."));
  }
  return result.payload === true;
}

async function reporterApplicationStatus(token) {
  const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
    method: "POST",
    token
  });
  if (!result.response.ok) {
    throw new Error(apiErrorMessage(result.payload, "Reporter application status could not be verified."));
  }
  return result.payload?.application?.status || null;
}

async function reporterMobileForOtp(token, userId) {
  const status = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
    method: "POST",
    token
  });
  if (!status.response.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(status.payload, "Reporter application status could not be loaded.")),
      { statusCode: status.response.status }
    );
  }
  const application = status.payload?.application;
  if (!application || !["approved", "active"].includes(application.status)) {
    throw Object.assign(
      new Error("Mobile OTP verification is available after your Reporter application is approved."),
      { statusCode: 409 }
    );
  }
  const details = await supabaseRequest(
    `/rest/v1/reporter_application_private_details?select=mobile_number&application_id=eq.${encodeURIComponent(application.id)}&user_id=eq.${encodeURIComponent(userId)}&limit=1`,
    { token }
  );
  if (!details.response.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(details.payload, "Your application mobile number could not be loaded.")),
      { statusCode: details.response.status }
    );
  }
  const phone = reporterAuthPhone(details.payload?.[0]?.mobile_number);
  return { application, phone };
}

async function workspaceRoleForSession(session) {
  if (session.identity.role === "subscriber" || session.identity.role === "reporter") {
    const reporterAccess = await userHasActiveReporterAccess(session.token, session.identity.id);
    if (reporterAccess) return "reporter";
    if (session.identity.role === "reporter") return "subscriber";
  }
  return session.identity.role;
}

async function requireWorkspaceSession(request, response) {
  try {
    const session = await getSession(request, response, userCookie)
      || await getSession(request, response, adminCookie);
    if (!session) {
      clearSessionCookies(response, userCookie);
      sendJson(response, 401, { error: "Sign in to access the newsroom workspace." });
      return null;
    }
    return session;
  } catch (error) {
    console.error("Could not verify newsroom workspace session:", error.message);
    sendJson(response, 503, { error: "Newsroom workspace access is temporarily unavailable." });
    return null;
  }
}

async function requireAdmin(request, response) {
  try {
    const session = await getSession(request, response, adminCookie);
    if (!session) {
      clearSessionCookies(response, adminCookie);
      sendJson(response, 401, { error: "Admin access required." });
      return null;
    }
    if (!["admin", "super_admin"].includes(session.identity.role)
        && !await hasOrganizationAdminAccess(session.token)) {
      clearSessionCookies(response, adminCookie);
      sendJson(response, 401, { error: "An organization permission is required for admin access." });
      return null;
    }
    return session;
  } catch (error) {
    console.error("Could not verify admin session:", error.message);
    sendJson(response, 503, { error: "Admin service is temporarily unavailable." });
    return null;
  }
}

async function requireUser(request, response) {
  try {
    const session = await getSession(request, response, userCookie);
    if (!session) {
      clearSessionCookies(response, userCookie);
      sendJson(response, 401, { error: "Sign in to access your reporter account." });
      return null;
    }
    return session;
  } catch (error) {
    console.error("Could not verify account session:", error.message);
    sendJson(response, 503, { error: "Account service is temporarily unavailable." });
    return null;
  }
}

async function handleLogout(request, response, cookieName) {
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "Cross-origin request rejected." });
    return;
  }
  try {
    const session = await getSession(request, response, cookieName);
    if (session) {
      const result = await supabaseRequest("/auth/v1/logout", {
        method: "POST",
        token: session.token
      });
      if (!result.response.ok && result.response.status !== 401) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Supabase could not revoke the session.")
        });
        return;
      }
    }
    clearSessionCookies(response, cookieName);
    sendJson(response, 200, { success: true });
  } catch (error) {
    console.error("Supabase logout failed:", error.message);
    sendJson(response, 503, { error: "Could not securely sign out. Please try again." });
  }
}

function readRawBody(request, maxBytes = maxRequestBodyBytes) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(request.headers["content-length"]);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
      request.resume();
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    request.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        settled = true;
        reject(Object.assign(new Error("Request body is too large."), { statusCode: 413 }));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!settled) resolve(Buffer.concat(chunks));
    });
    request.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

async function readJsonBody(request, maxBytes = maxRequestBodyBytes) {
  try {
    const text = (await readRawBody(request, maxBytes)).toString("utf8");
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new Error("Request body must be a JSON object.");
    }
    return body;
  } catch (error) {
    if (error.statusCode) throw error;
    throw Object.assign(new Error(error.message === "Request body must be a JSON object."
      ? error.message
      : "Request body must be valid JSON."), { statusCode: 400 });
  }
}

async function handleSupabaseSmsHook(request, response) {
  let rawBody;
  try {
    rawBody = await readRawBody(request, 16 * 1024);
  } catch (error) {
    sendJson(response, error.statusCode || 400, { error: error.message });
    return;
  }

  const secret = process.env.SUPABASE_SEND_SMS_HOOK_SECRET?.trim();
  if (!secret) {
    console.error("Supabase SMS hook is not configured: SUPABASE_SEND_SMS_HOOK_SECRET is missing.");
    sendJson(response, 503, { error: "SMS delivery is not configured." });
    return;
  }
  if (!verifySupabaseSmsHook(rawBody, request.headers, secret)) {
    sendJson(response, 401, { error: "Invalid SMS hook signature." });
    return;
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString("utf8"));
  } catch {
    sendJson(response, 400, { error: "SMS hook payload must be valid JSON." });
    return;
  }
  if (!event || typeof event !== "object" || Array.isArray(event)
      || typeof event.user?.phone !== "string"
      || typeof event.sms?.otp !== "string") {
    sendJson(response, 400, { error: "SMS hook payload is incomplete." });
    return;
  }

  const config = createFast2SmsOtpConfig();
  if (!config) {
    console.error("Supabase SMS hook is not configured: Fast2SMS DLT credentials are incomplete.");
    sendJson(response, 503, { error: "SMS delivery is not configured." });
    return;
  }
  try {
    await sendFast2SmsOtp({
      ...config,
      phone: event.user.phone,
      otp: event.sms.otp
    });
    sendJson(response, 200, {});
  } catch (error) {
    console.error("Supabase SMS hook could not deliver an OTP:", error.message);
    sendJson(response, 502, { error: "SMS delivery failed. Please retry." });
  }
}

async function uploadReporterAgreementPdf(fileBase64, kind, token) {
  if (!["application", "service"].includes(kind)) {
    throw Object.assign(new Error("Choose a valid reporter agreement type."), { statusCode: 400 });
  }
  if (typeof fileBase64 !== "string"
      || fileBase64.length > Math.ceil(8 * 1024 * 1024 / 3) * 4 + 4
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(fileBase64)) {
    throw Object.assign(new Error("Choose a PDF file no larger than 8 MB."), { statusCode: 400 });
  }
  const file = Buffer.from(fileBase64, "base64");
  const pdfEnd = file.lastIndexOf(Buffer.from("%%EOF"));
  if (file.length < 10 || file.length > 8 * 1024 * 1024
      || file.subarray(0, 5).toString("ascii") !== "%PDF-"
      || pdfEnd < Math.max(5, file.length - 2048)) {
    throw Object.assign(new Error("The uploaded file is not a valid PDF document."), { statusCode: 400 });
  }

  const objectPath = `${kind}/${randomUUID()}.pdf`;
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/chowk-reporter-agreements/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/pdf",
      "x-upsert": "false"
    },
    body: file,
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(payload, "The agreement PDF could not be uploaded to Supabase Storage.")),
      { statusCode: result.status }
    );
  }
  return {
    object_path: objectPath,
    document_url: `/api/reporter/agreement-documents/${kind}/${objectPath.split("/")[1]}`,
    sha256: createHash("sha256").update(file).digest("hex")
  };
}

async function uploadReporterAgreementAcceptancePdf(pdf, userId, token) {
  if (!/^[0-9a-f-]{36}$/i.test(userId)
      || !Buffer.isBuffer(pdf)
      || pdf.length < 10
      || pdf.length > 8 * 1024 * 1024
      || pdf.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw Object.assign(new Error("The generated agreement PDF is invalid or too large."), { statusCode: 500 });
  }
  const objectPath = `acceptance/${userId}/${randomUUID()}.pdf`;
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(`${url}/storage/v1/object/chowk-reporter-agreements/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/pdf",
      "x-upsert": "false"
    },
    body: pdf,
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(payload, "The generated reporter agreement could not be saved.")),
      { statusCode: response.status }
    );
  }
  return {
    object_path: objectPath,
    sha256: createHash("sha256").update(pdf).digest("hex")
  };
}

async function uploadReporterApplicationDocument(body, userId, token) {
  const documentTypes = new Set(["profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"]);
  if (!/^[0-9a-f-]{36}$/i.test(userId) || !documentTypes.has(body.document_type)) {
    throw Object.assign(new Error("Choose a valid reporter application document type."), { statusCode: 400 });
  }
  if (typeof body.file_base64 !== "string"
      || body.file_base64.length > Math.ceil(5 * 1024 * 1024 / 3) * 4 + 4
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.file_base64)) {
    throw Object.assign(new Error("Choose a supported JPG, PNG or PDF file no larger than 5 MB."), { statusCode: 400 });
  }
  const file = Buffer.from(body.file_base64, "base64");
  if (!file.length || file.length > 5 * 1024 * 1024) {
    throw Object.assign(new Error("The document must be no larger than 5 MB."), { statusCode: 400 });
  }
  const format = inspectReporterApplicationDocument(body.document_type, file);
  if (!format) {
    const message = body.document_type === "profile_photo"
      ? "The profile photo contents must be a JPG or PNG image."
      : "The document contents must be an actual JPG, PNG or PDF file. Renaming a file does not convert its format.";
    throw Object.assign(new Error(message), { statusCode: 400 });
  }
  const objectPath = `applications/${userId}/${body.document_type}/${randomUUID()}.${format.extension}`;
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/chowk-reporter-applications/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token || key}`,
      "Content-Type": format.mimeType,
      "x-upsert": "false"
    },
    body: file,
    signal: AbortSignal.timeout(Math.max(apiTimeoutMs, 60_000)),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok) {
    throw Object.assign(
      new Error(apiErrorMessage(payload, "The reporter application document could not be uploaded.")),
      { statusCode: result.status }
    );
  }
  return {
    document_type: body.document_type,
    storage_path: objectPath,
    mime_type: format.mimeType,
    sha256: createHash("sha256").update(file).digest("hex")
  };
}

async function reporterAgreementContext(session, requested = {}) {
  let stateId = requested.stateId;
  let rtoId = requested.rtoId;
  if (!stateId || !rtoId) {
    const status = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
      method: "POST",
      token: session.token
    });
    if (!status.response.ok) {
      throw Object.assign(
        new Error(apiErrorMessage(status.payload, "Reporter application details could not be loaded.")),
        { statusCode: status.response.status }
      );
    }
    const application = status.payload?.application;
    stateId ||= application?.state?.id;
    rtoId ||= application?.rto?.id;
  }
  const ids = [stateId, rtoId].map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw Object.assign(new Error("Select a State and District before previewing the agreement."), {
      statusCode: 400
    });
  }
  const [agreement, organization, profile, state, rto, reporterProfile] = await Promise.all([
    supabaseRequest("/rest/v1/reporter_agreement_versions?select=version,sha256,template_content&status=eq.published&limit=1", { token: session.token }),
    supabaseRequest("/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified&id=eq.true&limit=1", { token: session.token }),
    supabaseRequest(`/rest/v1/profiles?select=full_name,phone&id=eq.${encodeURIComponent(session.identity.id)}&limit=1`, { token: session.token }),
    supabaseRequest(`/rest/v1/states?select=id,state_name,state_code&id=eq.${ids[0]}&is_active=eq.true&limit=1`, { token: session.token }),
    supabaseRequest(`/rest/v1/rto_offices?select=id,state_id,rto_code,city_name&id=eq.${ids[1]}&state_id=eq.${ids[0]}&is_active=eq.true&limit=1`, { token: session.token }),
    supabaseRequest(`/rest/v1/reporter_profiles?select=reporter_code&user_id=eq.${encodeURIComponent(session.identity.id)}&limit=1`, { token: session.token })
  ]);
  for (const result of [agreement, organization, profile, state, rto, reporterProfile]) {
    if (!result.response.ok) {
      throw Object.assign(
        new Error(apiErrorMessage(result.payload, "Reporter agreement details could not be loaded.")),
        { statusCode: result.response.status }
      );
    }
  }
  const currentAgreement = agreement.payload?.[0];
  if (!currentAgreement?.template_content) {
    throw Object.assign(new Error("No dynamic reporter agreement is published yet."), { statusCode: 404 });
  }
  const company = organization.payload?.[0];
  if (!company?.is_verified) {
    throw Object.assign(new Error("The organization legal profile has not been verified by an admin yet."), { statusCode: 409 });
  }
  if (!profile.payload?.[0] || !state.payload?.[0] || !rto.payload?.[0]) {
    throw Object.assign(new Error("The account or selected reporting details are incomplete or inactive."), { statusCode: 400 });
  }
  const reporter = profile.payload[0];
  const selectedState = state.payload[0];
  const selectedRto = rto.payload[0];
  const tokens = {
    "agreement.date": new Intl.DateTimeFormat("en-IN", {
      day: "2-digit",
      month: "long",
      year: "numeric",
      timeZone: "Asia/Kolkata"
    }).format(new Date()),
    "company.entity_type": company.entity_type,
    "company.legal_name": company.legal_name,
    "company.official_email": company.official_email,
    "company.official_phone": company.official_phone,
    "company.registered_address": company.registered_address,
    "company.registration_number": company.registration_number || "Not provided",
    "company.trade_name": company.trade_name,
    "company.website_url": company.website_url || "Not provided",
    "reporter.city": selectedRto.city_name || selectedState.state_name,
    "reporter.email": session.identity.email || "Not provided",
    "reporter.full_name": reporter.full_name || session.identity.name || "Name not provided",
    "reporter.phone": reporter.phone || "Not provided",
    "reporter.reporter_code": reporterProfile.payload?.[0]?.reporter_code || "Assigned after application approval",
    "reporter.rto": selectedRto.rto_code,
    "reporter.state": selectedState.state_name,
    "reporter.designation": "Assigned after application review",
    "reporter.type": "Assigned after application review",
    "reporter.position": "Assigned after application review"
  };
  return { agreement: currentAgreement, tokens };
}

async function reporterAgreementCoverageArea(session, coverageAreaId, districtId) {
  const ids = [coverageAreaId, districtId].map(Number);
  if (ids.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw Object.assign(
      new Error("The approved application is missing its assigned Coverage Area or District. Review the reporter's application before preparing the agreement."),
      { statusCode: 409 }
    );
  }
  const [coverageAreaResult, districtResult] = await Promise.all([
    supabaseRequest(
      `/rest/v1/locations?select=id,name,location_type,parent_id,is_active&id=eq.${ids[0]}&limit=1`,
      { token: session.token }
    ),
    supabaseRequest(
      `/rest/v1/locations?select=id,name,location_type,parent_id,is_active&id=eq.${ids[1]}&limit=1`,
      { token: session.token }
    )
  ]);
  for (const result of [coverageAreaResult, districtResult]) {
    if (!result.response.ok) {
      throw Object.assign(
        new Error(apiErrorMessage(result.payload, "The reporter's assigned Coverage Area and District could not be loaded.")),
        { statusCode: result.response.status }
      );
    }
  }
  const coverageArea = coverageAreaResult.payload?.[0];
  const district = districtResult.payload?.[0];
  const hierarchy = [];
  const visited = new Set();
  let current = coverageArea;
  let belongsToDistrict = false;
  for (let depth = 0; current && depth < 8; depth += 1) {
    const currentId = Number(current.id);
    if (!current.is_active || visited.has(currentId)) break;
    visited.add(currentId);
    hierarchy.unshift(current.name);
    if (currentId === Number(district?.id)) {
      belongsToDistrict = current.location_type === "district";
      break;
    }
    const parentId = Number(current.parent_id);
    if (!parentId) break;
    if (parentId === Number(district?.id)) {
      current = district;
      continue;
    }
    const parentResult = await supabaseRequest(
      `/rest/v1/locations?select=id,name,location_type,parent_id,is_active&id=eq.${encodeURIComponent(parentId)}&limit=1`,
      { token: session.token }
    );
    if (!parentResult.response.ok) {
      throw Object.assign(
        new Error(apiErrorMessage(parentResult.payload, "The reporter's Coverage Area hierarchy could not be loaded.")),
        { statusCode: parentResult.response.status }
      );
    }
    current = parentResult.payload?.[0] || null;
  }
  if (coverageArea?.location_type !== "coverage_area"
      || district?.location_type !== "district"
      || !district.is_active
      || !belongsToDistrict) {
    throw Object.assign(
      new Error("The approved application's Coverage Area is not within its assigned District. Review the reporter's application before preparing the agreement."),
      { statusCode: 409 }
    );
  }
  return { coverageArea: coverageArea.name, district: district.name, hierarchy: hierarchy.join(" · ") };
}

async function signedReporterAgreementPdfUrl(objectPath, token, download = false) {
  if (typeof objectPath !== "string"
      || !/^(?:(?:application|service)\/[0-9a-f-]{36}\.pdf|acceptance\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf)$/.test(objectPath)) {
    throw new Error("The agreement PDF reference is invalid.");
  }
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/sign/chowk-reporter-agreements/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token || key}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      expiresIn: 600,
      ...(download ? { download: "reporter-engagement-agreement.pdf" } : {})
    }),
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || typeof payload.signedURL !== "string") {
    throw new Error(apiErrorMessage(payload, "The agreement PDF could not be authorized for preview."));
  }
  if (/^https?:\/\//i.test(payload.signedURL)) return payload.signedURL;
  return `${url}/storage/v1${payload.signedURL.startsWith("/") ? "" : "/"}${payload.signedURL}`;
}

async function signedReporterApplicationDocumentUrl(objectPath, token) {
  if (typeof objectPath !== "string"
      || !/^applications\/[0-9a-f-]{36}\/(profile_photo|masked_aadhaar|aadhaar_front|aadhaar_back|pan_card|bank_proof)\/[0-9a-f-]{36}\.(jpg|png|pdf)$/.test(objectPath)) {
    throw new Error("The reporter application document reference is invalid.");
  }
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/sign/chowk-reporter-applications/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token || key}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ expiresIn: 300 }),
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || typeof payload.signedURL !== "string") {
    throw new Error(apiErrorMessage(payload, "The reporter application document could not be authorized."));
  }
  if (/^https?:\/\//i.test(payload.signedURL)) return payload.signedURL;
  return `${url}/storage/v1${payload.signedURL.startsWith("/") ? "" : "/"}${payload.signedURL}`;
}

async function signedArticleReportAttachmentUrl(objectPath, token) {
  if (typeof objectPath !== "string"
      || !/^reports\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp|pdf)$/i.test(objectPath)) {
    throw Object.assign(new Error("The article report attachment reference is invalid."), { statusCode: 400 });
  }
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/sign/chowk-article-reports/${encodedPath}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ expiresIn: 300 }),
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok || typeof payload.signedURL !== "string") {
    throw Object.assign(
      new Error(apiErrorMessage(payload, "The report attachment could not be authorized.")),
      { statusCode: result.status }
    );
  }
  return /^https?:\/\//i.test(payload.signedURL)
    ? payload.signedURL
    : `${url}/storage/v1${payload.signedURL.startsWith("/") ? "" : "/"}${payload.signedURL}`;
}

async function removeReporterApplicationDocument(objectPath, userId, token, { allowMissing = false } = {}) {
  if (typeof objectPath !== "string"
      || !objectPath.startsWith(`applications/${userId}/`)
      || !/^applications\/[0-9a-f-]{36}\/(profile_photo|masked_aadhaar|aadhaar_front|aadhaar_back|pan_card|bank_proof)\/[0-9a-f-]{36}\.(jpg|png|pdf)$/.test(objectPath)) {
    throw Object.assign(new Error("The reporter application document reference is invalid."), { statusCode: 400 });
  }
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/chowk-reporter-applications/${encodedPath}`, {
    method: "DELETE",
    headers: { apikey: key, Authorization: `Bearer ${token || key}` },
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  const payload = await result.json().catch(() => ({}));
  if (!result.ok && !(allowMissing && result.status === 404)) {
    throw Object.assign(
      new Error(apiErrorMessage(payload, "The unsubmitted reporter document could not be removed.")),
      { statusCode: result.status }
    );
  }
}

async function removeReporterAgreementPdf(objectPath, token) {
  if (typeof objectPath !== "string"
      || !/^(?:(?:application|service)\/[0-9a-f-]{36}\.pdf|acceptance\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf)$/.test(objectPath)) {
    return;
  }
  const { url, key } = supabaseConfig();
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/chowk-reporter-agreements/${encodedPath}`, {
    method: "DELETE",
    headers: { apikey: key, Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  if (!result.ok && result.status !== 404) {
    const payload = await result.json().catch(() => ({}));
    throw new Error(apiErrorMessage(payload, "The uploaded agreement PDF could not be removed."));
  }
}

async function removeAdminStorageObject(bucket, objectPath, userId) {
  const validPaths = {
    "chowk-reporter-applications": new RegExp(
      `^applications/${userId}/(profile_photo|masked_aadhaar|pan_card|bank_proof)/[0-9a-f-]{36}\\.(jpg|png|pdf)$`, "i"
    ),
    "chowk-reporter-agreements": new RegExp(
      `^(?:service/[0-9a-f-]{36}\\.pdf|acceptance/${userId}/[0-9a-f-]{36}\\.pdf)$`, "i"
    ),
    "chowk-staff-profiles": new RegExp(
      `^staff/${userId}/profile/[0-9a-f-]{36}\\.(jpg|png)$`, "i"
    )
  };
  if (!validPaths[bucket]?.test(objectPath)) {
    throw Object.assign(new Error("A private file reference is invalid."), { statusCode: 400 });
  }
  const { url } = supabaseConfig();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceRoleKey) {
    throw Object.assign(
      new Error("Permanent account deletion requires SUPABASE_SERVICE_ROLE_KEY in the server environment."),
      { statusCode: 503 }
    );
  }
  const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
  const result = await fetch(`${url}/storage/v1/object/${bucket}/${encodedPath}`, {
    method: "DELETE",
    headers: {
      apikey: serviceRoleKey,
      Authorization: `Bearer ${serviceRoleKey}`,
      Accept: "application/json"
    },
    signal: AbortSignal.timeout(apiTimeoutMs),
    cache: "no-store"
  });
  if (!result.ok && result.status !== 404) {
    const payload = await result.json().catch(() => ({}));
    throw Object.assign(
      new Error(apiErrorMessage(payload, "A private account file could not be removed.")),
      { statusCode: result.status }
    );
  }
}

function isSameOrigin(request) {
  const origin = request.headers.origin;
  if (!origin) return true;
  try {
    const forwardedHost = request.headers["x-forwarded-host"]?.split(",")[0].trim();
    const forwardedProtocol = request.headers["x-forwarded-proto"]?.split(",")[0].trim();
    const requestHost = forwardedHost || request.headers.host || host;
    const requestProtocol = forwardedProtocol || (request.socket.encrypted ? "https" : "http");
    return origin === new URL(`${requestProtocol}://${requestHost}`).origin;
  } catch {
    return false;
  }
}

function indiaTodayParts() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  return Object.fromEntries(parts.map(({ type, value }) => [type, value]));
}

function isAdultOnReporterApplicationDate(dateValue) {
  if (typeof dateValue !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateValue)) return false;
  const parsed = new Date(`${dateValue}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== dateValue) return false;

  const today = indiaTodayParts();
  const cutoffYear = Number(today.year) - 18;
  const todayMonth = Number(today.month);
  let cutoffDay = Number(today.day);
  if (todayMonth === 2 && cutoffDay === 29
      && !(cutoffYear % 4 === 0 && (cutoffYear % 100 !== 0 || cutoffYear % 400 === 0))) {
    cutoffDay = 28;
  }
  const cutoff = `${cutoffYear}-${String(todayMonth).padStart(2, "0")}-${String(cutoffDay).padStart(2, "0")}`;
  return dateValue <= cutoff;
}

const reporterApplicationDocumentTypes = [
  "profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"
];

function reporterApplicationDocumentsError(documents, userId, requiredDocumentTypes, completenessMessage) {
  const allowedDocumentTypes = new Set(reporterApplicationDocumentTypes);
  const requiredTypes = new Set(requiredDocumentTypes);
  const submittedTypes = new Set();
  if (!Array.isArray(documents) || documents.length !== requiredTypes.size) {
    return completenessMessage;
  }
  for (const document of documents) {
    if (!document || typeof document !== "object" || Array.isArray(document)
        || typeof document.document_type !== "string"
        || !allowedDocumentTypes.has(document.document_type)
        || !requiredTypes.has(document.document_type)
        || submittedTypes.has(document.document_type)
        || typeof document.storage_path !== "string"
        || typeof document.sha256 !== "string"
        || !/^[a-f0-9]{64}$/.test(document.sha256)
        || !["image/jpeg", "image/png", "application/pdf"].includes(document.mime_type)
        || (document.document_type === "profile_photo"
          && !["image/jpeg", "image/png"].includes(document.mime_type))) {
      return "A reporter application document is missing or invalid.";
    }
    const pathPrefix = `applications/${userId}/${document.document_type}/`;
    const storedFileName = document.storage_path.startsWith(pathPrefix)
      ? document.storage_path.slice(pathPrefix.length)
      : "";
    if (!/^[0-9a-f-]{36}\.(jpg|png|pdf)$/.test(storedFileName)
        || (document.mime_type === "image/jpeg" && !storedFileName.endsWith(".jpg"))
        || (document.mime_type === "image/png" && !storedFileName.endsWith(".png"))
        || (document.mime_type === "application/pdf" && !storedFileName.endsWith(".pdf"))) {
      return "A reporter application document is missing or invalid.";
    }
    submittedTypes.add(document.document_type);
  }
  if (submittedTypes.size !== requiredTypes.size) return completenessMessage;
  return "";
}

function reporterApplicationDetailsError(details, partial = false, partialFields = new Set()) {
  const validWhenRequired = (field, validator) => {
    if (partial && !partialFields.has(field)) return true;
    return validator(details[field]);
  };

  if (!validWhenRequired("mobile_number", (value) => typeof value === "string" && /^[0-9]{10}$/.test(value))) {
    return "Enter a primary mobile number using exactly 10 digits.";
  }
  if (!validWhenRequired("date_of_birth", isAdultOnReporterApplicationDate)) {
    return "Enter a valid date of birth. Applicants must be at least 18 years old.";
  }
  if (!validWhenRequired("emergency_contact_name", (value) => isReporterPersonName(value, 2, 120))) {
    return "Enter a valid emergency contact name.";
  }
  if (!validWhenRequired("emergency_contact_relationship", (value) => isReporterPersonName(value, 2, 80))) {
    return "Enter your relationship to the emergency contact.";
  }
  if (!validWhenRequired("emergency_contact_phone", (value) =>
    typeof value === "string" && /^[0-9]{10}$/.test(value))) {
    return "Enter the emergency contact’s mobile number using exactly 10 digits.";
  }
  if (!validWhenRequired("father_first_name", (value) => isReporterPersonName(value, 1, 80))
      || !validWhenRequired("father_last_name", (value) => isReporterPersonName(value, 1, 80))) {
    return "Enter valid first and last names.";
  }
  for (const [field, label, maximum] of [
    ["permanent_address_line1", "building and street", 160],
    ["permanent_address_city", "city, town or village", 100],
    ["permanent_address_district", "district", 100],
    ["permanent_address_state", "state", 100]
  ]) {
    if (!validWhenRequired(field, (value) => typeof value === "string"
        && value.trim().length >= 2 && value.trim().length <= maximum)) {
      return `Enter your permanent address ${label}.`;
    }
  }
  if (!partial || partialFields.has("permanent_address_line2")) {
    const addressLine2 = details.permanent_address_line2;
    if (typeof addressLine2 !== "string"
        || (addressLine2.trim() !== ""
          && (addressLine2.trim().length < 2 || addressLine2.trim().length > 160))) {
      return "Enter a valid area or locality, or leave it blank.";
    }
  }
  if (!validWhenRequired("permanent_address_postal_code", (value) =>
    typeof value === "string" && /^[0-9]{6}$/.test(value))) {
    return "Enter a valid 6-digit PIN code.";
  }
  if (!validWhenRequired("experience_years", (value) => {
    if ((typeof value !== "string" && typeof value !== "number") || String(value).trim() === "") return false;
    const years = Number(value);
    return Number.isFinite(years) && years >= 0 && years <= 80;
  })) {
    return "Enter your relevant experience in years (0 to 80).";
  }
  if (!validWhenRequired("bank_account_holder", (value) => isReporterPersonName(value, 2, 120))) {
    return "Enter a valid bank account holder name.";
  }
  if (!validWhenRequired("bank_name", (value) =>
    typeof value === "string" && value.trim().length >= 2 && value.trim().length <= 160)) {
    return "Enter a valid bank name.";
  }
  if (!validWhenRequired("bank_account_number", (value) =>
    typeof value === "string" && /^[0-9]{6,24}$/.test(value.replace(/\s/g, "")))) {
    return "Enter a valid bank account number using 6 to 24 digits.";
  }
  if (!validWhenRequired("bank_ifsc", (value) =>
    typeof value === "string" && /^[A-Z]{4}0[A-Z0-9]{6}$/.test(value.trim().toUpperCase()))) {
    return "Enter a valid 11-character IFSC code.";
  }
  if (!partial
      && (details.masked_aadhaar_confirmed !== true
        || details.document_processing_consent !== true)) {
    return "Confirm the Aadhaar masking and document privacy notice.";
  }
  return "";
}

function reporterApplicationDraftError(draft, userId) {
  if (!draft || typeof draft !== "object" || Array.isArray(draft)
      || !Number.isSafeInteger(draft.current_step)
      || draft.current_step < 0 || draft.current_step > 3
      || typeof draft.state_id !== "string"
      || typeof draft.rto_office_id !== "string"
      || !draft.private_details || typeof draft.private_details !== "object"
      || Array.isArray(draft.private_details)
      || !Array.isArray(draft.documents)
      || draft.documents.length > 5) {
    return "The application draft is incomplete or invalid.";
  }

  for (const id of [draft.state_id, draft.rto_office_id]) {
    if (id && !/^[1-9][0-9]{0,18}$/.test(id)) {
      return "Choose a valid state and district before saving this draft.";
    }
  }
  if (draft.rto_office_id && !draft.state_id) {
    return "Choose a state before saving a district.";
  }

  const allowedFields = new Set([
    "emergency_contact_name", "father_first_name", "father_last_name",
    "permanent_address_line1", "permanent_address_line2",
    "permanent_address_city", "permanent_address_district",
    "permanent_address_state", "permanent_address_postal_code",
    "mobile_number", "date_of_birth", "emergency_contact_relationship",
    "emergency_contact_phone", "blood_group", "masked_aadhaar_confirmed",
    "document_processing_consent", "preferred_language", "coverage_area_id",
    "coverage_localities", "experience_years", "experience_summary",
    "bank_account_holder", "bank_name", "bank_account_number", "bank_ifsc"
  ]);
  if (Object.entries(draft.private_details).some(([field, value]) =>
    !allowedFields.has(field)
      || (typeof value !== "string" && typeof value !== "boolean")
      || (typeof value === "string" && value.length > 4000)
  )) {
    return "The application draft contains an invalid field.";
  }

  const documentTypes = new Set([
    "profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"
  ]);
  const seenDocuments = new Set();
  for (const document of draft.documents) {
    if (!document || typeof document !== "object" || Array.isArray(document)
        || !documentTypes.has(document.document_type)
        || seenDocuments.has(document.document_type)
        || typeof document.storage_path !== "string"
        || !document.storage_path.startsWith(`applications/${userId}/${document.document_type}/`)
        || !new RegExp(`^applications/${userId}/${document.document_type}/[0-9a-f-]{36}\\.(jpg|png|pdf)$`).test(document.storage_path)
        || typeof document.sha256 !== "string"
        || !/^[a-f0-9]{64}$/.test(document.sha256)
        || !["image/jpeg", "image/png", "application/pdf"].includes(document.mime_type)
        || (document.document_type === "profile_photo" && !["image/jpeg", "image/png"].includes(document.mime_type))
        || (document.mime_type === "image/jpeg" && !document.storage_path.endsWith(".jpg"))
        || (document.mime_type === "image/png" && !document.storage_path.endsWith(".png"))
        || (document.mime_type === "application/pdf" && !document.storage_path.endsWith(".pdf"))) {
      return "A saved application document is invalid.";
    }
    seenDocuments.add(document.document_type);
  }
  return "";
}

function matchesMediaSignature(mimeType, bytes) {
  const startsWith = (...values) => values.every((value, index) => bytes[index] === value);
  if (mimeType === "image/jpeg") return startsWith(0xff, 0xd8, 0xff);
  if (mimeType === "image/png") return startsWith(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  if (mimeType === "image/webp") return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  if (mimeType === "image/avif") return bytes.toString("ascii", 4, 8) === "ftyp" && /^(avif|avis)$/.test(bytes.toString("ascii", 8, 12));
  if (mimeType === "video/webm") return startsWith(0x1a, 0x45, 0xdf, 0xa3);
  if (mimeType === "video/mp4" || mimeType === "audio/mp4") return bytes.toString("ascii", 4, 8) === "ftyp";
  if (mimeType === "audio/ogg") return bytes.toString("ascii", 0, 4) === "OggS";
  if (mimeType === "audio/wav") return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE";
  if (mimeType === "audio/mpeg") {
    return bytes.toString("ascii", 0, 3) === "ID3"
      || (bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0);
  }
  return false;
}

async function handleAuth(request, response, registration) {
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "Cross-origin request rejected." });
    return;
  }
  try {
    const body = await readJsonBody(request);
    if (typeof body.website === "string" && body.website.trim()) {
      sendJson(response, 400, { error: "Invalid submission." });
      return;
    }
    if (typeof body.email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.email.trim())) {
      sendJson(response, 400, { error: "Enter a valid email address." });
      return;
    }
    if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 72) {
      sendJson(response, 400, { error: "Password must be between 8 and 72 characters." });
      return;
    }
    if (registration && (typeof body.name !== "string" || body.name.trim().length < 2)) {
      sendJson(response, 400, { error: "Enter your full name." });
      return;
    }
    if (registration && (typeof body.phone !== "string" || !/^\+?[1-9][0-9]{6,14}$/.test(body.phone.trim()))) {
      sendJson(response, 400, { error: "Enter a valid phone number." });
      return;
    }
    if (registration) {
      if (body.accepted_policies !== true) {
        sendJson(response, 400, { error: "Review and acknowledge the available policy information before creating an account." });
        return;
      }
    }

    const endpoint = registration
      ? `/auth/v1/signup?redirect_to=${encodeURIComponent(
          new URL("/auth?mode=login&confirmed=1", publicAppOrigin(request)).toString()
        )}`
      : "/auth/v1/token?grant_type=password";
    const { response: upstream, payload } = await supabaseRequest(endpoint, {
      method: "POST",
      body: registration
        ? {
            email: body.email.trim(),
            password: body.password,
            data: {
              account_type: "subscriber",
              accepted_policies: body.accepted_policies === true,
              registration_policy_version: registrationPolicyVersion,
              full_name: body.name.trim(),
              phone: body.phone.trim()
            }
          }
        : { email: body.email.trim(), password: body.password }
    });
    if (!upstream.ok) {
      sendJson(response, upstream.status, {
        error: apiErrorMessage(payload, "Supabase could not complete the account request.")
      });
      return;
    }

    const token = payload?.access_token;
    if (typeof token !== "string" || !token) {
      sendJson(response, 200, {
        success: true,
        confirmation_required: true,
        message: "Check your email to confirm your account, then sign in."
      });
      return;
    }
    const identity = await getIdentity(token);
    if (!identity) {
      sendJson(response, 502, { error: "Supabase did not return a valid account profile." });
      return;
    }
    const allowedForAdmin = ["admin", "super_admin"].includes(identity.role)
      || (request.url.startsWith("/api/admin/session") && await hasOrganizationAdminAccess(token));
    if (request.url.startsWith("/api/admin/session") && !allowedForAdmin) {
      sendJson(response, 403, { error: "This account does not have an organization permission for admin access." });
      return;
    }
    const cookieName = registration ? userCookie : (
      request.url.startsWith("/api/admin/session") ? adminCookie : userCookie
    );
    setSessionCookies(response, cookieName, token, payload.refresh_token);
    if (!registration && allowedForAdmin && cookieName === userCookie) {
      const cookieHeader = response.getHeader("Set-Cookie");
      response.setHeader("Set-Cookie", [
        ...(Array.isArray(cookieHeader) ? cookieHeader : [cookieHeader]),
        `${adminCookie}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${sessionMaxAge}${process.env.NODE_ENV === "production" ? "; Secure" : ""}`,
        `${adminCookie}_refresh=${encodeURIComponent(payload.refresh_token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${process.env.NODE_ENV === "production" ? "; Secure" : ""}`
      ]);
    }
    sendJson(response, 200, { success: true, identity });
  } catch (error) {
    if (error.statusCode) {
      sendJson(response, error.statusCode, { error: error.message });
      return;
    }
    console.error("Supabase authentication request failed:", error.message);
    sendJson(response, 503, { error: "Supabase authentication is unavailable. Check local configuration." });
  }
}

async function handleEmailConfirmation(request, response) {
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "Cross-origin request rejected." });
    return;
  }
  response.setHeader("Cache-Control", "no-store");
  try {
    const body = await readJsonBody(request, 16 * 1024);
    if (!body
        || typeof body !== "object"
        || Array.isArray(body)
        || body.type !== "signup"
        || typeof body.access_token !== "string"
        || !body.access_token
        || body.access_token.length > 8192
        || typeof body.refresh_token !== "string"
        || !body.refresh_token
        || body.refresh_token.length > 8192) {
      sendJson(response, 400, { error: "The confirmation link is incomplete. Open the latest link from your email." });
      return;
    }

    const identity = await getIdentity(body.access_token, { requireConfirmedEmail: true });
    if (!identity) {
      sendJson(response, 400, {
        error: "This confirmation link is invalid, expired, or has not confirmed your email. Request a new link and try again."
      });
      return;
    }

    setSessionCookies(response, userCookie, body.access_token, body.refresh_token);
    sendJson(response, 200, { success: true });
  } catch (error) {
    if (error.statusCode) {
      sendJson(response, error.statusCode, { error: error.message });
      return;
    }
    console.error("Email confirmation could not be verified:", error.message);
    sendJson(response, 503, { error: "Email confirmation is temporarily unavailable. Please try again or sign in." });
  }
}

async function publicArticles(response, requestUrl) {
  try {
    if (!await organizationModuleEnabled(null, "newsroom")) {
      sendJson(response, 404, { error: "The newsroom module is currently disabled." });
      return;
    }
    const query = new URLSearchParams({
      select: "id,title,slug,excerpt,content_type,article_type:article_types(name,key),news_priority,breaking_review_status,breaking_expires_at,category_id,category:categories(name,slug),image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,ai_use_disclosure,opinion_contributor:newsroom_contributors(display_name,slug,public_bio,institutional_affiliation,photo_url),published_at,created_at",
      status: "eq.published",
      published_at: `lte.${new Date().toISOString()}`,
      order: "published_at.desc",
      limit: String(Math.max(1, Math.min(50, Math.trunc(Number(requestUrl.searchParams.get("limit")) || 20)))),
      offset: String((Math.max(1, Math.trunc(Number(requestUrl.searchParams.get("page")) || 1)) - 1) * Math.max(1, Math.min(50, Math.trunc(Number(requestUrl.searchParams.get("limit")) || 20))))
    });
    const category = requestUrl.searchParams.get("category")?.trim();
    if (category) {
      const categoryQuery = new URLSearchParams({ select: "id", slug: `eq.${category}`, is_active: "eq.true", limit: "1" });
      const categoryResult = await supabaseRequest(`/rest/v1/categories?${categoryQuery}`);
      if (!categoryResult.response.ok) {
        sendJson(response, categoryResult.response.status, { error: apiErrorMessage(categoryResult.payload, "Categories could not be loaded.") });
        return;
      }
      const categoryId = categoryResult.payload?.[0]?.id;
      if (!categoryId) {
        sendJson(response, 200, { success: true, data: [] });
        return;
      }
      query.set("category_id", `eq.${categoryId}`);
    }
    const search = requestUrl.searchParams.get("search")?.trim()
      .replace(/[(),.*%_]/g, " ").replace(/\s+/g, " ").slice(0, 100);
    if (search) query.set("or", `(title.ilike.*${search}*,excerpt.ilike.*${search}*)`);

    const result = await supabaseRequest(`/rest/v1/articles?${query}`);
    if (!result.response.ok) {
      sendJson(response, result.response.status, { error: apiErrorMessage(result.payload, "News could not be loaded.") });
      return;
    }
    const data = Array.isArray(result.payload) ? await signArticlesMedia(result.payload, null, true) : [];
    data.forEach((article) => {
      article.description = article.excerpt;
      article.category_name = article.category?.name || null;
    });
    sendJson(response, 200, { success: true, data });
  } catch (error) {
    console.error("Supabase news request failed:", error.message);
    sendJson(response, 503, { error: "News service is unavailable. Check Supabase configuration and schema." });
  }
}

async function publicReaderOpinionSubmission(response, request) {
  try {
    const body = await readJsonBody(request);
    if (typeof body.website === "string" && body.website.trim()) {
      sendJson(response, 400, { error: "Invalid submission." });
      return;
    }
    if (body.consent !== true) {
      sendJson(response, 400, { error: "Consent is required before submitting a reader opinion." });
      return;
    }
    const ip = String(request.headers["x-forwarded-for"] || request.headers["x-real-ip"] || request.socket.remoteAddress || "unknown").split(",")[0].trim();
    const ipHash = createHash("sha256").update(ip).digest("hex");
    const result = await supabaseRequest("/rest/v1/rpc/chowk_submit_reader_opinion_v2", {
      method: "POST",
      body: {
        submitted_name: body.display_name,
        submitted_email: body.email,
        submitted_phone: body.phone || "",
        submitted_headline: body.headline,
        submitted_pitch: body.pitch,
        submitted_full_text: body.full_text || "",
        submitted_conflict_disclosure: body.conflict_disclosure || "",
        submitted_topic: body.topic || "",
        submitted_consent: true,
        submitted_ip_hash: ipHash,
        submitted_user_agent: String(request.headers["user-agent"] || "").slice(0, 500)
      }
    });
    sendJson(response, result.response.ok ? 201 : result.response.status,
      result.response.ok
        ? { success: true, data: { reference: result.payload, status: "submitted" } }
        : { error: apiErrorMessage(result.payload, "Your opinion submission could not be received.") });
  } catch (error) {
    sendJson(response, 400, { error: error.message });
  }
}

async function publicArticle(response, slug) {
  try {
    if (!await organizationModuleEnabled(null, "newsroom")) {
      sendJson(response, 404, { error: "The newsroom module is currently disabled." });
      return;
    }

    const query = new URLSearchParams({
      select: "id,title,slug,excerpt,content,content_type,article_type:article_types(name,key),news_priority,breaking_review_status,breaking_expires_at,category_id,category:categories(name,slug),image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,ai_use_disclosure,opinion_contributor:newsroom_contributors(display_name,slug,public_bio,institutional_affiliation,photo_url),published_at,created_at",
      slug: `eq.${slug}`,
      status: "eq.published",
      published_at: `lte.${new Date().toISOString()}`,
      limit: "1"
    });
    const result = await supabaseRequest(`/rest/v1/articles?${query}`);
    if (!result.response.ok) {
      sendJson(response, result.response.status, { error: apiErrorMessage(result.payload, "The story could not be loaded.") });
      return;
    }
    if (!Array.isArray(result.payload) || result.payload.length === 0) {
      sendJson(response, 404, { error: "Story not found." });
      return;
    }
    const [article] = await signArticlesMedia(result.payload, null, true);
    article.category_name = article.category?.name || null;
    sendJson(response, 200, { success: true, data: article });
  } catch (error) {
    console.error("Supabase article detail request failed:", error.message);
    sendJson(response, 503, { error: "Story service is unavailable. Check Supabase configuration and schema." });
  }
}

async function articleReaderRoute(request, response, requestUrl, userSession) {
  const profileRoute = requestUrl.pathname === "/api/reader/profile";
  if (profileRoute) {
    if (request.method !== "GET") {
      sendJson(response, 405, { error: "Method not allowed." });
      return;
    }
    const session = await requireUser(request, response);
    if (!session) return;
    const profile = await supabaseRequest(
      `/rest/v1/profiles?select=full_name,email,phone&id=eq.${encodeURIComponent(session.identity.id)}&limit=1`,
      { token: session.token }
    );
    if (!profile.response.ok || !profile.payload?.[0]) {
      sendJson(response, profile.response.ok ? 404 : profile.response.status, {
        error: apiErrorMessage(profile.payload, "Your account details could not be loaded.")
      });
      return;
    }
    sendJson(response, 200, {
      success: true,
      data: {
        name: profile.payload[0].full_name || session.identity.name || "",
        email: profile.payload[0].email || session.identity.email || "",
        phone: profile.payload[0].phone || ""
      }
    });
    return;
  }

  const match = requestUrl.pathname.match(/^\/api\/articles\/(\d+)\/(feedback|like|comments|reports)$/);
  if (!match) {
    sendJson(response, 404, { error: "Article interaction route not found." });
    return;
  }
  const articleId = Number(match[1]);
  const action = match[2];
  if (!Number.isSafeInteger(articleId) || articleId < 1) {
    sendJson(response, 400, { error: "Choose a valid article." });
    return;
  }

  if (request.method === "GET" && action === "feedback") {
    const session = userSession || null;
    const result = await supabaseRequest("/rest/v1/rpc/chowk_article_feedback", {
      method: "POST",
      ...(session ? { token: session.token } : {}),
      body: { target_article: articleId }
    });
    sendJson(response, result.response.status, result.response.ok
      ? { success: true, data: result.payload }
      : { error: apiErrorMessage(result.payload, "Article feedback could not be loaded.") });
    return;
  }

  const allowedMethod = action === "like"
    ? ["PUT", "DELETE"].includes(request.method)
    : request.method === "POST";
  if (!allowedMethod) {
    sendJson(response, 405, { error: "Method not allowed." });
    return;
  }
  if (!isSameOrigin(request)) {
    sendJson(response, 403, { error: "Cross-origin request rejected." });
    return;
  }
  const session = await requireUser(request, response);
  if (!session) return;

  const article = await supabaseRequest(
    `/rest/v1/articles?select=id&status=eq.published&published_at=lte.${encodeURIComponent(new Date().toISOString())}&id=eq.${articleId}&limit=1`
  );
  if (!article.response.ok || !article.payload?.[0]) {
    sendJson(response, article.response.ok ? 404 : article.response.status, {
      error: apiErrorMessage(article.payload, "Published article not found.")
    });
    return;
  }

  if (action === "like") {
    const result = await supabaseRequest("/rest/v1/rpc/chowk_set_article_like", {
      method: "POST",
      token: session.token,
      body: { target_article: articleId, target_liked: request.method === "PUT" }
    });
    if (!result.response.ok) {
      sendJson(response, result.response.status, {
        error: apiErrorMessage(result.payload, "Your like could not be saved.")
      });
      return;
    }
    sendJson(response, 200, { success: true, data: result.payload });
    return;
  } else if (action === "comments") {
    const body = await readJsonBody(request, 16 * 1024);
    if (typeof body.content !== "string"
        || body.content.trim().length < 1
        || body.content.trim().length > 2000) {
      sendJson(response, 400, { error: "Comments must contain between 1 and 2,000 characters." });
      return;
    }
    const result = await supabaseRequest("/rest/v1/comments", {
      method: "POST",
      token: session.token,
      prefer: "return=representation",
      body: {
        article_id: articleId,
        user_id: session.identity.id,
        content: body.content.trim(),
        is_approved: false
      }
    });
    if (!result.response.ok) {
      sendJson(response, result.response.status, {
        error: apiErrorMessage(result.payload, "Your comment could not be submitted.")
      });
      return;
    }
    sendJson(response, 201, { success: true, message: "Your comment was submitted for review." });
    return;
  } else if (action === "reports") {
    let body;
    try {
      body = await readJsonBody(request, 8 * 1024 * 1024);
    } catch (error) {
      sendJson(response, error.statusCode || 400, { error: error.message });
      return;
    }
    const reportFields = validateArticleReport(body.reason, body.details);
    if (reportFields.error) {
      sendJson(response, 400, { error: reportFields.error });
      return;
    }

    const reporterProfile = await supabaseRequest(
      `/rest/v1/profiles?select=full_name,email,phone&id=eq.${encodeURIComponent(session.identity.id)}&limit=1`,
      { token: session.token }
    );
    if (!reporterProfile.response.ok || !reporterProfile.payload?.[0]) {
      sendJson(response, reporterProfile.response.ok ? 404 : reporterProfile.response.status, {
        error: apiErrorMessage(reporterProfile.payload, "Your account details could not be loaded.")
      });
      return;
    }

    let attachmentPath = null;
    if (body.attachment !== undefined && body.attachment !== null) {
      const proof = decodeArticleReportProof(body.attachment);
      if (proof.error) {
        sendJson(response, 400, { error: proof.error });
        return;
      }
      const { contentType, extension, file } = proof.attachment;
      attachmentPath = `reports/${session.identity.id}/${randomUUID()}.${extension}`;
      const { url, key } = supabaseConfig();
      const encodedPath = attachmentPath.split("/").map(encodeURIComponent).join("/");
      const upload = await fetch(`${url}/storage/v1/object/chowk-article-reports/${encodedPath}`, {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: `Bearer ${session.token}`,
          "Content-Type": contentType,
          "x-upsert": "false"
        },
        body: file,
        signal: AbortSignal.timeout(apiTimeoutMs),
        cache: "no-store"
      });
      const uploadPayload = await upload.json().catch(() => ({}));
      if (!upload.ok) {
        sendJson(response, upload.status, {
          error: apiErrorMessage(uploadPayload, "The proof file could not be uploaded.")
        });
        return;
      }
    }

    const result = await supabaseRequest("/rest/v1/article_reports", {
      method: "POST",
      token: session.token,
      prefer: "return=representation",
      body: {
        article_id: articleId,
        reporter_id: session.identity.id,
        reporter_name: reporterProfile.payload[0].full_name || session.identity.name || "",
        reporter_email: reporterProfile.payload[0].email || session.identity.email || "",
        reporter_phone: reporterProfile.payload[0].phone || "",
        reason: reportFields.reason,
        details: reportFields.details,
        ...(attachmentPath ? { attachment_path: attachmentPath } : {})
      }
    });
    if (!result.response.ok) {
      if (attachmentPath) {
        const { url, key } = supabaseConfig();
        const encodedPath = attachmentPath.split("/").map(encodeURIComponent).join("/");
        const removal = await fetch(`${url}/storage/v1/object/chowk-article-reports/${encodedPath}`, {
          method: "DELETE",
          headers: { apikey: key, Authorization: `Bearer ${session.token}` },
          signal: AbortSignal.timeout(apiTimeoutMs),
          cache: "no-store"
        });
        if (!removal.ok) console.error("Could not remove an unlinked article report attachment.");
      }
      sendJson(response, result.response.status, {
        error: apiErrorMessage(result.payload, "Your report could not be submitted.")
      });
      return;
    }
    sendJson(response, 201, { success: true, message: "Your report was submitted to our moderation team." });
    return;
  }

}

async function publicContributor(response, slug) {
  try {
    const contributorResult = await supabaseRequest(
      `/rest/v1/newsroom_contributors?select=id,display_name,slug,contributor_type,public_bio,institutional_affiliation,photo_url,is_active&slug=eq.${encodeURIComponent(slug)}&is_active=eq.true&limit=1`
    );
    if (!contributorResult.response.ok) {
      sendJson(response, contributorResult.response.status, { error: apiErrorMessage(contributorResult.payload, "Contributor could not be loaded.") });
      return;
    }
    const contributor = contributorResult.payload?.[0];
    if (!contributor) {
      sendJson(response, 404, { error: "Contributor not found." });
      return;
    }
    const articlesResult = await supabaseRequest(
      `/rest/v1/articles?select=id,title,slug,excerpt,content_type,published_at,thumbnail_url&opinion_contributor_id=eq.${contributor.id}&status=eq.published&published_at=lte.${new Date().toISOString()}&order=published_at.desc&limit=50`
    );
    if (!articlesResult.response.ok) {
      sendJson(response, articlesResult.response.status, { error: apiErrorMessage(articlesResult.payload, "Contributor opinions could not be loaded.") });
      return;
    }
    const articles = await signArticlesMedia(articlesResult.payload || [], null, true);
    sendJson(response, 200, { success: true, data: { contributor, articles } });
  } catch (error) {
    sendJson(response, 503, { error: "Contributor profile is temporarily unavailable." });
  }
}

async function publicMedia(response, requestUrl) {
  try {
    if (!await organizationModuleEnabled(null, "media")) {
      sendJson(response, 404, { error: "The media module is currently disabled." });
      return;
    }
  } catch (error) {
    console.error("Could not verify public media module availability:", error.message);
    sendJson(response, 503, { error: "Media configuration is temporarily unavailable." });
    return;
  }
  const mediaType = requestUrl.searchParams.get("type");
  if (!["podcast", "charcha", "patrika"].includes(mediaType)) {
    sendJson(response, 400, { error: "Choose a valid media type." });
    return;
  }

  try {
    const query = new URLSearchParams({
      select: "id,media_type,title,description,media_url,cover_url,episode_label,duration_seconds,issue_date,published_at,created_at",
      media_type: `eq.${mediaType}`,
      status: "eq.published",
      or: `(published_at.is.null,published_at.lte.${new Date().toISOString()})`,
      order: "published_at.desc.nullslast,created_at.desc",
      limit: "50"
    });
    const result = await supabaseRequest(`/rest/v1/media_catalog?${query}`);
    if (!result.response.ok) {
      sendJson(response, result.response.status, { error: apiErrorMessage(result.payload, "Media could not be loaded.") });
      return;
    }
    sendJson(response, 200, { success: true, data: Array.isArray(result.payload) ? result.payload : [] });
  } catch (error) {
    console.error("Supabase public media request failed:", error.message);
    sendJson(response, 503, { error: "Media service is unavailable. Check Supabase configuration and schema." });
  }
}

async function organizationWorkflowsRoute(request, response, requestUrl, session) {
  const { token } = session;
  const pathname = requestUrl.pathname;
  try {
    if (request.method !== "GET" && !isSameOrigin(request)) {
      sendJson(response, 403, { error: "Cross-origin request rejected." });
      return;
    }
    if (pathname.startsWith("/api/admin/reporter-operations") && !isLegacyAdmin) {
      sendJson(response, 403, { error: "Only administrators can review Reporter operations." });
      return;
    }
    if (pathname === "/api/organization/workflows" && request.method === "GET") {
      const [workflows, permissions] = await Promise.all([
        supabaseRequest("/rest/v1/rpc/chowk_org_available_workflows", {
          method: "POST", token, body: {}
        }),
        supabaseRequest("/rest/v1/rpc/chowk_org_my_permissions", {
          method: "POST", token, body: {}
        })
      ]);
      const failed = [workflows, permissions].find((result) => !result.response.ok);
      if (failed) {
        sendJson(response, failed.response.status, {
          error: apiErrorMessage(failed.payload, "Organization workflows could not be loaded.")
        });
        return;
      }
      const approvals = (permissions.payload || []).includes("organization.workflows.approve")
        ? await supabaseRequest("/rest/v1/rpc/chowk_org_workflow_approval_inbox", {
            method: "POST", token, body: {}
          })
        : null;
      if (approvals && !approvals.response.ok) {
        sendJson(response, approvals.response.status, {
          error: apiErrorMessage(approvals.payload, "Workflow approvals could not be loaded.")
        });
        return;
      }
      sendJson(response, 200, { success: true, data: {
        workflows: workflows.payload || [],
        approvals: approvals?.payload || []
      } });
      return;
    }

    const instancesRoute = pathname.match(
      /^\/api\/organization\/workflows\/([0-9a-f-]{36})\/instances$/i
    );
    if (instancesRoute && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_workflow_instances", {
        method: "POST", token, body: { target_workflow: instancesRoute[1] }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload || [] }
        : { error: apiErrorMessage(result.payload, "Workflow instances could not be loaded.") });
      return;
    }

    const startRoute = pathname.match(
      /^\/api\/organization\/workflows\/([0-9a-f-]{36})\/start$/i
    );
    if (startRoute && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_start_workflow", {
        method: "POST", token,
        body: {
          target_workflow: startRoute[1],
          target_subject_type: body.subject_type,
          target_subject_id: body.subject_id
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Workflow could not be started.") });
      return;
    }

    const transitionRoute = pathname.match(
      /^\/api\/organization\/workflow-instances\/([0-9a-f-]{36})\/transitions$/i
    );
    if (transitionRoute && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_transition_workflow", {
        method: "POST", token,
        body: {
          target_instance: transitionRoute[1],
          target_transition: body.transition_id,
          expected_revision: body.expected_revision,
          transition_reason: body.reason || ""
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Workflow transition could not be completed.") });
      return;
    }

    const approvalRoute = pathname.match(
      /^\/api\/organization\/workflow-approvals\/([0-9a-f-]{36})\/decision$/i
    );
    if (approvalRoute && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_decide_workflow_approval", {
        method: "POST", token,
        body: {
          target_approval: approvalRoute[1],
          expected_revision: body.expected_revision,
          approve: body.approve === true,
          decision_reason: body.reason || ""
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Workflow decision could not be saved.") });
      return;
    }

    sendJson(response, 404, { error: "Organization workflow route not found." });
  } catch (error) {
    console.error("Organization workflow request failed:", error.message);
    sendJson(response, 503, { error: "Organization workflow service is temporarily unavailable." });
  }
}

function organizationModuleForAdminPath(pathname) {
  if (pathname.startsWith("/api/admin/hr/")) return "human-resources";
  if (pathname.startsWith("/api/admin/territory-leadership")) return "locations";
  if (pathname.startsWith("/api/admin/staff-onboarding")
      || pathname.startsWith("/api/admin/staff-roles")
      || pathname.startsWith("/api/admin/staff-invitations")) return "newsroom";
  if (pathname.startsWith("/api/admin/role-agreements")
      || pathname.startsWith("/api/admin/agreement-records")
      || pathname.startsWith("/api/admin/reporter-agreement")) return "agreements";
  if (pathname.startsWith("/api/admin/articles")
      || pathname.startsWith("/api/admin/categories")
      || pathname.startsWith("/api/admin/article-types")
      || pathname === "/api/admin/opinion-options"
      || pathname.startsWith("/api/admin/contributors")
      || pathname.startsWith("/api/admin/content-assignments")
      || pathname.startsWith("/api/admin/opinion-submissions")
      || pathname.startsWith("/api/admin/daily-submission-report")) return "newsroom";
  if (pathname.startsWith("/api/admin/media")
      || pathname.startsWith("/api/admin/live-streams")) return "media";
  if (pathname.startsWith("/api/admin/comments")
      || pathname.startsWith("/api/admin/reports")) return "moderation";
  if (pathname.startsWith("/api/admin/agreement-records/reporters/")
      && method === "POST") return "reporters.manage";
  if (pathname.startsWith("/api/admin/reporter")
      || pathname.startsWith("/api/admin/staff")
      || pathname.startsWith("/api/admin/credential")
      || pathname.startsWith("/api/admin/coverage")
      || pathname.startsWith("/api/admin/states")
      || pathname.startsWith("/api/admin/rto-offices")) return "reporters";
  if (pathname.startsWith("/api/admin/locations")
      || pathname.startsWith("/api/admin/district-range")
      || pathname.startsWith("/api/admin/district-zone")) return "locations";
  return null;
}

function organizationPermissionForAdminPath(pathname, method) {
  if (pathname.startsWith("/api/admin/organization/")) return null;
  if (pathname.startsWith("/api/admin/users")) return "organization.accounts.manage";
  if (pathname.startsWith("/api/admin/dashboard")
      || pathname.startsWith("/api/admin/audit")) return "organization.audit.read";
  if (pathname.startsWith("/api/admin/daily-submission-report")) return "newsroom.articles.read";
  if (pathname.startsWith("/api/admin/hr/")) return "hr.console.access";
  if (pathname.startsWith("/api/admin/articles")) {
    if (pathname.endsWith("/breaking-review")) return "newsroom.articles.publish";
    if (pathname.endsWith("/publish")) return "newsroom.articles.publish";
    if (pathname.endsWith("/transition")) return "newsroom.articles.review";
    if (method === "GET") return "newsroom.articles.read";
    if (method === "POST") return "newsroom.articles.create";
    if (method === "DELETE") return "newsroom.articles.delete";
    return "newsroom.articles.edit";
  }
  if (pathname.startsWith("/api/admin/categories")) return "newsroom.categories.manage";
  if (pathname.startsWith("/api/admin/article-types")) return "newsroom.article_types.manage";
  if (pathname === "/api/admin/opinion-options") return "newsroom.contributors.manage";
  if (pathname.startsWith("/api/admin/contributors")
      || pathname.startsWith("/api/admin/content-assignments")) {
    return "newsroom.contributors.manage";
  }
  if (pathname.startsWith("/api/admin/opinion-submissions")) {
    return "newsroom.opinion.review";
  }
  if (pathname.startsWith("/api/admin/comments")) return "newsroom.comments.moderate";
  if (pathname.startsWith("/api/admin/reports")) return "newsroom.reports.manage";
  if (pathname.startsWith("/api/admin/media")
      || pathname.startsWith("/api/admin/live-streams")) return "newsroom.media.manage";
  if (pathname.startsWith("/api/admin/territory-leadership")) return "newsroom.locations.manage";
  if (pathname.startsWith("/api/admin/locations")
    || pathname.startsWith("/api/admin/district-range")
      || pathname.startsWith("/api/admin/district-zone")) return "newsroom.locations.manage";
  if (pathname.startsWith("/api/admin/reporter-directory") && method === "GET") {
    return "people.directory.read";
  }
  if (pathname === "/api/admin/reporter-applications" && method === "GET"
      || /^\/api\/admin\/reporter-applications\/\d+\/(private-details|review)$/.test(pathname)) {
    return "reporters.applications.review";
  }
  if (pathname === "/api/admin/reporter-review-options" && method === "GET") {
    return "reporters.applications.review";
  }
  if (pathname === "/api/admin/reporter-review-scopes") {
    return "reporters.manage";
  }
  if (pathname.startsWith("/api/admin/reporter")
      || pathname.startsWith("/api/admin/staff")
      || pathname.startsWith("/api/admin/credential")
      || pathname.startsWith("/api/admin/coverage")
      || pathname.startsWith("/api/admin/states")
      || pathname.startsWith("/api/admin/rto-offices")
      || pathname.startsWith("/api/admin/role-agreements")
      || pathname.startsWith("/api/admin/agreement-records")) return "reporters.manage";
  return null;
}

async function adminRoute(request, response, requestUrl, session) {
  const { token, identity } = session;
  const pathname = requestUrl.pathname;
  const isLegacyAdmin = ["admin", "super_admin"].includes(identity.role);
  try {
    if (request.method !== "GET" && !isSameOrigin(request)) {
      sendJson(response, 403, { error: "Cross-origin request rejected." });
      return;
    }
    if (pathname.startsWith("/api/admin/organization/") && identity.role !== "super_admin") {
      sendJson(response, 403, { error: "Only a super admin can configure organization-wide settings." });
      return;
    }
    const moduleForAdminRoute = organizationModuleForAdminPath(pathname);
    if (moduleForAdminRoute
        && !await organizationModuleEnabled(token, moduleForAdminRoute)) {
      sendJson(response, 403, { error: "This organization module is disabled." });
      return;
    }
    const routePermission = organizationPermissionForAdminPath(pathname, request.method);
    const routePermissions = pathname.startsWith("/api/admin/notifications")
      ? adminNotificationPermissions
      : pathname === "/api/admin/reporter-review-scopes"
      ? ["reporters.manage", "newsroom.people.manage"]
      : pathname.startsWith("/api/admin/staff-onboarding")
      ? ["reporters.manage", "reporters.applications.review", "newsroom.people.manage"]
      : request.method === "GET"
        && (pathname === "/api/admin/role-agreements"
          || pathname === "/api/admin/agreement-records")
      ? ["reporters.manage", "newsroom.people.manage"]
      : pathname.startsWith("/api/admin/agreement-records/reporters/")
        && request.method === "POST"
      ? ["reporters.manage", "newsroom.people.manage"]
      : pathname.endsWith("/transition")
      ? ["newsroom.articles.create", "newsroom.articles.edit",
        "newsroom.articles.review", "newsroom.articles.publish",
        "newsroom.articles.reopen"]
      : routePermission ? [routePermission] : [];
    if (!["admin", "super_admin"].includes(identity.role)
        && routePermissions.length === 0
        && !pathname.startsWith("/api/admin/profile")
        && !pathname.startsWith("/api/admin/password")) {
      sendJson(response, 403, { error: "No organization permission is configured for this admin route." });
      return;
    }
    if (routePermissions.length && !["admin", "super_admin"].includes(identity.role)
        && !(await Promise.all(routePermissions.map((permission) =>
          userHasOrganizationCapability(token, permission)))).some(Boolean)) {
      sendJson(response, 403, { error: "Your organization access role does not grant this action." });
      return;
    }

    if (pathname === "/api/admin/reporter-operations" && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_reporter_operations_snapshot", {
        method: "POST",
        token,
        body: {}
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload || {} }
        : { error: apiErrorMessage(result.payload, "Reporter operations could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/reporter-operations/review" && request.method === "POST") {
      const body = await readJsonBody(request, 16 * 1024);
      if (!["pitch", "leave", "expense", "safety"].includes(body.kind)
          || !Number.isSafeInteger(Number(body.id)) || Number(body.id) < 1
          || typeof body.status !== "string"
          || typeof body.note !== "string" || body.note.length > 2000) {
        sendJson(response, 400, { error: "Provide a valid Reporter operation decision and note." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_review_reporter_operation", {
        method: "POST",
        token,
        body: {
          target_kind: body.kind,
          target_id: Number(body.id),
          target_status: body.status,
          target_note: body.note
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Reporter operation decision could not be saved.") });
      return;
    }

    const reporterSupportReply = pathname.match(/^\/api\/admin\/reporter-operations\/tickets\/(\d+)\/reply$/);
    if (reporterSupportReply && request.method === "POST") {
      const body = await readJsonBody(request, 32 * 1024);
      if (typeof body.message !== "string" || body.message.length > 2000
          || !["waiting", "resolved", "closed"].includes(body.status)) {
        sendJson(response, 400, { error: "Provide a valid support reply and ticket status." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_reply_reporter_support_ticket", {
        method: "POST",
        token,
        body: {
          target_ticket: Number(reporterSupportReply[1]),
          target_message: body.message,
          target_status: body.status
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Support ticket could not be updated.") });
      return;
    }

    if (pathname === "/api/admin/reporter-operations/training" && request.method === "POST") {
      const body = await readJsonBody(request, 128 * 1024);
      if (typeof body.title !== "string" || typeof body.description !== "string"
          || typeof body.training_type !== "string" || typeof body.content_url !== "string"
          || typeof body.content_text !== "string" || body.content_text.length > 100000) {
        sendJson(response, 400, { error: "Provide valid Reporter training material." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_save_reporter_training", {
        method: "POST",
        token,
        body: {
          target_id: body.id || null,
          target_title: body.title,
          target_description: body.description,
          target_type: body.training_type,
          target_required: body.is_required === true,
          target_expires_at: body.expires_at || null,
          target_content_url: body.content_url,
          target_content_text: body.content_text,
          target_active: body.is_active !== false
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: { id: result.payload } }
        : { error: apiErrorMessage(result.payload, "Reporter training material could not be saved.") });
      return;
    }

    if (pathname === "/api/admin/reporter-operations/tasks" && request.method === "POST") {
      const body = await readJsonBody(request, 16 * 1024);
      if (typeof body.user_id !== "string" || typeof body.title !== "string"
          || typeof body.description !== "string") {
        sendJson(response, 400, { error: "Choose a Reporter and enter a task title." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_assign_reporter_task", {
        method: "POST",
        token,
        body: {
          target_user: body.user_id,
          target_title: body.title,
          target_description: body.description,
          target_due_at: body.due_at || null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: { id: result.payload } }
        : { error: apiErrorMessage(result.payload, "Reporter task could not be assigned.") });
      return;
    }

    const reporterDeliveryRetry = pathname.match(/^\/api\/admin\/reporter-operations\/deliveries\/(\d+)\/retry$/);
    if (reporterDeliveryRetry && request.method === "POST") {
      await readJsonBody(request, 1024);
      const result = await supabaseRequest(
        "/rest/v1/rpc/chowk_admin_retry_reporter_notification_delivery",
        {
          method: "POST",
          token,
          body: { target_delivery: Number(reporterDeliveryRetry[1]) }
        }
      );
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Notification delivery could not be retried.") });
      return;
    }

    if (pathname === "/api/admin/notifications" && request.method === "GET") {
      const inbox = await supabaseRequest("/rest/v1/rpc/chowk_admin_notification_inbox", {
        method: "POST",
        token,
        body: { target_limit: 40 }
      });
      sendJson(response, inbox.response.status, inbox.response.ok
        ? {
          success: true,
          data: inbox.payload,
          realtime_available: adminNotificationHub.isAvailable(),
          delivery_health: adminNotificationHub.getHealth(),
          reporter_delivery_health: reporterNotificationDelivery.getHealth()
        }
        : { error: apiErrorMessage(inbox.payload, "Admin notifications could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/notifications/read-all" && request.method === "POST") {
      await readJsonBody(request);
      const marked = await supabaseRequest("/rest/v1/rpc/chowk_mark_all_admin_notifications_read", {
        method: "POST",
        token,
        body: {}
      });
      sendJson(response, marked.response.status, marked.response.ok
        ? { success: true, data: { updated: marked.payload } }
        : { error: apiErrorMessage(marked.payload, "Notifications could not be marked as read.") });
      return;
    }

    const notificationReadMatch = pathname.match(/^\/api\/admin\/notifications\/(\d+)$/);
    if (notificationReadMatch && request.method === "PATCH") {
      const notificationId = Number(notificationReadMatch[1]);
      const body = await readJsonBody(request, 16 * 1024);
      if (!Number.isSafeInteger(notificationId) || notificationId < 1 || body.read !== true) {
        sendJson(response, 400, { error: "Choose a valid notification to mark as read." });
        return;
      }
      const marked = await supabaseRequest("/rest/v1/rpc/chowk_mark_admin_notification_read", {
        method: "POST",
        token,
        body: { target_notification_id: notificationId }
      });
      if (!marked.response.ok) {
        sendJson(response, marked.response.status, {
          error: apiErrorMessage(marked.payload, "The notification could not be marked as read.")
        });
        return;
      }
      if (marked.payload !== true) {
        sendJson(response, 404, { error: "The notification could not be found." });
        return;
      }
      sendJson(response, 200, { success: true });
      return;
    }

    if (pathname === "/api/admin/notifications/stream" && request.method === "GET") {
      if (!adminNotificationHub.isAvailable()) {
        sendJson(response, 503, { error: "Live notifications are unavailable." });
        return;
      }
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });
      const unsubscribe = adminNotificationHub.subscribe(identity.id, response);
      let closed = false;
      const closeStream = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        clearTimeout(expireSession);
        unsubscribe();
      };
      const heartbeat = setInterval(() => {
        if (response.destroyed || response.writableEnded) {
          closeStream();
          return;
        }
        try {
          response.write(": keepalive\n\n");
        } catch (error) {
          console.error("Admin notification stream write failed:", error.message);
          closeStream();
          response.destroy();
        }
      }, 25_000);
      const expireSession = setTimeout(() => response.end(), (sessionMaxAge - 60) * 1000);
      response.on("close", closeStream);
      response.write("retry: 5000\n: connected\n\n");
      return;
    }

    if (pathname === "/api/admin/reporter-review-scopes" && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_review_scope_snapshot", {
        method: "POST", token, body: {}
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Reporter review scopes could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/reporter-review-scopes" && request.method === "POST") {
      const body = await readJsonBody(request);
      const locationId = Number(body.location_id);
      if (typeof body.user_id !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.user_id)
          || !Number.isSafeInteger(locationId)
          || locationId < 1
          || typeof body.is_active !== "boolean") {
        sendJson(response, 400, { error: "Choose a valid reviewer, location, and assignment status." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_save_reporter_review_scope", {
        method: "POST",
        token,
        body: {
          target_user: body.user_id,
          target_location: locationId,
          target_is_active: body.is_active
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Reporter reviewer scope could not be saved.") });
      return;
    }

    if (pathname === "/api/admin/reporter-review-options" && request.method === "GET") {
      const reporterPositions = await supabaseRequest(
        "/rest/v1/reporter_positions?select=id,name,position_code,description,is_active&order=name.asc&limit=500",
        { token }
      );
      if (!reporterPositions.response.ok) {
        sendJson(response, reporterPositions.response.status, {
          error: apiErrorMessage(reporterPositions.payload, "Reporter review options could not be loaded.")
        });
        return;
      }
      sendJson(response, 200, {
        success: true,
        data: { reporter_positions: reporterPositions.payload || [] }
      });
      return;
    }

    if (pathname === "/api/admin/territory-leadership" && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_location_leadership_snapshot", {
        method: "POST", token, body: {}
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Territory leadership could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/territory-leadership/roles" && request.method === "POST") {
      const body = await readJsonBody(request);
      const validBody = body && typeof body === "object" && !Array.isArray(body);
      if (!validBody
          || (body.id != null && (typeof body.id !== "string"
            || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.id)))
          || typeof body.role_key !== "string"
          || typeof body.name !== "string"
          || (body.description != null && typeof body.description !== "string")
          || typeof body.location_type !== "string"
          || typeof body.is_active !== "boolean") {
        sendJson(response, 400, { error: "Provide a valid leadership role, location level, and status." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_location_leadership_save_role", {
        method: "POST",
        token,
        body: {
          target_id: body.id || null,
          target_key: body.role_key,
          target_name: body.name,
          target_description: body.description || "",
          target_location_type: body.location_type,
          target_is_active: body.is_active
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "The leadership role could not be saved.") });
      return;
    }

    if (pathname === "/api/admin/territory-leadership/appointments" && request.method === "POST") {
      const body = await readJsonBody(request);
      const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        sendJson(response, 400, { error: "Provide appointment details." });
        return;
      }
      const locationId = Number(body.location_id);
      const startsAt = typeof body.valid_from === "string" ? new Date(body.valid_from) : null;
      const endsAt = typeof body.valid_to === "string" && body.valid_to
        ? new Date(body.valid_to)
        : null;
      if (typeof body.role_id !== "string" || !idPattern.test(body.role_id)
          || typeof body.person_id !== "string" || !idPattern.test(body.person_id)
          || !/^[1-9]\d*$/.test(String(body.location_id))
          || !Number.isSafeInteger(locationId)
          || !["permanent", "acting"].includes(body.appointment_type)
          || !startsAt || Number.isNaN(startsAt.getTime())
          || (body.valid_to && (!endsAt || Number.isNaN(endsAt.getTime())))
          || (body.replace_assignment_id != null
            && (typeof body.replace_assignment_id !== "string" || !idPattern.test(body.replace_assignment_id)))
          || typeof body.reason !== "string"
          || (body.replace_reason != null && typeof body.replace_reason !== "string")) {
        sendJson(response, 400, { error: "Choose an eligible person, role, territory, appointment type, and valid dates." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_location_leadership_save_appointment", {
        method: "POST",
        token,
        body: {
          target_role: body.role_id,
          target_location: locationId,
          target_person: body.person_id,
          target_appointment_type: body.appointment_type,
          target_valid_from: startsAt.toISOString(),
          target_valid_to: endsAt?.toISOString() || null,
          target_reason: body.reason || "",
          target_replace_assignment: body.replace_assignment_id || null,
          target_replace_reason: body.replace_reason || ""
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "The leadership appointment could not be saved.") });
      return;
    }

    const territoryAppointmentEnd = pathname.match(
      /^\/api\/admin\/territory-leadership\/appointments\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/end$/i
    );
    if (territoryAppointmentEnd && request.method === "POST") {
      const body = await readJsonBody(request);
      if (!body || typeof body !== "object" || Array.isArray(body)
          || typeof body.reason !== "string") {
        sendJson(response, 400, { error: "Provide an appointment end or cancellation reason." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_location_leadership_end_appointment", {
        method: "POST",
        token,
        body: {
          target_assignment: territoryAppointmentEnd[1],
          target_end_reason: body.reason || ""
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "The leadership appointment could not be ended.") });
      return;
    }

    if (pathname === "/api/admin/reporter-coverage" && request.method === "GET") {
      const [assignments, locations, staff, reporterRoleAssignments] = await Promise.all([
        supabaseRequestAll(
          "/rest/v1/user_coverage_assignments?select=id,user_id,region_id,zone_id,district_id,city_id,coverage_area_id,include_descendants,valid_from,valid_to&order=valid_from.desc,id.desc",
          { token }
        ),
        supabaseRequestAll(
          "/rest/v1/locations?select=id,name,location_type,parent_id,is_active&order=name.asc,id.asc",
          { token }
        ),
        supabaseRequestAll(
          "/rest/v1/profiles?select=id,email,full_name,role&role=in.(moderator,editor)&order=full_name.asc,id.asc",
          { token }
        ),
        supabaseRequestAll(
          "/rest/v1/staff_role_assignments?select=user_id&role_key_snapshot=eq.reporter&status=eq.active&order=user_id.asc",
          { token }
        )
      ]);
      const failed = [assignments, locations, staff, reporterRoleAssignments]
        .find((result) => !result.response.ok);
      if (failed) {
        sendJson(response, failed.response.status, {
          error: apiErrorMessage(failed.payload, "Reporter coverage could not be loaded.")
        });
        return;
      }
      const reporterIds = [...new Set((reporterRoleAssignments.payload || [])
        .map((assignment) => assignment.user_id)
        .filter((userId) => typeof userId === "string"))];
      let reporterProfiles = [];
      if (reporterIds.length) {
        const reporterProfilesResult = await supabaseRequestAll(
          `/rest/v1/profiles?select=id,email,full_name,role&id=in.(${reporterIds.map(encodeURIComponent).join(",")})`,
          { token }
        );
        if (!reporterProfilesResult.response.ok) {
          sendJson(response, reporterProfilesResult.response.status, {
            error: apiErrorMessage(reporterProfilesResult.payload, "Reporter coverage could not be loaded.")
          });
          return;
        }
        reporterProfiles = (reporterProfilesResult.payload || [])
          .map((profile) => ({ ...profile, workspace_role: "reporter" }));
      }
      sendJson(response, 200, {
        success: true,
        data: {
          assignments: assignments.payload,
          locations: locations.payload,
          staff: [...(staff.payload || []), ...reporterProfiles]
        }
      });
      return;
    }

    if (pathname === "/api/admin/reporter-coverage" && request.method === "POST") {
      const body = await readJsonBody(request);
      const locationId = Number(body.location_id);
      if (typeof body.user_id !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.user_id)
          || !/^[1-9]\d*$/.test(String(body.location_id))
          || !Number.isSafeInteger(locationId)
          || typeof body.include_descendants !== "boolean") {
        sendJson(response, 400, { error: "Choose a staff member, active location, and descendant coverage option." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_assign_coverage", {
        method: "POST",
        token,
        body: {
          target_user: body.user_id,
          target_location: locationId,
          include_children: body.include_descendants
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Reporter coverage could not be assigned.") });
      return;
    }

    const coverageEndRoute = pathname.match(/^\/api\/admin\/reporter-coverage\/([1-9]\d*)\/end$/);
    if (coverageEndRoute && request.method === "POST") {
      const assignmentId = Number(coverageEndRoute[1]);
      if (!Number.isSafeInteger(assignmentId)) {
        sendJson(response, 400, { error: "Coverage assignment ID is invalid." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_end_coverage", {
        method: "POST",
        token,
        body: { target_assignment: assignmentId }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Reporter coverage could not be ended.") });
      return;
    }

    if (pathname === "/api/admin/reporter-credentials" && request.method === "GET") {
      const [credentials, profiles, applications, organizationProfile, agreementResult, cleanupQueue] = await Promise.all([
        supabaseRequestAll(
          "/rest/v1/staff_credentials?select=id,user_id,subject_user_id_snapshot,credential_type,reference_code,verification_token,status,name_snapshot,role_snapshot,reporter_code_snapshot,scope_snapshot,issued_by_name_snapshot,issued_by_role_snapshot,issued_at,valid_from,valid_until,acknowledged_name,acknowledged_at,revoked_by,revoked_at,revoked_reason,authorized_signer_name,authorized_signer_designation,return_address,service_agreement_version_snapshot,avatar_url_snapshot,member_since_snapshot&order=issued_at.desc,id.desc",
          { token }
        ),
        supabaseRequestAll(
          "/rest/v1/profiles?select=id,email,full_name,phone,role,created_at&role=in.(moderator,editor,reporter,subscriber)&order=full_name.asc,id.asc",
          { token }
        ),
        supabaseRequestAll(
          "/rest/v1/reporter_applications?select=id,user_id,status&status=in.(approved,active)&order=reviewed_at.desc.nullslast,created_at.desc,id.desc",
          { token }
        ),
        supabaseRequest(
          "/rest/v1/reporter_organization_profile?select=id,legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified,updated_at&limit=1",
          { token }
        ),
        supabaseRequest(
          "/rest/v1/staff_role_agreement_versions?select=id,version,sha256,template_content,terms_snapshot&role=eq.reporter&status=eq.published&order=published_at.desc&limit=1",
          { token }
        ),
        supabaseRequestAll(
          "/rest/v1/reporter_application_document_cleanup?select=id,owner_user_id,storage_path,reason,status,attempt_count,last_error,requested_at&status=in.(pending,failed)&order=requested_at.asc",
          { token }
        )
      ]);
      const failed = [credentials, profiles, applications, organizationProfile, agreementResult, cleanupQueue]
        .find((result) => !result.response.ok);
      if (failed) {
        sendJson(response, failed.response.status, {
          error: apiErrorMessage(failed.payload, "Reporter credentials could not be loaded.")
        });
        return;
      }
      credentials.payload = await credentialEffectiveStatuses(credentials.payload || [], token);
      const currentAgreement = agreementResult.payload?.[0];
      const reporterApplications = new Map();
      for (const application of applications.payload) {
        if (!reporterApplications.has(application.user_id)) {
          reporterApplications.set(application.user_id, application);
        }
      }
      const reporterUserIds = [...reporterApplications.keys()];
      const currentApplicationIds = [...reporterApplications.values()].map((application) => application.id);
      let profilePhotoResults = [];
      if (currentApplicationIds.length) {
        profilePhotoResults = await Promise.all(chunksOf(currentApplicationIds, 100).map((applicationIds) =>
          supabaseRequestAll(
            `/rest/v1/reporter_application_documents?select=application_id&document_type=eq.profile_photo&application_id=in.(${applicationIds.map(encodeURIComponent).join(",")})`,
            { token }
          )
        ));
        const profilePhotoFailure = profilePhotoResults.find((result) => !result.response.ok);
        if (profilePhotoFailure) {
          sendJson(response, profilePhotoFailure.response.status, {
            error: apiErrorMessage(profilePhotoFailure.payload, "Reporter ID-card photo readiness could not be verified.")
          });
          return;
        }
      }
      let agreementAcceptances = [];
      let onboardingStatusResults = [];
      let reporterProfiles = [];
      let reporterAssignments = [];
      if (reporterUserIds.length) {
        const userIdChunks = chunksOf(reporterUserIds, 100);
        const [acceptanceResults, onboardingResults, reporterProfileResults, reporterAssignmentResults] = await Promise.all([
          currentAgreement
            ? Promise.all(userIdChunks.map((userIds) => supabaseRequestAll(
              `/rest/v1/staff_role_agreement_acceptances?select=user_id,role,agreement_version_id,agreement_sha256,rendered_content,rendered_sha256&role=eq.reporter&agreement_version_id=eq.${encodeURIComponent(currentAgreement.id)}&agreement_sha256=eq.${encodeURIComponent(currentAgreement.sha256)}&user_id=in.(${userIds.map(encodeURIComponent).join(",")})`,
              { token }
            )))
            : Promise.resolve([]),
          Promise.all(userIdChunks.map((userIds) => supabaseRequest(
            "/rest/v1/rpc/chowk_admin_reporter_onboarding_status",
            { method: "POST", token, body: { target_users: userIds } }
          ))),
          Promise.all(userIdChunks.map((userIds) => supabaseRequestAll(
            `/rest/v1/reporter_profiles?select=user_id,reporter_code&user_id=in.(${userIds.map(encodeURIComponent).join(",")})`,
            { token }
          ))),
          Promise.all(userIdChunks.map((userIds) => supabaseRequestAll(
            `/rest/v1/reporter_assignments?select=user_id,rto:rto_offices(rto_code,state:states(state_code)),reporter_position:reporter_positions(position_code)&effective_to=is.null&user_id=in.(${userIds.map(encodeURIComponent).join(",")})`,
            { token }
          )))
        ]);
        const onboardingFailure = [
          ...acceptanceResults,
          ...onboardingResults,
          ...reporterProfileResults,
          ...reporterAssignmentResults
        ]
          .find((result) => !result.response.ok);
        if (onboardingFailure) {
          sendJson(response, onboardingFailure.response.status, {
            error: apiErrorMessage(onboardingFailure.payload, "Reporter agreement and assignment eligibility could not be verified.")
          });
          return;
        }
        agreementAcceptances = acceptanceResults.flatMap((result) => result.payload || []);
        onboardingStatusResults = onboardingResults;
        reporterProfiles = reporterProfileResults.flatMap((result) => result.payload || []);
        reporterAssignments = reporterAssignmentResults.flatMap((result) => result.payload || []);
      }
      const acceptedReporterIds = new Set(agreementAcceptances
        .filter((acceptance) => isCurrentReporterAgreementAcceptance(acceptance, currentAgreement))
        .map((acceptance) => acceptance.user_id));
      const onboardingStatusRows = onboardingStatusResults.flatMap((result) => result.payload || []);
      const verifiedReporterRows = onboardingStatusRows.filter((row) => row.mobile_otp_verified === true);
      const verifiedReporterIds = new Set(verifiedReporterRows.map((row) => row.user_id));
      const mobileOtpVerifiedAtByUser = new Map(
        verifiedReporterRows.map((row) => [row.user_id, row.phone_confirmed_at])
      );
      const activeReporterIds = new Set(
        onboardingStatusRows.filter((row) => row.reporter_access_active === true).map((row) => row.user_id)
      );
      const activeReporterRoleAssignmentIds = new Set(
        onboardingStatusRows
          .filter((row) => row.reporter_role_assignment_active === true)
          .map((row) => row.user_id)
      );
      const reporterIdReadyIds = new Set(reporterProfiles
        .filter((reporter) => typeof reporter.reporter_code === "string" && reporter.reporter_code.trim())
        .map((reporter) => reporter.user_id));
      const reporterCodeByUser = new Map(
        reporterProfiles.map((reporter) => [reporter.user_id, reporter.reporter_code])
      );
      const reporterAssignmentReadyIds = new Set(reporterAssignments.map((assignment) => assignment.user_id));
      const profilePhotoReadyApplicationIds = new Set(
        profilePhotoResults.flatMap((result) => result.payload || [])
          .map((document) => String(document.application_id))
      );
      const organization = organizationProfile.payload?.[0];
      const organizationProfileReady = Boolean(
        organization?.is_verified
        && organization.legal_name
        && organization.registered_address
        && organization.official_email
        && organization.official_phone
      );
      const todayParts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit"
      }).formatToParts(new Date()).map((part) => [part.type, part.value]));
      const today = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
      const staff = profiles.payload
        .filter((profile) => ["reporter", "moderator", "editor"].includes(profile.role)
          || reporterApplications.has(profile.id))
        .map((profile) => {
          const application = reporterApplications.get(profile.id);
          const isApprovedReporter = Boolean(application);
          const hasAcceptedAgreement = isApprovedReporter && acceptedReporterIds.has(profile.id);
          const hasVerifiedMobile = isApprovedReporter && verifiedReporterIds.has(profile.id);
          const hasReporterId = isApprovedReporter && reporterIdReadyIds.has(profile.id);
          const hasReporterAssignment = isApprovedReporter && reporterAssignmentReadyIds.has(profile.id);
          const hasReporterPhoto = isApprovedReporter
            && profilePhotoReadyApplicationIds.has(String(application.id));
          const assignments = reporterAssignments.filter((item) => item.user_id === profile.id);
          const reporterCode = reporterCodeByUser.get(profile.id) || "";
          const matchesCurrentAssignment = (credential) => {
            const scope = credential.scope_snapshot || {};
            return credential.reporter_code_snapshot === reporterCode
              && assignments.some((assignment) =>
                assignment.rto?.state?.state_code === scope.state_code
                  && assignment.rto?.rto_code === scope.rto_code
                  && assignment.reporter_position?.position_code === (
                    scope.reporter_position_code
                      || scope.reporter_type_code
                      || scope.reporter_designation_code
                  )
              );
          };
          const hasMatchingAuthorityLetter = credentials.payload.some((credential) =>
            credential.subject_user_id_snapshot === profile.id
              && credential.credential_type === "authority_letter"
              && ["active", "pending_acceptance"].includes(credential.status)
              && !credential.revoked_at
              && matchesCurrentAssignment(credential)
          );
          const hasMatchingAcknowledgedAuthority = credentials.payload.some((credential) => {
            if (credential.subject_user_id_snapshot !== profile.id
                || credential.credential_type !== "authority_letter"
                || credential.status !== "active"
                || !credential.acknowledged_at
                || credential.revoked_at
                || credential.valid_from > today
                || credential.valid_until < today
                || credential.reporter_code_snapshot !== reporterCode
                || !assignments.length) return false;
            return matchesCurrentAssignment(credential);
          });
          const hasActiveReporterRoleAssignment = activeReporterRoleAssignmentIds.has(profile.id);
          const hasActiveReporterAccess = activeReporterIds.has(profile.id);
          const reporterAccessBlockers = [];
          if (isApprovedReporter && application.status !== "active") {
            reporterAccessBlockers.push("Application has not reached active status.");
          }
          if (!hasAcceptedAgreement) reporterAccessBlockers.push("Current Reporter job agreement is not accepted.");
          if (!hasReporterId) reporterAccessBlockers.push("Stable Reporter ID is missing.");
          if (!hasReporterAssignment) reporterAccessBlockers.push("Current reporting assignment is missing.");
          if (!hasMatchingAcknowledgedAuthority) {
            reporterAccessBlockers.push("No valid, acknowledged authority letter matches the current Reporter ID and assignment.");
          }
          if (!hasActiveReporterRoleAssignment) reporterAccessBlockers.push("Active Reporter role assignment is missing.");
          if (!hasActiveReporterAccess && !reporterAccessBlockers.length) {
            reporterAccessBlockers.push("Access check disagrees with the onboarding records; verify database migration state and access RPC.");
          }
          const hasAcceptedAuthorityLetter = hasMatchingAcknowledgedAuthority;
          const canIssueReporterCredential = organizationProfileReady
            && hasAcceptedAgreement
            && hasReporterId
            && hasReporterAssignment;
          return {
            ...profile,
            ...(isApprovedReporter ? {
              onboarding_status: application.status,
              reporter_agreement_accepted: hasAcceptedAgreement,
              reporter_mobile_otp_verified: hasVerifiedMobile,
              reporter_mobile_otp_verified_at: mobileOtpVerifiedAtByUser.get(profile.id) || null,
              reporter_active_access: hasActiveReporterAccess,
              reporter_role_assignment_active: hasActiveReporterRoleAssignment,
              reporter_access_blockers: reporterAccessBlockers,
              reporter_code: reporterCode,
              reporter_id_ready: hasReporterId,
              reporter_assignment_ready: hasReporterAssignment,
              reporter_organization_profile_ready: organizationProfileReady,
              reporter_assignment_scopes: reporterAssignments
                .filter((assignment) => assignment.user_id === profile.id)
                .map((assignment) => ({
                  state_code: assignment.rto?.state?.state_code || "",
                  rto_code: assignment.rto?.rto_code || "",
                  reporter_position_code: assignment.reporter_position?.position_code || ""
                })),
              reporter_profile_photo_ready: hasReporterPhoto,
              reporter_authority_letter_issued: hasMatchingAuthorityLetter,
              reporter_authority_letter_accepted: hasAcceptedAuthorityLetter,
              reporter_id_card_issued: credentials.payload.some((credential) =>
                credential.subject_user_id_snapshot === profile.id
                  && credential.credential_type === "id_card"
                  && credential.status === "active"
                  && !credential.revoked_at
                  && credential.valid_from <= today
                  && credential.valid_until >= today
              ),
              can_issue_id_card: canIssueReporterCredential
                && hasReporterPhoto
                && hasAcceptedAuthorityLetter,
              can_receive_authority_letter: canIssueReporterCredential
            } : {})
          };
        });
      sendJson(response, 200, {
        success: true,
        data: {
          credentials: credentials.payload,
          staff,
          cleanup_tasks: cleanupQueue.payload || [],
          organization_profile: organizationProfile.payload?.[0] || null
        }
      });
      return;
    }

    if (pathname === "/api/admin/reporter-credentials" && request.method === "POST") {
      const body = await readJsonBody(request);
      const isDateOnly = (value) => {
        if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = new Date(`${value}T00:00:00.000Z`);
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
      };
      if (typeof body.user_id !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.user_id)
          || !["id_card", "authority_letter"].includes(body.credential_type)
          || !isDateOnly(body.valid_from)
          || !isDateOnly(body.valid_until)
          || body.valid_until < body.valid_from) {
        sendJson(response, 400, { error: "Choose a valid staff member, credential type, and validity period." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_issue_credential", {
        method: "POST",
        token,
        body: {
          target_user: body.user_id,
          credential_kind: body.credential_type,
          start_date: body.valid_from,
          end_date: body.valid_until,
          signer_name: body.signer_name || "",
          signer_designation: body.signer_designation || "",
          signer_address: body.return_address || ""
        }
      });
      const issuanceError = apiErrorMessage(result.payload, "Staff credential could not be issued.");
      const errorReference = result.response.status >= 409
        ? databaseErrorReference(result.payload)
        : "";
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: `${issuanceError}${errorReference}` });
      return;
    }

    const credentialRevokeRoute = pathname.match(/^\/api\/admin\/reporter-credentials\/([1-9]\d*)\/revoke$/);
    if (credentialRevokeRoute && request.method === "POST") {
      const credentialId = Number(credentialRevokeRoute[1]);
      if (!Number.isSafeInteger(credentialId)) {
        sendJson(response, 400, { error: "Credential ID is invalid." });
        return;
      }
      const body = await readJsonBody(request);
      if (typeof body.reason !== "string" || body.reason.trim().length < 2 || body.reason.trim().length > 500) {
        sendJson(response, 400, { error: "Enter a revocation reason between 2 and 500 characters." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_revoke_credential", {
        method: "POST",
        token,
        body: {
          target_credential: credentialId,
          reason: body.reason.trim()
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Staff credential could not be revoked.") });
      return;
    }

    const credentialPrintRoute = pathname.match(/^\/api\/admin\/reporter-credentials\/([1-9]\d*)\/print$/);
    if (credentialPrintRoute && request.method === "GET") {
      if (!Number.isSafeInteger(Number(credentialPrintRoute[1]))) {
        sendJson(response, 400, { error: "Credential ID is invalid." });
        return;
      }
      const result = await supabaseRequest(
        `/rest/v1/staff_credentials?select=id,subject_user_id_snapshot,credential_type,reference_code,verification_token,status,name_snapshot,role_snapshot,reporter_code_snapshot,scope_snapshot,issued_by_name_snapshot,issued_by_role_snapshot,issued_at,valid_from,valid_until,authorized_signer_name,authorized_signer_designation,return_address,service_agreement_version_snapshot,avatar_url_snapshot,member_since_snapshot,details_snapshot,organization_snapshot&id=eq.${credentialPrintRoute[1]}&limit=1`,
        { token }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Credential could not be loaded for printing.")
        });
        return;
      }
      const credential = result.payload?.[0];
      if (!credential) {
        sendJson(response, 404, { error: "Credential was not found." });
        return;
      }
      const html = await renderVerifiedCredentialPrintPage(credential, request, token);
      response.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff"
      });
      response.end(html);
      return;
    }

    if (pathname === "/api/admin/organization/configuration" && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_configuration_snapshot", {
        method: "POST", token, body: {}
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Organization configuration could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/organization/identity" && request.method === "PUT") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_identity", {
        method: "POST",
        token,
        body: {
          target_name: body.display_name,
          target_legal_name: body.legal_name || "",
          target_website_url: body.website_url || "",
          target_contact_email: body.contact_email || "",
          target_contact_phone: body.contact_phone || "",
          target_country_code: body.country_code,
          target_locale: body.locale,
          target_timezone: body.timezone,
          target_currency_code: body.currency_code
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Organization identity could not be saved.") });
      return;
    }

    const organizationPersonRoute = pathname.match(
      /^\/api\/admin\/organization\/people\/([0-9a-f-]{36})\/access$/i
    );
    if (organizationPersonRoute && request.method === "PUT") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_set_person_access", {
        method: "POST",
        token,
        body: {
          target_relationship: organizationPersonRoute[1],
          target_access_role: body.access_role_id || null,
          target_department: body.department_id || null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Organization member access could not be updated.") });
      return;
    }

    if (pathname === "/api/admin/organization/settings" && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_setting", {
        method: "POST",
        token,
        body: {
          target_key: body.setting_key,
          target_value: body.value,
          target_description: body.description || "",
          expected_revision: Number.isInteger(body.revision) ? body.revision : null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Organization setting could not be saved.") });
      return;
    }

    const organizationSettingRoute = pathname.match(
      /^\/api\/admin\/organization\/settings\/([0-9a-f-]{36})$/i
    );
    if (organizationSettingRoute && request.method === "DELETE") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_archive_setting", {
        method: "POST", token, body: { target_id: organizationSettingRoute[1] }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Organization setting could not be archived.") });
      return;
    }

    const organizationModuleRoute = pathname.match(
      /^\/api\/admin\/organization\/modules\/([a-z][a-z0-9_-]{1,79})$/i
    );
    if (organizationModuleRoute && request.method === "PUT") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_set_module", {
        method: "POST",
        token,
        body: {
          target_module: organizationModuleRoute[1],
          target_enabled: body.is_enabled,
          target_configuration: body.configuration || {},
          expected_revision: Number.isInteger(body.revision) ? body.revision : null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Organization module configuration could not be saved.") });
      return;
    }

    if (pathname === "/api/admin/organization/workflows" && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_workflow", {
        method: "POST", token,
        body: {
          target_id: body.id || null,
          target_module: body.module_key,
          target_key: body.workflow_key,
          target_name: body.name,
          target_description: body.description || "",
          target_active: body.is_active !== false
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Organization workflow could not be saved.") });
      return;
    }

    const workflowStateRoute = pathname.match(
      /^\/api\/admin\/organization\/workflows\/([0-9a-f-]{36})\/states$/i
    );
    if (workflowStateRoute && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_workflow_state", {
        method: "POST", token,
        body: {
          target_workflow: workflowStateRoute[1],
          target_id: body.id || null,
          target_key: body.state_key,
          target_label: body.label,
          target_initial: body.is_initial === true,
          target_terminal: body.is_terminal === true,
          target_sort_order: Number.isInteger(body.sort_order) ? body.sort_order : 0
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Workflow state could not be saved.") });
      return;
    }

    const workflowStateDeleteRoute = pathname.match(
      /^\/api\/admin\/organization\/workflows\/([0-9a-f-]{36})\/states\/([0-9a-f-]{36})$/i
    );
    if (workflowStateDeleteRoute && request.method === "DELETE") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_delete_workflow_state", {
        method: "POST", token,
        body: {
          target_workflow: workflowStateDeleteRoute[1],
          target_id: workflowStateDeleteRoute[2]
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Workflow state could not be deleted.") });
      return;
    }

    const workflowTransitionRoute = pathname.match(
      /^\/api\/admin\/organization\/workflows\/([0-9a-f-]{36})\/transitions$/i
    );
    if (workflowTransitionRoute && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_workflow_transition", {
        method: "POST", token,
        body: {
          target_workflow: workflowTransitionRoute[1],
          target_id: body.id || null,
          target_from: body.from_state_id,
          target_to: body.to_state_id,
          target_key: body.transition_key,
          target_label: body.label,
          target_permission: body.required_permission,
          target_requires_reason: body.requires_reason === true,
          target_requires_approval: body.requires_approval === true,
          target_sort_order: Number.isInteger(body.sort_order) ? body.sort_order : 0,
          target_active: body.is_active !== false
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Workflow transition could not be saved.") });
      return;
    }

    const workflowTransitionDeleteRoute = pathname.match(
      /^\/api\/admin\/organization\/workflow-transitions\/([0-9a-f-]{36})$/i
    );
    if (workflowTransitionDeleteRoute && request.method === "DELETE") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_delete_workflow_transition", {
        method: "POST", token, body: { target_id: workflowTransitionDeleteRoute[1] }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Workflow transition could not be deleted.") });
      return;
    }

    const organizationWorkflowRoute = pathname.match(
      /^\/api\/admin\/organization\/workflows\/([0-9a-f-]{36})$/i
    );
    if (organizationWorkflowRoute && request.method === "DELETE") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_org_delete_workflow", {
        method: "POST", token, body: { target_id: organizationWorkflowRoute[1] }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Organization workflow could not be deleted.") });
      return;
    }

    if (pathname.startsWith("/api/admin/hr/") && identity.role !== "super_admin"
        && !await hasHrConsoleAccess(token)) {
      sendJson(response, 403, { error: "HR workspace access is required." });
      return;
    }
    if (pathname.startsWith("/api/admin/hr/")) {
      if (pathname === "/api/admin/hr/configuration" && request.method === "GET") {
        const [snapshot, models, departmentHeads] = await Promise.all([
          supabaseRequest("/rest/v1/rpc/chowk_hr_configuration_snapshot", {
            method: "POST", token, body: {}
          }),
          supabaseRequest("/rest/v1/rpc/chowk_org_model_snapshot", {
            method: "POST", token, body: {}
          }),
          supabaseRequest("/rest/v1/rpc/chowk_hr_department_head_snapshot", {
            method: "POST", token, body: {}
          })
        ]);
        const failed = [snapshot, models, departmentHeads].find((result) => !result.response.ok);
        sendJson(response, failed?.response.status || 200, failed
          ? { error: apiErrorMessage(failed.payload, "HR configuration could not be loaded.") }
          : {
            success: true,
            data: {
              ...snapshot.payload,
              ...models.payload,
              ...departmentHeads.payload
            }
          });
        return;
      }

      if (pathname === "/api/admin/hr/department-head-appointments" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_save_department_head_appointment", {
          method: "POST",
          token,
          body: {
            target_department_id: body.department_id,
            target_employee_id: body.employee_id,
            target_appointment_type: body.appointment_type,
            target_valid_from: body.valid_from,
            target_valid_to: body.valid_to || null,
            target_reason: body.reason,
            target_replace_appointment: body.replace_appointment_id || null,
            target_replace_reason: body.replace_reason || ""
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The department head appointment could not be saved.") });
        return;
      }

      const departmentHeadEndRoute = pathname.match(
        /^\/api\/admin\/hr\/department-head-appointments\/([0-9a-f-]{36})\/end$/i
      );
      if (departmentHeadEndRoute && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_end_department_head_appointment", {
          method: "POST",
          token,
          body: {
            target_appointment: departmentHeadEndRoute[1],
            target_end_reason: body.end_reason || ""
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The department head appointment could not be ended.") });
        return;
      }

      if (pathname === "/api/admin/hr/models" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_model", {
          method: "POST",
          token,
          body: {
            target_id: body.id || null,
            target_key: body.model_key,
            target_name: body.name,
            target_description: body.description || "",
            target_initial_status: body.initial_status || "draft",
            target_workflow_enabled: body.workflow_enabled === true,
            target_is_active: body.is_active !== false
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The organization model could not be saved.") });
        return;
      }

      const modelFieldRoute = pathname.match(
        /^\/api\/admin\/hr\/models\/([0-9a-f-]{36})\/fields$/i
      );
      if (modelFieldRoute && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_model_field", {
          method: "POST",
          token,
          body: {
            target_model: modelFieldRoute[1],
            target_id: body.id || null,
            target_key: body.field_key,
            target_label: body.label,
            target_type: body.field_type,
            target_required: body.is_required === true,
            target_active: body.is_active !== false,
            target_sort_order: Number.isInteger(body.sort_order) ? body.sort_order : 0,
            target_options: Array.isArray(body.options) ? body.options : []
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The model field could not be saved.") });
        return;
      }

      const modelFieldDeleteRoute = pathname.match(
        /^\/api\/admin\/hr\/model-fields\/([0-9a-f-]{36})$/i
      );
      if (modelFieldDeleteRoute && request.method === "DELETE") {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_delete_model_field", {
          method: "POST", token, body: { target_id: modelFieldDeleteRoute[1] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The model field could not be deleted.") });
        return;
      }

      const modelPermissionsRoute = pathname.match(
        /^\/api\/admin\/hr\/models\/([0-9a-f-]{36})\/roles\/([0-9a-f-]{36})$/i
      );
      if (modelPermissionsRoute && request.method === "PUT") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_set_model_permissions", {
          method: "POST",
          token,
          body: {
            target_model: modelPermissionsRoute[1],
            target_role: modelPermissionsRoute[2],
            target_permissions: Array.isArray(body.permissions) ? body.permissions : null
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "Model permissions could not be saved.") });
        return;
      }

      const modelTransitionRoute = pathname.match(
        /^\/api\/admin\/hr\/models\/([0-9a-f-]{36})\/transitions$/i
      );
      if (modelTransitionRoute && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_save_model_transition", {
          method: "POST",
          token,
          body: {
            target_model: modelTransitionRoute[1],
            target_id: body.id || null,
            target_from: body.from_status,
            target_to: body.to_status,
            target_label: body.label,
            target_action: body.required_action,
            target_sort_order: Number.isInteger(body.sort_order) ? body.sort_order : 0
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The workflow transition could not be saved.") });
        return;
      }

      const modelTransitionDeleteRoute = pathname.match(
        /^\/api\/admin\/hr\/model-transitions\/([0-9a-f-]{36})$/i
      );
      if (modelTransitionDeleteRoute && request.method === "DELETE") {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_delete_model_transition", {
          method: "POST", token, body: { target_id: modelTransitionDeleteRoute[1] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The workflow transition could not be deleted.") });
        return;
      }

      const modelDeleteRoute = pathname.match(/^\/api\/admin\/hr\/models\/([0-9a-f-]{36})$/i);
      if (modelDeleteRoute && request.method === "DELETE") {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_org_delete_unused_model", {
          method: "POST", token, body: { target_id: modelDeleteRoute[1] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The unused model could not be deleted.") });
        return;
      }

      const saveRoutes = {
        departments: {
          functionName: "chowk_hr_save_department",
          body: (value) => ({
            target_id: value.id || null,
            target_key: value.department_key,
            target_name: value.name,
            target_description: value.description || "",
            target_parent_id: value.parent_id || null,
            target_is_active: value.is_active !== false
          })
        },
        positions: {
          functionName: "chowk_hr_save_position",
          body: (value) => ({
            target_id: value.id || null,
            target_key: value.position_key,
            target_title: value.title,
            target_description: value.description || "",
            target_department_id: value.department_id || null,
            target_is_active: value.is_active !== false
          })
        },
        "access-roles": {
          functionName: "chowk_hr_save_access_role",
          body: (value) => ({
            target_id: value.id || null,
            target_key: value.role_key,
            target_name: value.name,
            target_description: value.description || "",
            target_is_active: value.is_active !== false
          })
        },
        policies: {
          functionName: "chowk_hr_save_policy",
          body: (value) => ({
            target_id: value.id || null,
            target_key: value.policy_key,
            target_title: value.title,
            target_description: value.description || "",
            target_department_id: value.department_id || null,
            target_access_role_id: value.access_role_id || null,
            target_requires_acceptance: value.requires_acceptance !== false,
            target_is_active: value.is_active !== false
          })
        }
      };

      const assignmentChangeRoute = pathname.match(
        /^\/api\/admin\/hr\/assignments\/([0-9a-f-]{36})\/change$/i
      );
      if (assignmentChangeRoute && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_change_employee_assignment", {
          method: "POST",
          token,
          body: {
            target_id: assignmentChangeRoute[1],
            target_department_id: body.department_id || null,
            target_position_id: body.position_id || null,
            target_access_role_id: body.access_role_id,
            target_manager_employee_id: body.manager_employee_id || null,
            target_status: body.status,
            target_is_primary: body.is_primary !== false,
            target_starts_at: body.starts_at || null,
            target_end_reason: body.end_reason || "",
            target_employment_type: body.employment_type || null
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The employee assignment could not be changed.") });
        return;
      }

      const assignmentDeleteRoute = pathname.match(
        /^\/api\/admin\/hr\/assignments\/([0-9a-f-]{36})$/i
      );
      const assignmentEndRoute = pathname.match(
        /^\/api\/admin\/hr\/assignments\/([0-9a-f-]{36})\/end$/i
      );
      if (assignmentEndRoute && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_end_employee_assignment", {
          method: "POST",
          token,
          body: {
            target_id: assignmentEndRoute[1],
            target_end_at: body.ends_at || null,
            target_end_reason: body.end_reason || ""
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The employee assignment could not be ended.") });
        return;
      }

      if (assignmentDeleteRoute && request.method === "DELETE") {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_delete_assignment", {
          method: "POST", token, body: { target_id: assignmentDeleteRoute[1] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The employee assignment could not be deleted.") });
        return;
      }

      const employeeDeleteRoute = pathname.match(
        /^\/api\/admin\/hr\/employees\/([0-9a-f-]{36})$/i
      );
      if (employeeDeleteRoute && request.method === "DELETE") {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_delete_employee", {
          method: "POST", token, body: { target_employee: employeeDeleteRoute[1] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The employee HR record could not be deleted.") });
        return;
      }

      const collection = pathname.match(/^\/api\/admin\/hr\/(departments|positions|access-roles|policies)$/);
      if (collection && request.method === "POST") {
        const config = saveRoutes[collection[1]];
        const body = await readJsonBody(request);
        const result = await supabaseRequest(`/rest/v1/rpc/${config.functionName}`, {
          method: "POST",
          token,
          body: config.body(body)
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, `The HR ${collection[1]} record could not be saved.`) });
        return;
      }

      const permissionsRoute = pathname.match(/^\/api\/admin\/hr\/access-roles\/([0-9a-f-]{36})\/permissions$/i);
      if (permissionsRoute && request.method === "PUT") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_set_role_permissions", {
          method: "POST",
          token,
          body: {
            target_role_id: permissionsRoute[1],
            target_permissions: Array.isArray(body.permissions) ? body.permissions : null
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "Role permissions could not be saved.") });
        return;
      }

      if (pathname === "/api/admin/hr/assignments" && request.method === "POST") {
        const body = await readJsonBody(request);
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_save_employee_assignment", {
          method: "POST",
          token,
          body: {
            target_id: body.id || null,
            target_employee_id: body.employee_id,
            target_department_id: body.department_id || null,
            target_position_id: body.position_id || null,
            target_access_role_id: body.access_role_id,
            target_manager_employee_id: body.manager_employee_id || null,
            target_status: body.status,
            target_is_primary: body.is_primary !== false,
            target_starts_at: body.starts_at || null,
            target_end_reason: body.end_reason || "",
            target_employment_type: body.employment_type || null
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The employee assignment could not be saved.") });
        return;
      }

      if (pathname === "/api/admin/hr/invitations" && request.method === "POST") {
        const body = await readJsonBody(request);
        const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
        const accessRoleId = typeof body.access_role_id === "string" && /^[0-9a-f-]{36}$/i.test(body.access_role_id)
          ? body.access_role_id
          : "";
        const employmentType = ["full_time", "part_time", "fixed_term", "temporary", "intern", "other"]
          .includes(body.employment_type) ? body.employment_type : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || !accessRoleId || !employmentType) {
          sendJson(response, 400, { error: "Enter a valid email address, employment type, and access role." });
          return;
        }
        let invitedUser;
        try {
          invitedUser = await inviteSupabaseUser(
            email,
            "hr_employee",
            new URL("/employee-policies", requestOrigin(request)).toString(),
            "employee"
          );
        } catch (error) {
          sendJson(response, error.statusCode || 502, { error: error.message });
          return;
        }
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_save_employee_assignment", {
          method: "POST",
          token,
          body: {
            target_id: null,
            target_employee_id: invitedUser.id,
            target_department_id: body.department_id || null,
            target_position_id: body.position_id || null,
            target_access_role_id: accessRoleId,
            target_manager_employee_id: body.manager_employee_id || null,
            target_status: "pending",
            target_is_primary: true,
            target_starts_at: null,
            target_end_reason: "",
            target_employment_type: employmentType
          }
        });
        if (!result.response.ok) {
          try {
            await deleteSupabaseAuthUser(invitedUser.id);
          } catch (cleanupError) {
            console.error("Could not clean up an incomplete HR invitation:", cleanupError.message);
            sendJson(response, 502, {
              error: `The invitation was sent but its HR assignment failed and the new account could not be removed. Contact support with account ${email}.`
            });
            return;
          }
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "The HR invitation could not be initialized. The incomplete account was removed.")
          });
          return;
        }
        sendJson(response, 201, { success: true, data: { employee_id: invitedUser.id, email } });
        return;
      }

      const draftRoute = pathname.match(/^\/api\/admin\/hr\/policies\/([0-9a-f-]{36})\/versions$/i);
      if (draftRoute && request.method === "POST") {
        const body = await readJsonBody(request);
        const content = typeof body.content === "string" ? body.content : "";
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_save_policy_draft", {
          method: "POST",
          token,
          body: {
            target_policy_id: draftRoute[1],
            target_id: body.id || null,
            target_version: body.version,
            target_content: content,
            target_sha256: createHash("sha256").update(content, "utf8").digest("hex")
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: result.payload }
          : { error: apiErrorMessage(result.payload, "The policy draft could not be saved.") });
        return;
      }

      const publishPolicyRoute = pathname.match(/^\/api\/admin\/hr\/policy-versions\/([0-9a-f-]{36})\/publish$/i);
      if (publishPolicyRoute && request.method === "POST") {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_publish_policy_version", {
          method: "POST",
          token,
          body: { target_id: publishPolicyRoute[1] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The policy version could not be published.") });
        return;
      }

      const deleteRoute = pathname.match(/^\/api\/admin\/hr\/(departments|positions|access-roles|policies|policy-versions)\/([0-9a-f-]{36})$/i);
      if (deleteRoute && request.method === "DELETE") {
        if (deleteRoute[1] === "policies" || deleteRoute[1] === "policy-versions") {
          const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_delete_policy_record", {
            method: "POST",
            token,
            body: {
              target_table: deleteRoute[1] === "policies" ? "policy" : "policy_version",
              target_id: deleteRoute[2]
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true }
            : { error: apiErrorMessage(result.payload, "This HR policy record could not be deleted.") });
          return;
        }
        const tableName = {
          departments: "department",
          positions: "position",
          "access-roles": "access_role"
        }[deleteRoute[1]];
        const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_delete_unused_draft", {
          method: "POST",
          token,
          body: { target_table: tableName, target_id: deleteRoute[2] }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "This HR record could not be deleted.") });
        return;
      }

      sendJson(response, 404, { error: "HR management route not found." });
      return;
    }
    const delegatedStaffReviewRoute = (
      pathname === "/api/admin/staff-onboarding" && request.method === "GET"
    ) || (
      /^\/api\/admin\/staff-onboarding\/[0-9a-f-]{36}\/review$/i.test(pathname)
      && request.method === "POST"
    );
    const delegatedAgreementRead = request.method === "GET"
      && (pathname === "/api/admin/role-agreements"
        || pathname === "/api/admin/agreement-records");
    if (!isLegacyAdmin
        && !pathname.startsWith("/api/admin/hr/")
        && !delegatedStaffReviewRoute
        && !delegatedAgreementRead) {
      sendJson(response, 403, { error: "Delegated HR access is limited to HR management endpoints." });
      return;
    }
    if (pathname === "/api/admin/role-agreements" && request.method === "GET") {
      const [rolesResult, termsResult, versionsResult] = await Promise.all([
        supabaseRequest("/rest/v1/staff_role_definitions?select=role_key,display_name,is_active&is_active=eq.true&order=display_name.asc", { token }),
        supabaseRequest("/rest/v1/staff_role_agreement_terms?select=role,terms,updated_at,updated_by", { token }),
        supabaseRequest("/rest/v1/staff_role_agreement_versions?select=id,role,version,status,sha256,created_at,published_at,template_content,terms_snapshot&order=created_at.desc&limit=100", { token })
      ]);
      for (const result of [rolesResult, termsResult, versionsResult]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Role agreement setup could not be loaded.")
          });
          return;
        }
      }
      const roles = rolesResult.payload || [];
      const termsByRole = new Map((termsResult.payload || []).map((row) => [row.role, row]));
      const versionsByRole = new Map();
      for (const version of versionsResult.payload || []) {
        const versions = versionsByRole.get(version.role) || [];
        versions.push(version);
        versionsByRole.set(version.role, versions);
      }
      sendJson(response, 200, {
        success: true,
        data: {
          roles: roles.map((roleDefinition) => {
            const role = roleDefinition.role_key;
            return {
              role,
              label: roleDefinition.display_name,
              terms: termsByRole.get(role)?.terms || {},
              default_template_content: role === "reporter"
                ? reporterJobAgreementDefaultTemplate
                : null,
              versions: versionsByRole.get(role) || []
            };
          }),
          can_edit_wording: identity.role === "super_admin"
        }
      });
      return;
    }

    if (pathname === "/api/admin/agreement-records" && request.method === "GET") {
      const requestedRole = requestUrl.searchParams.get("role") || "all";
      const roleDefinitions = await supabaseRequest(
        "/rest/v1/staff_role_definitions?select=id,role_key,display_name&is_active=eq.true",
        { token }
      );
      if (!roleDefinitions.response.ok) {
        sendJson(response, roleDefinitions.response.status, {
          error: apiErrorMessage(roleDefinitions.payload, "Staff roles could not be loaded.")
        });
        return;
      }
      const roleDefinitionsById = new Map((roleDefinitions.payload || []).map((role) => [role.id, role]));
      const supportedRoles = new Set(Array.from(roleDefinitionsById.values(), (role) => role.role_key));
      if (requestedRole !== "all" && !supportedRoles.has(requestedRole)) {
        sendJson(response, 400, { error: "Choose a supported agreement role." });
        return;
      }

      const requests = [];
      requests.push(
        supabaseRequest(
          "/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified&limit=1",
          { token }
        ).then((result) => ({ kind: "reporter-organization", result }))
      );
      if (requestedRole === "all" || requestedRole === "reporter") {
        requests.push(
          supabaseRequestAll(
            "/rest/v1/reporter_applications?select=id,user_id,status,created_at&status=in.(approved,active)&order=created_at.desc,id.desc",
            { token }
          ).then((result) => ({ kind: "reporter-applications", result })),
          supabaseRequestAll(
            "/rest/v1/reporter_service_agreement_issues?select=id,application_id,user_id,agreement_version,agreement_sha256,status,published_at,document_sha256&order=published_at.desc,id.desc",
            { token }
          ).then((result) => ({ kind: "reporter-issues", result })),
          supabaseRequestAll(
            "/rest/v1/reporter_service_agreement_acceptances?select=id,issue_id,user_id,application_id,agreement_version,agreement_sha256,signer_name,accepted_at,generated_document_sha256&order=accepted_at.desc,id.desc",
            { token }
          ).then((result) => ({ kind: "reporter-acceptances", result })),
          supabaseRequestAll(
            "/rest/v1/reporter_job_agreement_assignments?select=id,application_id,user_id,agreement_version_id,status,assigned_at,notified_at,accepted_at,reminder_count&order=assigned_at.desc,id.desc",
            { token }
          ).then((result) => ({ kind: "reporter-assignments", result }))
        );
      }
      if (requestedRole === "all" || supportedRoles.has(requestedRole)) {
        requests.push(
          supabaseRequestAll(
            "/rest/v1/staff_role_agreement_acceptances?select=id,user_id,role,agreement_version_id,agreement_version,agreement_sha256,rendered_content,rendered_sha256,signer_name,accepted_at&order=accepted_at.desc,id.desc",
            { token }
          ).then((result) => ({ kind: "staff-acceptances", result })),
          supabaseRequestAll(
            "/rest/v1/staff_onboarding?select=*&order=user_id.asc",
            { token }
          ).then((result) => ({ kind: "staff-onboarding", result })),
          supabaseRequestAll(
            "/rest/v1/staff_role_agreement_versions?select=id,role,version,status,sha256,published_at,template_content,terms_snapshot&order=created_at.desc,id.desc",
            { token }
          ).then((result) => ({ kind: "staff-versions", result }))
        );
      }

      const results = await Promise.all(requests);
      const failed = results.find(({ result }) => !result.response.ok);
      if (failed) {
        sendJson(response, failed.result.response.status, {
          error: apiErrorMessage(failed.result.payload, "Agreement records could not be loaded.")
        });
        return;
      }
      const dataByKind = new Map(results.map(({ kind, result }) => [kind, result.payload || []]));
      const records = [];
      const currentReporterAcceptanceIds = new Set();
      const reporterAssignmentsByUserVersion = new Map();
      if (requestedRole === "all" || requestedRole === "reporter") {
        const issues = dataByKind.get("reporter-issues") || [];
        const acceptances = dataByKind.get("reporter-acceptances") || [];
        const reporterApplications = dataByKind.get("reporter-applications") || [];
        const reporterAssignments = dataByKind.get("reporter-assignments") || [];
        const publishedReporterJobAgreement = (dataByKind.get("staff-versions") || [])
          .find((version) => version.role === "reporter" && version.status === "published");
        reporterAssignments.forEach((assignment) => {
          const key = `${assignment.user_id}:${assignment.agreement_version_id}`;
          if (!reporterAssignmentsByUserVersion.has(key)) {
            reporterAssignmentsByUserVersion.set(key, assignment);
          }
        });
        const latestReporterApplications = new Map();
        reporterApplications.forEach((application) => {
          if (!latestReporterApplications.has(application.user_id)) {
            latestReporterApplications.set(application.user_id, application);
          }
        });
        const applicationIds = [...latestReporterApplications.values()]
          .map((application) => String(application.id))
          .filter((id) => /^\d+$/.test(id));
        if (publishedReporterJobAgreement && applicationIds.length) {
          const reporterUserIds = [...latestReporterApplications.keys()]
            .filter((userId) => /^[0-9a-f-]{36}$/i.test(userId));
          const [reporterProfiles, privateDetails] = await Promise.all([
            reporterUserIds.length
              ? supabaseRequest(
                `/rest/v1/profiles?select=id,email,full_name,phone&id=in.(${reporterUserIds.join(",")})`,
                { token }
              )
              : Promise.resolve({ response: { ok: true }, payload: [] }),
            supabaseRequest(
              `/rest/v1/reporter_application_private_details?select=application_id,user_id,mobile_number,date_of_birth,permanent_address_line1,permanent_address_line2,permanent_address_city,permanent_address_district,permanent_address_state,permanent_address_postal_code&application_id=in.(${applicationIds.join(",")})`,
              { token }
            )
          ]);
          for (const result of [reporterProfiles, privateDetails]) {
            if (!result.response.ok) {
              sendJson(response, result.response.status, {
                error: apiErrorMessage(result.payload, "Reporter agreement acceptance status could not be verified.")
              });
              return;
            }
          }
          const reporterProfilesById = new Map(
            (reporterProfiles.payload || []).map((profile) => [profile.id, profile])
          );
          const detailsByApplication = new Map(
            (privateDetails.payload || []).map((details) => [String(details.application_id), details])
          );
          const staffAcceptances = dataByKind.get("staff-acceptances") || [];
          try {
            latestReporterApplications.forEach((application, userId) => {
              const profile = reporterProfilesById.get(userId);
              const details = detailsByApplication.get(String(application.id));
              if (!profile || !details || details.user_id !== userId) return;
              const resolvedContent = renderStaffAgreement(
                publishedReporterJobAgreement.template_content,
                publishedReporterJobAgreement.terms_snapshot || {},
                {
                  ...profile,
                  phone: String(details.mobile_number || "").trim() || profile.phone
                },
                {
                  ...details,
                  requested_role: "reporter",
                  staff_role_name: "Reporter"
                },
                (dataByKind.get("reporter-organization") || [])[0] || {}
              );
              const renderedSha256 = createHash("sha256")
                .update(resolvedContent, "utf8")
                .digest("hex");
              const matchingAcceptance = staffAcceptances.find((acceptance) =>
                acceptance.user_id === userId
                && acceptance.role === "reporter"
                && acceptance.agreement_version_id === publishedReporterJobAgreement.id
                && acceptance.agreement_sha256 === publishedReporterJobAgreement.sha256
                && acceptance.rendered_content === resolvedContent
                && acceptance.rendered_sha256 === renderedSha256
              );
              if (matchingAcceptance) currentReporterAcceptanceIds.add(matchingAcceptance.id);
            });
          } catch (error) {
            sendJson(response, 409, {
              error: `Current Reporter agreement records could not be rendered: ${error.message}`
            });
            return;
          }
        }
        const acceptedReporterJobUsers = new Set(
          (dataByKind.get("staff-acceptances") || [])
            .filter((acceptance) => currentReporterAcceptanceIds.has(acceptance.id))
            .map((acceptance) => acceptance.user_id)
        );
        const acceptancesByIssue = new Map(
          acceptances.filter((item) => item.issue_id != null).map((item) => [String(item.issue_id), item])
        );
        issues.forEach((issue) => {
          const acceptance = acceptancesByIssue.get(String(issue.id));
          records.push({
            id: `reporter-issue-${issue.id}`,
            user_id: issue.user_id,
            role: "Reporter",
            agreement_type: "Service agreement",
            version: issue.agreement_version,
            status: acceptance ? "Accepted" : issue.status === "published" ? "Awaiting acceptance" : "Superseded",
            issued_at: issue.published_at,
            accepted_at: acceptance?.accepted_at || null,
            signer_name: acceptance?.signer_name || null,
            rendered_content: null
          });
        });
        acceptances.filter((item) => item.issue_id == null).forEach((acceptance) => {
          records.push({
            id: `reporter-legacy-acceptance-${acceptance.id}`,
            user_id: acceptance.user_id,
            role: "Reporter",
            agreement_type: "Service agreement",
            version: acceptance.agreement_version,
            status: "Accepted · historical record",
            issued_at: null,
            accepted_at: acceptance.accepted_at,
            signer_name: acceptance.signer_name,
            rendered_content: null
          });
        });
        if (publishedReporterJobAgreement) {
          latestReporterApplications.forEach((application) => {
            if (acceptedReporterJobUsers.has(application.user_id)) return;
            const assignment = reporterAssignmentsByUserVersion.get(
              `${application.user_id}:${publishedReporterJobAgreement.id}`
            );
            records.push({
              id: `reporter-job-agreement-pending-${application.id}`,
              user_id: application.user_id,
              role: "Reporter",
              agreement_type: "Job agreement",
              version: publishedReporterJobAgreement.version,
              status: "Awaiting acceptance",
              issued_at: publishedReporterJobAgreement.published_at,
              accepted_at: null,
              signer_name: null,
              rendered_content: null,
              assignment_id: assignment?.id || null,
              dispatch_status: assignment?.status === "accepted"
                ? "reacceptance_required"
                : assignment?.status || "unassigned",
              reminder_count: assignment?.reminder_count || 0
            });
          });
        }
      }

      if (requestedRole === "all" || supportedRoles.has(requestedRole)) {
        const staffRoles = requestedRole === "all"
          ? [...supportedRoles]
          : [requestedRole];
        const versions = dataByKind.get("staff-versions") || [];
        const publishedVersions = versions.filter((version) => version.status === "published");
        const publishedByRole = new Map(publishedVersions.map((version) => [version.role, version]));
        const versionsById = new Map(versions.map((version) => [version.id, version]));
        const acceptances = (dataByKind.get("staff-acceptances") || []).filter((item) =>
          staffRoles.includes(item.role)
        );
        const onboarding = (dataByKind.get("staff-onboarding") || []).filter((item) =>
          staffRoles.includes(roleDefinitionsById.get(item.staff_role_id)?.role_key)
        ).map((person) => ({
          ...person,
          staff_role_name: roleDefinitionsById.get(person.staff_role_id)?.display_name
            || person.requested_role
        }));
        acceptances.forEach((acceptance) => {
          const acceptedVersion = versionsById.get(acceptance.agreement_version_id);
          const currentReporterVersion = publishedByRole.get("reporter");
          const reporterAcceptanceStatus = acceptance.role === "reporter"
            ? currentReporterAcceptanceIds.has(acceptance.id) ? "Accepted current copy"
              : acceptance.agreement_version_id === currentReporterVersion?.id
                ? "Profile changed · re-acceptance needed"
                : "Historical acceptance"
            : "Accepted";
          const reporterAssignment = acceptance.role === "reporter"
            ? reporterAssignmentsByUserVersion.get(
              `${acceptance.user_id}:${acceptance.agreement_version_id}`
            )
            : null;
          records.push({
            id: `staff-acceptance-${acceptance.id}`,
            user_id: acceptance.user_id,
            role: acceptance.role,
            agreement_type: "Job agreement",
            version: acceptance.agreement_version,
            status: reporterAcceptanceStatus,
            issued_at: acceptedVersion?.published_at || null,
            accepted_at: acceptance.accepted_at,
            signer_name: acceptance.signer_name || null,
            rendered_content: acceptance.rendered_content,
            assignment_id: reporterAssignment?.id || null,
            dispatch_status: reporterAssignment?.status || null,
            reminder_count: reporterAssignment?.reminder_count || 0,
            _agreement_version_id: acceptance.agreement_version_id,
            _rendered_sha256: acceptance.rendered_sha256
          });
        });
        onboarding.forEach((person) => {
          const staffRole = roleDefinitionsById.get(person.staff_role_id);
          const roleKey = staffRole?.role_key;
          const published = publishedByRole.get(roleKey);
          if (!staffRole) return;
          if (!published
              || !["submitted", "approved_pending_agreement", "active"].includes(person.status)) return;
          records.push({
            id: `staff-pending-${person.user_id}`,
            user_id: person.user_id,
            role: roleKey,
            agreement_type: "Job agreement",
            version: published.version,
            status: "Awaiting acceptance",
            issued_at: published.published_at,
            accepted_at: null,
            signer_name: null,
            rendered_content: null,
            _agreement_version_id: published.id,
            _onboarding: person,
            _published_agreement: published
          });
        });
      }

      const userIds = [...new Set(records.map((record) => record.user_id))]
        .filter((userId) => /^[0-9a-f-]{36}$/i.test(userId));
      const profiles = userIds.length
        ? await supabaseRequest(
          `/rest/v1/profiles?select=id,email,full_name,phone&id=in.(${userIds.join(",")})`,
          { token }
        )
        : { response: { ok: true }, payload: [] };
      if (!profiles.response.ok) {
        sendJson(response, profiles.response.status, {
          error: apiErrorMessage(profiles.payload, "Agreement record owners could not be loaded.")
        });
        return;
      }
      const profilesById = new Map((profiles.payload || []).map((profile) => [profile.id, profile]));
      records.forEach((record) => {
        const profile = profilesById.get(record.user_id);
        record.full_name = profile?.full_name || "—";
        record.email = profile?.email || "—";
      });
      const staffOnboardingByUser = new Map(
        (dataByKind.get("staff-onboarding") || []).map((person) => [person.user_id, {
          ...person,
          staff_role_name: roleDefinitionsById.get(person.staff_role_id)?.display_name
            || person.requested_role
        }])
      );
      const staffPublishedByRole = new Map(
        (dataByKind.get("staff-versions") || [])
          .filter((version) => version.status === "published")
          .map((version) => [version.role, version])
      );
      try {
        records.forEach((record) => {
          if (!supportedRoles.has(record.role)) return;
          const onboarding = staffOnboardingByUser.get(record.user_id);
          const agreement = staffPublishedByRole.get(record.role);
          const profile = profilesById.get(record.user_id);
          if (!onboarding || !agreement || !profile) return;
          const matchingAcceptance = (dataByKind.get("staff-acceptances") || []).find((acceptance) => {
            if (acceptance.user_id !== record.user_id
                || acceptance.role !== record.role
                || acceptance.agreement_version_id !== agreement.id) return false;
            const resolved = renderStaffAgreement(
              agreement.template_content,
              agreement.terms_snapshot || {},
              profile,
              onboarding,
              (dataByKind.get("reporter-organization") || [])[0] || {}
            );
            const resolvedSha256 = createHash("sha256").update(resolved, "utf8").digest("hex");
            return acceptance.rendered_content === resolved
              && acceptance.rendered_sha256 === resolvedSha256;
          });
          if (record.id.startsWith("staff-pending-") && matchingAcceptance) {
            record._remove = true;
          } else if (record.id.startsWith("staff-acceptance-")) {
            record.status = matchingAcceptance && record.id === `staff-acceptance-${matchingAcceptance.id}`
              ? "Accepted current copy"
              : matchingAcceptance
                ? "Earlier copy · re-accepted"
              : record._agreement_version_id === agreement.id
                ? record.rendered_content
                  ? "Profile changed · re-acceptance needed"
                  : "Current copy not recorded"
                : "Historical acceptance";
          }
        });
      } catch (error) {
        sendJson(response, 409, { error: `Current staff agreement records could not be rendered: ${error.message}` });
        return;
      }
      const visibleRecords = records.filter((record) => !record._remove).map((record) => {
        delete record._remove;
        delete record._onboarding;
        delete record._published_agreement;
        delete record._agreement_version_id;
        delete record._rendered_sha256;
        return record;
      });
      visibleRecords.sort((left, right) =>
        String(right.accepted_at || right.issued_at || "").localeCompare(
          String(left.accepted_at || left.issued_at || "")
        )
      );
      sendJson(response, 200, { success: true, data: visibleRecords });
      return;
    }

    const reporterAgreementReminder = pathname.match(
      /^\/api\/admin\/agreement-records\/reporters\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/remind$/i
    );
    if (reporterAgreementReminder && request.method === "POST") {
      const result = await supabaseRequest(
        "/rest/v1/rpc/chowk_admin_send_reporter_job_agreement_reminder",
        {
          method: "POST",
          token,
          body: { target_user: reporterAgreementReminder[1] }
        }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Reporter agreement reminder could not be sent.")
        });
        return;
      }
      if (!["sent", "reminded"].includes(result.payload)) {
        sendJson(response, 502, { error: "Reporter agreement reminder returned an unexpected result." });
        return;
      }
      sendJson(response, 200, { success: true, data: { action: result.payload } });
      return;
    }

    const roleAgreementTerms = pathname.match(/^\/api\/admin\/role-agreements\/([a-z][a-z0-9_-]*)\/terms$/);
    if (roleAgreementTerms && request.method === "PATCH") {
      const body = await readJsonBody(request);
      if (!body.terms || typeof body.terms !== "object" || Array.isArray(body.terms)
          || Object.keys(body.terms).length > 100
          || Object.entries(body.terms).some(([key, value]) =>
            !/^[a-z][a-z0-9_]{0,49}$/.test(key) || typeof value !== "string" || value.length > 5000)) {
        sendJson(response, 400, { error: "Terms must be a structured object of short keys and text values." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_set_staff_role_agreement_terms", {
        method: "POST",
        token,
        body: { target_role: roleAgreementTerms[1], target_terms: body.terms }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Structured agreement terms could not be saved.") });
      return;
    }

    const roleAgreementPreview = pathname.match(
      /^\/api\/admin\/role-agreements\/([a-z][a-z0-9_-]*)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/preview$/i
    );
    if (roleAgreementPreview && request.method === "GET") {
      if (identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only a super admin can preview agreement wording drafts." });
        return;
      }
      const result = await supabaseRequest(
        `/rest/v1/staff_role_agreement_versions?select=id,role,version,status,template_content,terms_snapshot&id=eq.${encodeURIComponent(roleAgreementPreview[2])}&role=eq.${encodeURIComponent(roleAgreementPreview[1])}&status=eq.draft&limit=1`,
        { token }
      );
      if (!result.response.ok || !result.payload?.[0]) {
        sendJson(response, result.response.ok ? 404 : result.response.status, {
          error: apiErrorMessage(result.payload, "The agreement draft could not be loaded for preview.")
        });
        return;
      }
      const draft = result.payload[0];
      const roleDefinitionResult = await supabaseRequest(
        `/rest/v1/staff_role_definitions?select=role_key,display_name&role_key=eq.${encodeURIComponent(draft.role)}&limit=1`,
        { token }
      );
      if (!roleDefinitionResult.response.ok || !roleDefinitionResult.payload?.[0]) {
        sendJson(response, roleDefinitionResult.response.ok ? 404 : roleDefinitionResult.response.status, {
          error: apiErrorMessage(roleDefinitionResult.payload, "The newsroom role for this agreement draft could not be loaded.")
        });
        return;
      }
      const organizationResult = await supabaseRequest(
        "/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified&limit=1",
        { token }
      );
      if (!organizationResult.response.ok) {
        sendJson(response, organizationResult.response.status, {
          error: apiErrorMessage(organizationResult.payload, "The organization identity for this agreement preview could not be loaded.")
        });
        return;
      }
      try {
        const resolvedContent = renderStaffAgreement(
          draft.template_content,
          draft.terms_snapshot || {},
          {
            full_name: "Sample Staff Member",
            email: "sample.staff@example.invalid",
            phone: "+10000000000"
          },
          {
            requested_role: draft.role,
            staff_role_name: roleDefinitionResult.payload[0].display_name,
            permanent_address_line1: "100 Sample Road",
            permanent_address_line2: "Sample Locality",
            permanent_address_city: "Sample City",
            permanent_address_district: "Sample District",
            permanent_address_state: "Sample State",
            permanent_address_postal_code: "000000",
            date_of_birth: "1990-01-01"
          },
          organizationResult.payload?.[0] || {}
        );
        sendJson(response, 200, { success: true, data: { resolved_content: resolvedContent } });
      } catch (error) {
        sendJson(response, 409, { error: error.message });
      }
      return;
    }

    const roleAgreementDraft = pathname.match(/^\/api\/admin\/role-agreements\/([a-z][a-z0-9_-]*)\/drafts$/);
    if (roleAgreementDraft && request.method === "POST") {
      if (identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only a super admin can edit agreement wording." });
        return;
      }
      const body = await readJsonBody(request, 60 * 1024);
      const version = normalizeAgreementVersionLabel(body.version);
      const template = typeof body.template_content === "string" ? body.template_content : "";
      if (!/^[A-Za-z0-9._-]{1,40}$/.test(version)) {
        sendJson(response, 400, {
          error: "Use a version label with 1–40 letters, numbers, dots, underscores or hyphens; spaces are saved as hyphens."
        });
        return;
      }
      if (!template.trim() || template.length > 50000) {
        sendJson(response, 400, {
          error: "Agreement wording must be non-empty and no longer than 50,000 characters."
        });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_superadmin_save_staff_role_agreement_draft", {
        method: "POST",
        token,
        body: {
          target_role: roleAgreementDraft[1],
          target_version: version,
          target_template: template,
          target_sha256: createHash("sha256").update(template, "utf8").digest("hex")
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: { id: result.payload } }
        : { error: apiErrorMessage(result.payload, "Agreement wording draft could not be saved.") });
      return;
    }

    const roleAgreementPublish = pathname.match(/^\/api\/admin\/role-agreements\/([a-z][a-z0-9_-]*)\/([^/]+)\/publish$/);
    if (roleAgreementPublish && request.method === "POST") {
      if (identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only a super admin can publish agreement wording." });
        return;
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(roleAgreementPublish[2])) {
        sendJson(response, 400, { error: "Choose a valid agreement draft to publish." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_superadmin_publish_staff_role_agreement", {
        method: "POST",
        token,
        body: { target_version: roleAgreementPublish[2] }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Agreement wording could not be published.") });
      return;
    }

    const roleAgreementDelete = pathname.match(
      /^\/api\/admin\/role-agreements\/([a-z][a-z0-9_-]*)\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
    );
    if (roleAgreementDelete && request.method === "DELETE") {
      if (identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only a super admin can delete published agreement wording." });
        return;
      }
      const result = await supabaseRequest(
        "/rest/v1/rpc/chowk_superadmin_delete_or_archive_staff_role_agreement",
        {
          method: "POST",
          token,
          body: {
            target_role: roleAgreementDelete[1],
            target_version: roleAgreementDelete[2]
          }
        }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Published agreement wording could not be deleted.")
        });
        return;
      }
      if (!["deleted", "archived"].includes(result.payload)) {
        sendJson(response, 502, { error: "Agreement deletion returned an unexpected result." });
        return;
      }
      sendJson(response, 200, { success: true, data: { action: result.payload } });
      return;
    }

    if (pathname === "/api/admin/staff-roles" && request.method === "GET") {
      const roles = await supabaseRequest(
        "/rest/v1/staff_role_definitions?select=id,role_key,display_name,description,duties,access_profile,is_builtin,is_active,created_at,updated_at,permissions:staff_role_permissions(permission_key,scope)&order=is_builtin.desc,display_name.asc",
        { token }
      );
      if (!roles.response.ok) {
        sendJson(response, roles.response.status, {
          error: apiErrorMessage(roles.payload, "Newsroom roles could not be loaded.")
        });
        return;
      }
      sendJson(response, 200, { success: true, data: roles.payload || [] });
      return;
    }

    if (pathname === "/api/admin/staff-role-permissions" && request.method === "GET") {
      const permissions = await supabaseRequest(
        "/rest/v1/organization_permission_catalog?select=permission_key,area,description&is_active=eq.true&order=area.asc,permission_key.asc&limit=1000",
        { token }
      );
      if (!permissions.response.ok) {
        sendJson(response, permissions.response.status, {
          error: apiErrorMessage(permissions.payload, "Newsroom permissions could not be loaded.")
        });
        return;
      }
      const relevantPermissions = (permissions.payload || []).filter((permission) =>
        /^(newsroom|reporters|people|organization\.workflows)\./.test(permission.permission_key)
      );
      sendJson(response, 200, { success: true, data: relevantPermissions });
      return;
    }

    if (pathname === "/api/admin/staff-roles" && request.method === "POST") {
      const body = await readJsonBody(request);
      const roleId = typeof body.id === "string" && /^[0-9a-f-]{36}$/i.test(body.id)
        ? body.id
        : null;
      const saved = await supabaseRequest("/rest/v1/rpc/chowk_admin_save_newsroom_role", {
        method: "POST",
        token,
        body: {
          target_role_id: roleId,
          target_role_key: typeof body.role_key === "string" ? body.role_key : "",
          target_display_name: typeof body.display_name === "string" ? body.display_name : "",
          target_description: typeof body.description === "string" ? body.description : "",
          target_duties: typeof body.duties === "string" ? body.duties : "",
          target_is_active: body.is_active === true,
          target_permissions: Array.isArray(body.permissions) ? body.permissions : null
        }
      });
      if (!saved.response.ok) {
        sendJson(response, saved.response.status, {
          error: apiErrorMessage(saved.payload, "Newsroom role could not be saved.")
        });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: roleId ? "STAFF_JOB_ROLE_UPDATED" : "STAFF_JOB_ROLE_CREATED",
          target_table: "staff_role_definitions",
          target_record_id: saved.payload,
          event_data: {
            display_name: body.display_name,
            permission_count: Array.isArray(body.permissions) ? body.permissions.length : 0,
            is_active: body.is_active === true
          }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The newsroom role was saved, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      sendJson(response, 200, { success: true, data: { id: saved.payload } });
      return;
    }

    const staffRoleDelete = pathname.match(
      /^\/api\/admin\/staff-roles\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
    );
    if (staffRoleDelete && request.method === "DELETE") {
      if (identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only the super-admin can permanently delete newsroom roles." });
        return;
      }
      const deleted = await supabaseRequest("/rest/v1/rpc/chowk_admin_delete_staff_role_definition", {
        method: "POST",
        token,
        body: { target_role_id: staffRoleDelete[1] }
      });
      sendJson(response, deleted.response.status, deleted.response.ok
        ? { success: true }
        : { error: apiErrorMessage(deleted.payload, "Newsroom role could not be deleted.") });
      return;
    }

    if (pathname === "/api/admin/staff-onboarding" && request.method === "GET") {
      const onboarding = await supabaseRequestAll(
        "/rest/v1/staff_onboarding?select=*&order=submitted_at.desc.nullslast,invited_at.desc,user_id.desc",
        { token }
      );
      if (!onboarding.response.ok) {
        sendJson(response, onboarding.response.status, {
          error: apiErrorMessage(onboarding.payload, "Staff onboarding records could not be loaded.")
        });
        return;
      }
      const rows = onboarding.payload || [];
      const roleDefinitions = await supabaseRequestAll(
        "/rest/v1/staff_role_definitions?select=id,role_key,display_name,description,duties,access_profile,is_active",
        { token }
      );
      if (!roleDefinitions.response.ok) {
        sendJson(response, roleDefinitions.response.status, {
          error: apiErrorMessage(roleDefinitions.payload, "Newsroom role details could not be loaded.")
        });
        return;
      }
      const staffRolesById = new Map((roleDefinitions.payload || []).map((role) => [role.id, role]));
      const userIds = rows.map((row) => row.user_id).filter((id) => /^[0-9a-f-]{36}$/i.test(id));
      const profileBatches = await Promise.all(chunksOf(userIds, 100).map((userIdBatch) =>
        supabaseRequestAll(
          `/rest/v1/profiles?select=id,email,full_name,phone&id=in.(${userIdBatch.join(",")})`,
          { token }
        )
      ));
      const failedProfiles = profileBatches.find((result) => !result.response.ok);
      if (failedProfiles) {
        sendJson(response, failedProfiles.response.status, {
          error: apiErrorMessage(failedProfiles.payload, "Staff member profiles could not be loaded.")
        });
        return;
      }
      const assignmentBatches = await Promise.all(chunksOf(userIds, 100).map((userIdBatch) =>
        supabaseRequestAll(
          `/rest/v1/staff_role_assignments?select=id,user_id,role_key_snapshot,display_name_snapshot,status,duties_snapshot,assigned_at,starts_at,ended_at,end_reason&user_id=in.(${userIdBatch.join(",")})&order=assigned_at.desc,id.desc`,
          { token }
        )
      ));
      const failedAssignments = assignmentBatches.find((result) => !result.response.ok);
      if (failedAssignments) {
        sendJson(response, failedAssignments.response.status, {
          error: apiErrorMessage(failedAssignments.payload, "Staff job assignment history could not be loaded.")
        });
        return;
      }
      const roleChangeBatches = await Promise.all(chunksOf(userIds, 100).map((userIdBatch) =>
        supabaseRequestAll(
          `/rest/v1/staff_role_change_requests?select=id,user_id,target_staff_role_id,role_key_snapshot,display_name_snapshot,requested_at&user_id=in.(${userIdBatch.join(",")})&status=eq.pending`,
          { token }
        )
      ));
      const failedRoleChanges = roleChangeBatches.find((result) => !result.response.ok);
      if (failedRoleChanges) {
        sendJson(response, failedRoleChanges.response.status, {
          error: apiErrorMessage(failedRoleChanges.payload, "Pending staff role changes could not be loaded.")
        });
        return;
      }
      const profilesById = new Map(profileBatches.flatMap((result) => result.payload || [])
        .map((profile) => [profile.id, profile]));
      const assignmentsByUserId = new Map();
      assignmentBatches.flatMap((result) => result.payload || []).forEach((assignment) => {
        const history = assignmentsByUserId.get(assignment.user_id) || [];
        history.push(assignment);
        assignmentsByUserId.set(assignment.user_id, history);
      });
      const pendingRoleChangesByUserId = new Map(
        roleChangeBatches.flatMap((result) => result.payload || [])
          .map((roleChange) => [roleChange.user_id, {
            ...roleChange,
            role: staffRolesById.get(roleChange.target_staff_role_id) || {
              id: roleChange.target_staff_role_id,
              role_key: roleChange.role_key_snapshot,
              display_name: roleChange.display_name_snapshot
            }
          }])
      );
      const data = await Promise.all(rows.map(async (row) => ({
        ...row,
        staff_role: staffRolesById.get(row.staff_role_id) || null,
        pending_role_change: pendingRoleChangesByUserId.get(row.user_id) || null,
        role_assignment_history: assignmentsByUserId.get(row.user_id) || [],
        profile: profilesById.get(row.user_id) || null,
        profile_photo_url: row.profile_photo_path
          ? await signedStaffProfilePhotoUrl(row.profile_photo_path, row.user_id, token)
          : null
      })));
      sendJson(response, 200, { success: true, data });
      return;
    }

    const staffApplicationDelete = pathname.match(
      /^\/api\/admin\/staff-onboarding\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
    );
    if (staffApplicationDelete && request.method === "DELETE") {
      if (identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only the super-admin can permanently delete staff applications." });
        return;
      }
      const assets = await supabaseRequest("/rest/v1/rpc/chowk_admin_staff_onboarding_assets", {
        method: "POST",
        token,
        body: { target_user: staffApplicationDelete[1] }
      });
      if (!assets.response.ok) {
        sendJson(response, assets.response.status, {
          error: apiErrorMessage(assets.payload, "Staff application could not be prepared for deletion.")
        });
        return;
      }
      if (assets.payload?.profile_photo_path) {
        try {
          await removeAdminStorageObject(
            "chowk-staff-profiles",
            assets.payload.profile_photo_path,
            staffApplicationDelete[1]
          );
        } catch (error) {
          sendJson(response, error.statusCode || 502, {
            error: `The staff application was not deleted because its private photo could not be removed. Retry the deletion. ${error.message}`
          });
          return;
        }
      }
      const deleted = await supabaseRequest("/rest/v1/rpc/chowk_admin_delete_staff_application", {
        method: "POST",
        token,
        body: { target_user: staffApplicationDelete[1] }
      });
      sendJson(response, deleted.response.status, deleted.response.ok
        ? { success: true }
        : { error: apiErrorMessage(deleted.payload, "Staff application could not be deleted.") });
      return;
    }

    const staffReview = pathname.match(
      /^\/api\/admin\/staff-onboarding\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/review$/i
    );
    if (staffReview && request.method === "POST") {
      const body = await readJsonBody(request);
      const decision = typeof body.decision === "string" ? body.decision : "";
      const reviewMessage = typeof body.review_message === "string" ? body.review_message.trim() : "";
      if (!["approve", "request_changes", "reject"].includes(decision)) {
        sendJson(response, 400, { error: "Choose approve, request changes, or reject." });
        return;
      }
      const reviewed = await supabaseRequest("/rest/v1/rpc/chowk_admin_review_staff_onboarding", {
        method: "POST",
        token,
        body: { target_user: staffReview[1], decision, review_message: reviewMessage }
      });
      if (!reviewed.response.ok) {
        sendJson(response, reviewed.response.status, {
          error: apiErrorMessage(reviewed.payload, "Staff profile review could not be saved.")
        });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: decision === "approve" ? "STAFF_ONBOARDING_APPROVED"
            : decision === "request_changes" ? "STAFF_ONBOARDING_CHANGES_REQUESTED"
              : "STAFF_ONBOARDING_REJECTED",
          target_table: "staff_onboarding",
          target_record_id: staffReview[1],
          event_data: { decision }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The profile review was saved, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      const currentStatus = await supabaseRequest(
        `/rest/v1/staff_onboarding?select=status&user_id=eq.${encodeURIComponent(staffReview[1])}&limit=1`,
        { token }
      );
      sendJson(response, 200, {
        success: true,
        status: currentStatus.payload?.[0]?.status || null
      });
      return;
    }

    const staffJobRoleAssignment = pathname.match(
      /^\/api\/admin\/staff-onboarding\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/job-role$/i
    );
    if (staffJobRoleAssignment && request.method === "POST") {
      const body = await readJsonBody(request);
      const roleId = typeof body.staff_role_id === "string" && /^[0-9a-f-]{36}$/i.test(body.staff_role_id)
        ? body.staff_role_id
        : "";
      if (!roleId) {
        sendJson(response, 400, { error: "Choose an active newsroom role." });
        return;
      }
      const assigned = await supabaseRequest("/rest/v1/rpc/chowk_admin_reassign_staff_job_role", {
        method: "POST",
        token,
        body: { target_user: staffJobRoleAssignment[1], target_role_id: roleId }
      });
      if (!assigned.response.ok) {
        sendJson(response, assigned.response.status, {
          error: apiErrorMessage(assigned.payload, "The newsroom role could not be assigned.")
        });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: "STAFF_JOB_ROLE_CHANGE_REQUESTED",
          target_table: "staff_role_change_requests",
          target_record_id: assigned.payload,
          event_data: { user_id: staffJobRoleAssignment[1], staff_role_id: roleId }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The role change request was saved, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      sendJson(response, 200, { success: true, message: "Role change requested. It will take effect after the staff member accepts the new role agreement." });
      return;
    }

    if (staffJobRoleAssignment && request.method === "DELETE") {
      const cancelled = await supabaseRequest("/rest/v1/rpc/chowk_admin_cancel_staff_role_change", {
        method: "POST",
        token,
        body: { target_user: staffJobRoleAssignment[1] }
      });
      if (!cancelled.response.ok) {
        sendJson(response, cancelled.response.status, {
          error: apiErrorMessage(cancelled.payload, "The pending newsroom role change could not be cancelled.")
        });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: "STAFF_JOB_ROLE_CHANGE_CANCELLED",
          target_table: "staff_role_change_requests",
          target_record_id: cancelled.payload,
          event_data: { user_id: staffJobRoleAssignment[1] }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The role change was cancelled, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      sendJson(response, 200, { success: true });
      return;
    }

    if (pathname === "/api/admin/staff-invitations" && request.method === "POST") {
      const body = await readJsonBody(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const staffRoleId = typeof body.staff_role_id === "string" && /^[0-9a-f-]{36}$/i.test(body.staff_role_id)
        ? body.staff_role_id
        : "";
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
        sendJson(response, 400, { error: "Enter a valid staff member email address." });
        return;
      }
      if (!staffRoleId) {
        sendJson(response, 400, { error: "Choose an active newsroom role." });
        return;
      }
      const staffRoleResult = await supabaseRequest(
        `/rest/v1/staff_role_definitions?select=id,display_name,access_profile,is_active&id=eq.${encodeURIComponent(staffRoleId)}&is_active=eq.true&limit=1`,
        { token }
      );
      if (!staffRoleResult.response.ok) {
        sendJson(response, staffRoleResult.response.status, {
          error: apiErrorMessage(staffRoleResult.payload, "The selected newsroom role could not be verified.")
        });
        return;
      }
      const staffRole = staffRoleResult.payload?.[0];
      if (!staffRole) {
        sendJson(response, 400, { error: "Choose an active newsroom role." });
        return;
      }
      const requestedRole = staffRole.access_profile;
      if (!["moderator", "editor"].includes(requestedRole)) {
        sendJson(response, 400, {
          error: "Reporter invitations must use the Reporter Desk application workflow."
        });
        return;
      }
      let invitedUser;
      try {
        invitedUser = await inviteSupabaseUser(
          email,
          requestedRole,
          new URL("/staff-onboarding", requestOrigin(request)).toString()
        );
      } catch (error) {
        sendJson(response, error.statusCode || 502, { error: error.message });
        return;
      }
      const targetUser = invitedUser.id;
      const invitation = await supabaseRequest(
        "/rest/v1/rpc/chowk_admin_create_staff_role_invitation",
        {
          method: "POST",
          token,
          body: { target_user: targetUser, target_role_id: staffRole.id }
        }
      );
      if (!invitation.response.ok) {
        try {
          await deleteSupabaseAuthUser(targetUser);
        } catch (cleanupError) {
          console.error("Could not clean up an incomplete staff invitation:", cleanupError.message);
          sendJson(response, 502, {
            error: `The invitation email was sent, but onboarding setup failed and the new account could not be removed. Contact support with account ${email}.`
          });
          return;
        }
        sendJson(response, invitation.response.status, {
          error: apiErrorMessage(invitation.payload, "Staff onboarding could not be initialized. The incomplete invitation was removed.")
        });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: "STAFF_ONBOARDING_INVITED",
          target_table: "staff_onboarding",
          target_record_id: targetUser,
          event_data: {
            email,
            requested_role: requestedRole,
            staff_role_id: staffRole.id,
            staff_role_name: staffRole.display_name
          }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The staff invitation was sent, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      sendJson(response, 201, {
        success: true,
        data: {
          id: targetUser,
          email,
          requested_role: requestedRole,
          staff_role_id: staffRole.id,
          staff_role_name: staffRole.display_name,
          status: "invited"
        }
      });
      return;
    }
    if (
      pathname === "/api/admin/reporter-agreement-template"
      || pathname.startsWith("/api/admin/reporter-agreement-template/")
      || pathname === "/api/admin/reporter-agreements"
      || pathname.startsWith("/api/admin/reporter-agreements/")
    ) {
      sendJson(response, 410, {
        error: "Application agreements are no longer used. Publish the current Reporter job agreement for approved applicants."
      });
      return;
    }

    if (pathname === "/api/admin/opinion-options" && request.method === "GET") {
      const [profiles, reporterRoleAssignments, contributors, categories] = await Promise.all([
        supabaseRequest("/rest/v1/profiles?select=id,full_name,email,role&role=in.(moderator,editor,publisher,admin,super_admin)&order=full_name.asc&limit=500", { token }),
        supabaseRequestAll(
          "/rest/v1/staff_role_assignments?select=user_id&role_key_snapshot=eq.reporter&status=eq.active&order=user_id.asc",
          { token }
        ),
        supabaseRequest("/rest/v1/newsroom_contributors?select=id,profile_id,display_name,slug,contributor_type,is_active&is_active=eq.true&order=display_name.asc&limit=500", { token }),
        supabaseRequest("/rest/v1/categories?select=id,name&is_active=eq.true&order=name.asc&limit=500", { token })
      ]);
      for (const result of [profiles, reporterRoleAssignments, contributors, categories]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Opinion management options could not be loaded.")
          });
          return;
        }
      }
      const reporterIds = [...new Set((reporterRoleAssignments.payload || [])
        .map((assignment) => assignment.user_id)
        .filter((userId) => typeof userId === "string"))];
      let reporterProfiles = [];
      if (reporterIds.length) {
        const reporterProfilesResult = await supabaseRequestAll(
          `/rest/v1/profiles?select=id,full_name,email,role&id=in.(${reporterIds.map(encodeURIComponent).join(",")})`,
          { token }
        );
        if (!reporterProfilesResult.response.ok) {
          sendJson(response, reporterProfilesResult.response.status, {
            error: apiErrorMessage(reporterProfilesResult.payload, "Opinion management options could not be loaded.")
          });
          return;
        }
        reporterProfiles = reporterProfilesResult.payload || [];
      }
      sendJson(response, 200, {
        success: true,
        data: {
          staff: [...(profiles.payload || []), ...reporterProfiles],
          contributors: contributors.payload || [],
          categories: categories.payload || []
        }
      });
      return;
    }

    const collections = {
      contributors: {
        table: "newsroom_contributors",
        select: "id,profile_id,display_name,slug,contributor_type,public_bio,institutional_affiliation,photo_url,contact_email,is_active,created_at",
        order: "display_name.asc",
        fields: ["profile_id", "display_name", "slug", "contributor_type", "public_bio", "institutional_affiliation", "photo_url", "contact_email", "is_active"]
      },
      "content-assignments": {
        table: "newsroom_content_assignments",
        select: "id,profile_id,contributor_id,article_type_key,column_name,beat,effective_from,effective_to,is_active,created_at",
        order: "effective_from.desc",
        fields: ["profile_id", "contributor_id", "article_type_key", "column_name", "beat", "effective_from", "effective_to", "is_active"]
      },
      "opinion-submissions": {
        table: "opinion_submissions",
        select: "id,display_name,email,phone,headline,pitch,full_text,conflict_disclosure,status,reviewer_id,review_note,created_article_id,created_at",
        order: "created_at.desc",
        fields: ["status", "review_note"]
      },
      locations: {
        table: "locations",
        select: "id,name,slug,location_type,state_code,rto_code,parent_id,is_active,created_at",
        order: "location_type.asc,name.asc",
        fields: ["name", "slug", "location_type", "state_code", "rto_code", "parent_id", "is_active"]
      },
      "reporter-positions": {
        table: "reporter_positions",
        select: "id,name,position_code,description,is_active,created_at",
        order: "name.asc",
        fields: ["name", "position_code", "description", "is_active"]
      },
      "reporter-applications": {
        table: "reporter_applications",
        select: "id,user_id,state_id,rto_office_id,reporter_position_id,service_agreement_issue_id,applicant_details_confirmed,status,review_note,review_requests,reviewed_by,reviewed_at,company_signer_name,company_signer_designation,company_signature_accepted,company_signed_at,company_signature_statement,created_at,user:profiles!reporter_applications_user_id_fkey(id,email,full_name,phone),state:states(state_name,state_code),rto:rto_offices(rto_code,city_name),reporter_position:reporter_positions(id,name,position_code)",
        order: "created_at.desc"
      },
      "live-streams": {
        table: "live_streams",
        select: "id,title,description,youtube_video_id,youtube_url,status,scheduled_at,started_at,ended_at,created_by,created_at",
        order: "scheduled_at.desc.nullslast,created_at.desc",
        fields: ["title", "description", "youtube_video_id", "youtube_url", "status", "scheduled_at"]
      },
      reports: {
        table: "article_reports",
        select: "id,article_id,reporter_id,reporter_name,reporter_email,reporter_phone,reason,details,attachment_path,status,reviewed_by,reviewed_at,created_at",
        order: "created_at.desc",
        fields: ["status"]
      },
      comments: {
        table: "comments",
        select: "id,article_id,user_id,content,is_approved,reviewed_by,reviewed_at,created_at",
        order: "created_at.desc",
        fields: ["is_approved"]
      },
      media: {
        table: "media_catalog",
        select: "id,media_type,title,description,media_url,cover_url,episode_label,duration_seconds,issue_date,status,published_at,created_by,created_at",
        order: "created_at.desc",
        fields: ["media_type", "title", "description", "media_url", "cover_url", "episode_label", "duration_seconds", "issue_date", "status", "published_at"]
      },
      "audit-logs": {
        table: "audit_logs",
        select: "id,actor_id,action,table_name,record_id,before_data,after_data,created_at",
        order: "created_at.desc"
      }
    };
    if (pathname === "/api/admin/reporter-directory" && request.method === "GET") {
      const [reporters, assignments, applications, applicationDetails] = await Promise.all([
        supabaseRequest("/rest/v1/reporter_profiles?select=user_id,reporter_code,created_at,user:profiles!reporter_profiles_user_id_fkey(id,email,full_name,phone,role,created_at)&order=created_at.desc&limit=1000", { token }),
        supabaseRequest("/rest/v1/reporter_assignments?select=id,user_id,rto_office_id,reporter_position_id,effective_from,effective_to,rto:rto_offices(rto_code,city_name,state:states(state_code,state_name)),reporter_position:reporter_positions(id,name,position_code)&order=effective_from.desc&limit=2000", { token }),
        supabaseRequest("/rest/v1/reporter_applications?select=id,user_id,status,created_at&status=in.(approved,active)&order=created_at.desc&limit=1000", { token }),
        supabaseRequest("/rest/v1/reporter_application_private_details?select=application_id,user_id,coverage_area:locations!reporter_application_private_details_coverage_area_id_fkey(name)&limit=1000", { token })
      ]);
      for (const result of [reporters, assignments, applications, applicationDetails]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Reporter directory could not be loaded.")
          });
          return;
        }
      }
      const assignmentsByUser = new Map();
      (assignments.payload || []).forEach((assignment) => {
        const history = assignmentsByUser.get(assignment.user_id) || [];
        history.push(assignment);
        assignmentsByUser.set(assignment.user_id, history);
      });
      const detailsByApplication = new Map(
        (applicationDetails.payload || []).map((details) => [String(details.application_id), details])
      );
      const coverageAreaByUser = new Map();
      const usersWithLatestApplication = new Set();
      (applications.payload || []).forEach((application) => {
        if (usersWithLatestApplication.has(application.user_id)) return;
        usersWithLatestApplication.add(application.user_id);
        const details = detailsByApplication.get(String(application.id));
        coverageAreaByUser.set(application.user_id, details?.coverage_area?.name || "");
      });
      sendJson(response, 200, {
        success: true,
        data: (reporters.payload || []).map((reporter) => ({
          ...reporter,
          coverage_area_name: coverageAreaByUser.get(reporter.user_id) || null,
          assignments: assignmentsByUser.get(reporter.user_id) || []
        }))
      });
      return;
    }

    if (pathname === "/api/admin/reporter-options" && request.method === "GET") {
      const [states, rtos, reporterPositions, reporterJobAgreement, organizationProfile] = await Promise.all([
        supabaseRequest("/rest/v1/states?select=id,state_code,state_name,is_active&order=state_name.asc&limit=500", { token }),
        supabaseRequest("/rest/v1/rto_offices?select=id,state_id,rto_code,city_name,is_active&order=rto_code.asc&limit=1000", { token }),
        supabaseRequest("/rest/v1/reporter_positions?select=id,name,position_code,description,is_active&order=name.asc&limit=500", { token }),
        supabaseRequest("/rest/v1/staff_role_agreement_versions?select=id,version,status,published_at&role=eq.reporter&status=eq.published&order=published_at.desc&limit=1", { token }),
        supabaseRequest("/rest/v1/reporter_organization_profile?select=id,legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified,updated_at&limit=1", { token })
      ]);
      for (const result of [states, rtos, reporterPositions, reporterJobAgreement, organizationProfile]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Reporter configuration could not be loaded.")
          });
          return;
        }
      }
      sendJson(response, 200, { success: true, data: {
        states: states.payload || [],
        rtos: rtos.payload || [],
        reporter_positions: reporterPositions.payload || [],
        reporter_job_agreement: reporterJobAgreement.payload?.[0] || null,
        organization_profile: organizationProfile.payload?.[0] || null
      } });
      return;
    }

    if (pathname === "/api/admin/reporter-agreement-template" && request.method === "GET") {
      const result = await supabaseRequest(
        "/rest/v1/reporter_agreement_versions?select=id,version,template_content,status&template_content=not.is.null&order=created_at.desc&limit=1",
        { token }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "The application agreement template could not be loaded.")
        });
        return;
      }
      const latest = result.payload?.[0];
      sendJson(response, 200, {
        success: true,
        data: {
          template_content: latest?.template_content || defaultReporterAgreementTemplate(),
          based_on_version: latest?.version || null,
          is_default: !latest,
          supported_fields: [
            "{{agreement.date}}",
            "{{company.entity_type}}",
            "{{company.legal_name}}",
            "{{company.registered_address}}",
            "{{company.registration_number}}",
            "{{company.trade_name}}",
            "{{reporter.city}}",
            "{{reporter.email}}",
            "{{reporter.full_name}}",
            "{{reporter.phone}}",
            "{{reporter.reporter_code}}",
            "{{reporter.rto}}",
            "{{reporter.state}}"
          ]
        }
      });
      return;
    }

    if (pathname === "/api/admin/reporter-agreement-template/preview" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.template_content !== "string"
          || body.template_content.trim().length < 1000
          || body.template_content.length > 50000) {
        sendJson(response, 400, { error: "The agreement template must contain between 1,000 and 50,000 characters." });
        return;
      }
      const unknownTokens = unknownTemplateTokens(body.template_content);
      if (unknownTokens.length) {
        sendJson(response, 400, { error: `Unknown dynamic agreement fields: ${unknownTokens.join(", ")}` });
        return;
      }
      const organizationResult = await supabaseRequest(
        "/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url&id=eq.true&limit=1",
        { token }
      );
      if (!organizationResult.response.ok || !organizationResult.payload?.[0]) {
        sendJson(response, organizationResult.response.ok ? 404 : organizationResult.response.status, {
          error: apiErrorMessage(organizationResult.payload, "Organization legal details could not be loaded for preview.")
        });
        return;
      }
      const company = organizationResult.payload[0];
      const sampleData = {
        "agreement.date": new Intl.DateTimeFormat("en-IN", {
          day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Kolkata"
        }).format(new Date()),
        "company.entity_type": company.entity_type,
        "company.legal_name": company.legal_name,
        "company.official_email": company.official_email,
        "company.official_phone": company.official_phone,
        "company.registered_address": company.registered_address,
        "company.registration_number": company.registration_number || "Not provided",
        "company.trade_name": company.trade_name,
        "company.website_url": company.website_url || "Not provided",
        "reporter.city": "Sample City",
        "reporter.email": "sample.reporter@example.invalid",
        "reporter.full_name": "Sample Reporter",
        "reporter.phone": "0000000000",
        "reporter.reporter_code": "Assigned after approval",
        "reporter.rto": "Sample reporting area",
        "reporter.state": "Sample State",
        "reporter.designation": "District Reporter",
        "reporter.type": "District Reporter",
        "reporter.position": "District Reporter"
      };
      const pdf = await createReporterAgreementPdf(body.template_content, sampleData, { preview: true });
      sendPdf(response, pdf, "reporter-agreement-admin-preview.pdf");
      return;
    }

    const reportAttachmentMatch = pathname.match(/^\/api\/admin\/reports\/(\d+)\/attachment$/);
    if (reportAttachmentMatch && request.method === "GET") {
      const report = await supabaseRequest(
        `/rest/v1/article_reports?select=attachment_path&id=eq.${reportAttachmentMatch[1]}&limit=1`,
        { token }
      );
      if (!report.response.ok || !report.payload?.[0]?.attachment_path) {
        sendJson(response, report.response.ok ? 404 : report.response.status, {
          error: apiErrorMessage(report.payload, "The report attachment was not found.")
        });
        return;
      }
      const attachmentUrl = await signedArticleReportAttachmentUrl(report.payload[0].attachment_path, token);
      response.writeHead(302, { Location: attachmentUrl, "Cache-Control": "no-store" });
      response.end();
      return;
    }

    const collectionMatch = pathname.match(/^\/api\/admin\/(locations|reporter-positions|reporter-applications|live-streams|reports|comments|media|audit-logs|contributors|content-assignments|opinion-submissions)$/);
    const collection = collectionMatch && collections[collectionMatch[1]];
    if (collection && request.method === "GET") {
      const pagedModeration = ["article_reports", "comments"].includes(collection.table);
      const limitInput = requestUrl.searchParams.get("limit");
      const offsetInput = requestUrl.searchParams.get("offset");
      const pageLimit = pagedModeration && limitInput !== null ? Number(limitInput) : 50;
      const pageOffset = pagedModeration && offsetInput !== null ? Number(offsetInput) : 0;
      if (pagedModeration && (
        !Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100
        || !Number.isSafeInteger(pageOffset) || pageOffset < 0
      )) {
        sendJson(response, 400, { error: "Choose a valid moderation page and page size." });
        return;
      }
      const query = new URLSearchParams({
        select: collection.select,
        order: collection.order,
        limit: pagedModeration ? String(pageLimit)
          : collection.table === "reporter_applications" ? "1000" : "200"
      });
      if (pagedModeration) query.set("offset", String(pageOffset));
      if (collection.table === "article_reports") query.set("status", "eq.open");
      if (collection.table === "comments") query.set("is_approved", "eq.false");
      const result = await supabaseRequest(`/rest/v1/${collection.table}?${query}`, {
        token, ...(pagedModeration ? { prefer: "count=exact" } : {})
      });
      if (result.response.ok && collection.table === "reporter_applications") {
        const applications = Array.isArray(result.payload) ? result.payload : [];
        const applicationIds = applications
          .map((application) => Number(application.id))
          .filter((id) => Number.isSafeInteger(id) && id > 0);
        if (applicationIds.length) {
          const privateDetails = await supabaseRequest(
            `/rest/v1/reporter_application_private_details?select=application_id,coverage_area_id&application_id=in.(${applicationIds.join(",")})`,
            { token }
          );
          if (!privateDetails.response.ok) {
            sendJson(response, privateDetails.response.status, {
              error: apiErrorMessage(privateDetails.payload, "Reporter application coverage areas could not be loaded.")
            });
            return;
          }
          const coverageAreaIds = [...new Set((privateDetails.payload || [])
            .map((details) => Number(details.coverage_area_id))
            .filter((id) => Number.isSafeInteger(id) && id > 0))];
          let coverageAreasById = new Map();
          if (coverageAreaIds.length) {
            const coverageAreas = await supabaseRequest(
              `/rest/v1/locations?select=id,name&id=in.(${coverageAreaIds.join(",")})`,
              { token }
            );
            if (!coverageAreas.response.ok) {
              sendJson(response, coverageAreas.response.status, {
                error: apiErrorMessage(coverageAreas.payload, "Reporter application coverage areas could not be loaded.")
              });
              return;
            }
            coverageAreasById = new Map((coverageAreas.payload || [])
              .map((area) => [Number(area.id), area.name]));
          }
          const areaNameByApplicationId = new Map((privateDetails.payload || [])
            .map((details) => [
              Number(details.application_id),
              coverageAreasById.get(Number(details.coverage_area_id)) || null
            ]));
          result.payload = applications.map((application) => ({
            ...application,
            coverage_area_name: areaNameByApplicationId.get(Number(application.id)) || null
          }));
        }
      }
      const rangeTotal = result.response.headers.get("content-range")?.split("/").at(-1);
      const total = rangeTotal && rangeTotal !== "*" ? Number(rangeTotal) : null;
      sendJson(response, result.response.status, result.response.ok
        ? {
          success: true,
          data: result.payload,
          ...(pagedModeration && Number.isSafeInteger(total) ? {
            meta: { total, limit: pageLimit, offset: pageOffset }
          } : {})
        }
        : { error: apiErrorMessage(result.payload, `${collection.table} could not be loaded.`) });
      return;
    }

    if (collection && request.method === "POST" && collection.fields) {
      const body = await readJsonBody(request);
      const record = Object.fromEntries(collection.fields
        .filter((field) => body[field] !== undefined)
        .map((field) => [field, body[field]]));
      if (collection.table === "reporter_positions") {
        const validationError = validateReporterPositionRecord(record, true);
        if (validationError) {
          sendJson(response, 400, { error: validationError });
          return;
        }
      }
      if (collection.table === "locations" && (
        (record.location_type === "district" && (typeof record.rto_code !== "string" || !/^[A-Za-z0-9]{2,8}$/.test(record.rto_code))) ||
        (record.rto_code != null && (
          record.location_type !== "district" ||
          typeof record.rto_code !== "string" ||
          !/^[A-Za-z0-9]{2,8}$/.test(record.rto_code)
        ))
      )) {
        sendJson(response, 400, { error: "District RTO codes must contain 2-8 letters or numbers." });
        return;
      }
      if (collection.table === "locations" && (
        (record.location_type === "state" && (typeof record.state_code !== "string" || !/^[A-Za-z0-9]{2}$/.test(record.state_code))) ||
        (record.state_code != null && (
          record.location_type !== "state" ||
          typeof record.state_code !== "string" ||
          !/^[A-Za-z0-9]{2}$/.test(record.state_code)
        ))
      )) {
        sendJson(response, 400, { error: "Reporter ID state codes must be exactly two letters or numbers and can only be set on State locations." });
        return;
      }
      if (collection.table === "live_streams") record.created_by = session.identity.id;
      if (collection.table === "newsroom_contributors") record.created_by = session.identity.id;
      if (collection.table === "newsroom_content_assignments") record.created_by = session.identity.id;
      if (collection.table === "media_catalog") {
        record.created_by = session.identity.id;
        if (record.status === "published" && !record.published_at) record.published_at = new Date().toISOString();
      }
      const result = await supabaseRequest(`/rest/v1/${collection.table}`, {
        method: "POST", token, body: record, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload?.[0] }
        : { error: collection.table === "reporter_positions" && result.payload?.code === "23505"
          ? "That reporter position name or code is already in use."
          : apiErrorMessage(result.payload, `The ${collection.table} record could not be created.`) });
      return;
    }

    const opinionConvert = pathname.match(/^\/api\/admin\/opinion-submissions\/(\d+)\/convert$/);
    if (opinionConvert && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_convert_reader_opinion_submission", {
        method: "POST",
        token,
        body: {
          target_submission: Number(opinionConvert[1]),
          contributor_id: body.contributor_id ? Number(body.contributor_id) : null,
          article_category_id: body.category_id ? Number(body.category_id) : null,
          article_title: body.title || null,
          article_slug: body.slug || null,
          article_excerpt: body.excerpt || "",
          article_content: body.content || null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: { article_id: result.payload } }
        : { error: apiErrorMessage(result.payload, "The reader opinion could not be converted.") });
      return;
    }

    const collectionItem = pathname.match(/^\/api\/admin\/(contributors|content-assignments|opinion-submissions)\/(\d+)$/);
    if (collectionItem && ["PATCH", "DELETE"].includes(request.method)) {
      const collectionKey = collectionItem[1];
      const itemId = Number(collectionItem[2]);
      const table = collectionKey === "contributors"
        ? "newsroom_contributors"
        : collectionKey === "content-assignments"
          ? "newsroom_content_assignments"
          : "opinion_submissions";
      const fields = collectionKey === "contributors"
        ? ["profile_id", "display_name", "slug", "contributor_type", "public_bio", "institutional_affiliation", "photo_url", "contact_email", "is_active"]
        : collectionKey === "content-assignments"
          ? ["profile_id", "contributor_id", "article_type_key", "column_name", "beat", "effective_from", "effective_to", "is_active"]
          : ["status", "review_note"];
      if (request.method === "DELETE" && collectionKey === "opinion-submissions") {
        sendJson(response, 405, { error: "Opinion submissions must be retained for moderation history." });
        return;
      }
      if (request.method === "DELETE") {
        const result = await supabaseRequest(`/rest/v1/${table}?id=eq.${itemId}`, {
          method: "DELETE", token, prefer: "return=representation"
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "The record could not be removed.") });
        return;
      }
      const body = await readJsonBody(request);
      const record = Object.fromEntries(fields
        .filter((field) => body[field] !== undefined)
        .map((field) => [field, body[field]]));
      if (table === "opinion_submissions") record.reviewer_id = session.identity.id;
      const result = await supabaseRequest(`/rest/v1/${table}?id=eq.${itemId}&select=*`, {
        method: "PATCH", token, body: record, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload?.[0] }
        : { error: apiErrorMessage(result.payload, "The record could not be updated.") });
      return;
    }

    const cleanupRetry = pathname.match(
      /^\/api\/admin\/reporter-document-cleanup\/([1-9]\d*)\/retry$/
    );
    if (cleanupRetry && request.method === "POST") {
      const cleanupId = Number(cleanupRetry[1]);
      if (!Number.isSafeInteger(cleanupId) || cleanupId < 1) {
        sendJson(response, 400, { error: "Choose a valid document cleanup task." });
        return;
      }
      const itemResult = await supabaseRequest(
        `/rest/v1/reporter_application_document_cleanup?select=id,owner_user_id,storage_path,status&id=eq.${cleanupId}&limit=1`,
        { token }
      );
      if (!itemResult.response.ok) {
        sendJson(response, itemResult.response.status, {
          error: apiErrorMessage(itemResult.payload, "The cleanup task could not be loaded.")
        });
        return;
      }
      const item = itemResult.payload?.[0];
      if (!item || !["pending", "failed"].includes(item.status)) {
        sendJson(response, 404, { error: "This document cleanup task is no longer pending." });
        return;
      }
      const attachedDocument = await supabaseRequest(
        `/rest/v1/reporter_application_documents?select=id&storage_path=eq.${encodeURIComponent(item.storage_path)}&limit=1`,
        { token }
      );
      if (!attachedDocument.response.ok) {
        sendJson(response, attachedDocument.response.status, {
          error: apiErrorMessage(attachedDocument.payload, "The document attachment could not be checked.")
        });
        return;
      }
      let cleanupError = "";
      try {
        if (attachedDocument.payload?.length) {
          throw new Error("This file is now attached to an application and cannot be deleted.");
        }
        await removeReporterApplicationDocument(
          item.storage_path,
          item.owner_user_id,
          token,
          { allowMissing: true }
        );
      } catch (error) {
        cleanupError = error.message || "Storage deletion failed.";
      }
      const recorded = await supabaseRequest(
        "/rest/v1/rpc/chowk_admin_record_reporter_document_cleanup_attempt",
        {
          method: "POST",
          token,
          body: {
            target_cleanup_id: cleanupId,
            target_succeeded: !cleanupError,
            target_error: cleanupError
          }
        }
      );
      if (!recorded.response.ok) {
        sendJson(response, recorded.response.status, {
          error: cleanupError
            ? `${cleanupError} The failed retry could not be recorded.`
            : "The file was removed, but the cleanup result could not be recorded."
        });
        return;
      }
      if (cleanupError) {
        sendJson(response, 502, { error: cleanupError });
        return;
      }
      sendJson(response, 200, { success: true });
      return;
    }

    const applicationDelete = pathname.match(/^\/api\/admin\/reporter-applications\/(\d+)$/);
    if (applicationDelete && request.method === "DELETE") {
      const applicationId = Number(applicationDelete[1]);
      if (!Number.isSafeInteger(applicationId) || applicationId < 1) {
        sendJson(response, 400, { error: "Choose a valid reporter application." });
        return;
      }
      const deletion = await supabaseRequest("/rest/v1/rpc/chowk_admin_delete_reporter_application", {
        method: "POST",
        token,
        body: { target_application: applicationId }
      });
      if (!deletion.response.ok) {
        sendJson(response, deletion.response.status, {
          error: apiErrorMessage(deletion.payload, "Reporter application could not be deleted.")
        });
        return;
      }

      const deletedApplication = deletion.payload || {};
      const userId = deletedApplication.user_id;
      const applicationPaths = Array.isArray(deletedApplication.application_document_paths)
        ? deletedApplication.application_document_paths
        : [];
      const agreementPaths = Array.isArray(deletedApplication.agreement_document_paths)
        ? deletedApplication.agreement_document_paths
        : [];
      const cleanupErrors = [];
      let queuedDocumentCount = 0;
      for (const objectPath of applicationPaths) {
        try {
          await removeReporterApplicationDocument(objectPath, userId, token, { allowMissing: true });
        } catch (error) {
          const queued = await supabaseRequest(
            "/rest/v1/rpc/chowk_queue_reporter_document_cleanup",
            {
              method: "POST",
              token,
              body: {
                target_user: userId,
                target_path: objectPath,
                target_reason: "application_deleted",
                target_error: error.message
              }
            }
          );
          if (queued.response.ok) {
            queuedDocumentCount += 1;
          } else {
            console.error(`Could not queue a private document for deleted reporter application ${applicationId}:`, queued.payload);
            cleanupErrors.push(error);
          }
        }
      }
      for (const objectPath of agreementPaths) {
        try {
          if (typeof objectPath !== "string"
              || !/^acceptance\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.pdf$/.test(objectPath)) {
            throw new Error("The stored agreement document reference is invalid.");
          }
          await removeReporterAgreementPdf(objectPath, token);
        } catch (error) {
          console.error(`Could not remove an accepted agreement for deleted reporter application ${applicationId}:`, error.message);
          cleanupErrors.push(error);
        }
      }
      if (cleanupErrors.length) {
        sendJson(response, 207, {
          success: false,
          application_deleted: true,
          cleanup_queued_count: queuedDocumentCount,
          cleanup_warning: "The application was deleted, but one or more private files could not be removed from storage. Contact support for cleanup."
        });
        return;
      }
      sendJson(response, 200, {
        success: true,
        ...(queuedDocumentCount ? {
          cleanup_warning: `${queuedDocumentCount} private document(s) could not be removed immediately and are queued for retry.`
        } : {})
      });
      return;
    }

    const collectionRecord = pathname.match(/^\/api\/admin\/(locations|reporter-positions|live-streams|reports|comments|media)\/(\d+)$/);
    if (collectionRecord && ["PATCH", "DELETE"].includes(request.method)) {
      const config = collections[collectionRecord[1]];
      if (config.table === "reporter_positions" && request.method === "DELETE") {
        sendJson(response, 405, { error: "Reporter positions cannot be deleted. Deactivate positions that are no longer used." });
        return;
      }
      if (!config.fields && request.method === "PATCH") {
        sendJson(response, 405, { error: "This record cannot be changed here." });
        return;
      }
      const body = request.method === "PATCH" ? await readJsonBody(request) : {};
      const record = Object.fromEntries((config.fields || [])
        .filter((field) => body[field] !== undefined)
        .map((field) => [field, body[field]]));
      if (config.table === "reporter_positions") {
        const validationError = validateReporterPositionRecord(record, false);
        if (validationError) {
          sendJson(response, 400, { error: validationError });
          return;
        }
      }
      if (config.table === "locations" && record.location_type === "district" &&
          (typeof record.rto_code !== "string" || !/^[A-Za-z0-9]{2,8}$/.test(record.rto_code))) {
        sendJson(response, 400, { error: "Enter a District RTO code containing 2-8 letters or numbers." });
        return;
      }
      if (config.table === "locations" && record.rto_code !== undefined &&
          record.rto_code !== null &&
          (typeof record.rto_code !== "string" || !/^[A-Za-z0-9]{2,8}$/.test(record.rto_code))) {
        sendJson(response, 400, { error: "District RTO codes must contain 2-8 letters or numbers." });
        return;
      }
      if (config.table === "locations" && (
        (record.location_type === "state" && record.state_code !== undefined &&
          (typeof record.state_code !== "string" || !/^[A-Za-z0-9]{2}$/.test(record.state_code))) ||
        (record.state_code != null && (
          (record.location_type !== undefined && record.location_type !== "state") ||
          typeof record.state_code !== "string" ||
          !/^[A-Za-z0-9]{2}$/.test(record.state_code)
        ))
      )) {
        sendJson(response, 400, { error: "Reporter ID state codes must be exactly two letters or numbers and can only be set on State locations." });
        return;
      }
      if (config.table === "media_catalog" && record.status === "published" && !record.published_at) {
        record.published_at = new Date().toISOString();
      }
      if (config.table === "article_reports" || config.table === "comments") {
        record.reviewed_by = session.identity.id;
        record.reviewed_at = new Date().toISOString();
      }
      const result = await supabaseRequest(
        `/rest/v1/${config.table}?id=eq.${collectionRecord[2]}`,
        { method: request.method, token, ...(request.method === "PATCH" ? { body: record } : {}), prefer: "return=representation" }
      );
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: config.table === "reporter_positions" && result.payload?.code === "23505"
          ? "That reporter position name or code is already in use."
          : apiErrorMessage(result.payload, "The newsroom record could not be updated.") });
      return;
    }

    const applicationPrivateDetails = pathname.match(/^\/api\/admin\/reporter-applications\/(\d+)\/private-details$/);
    if (applicationPrivateDetails && request.method === "GET") {
      const applicationId = applicationPrivateDetails[1];
      const [details, documents] = await Promise.all([
        supabaseRequest(
          `/rest/v1/reporter_application_private_details?select=user_id,mobile_number,date_of_birth,age_at_application,emergency_contact_name,emergency_contact_relationship,emergency_contact_phone,father_first_name,father_last_name,permanent_address_line1,permanent_address_line2,permanent_address_city,permanent_address_district,permanent_address_state,permanent_address_postal_code,blood_group,masked_aadhaar_confirmed,document_processing_consent,preferred_language,coverage_localities,coverage_area_id,coverage_area:locations!reporter_application_private_details_coverage_area_id_fkey(name),experience_years,experience_summary,availability,bank_account_holder,bank_name,bank_account_number,bank_ifsc&application_id=eq.${applicationId}&limit=1`,
          { token }
        ),
        supabaseRequest(
          `/rest/v1/reporter_application_documents?select=document_type,storage_path,mime_type,sha256,created_at&application_id=eq.${applicationId}&order=document_type.asc`,
          { token }
        )
      ]);
      for (const result of [details, documents]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Private reporter application details could not be loaded.")
          });
          return;
        }
      }
      const reporterUserId = details.payload?.[0]?.user_id;
      const otpStatus = await supabaseRequest(
        "/rest/v1/rpc/chowk_admin_reporter_onboarding_status",
        {
          method: "POST",
          token,
          body: { target_users: reporterUserId ? [reporterUserId] : [] }
        }
      );
      if (!otpStatus.response.ok) {
        sendJson(response, otpStatus.response.status, {
          error: apiErrorMessage(otpStatus.payload, "Reporter mobile OTP status could not be verified.")
        });
        return;
      }
      const signedDocuments = await Promise.all((documents.payload || []).map(async (document) => ({
        ...document,
        preview_url: await signedReporterApplicationDocumentUrl(document.storage_path, token)
      })));
      sendJson(response, 200, {
        success: true,
        data: {
          details: {
            ...(details.payload?.[0] || {}),
            mobile_otp_verified: Boolean(
              reporterUserId && (otpStatus.payload || []).some((row) =>
                row.user_id === reporterUserId && row.mobile_otp_verified === true
              )
            ),
            mobile_otp_verified_at: (otpStatus.payload || [])
              .find((row) => row.user_id === reporterUserId)?.phone_confirmed_at || null,
            reporter_access_active: Boolean(
              (otpStatus.payload || []).find((row) => row.user_id === reporterUserId)
                ?.reporter_access_active
            ),
            reporter_role_assignment_active: Boolean(
              (otpStatus.payload || []).find((row) => row.user_id === reporterUserId)
                ?.reporter_role_assignment_active
            )
          },
          documents: signedDocuments
        }
      });
      return;
    }

    const reporterPositionUpdate = pathname.match(
      /^\/api\/admin\/reporter-applications\/(\d+)\/position$/
    );
    if (reporterPositionUpdate && request.method === "POST") {
      const body = await readJsonBody(request);
      const applicationId = Number(reporterPositionUpdate[1]);
      const reporterPositionId = Number(body.reporter_position_id);
      if (!Number.isSafeInteger(applicationId) || applicationId < 1
          || !Number.isSafeInteger(reporterPositionId) || reporterPositionId < 1) {
        sendJson(response, 400, {
          error: "Choose a valid reporter application and reporter position."
        });
        return;
      }
      const result = await supabaseRequest(
        "/rest/v1/rpc/chowk_admin_update_approved_reporter_position",
        {
          method: "POST",
          token,
          body: {
            target_application: applicationId,
            target_reporter_position: reporterPositionId
          }
        }
      );
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Reporter position could not be updated.") });
      return;
    }

    const applicationReview = pathname.match(/^\/api\/admin\/reporter-applications\/(\d+)\/review$/);
    if (applicationReview && request.method === "POST") {
      const body = await readJsonBody(request);
      const decision = body.decision === "approve" ? "approved"
        : body.decision === "reject" ? "rejected"
          : body.decision === "needs_information" ? "needs_information"
            : "";
      const targetApplication = Number(applicationReview[1]);
      if (!decision) {
        sendJson(response, 400, { error: "Choose a valid review decision." });
        return;
      }
      if (!Number.isSafeInteger(targetApplication) || targetApplication < 1) {
        sendJson(response, 400, { error: "The reporter application reference is invalid." });
        return;
      }
      const reviewRequests = body.review_requests === undefined ? [] : body.review_requests;
      if (!Array.isArray(reviewRequests)) {
        sendJson(response, 400, { error: "Field requests must be provided as a list." });
        return;
      }
      if (reviewRequests.length > 40) {
        sendJson(response, 400, { error: "A review may contain no more than 40 field requests." });
        return;
      }
      const reviewerName = String(session.identity.full_name || session.identity.name || "").trim();
      const reviewerDesignation = session.identity.role === "super_admin"
        ? "Super Administrator"
        : session.identity.role === "admin" ? "Administrator" : "Reporter Application Reviewer";
      const reviewableFields = new Set([
        "state_id", "rto_office_id",
        "mobile_number", "date_of_birth", "emergency_contact_name",
        "father_first_name", "father_last_name", "permanent_address_line1",
        "permanent_address_line2", "permanent_address_city", "permanent_address_district",
        "permanent_address_state", "permanent_address_postal_code",
        "emergency_contact_relationship", "emergency_contact_phone", "blood_group",
        "preferred_language", "coverage_area_id", "coverage_localities",
        "experience_years", "experience_summary", "availability",
        "bank_account_holder", "bank_name", "bank_account_number", "bank_ifsc",
        "profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"
      ]);
      const documentFields = new Set(["profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"]);
      const requestedFieldNames = new Set();
      const invalidRequest = reviewRequests.some((item) => {
        if (!item || typeof item !== "object" || Array.isArray(item)
            || !reviewableFields.has(item.field)
            || !["correction", "reupload"].includes(item.kind)
            || (item.kind === "reupload" && !documentFields.has(item.field))
            || (item.kind === "correction" && documentFields.has(item.field))
            || requestedFieldNames.has(item.field)) {
          return true;
        }
        requestedFieldNames.add(item.field);
        return false;
      });
      if (invalidRequest) {
        sendJson(response, 400, { error: "Each field request needs a unique supported field and action." });
        return;
      }
      if (reviewRequests.some((item) => typeof item.instruction !== "string"
          || item.instruction.trim().length < 2
          || item.instruction.trim().length > 500)) {
        sendJson(response, 400, {
          error: "Enter a clear instruction of 2–500 non-space characters for every requested field."
        });
        return;
      }
      if (reviewRequests.length && decision !== "needs_information") {
        sendJson(response, 400, { error: "Field requests can only be sent with a request-for-information decision." });
        return;
      }
      if (decision === "needs_information" && reviewRequests.length === 0) {
        sendJson(response, 400, {
          error: "Select at least one field to request. If no changes are needed, choose Approve."
        });
        return;
      }
      const reviewNote = typeof body.note === "string" ? body.note.trim() : "";
      if (decision === "rejected" && reviewNote.length < 2) {
        sendJson(response, 400, {
          error: "Add a brief applicant-facing review note explaining the rejection."
        });
        return;
      }
      if (reviewNote.length > 1000) {
        sendJson(response, 400, { error: "Keep the review note within 1,000 characters." });
        return;
      }
      const reporterPositionId = decision === "approved" ? Number(body.reporter_position_id) : null;
      if (decision === "approved"
          && (!Number.isSafeInteger(reporterPositionId) || reporterPositionId < 1)) {
        sendJson(response, 400, { error: "Choose a reporter position before approving the application." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_review_reporter_application_scoped", {
        method: "POST",
        token,
        body: {
          target_application: targetApplication,
          decision,
          note: reviewNote,
          signer_name: reviewerName,
          signer_designation: reviewerDesignation,
          signature_accepted: body.signature_accepted === true,
          requested_fields: reviewRequests,
          target_reporter_position: reporterPositionId
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Reporter application review failed.") });
      return;
    }

    if (pathname === "/api/admin/dashboard" && request.method === "GET") {
      const [articles, published, profiles, categories, recentArticles, recentUsers] = await Promise.all([
        supabaseRequest("/rest/v1/articles?select=id&limit=1", { token, prefer: "count=exact" }),
        supabaseRequest("/rest/v1/articles?select=id&status=eq.published&limit=1", { token, prefer: "count=exact" }),
        supabaseRequest("/rest/v1/profiles?select=id&limit=1", { token, prefer: "count=exact" }),
        supabaseRequest("/rest/v1/categories?select=id&limit=1", { token, prefer: "count=exact" }),
        supabaseRequest("/rest/v1/articles?select=id,title,slug,excerpt,content,content_type,news_priority,reporting_sources,reporting_evidence,contact_status,contact_notes,author_disclosure,breaking_review_status,breaking_review_note,breaking_reviewed_at,breaking_expires_at,category_id,image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,fact_sources,ai_use_disclosure,reporting_location_id,status,workflow_status,published_at,created_at,updated_at&order=created_at.desc&limit=5", { token }),
        supabaseRequest("/rest/v1/profiles?select=id,full_name,role,created_at&order=created_at.desc&limit=5", { token })
      ]);
      for (const result of [articles, published, profiles, categories, recentArticles, recentUsers]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, { error: apiErrorMessage(result.payload, "Dashboard data could not be loaded.") });
          return;
        }
      }
      const total = (result) => Number(result.response.headers.get("content-range")?.split("/")[1]) || 0;
      sendJson(response, 200, { success: true, data: {
        total_articles: total(articles),
        published_articles: total(published),
        total_users: total(profiles),
        total_categories: total(categories),
        recent_articles: recentArticles.payload || [],
        recent_users: (recentUsers.payload || []).map((user) => ({ ...user, name: user.full_name }))
      } });
      return;
    }

    if (pathname === "/api/admin/articles" && request.method === "GET") {
      const limitInput = requestUrl.searchParams.get("limit");
      const offsetInput = requestUrl.searchParams.get("offset");
      const pageLimit = limitInput === null ? 50 : Number(limitInput);
      const pageOffset = offsetInput === null ? 0 : Number(offsetInput);
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100
          || !Number.isSafeInteger(pageOffset) || pageOffset < 0) {
        sendJson(response, 400, { error: "Choose a valid story page and page size." });
        return;
      }
      const query = new URLSearchParams({
        select: "id,title,slug,excerpt,content,content_type,news_priority,reporting_sources,reporting_evidence,contact_status,contact_notes,author_disclosure,breaking_review_status,breaking_review_note,breaking_reviewed_at,breaking_expires_at,category_id,image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,fact_sources,ai_use_disclosure,reporting_location_id,status,workflow_status,published_at,created_at,updated_at",
        order: "created_at.desc",
        limit: String(pageLimit),
        offset: String(pageOffset)
      });
      const result = await supabaseRequest(`/rest/v1/articles?${query}`, { token, prefer: "count=exact" });
      const rangeTotal = result.response.headers.get("content-range")?.split("/").at(-1);
      const total = rangeTotal && rangeTotal !== "*" ? Number(rangeTotal) : null;
      sendJson(response, result.response.status, result.response.ok
        ? {
          success: true,
          data: await signArticlesMedia(result.payload || [], token),
          ...(Number.isSafeInteger(total) ? { meta: { total, limit: pageLimit, offset: pageOffset } } : {})
        }
        : { error: apiErrorMessage(result.payload, "Stories could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/daily-submission-report" && request.method === "GET") {
      const date = requestUrl.searchParams.get("date") || "";
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        sendJson(response, 400, { error: "Choose a report date in YYYY-MM-DD format." });
        return;
      }
      const [year, month, day] = date.split("-").map(Number);
      const calendarDate = new Date(Date.UTC(year, month - 1, day));
      if (calendarDate.toISOString().slice(0, 10) !== date) {
        sendJson(response, 400, { error: "The report date is invalid." });
        return;
      }
      const startDate = new Date(`${date}T00:00:00+05:30`);
      const nextDate = new Date(startDate.getTime() + 24 * 60 * 60 * 1000);
      const query = new URLSearchParams({
        select: "id,title,slug,workflow_status,submitted_at,review_note,author:profiles!articles_author_id_fkey(full_name,email),reporting_location:locations!articles_reporting_location_id_fkey(name,location_type)",
        submitted_at: `gte.${startDate.toISOString()}`,
        order: "submitted_at.asc"
      });
      query.set("and", `(submitted_at.lt.${nextDate.toISOString()})`);
      const result = await supabaseRequestAll(`/rest/v1/articles?${query}`, { token });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: { date, timezone: "Asia/Kolkata", submissions: result.payload || [] } }
        : { error: apiErrorMessage(result.payload, "The daily submission report could not be loaded.") });
      return;
    }

    const articleDetail = pathname.match(/^\/api\/admin\/articles\/(\d+)$/);
    if (articleDetail && request.method === "GET") {
      const result = await supabaseRequest(
        `/rest/v1/articles?select=id,title,slug,excerpt,content,content_type,news_priority,reporting_sources,reporting_evidence,contact_status,contact_notes,author_disclosure,breaking_review_status,breaking_review_note,breaking_reviewed_at,breaking_expires_at,category_id,image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,fact_sources,ai_use_disclosure,reporting_location_id,status,workflow_status,published_at,created_at,updated_at&id=eq.${articleDetail[1]}&limit=1`,
        { token }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, { error: apiErrorMessage(result.payload, "Story could not be loaded.") });
      } else if (!result.payload?.[0]) {
        sendJson(response, 404, { error: "Story not found." });
      } else {
        sendJson(response, 200, { success: true, data: await signArticleMedia(result.payload[0], token) });
      }
      return;
    }

    if (pathname === "/api/admin/categories" && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/categories?select=id,name,slug,icon_key,is_active,created_at&order=name.asc", { token });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Categories could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/article-types" && request.method === "GET") {
      const result = await supabaseRequest(
        "/rest/v1/article_types?select=id,key,name,description,minimum_word_count,requires_reporting_checklist,requires_author_disclosure,editorial_only,is_active,created_at,updated_at&order=name.asc",
        { token }
      );
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload || [] }
        : { error: apiErrorMessage(result.payload, "Content types could not be loaded.") });
      return;
    }

    if (pathname === "/api/admin/users" && request.method === "GET") {
      const [result, onboarding] = await Promise.all([
        supabaseRequestAll("/rest/v1/profiles?select=id,email,full_name,phone,role,created_at&order=created_at.desc,id.desc", { token }),
        supabaseRequestAll("/rest/v1/staff_onboarding?select=user_id,requested_role,status&order=user_id.asc", { token })
      ]);
      for (const responseResult of [result, onboarding]) {
        if (!responseResult.response.ok) {
          sendJson(response, responseResult.response.status, {
            error: apiErrorMessage(responseResult.payload, "Users and staff onboarding states could not be loaded.")
          });
          return;
        }
      }
      const staffByUserId = new Map((onboarding.payload || []).map((item) => [item.user_id, item]));
      sendJson(response, 200, {
        success: true,
        data: (result.payload || []).map((profile) => {
          const staff = staffByUserId.get(profile.id);
          return {
            ...profile,
            requested_role: staff?.requested_role || "",
            staff_status: staff?.status || ""
          };
        })
      });
      return;
    }

    const userDelete = pathname.match(/^\/api\/admin\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    if (userDelete && request.method === "DELETE") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      if (session.identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only the super-admin can permanently delete user accounts." });
        return;
      }

      const targetUser = userDelete[1];
      if (targetUser.toLowerCase() === session.identity.id.toLowerCase()) {
        sendJson(response, 400, { error: "You cannot delete your own account." });
        return;
      }

      const assets = await supabaseRequest("/rest/v1/rpc/chowk_admin_user_deletion_assets", {
        method: "POST",
        token,
        body: { target_user: targetUser }
      });
      if (!assets.response.ok) {
        sendJson(response, assets.response.status, {
          error: apiErrorMessage(assets.payload, "User account could not be prepared for deletion.")
        });
        return;
      }
      if (assets.payload?.role === "super_admin") {
        sendJson(response, 403, { error: "Super admin accounts cannot be deleted here." });
        return;
      }

      const applicationPaths = Array.isArray(assets.payload?.application_document_paths)
        ? assets.payload.application_document_paths
        : [];
      const agreementPaths = Array.isArray(assets.payload?.agreement_document_paths)
        ? assets.payload.agreement_document_paths
        : [];
      const staffProfilePath = assets.payload?.staff_profile_photo_path;
      try {
        for (const objectPath of applicationPaths) {
          await removeAdminStorageObject("chowk-reporter-applications", objectPath, targetUser);
        }
        for (const objectPath of agreementPaths) {
          await removeAdminStorageObject("chowk-reporter-agreements", objectPath, targetUser);
        }
        if (staffProfilePath) {
          await removeAdminStorageObject("chowk-staff-profiles", staffProfilePath, targetUser);
        }
      } catch (error) {
        console.error(`Could not remove private files for account ${targetUser}:`, error.message);
        sendJson(response, error.statusCode || 502, {
          error: `The account was not deleted because private files could not be fully removed. Retry the deletion; already removed files are safe to retry. ${error.message}`
        });
        return;
      }

      try {
        await deleteSupabaseAuthUser(targetUser);
      } catch (error) {
        sendJson(response, error.statusCode || 502, {
          error: `Private files were removed, but the login and profile remain because Supabase could not delete the account. Retry or resolve the database error: ${error.message}`
        });
        return;
      }

      sendJson(response, 200, { success: true });
      return;
    }

    if (request.method === "POST" && pathname === "/api/admin/article-types") {
      const body = await readJsonBody(request);
      if (typeof body.key !== "string" || !/^[a-z][a-z0-9_-]{1,39}$/.test(body.key)
          || typeof body.name !== "string" || body.name.trim().length < 2 || body.name.trim().length > 80) {
        sendJson(response, 400, { error: "Enter a unique type key (2–40 lowercase letters, numbers, hyphens, or underscores) and a display name." });
        return;
      }
      if (!Number.isInteger(body.minimum_word_count)
          || body.minimum_word_count < 1 || body.minimum_word_count > 100000) {
        sendJson(response, 400, { error: "Set a minimum word count between 1 and 100000." });
        return;
      }
      const booleanFields = [
        "requires_reporting_checklist", "requires_author_disclosure", "editorial_only", "is_active"
      ];
      if (booleanFields.some((field) => body[field] !== undefined && typeof body[field] !== "boolean")
          || (body.description !== undefined
            && (typeof body.description !== "string" || body.description.length > 500))) {
        sendJson(response, 400, { error: "Content type rules must be boolean values and the description cannot exceed 500 characters." });
        return;
      }
      const record = Object.fromEntries(
        ["key", "name", "description", "minimum_word_count", "requires_reporting_checklist", "requires_author_disclosure", "editorial_only", "is_active"]
          .filter((key) => body[key] !== undefined)
          .map((key) => [key, body[key]])
      );
      record.key = body.key;
      record.name = body.name.trim();
      record.description = typeof body.description === "string" ? body.description.trim() : "";
      const result = await supabaseRequest("/rest/v1/article_types", {
        method: "POST", token, body: record, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload?.[0] }
        : { error: apiErrorMessage(result.payload, "Content type could not be created.") });
      return;
    }

    if (request.method === "POST" && ["/api/admin/articles", "/api/admin/categories"].includes(pathname)) {
      const body = await readJsonBody(request);
      const isArticle = pathname.endsWith("/articles");
      if (isArticle) {
        const headlineError = validateHeadline(body.title);
        if (headlineError) {
          sendJson(response, 400, { error: headlineError });
          return;
        }
        const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_create_opinion_story", {
          method: "POST",
          token,
          body: {
            article_title: body.title,
            article_slug: body.slug,
            article_excerpt: body.excerpt || "",
            article_content: body.content,
            article_category_id: body.category_id ? Number(body.category_id) : null,
            article_image_url: body.image_url || null,
            article_video_url: body.video_url || null,
            article_audio_url: body.audio_url || null,
            article_reporting_location_id: null,
            article_content_type: body.content_type || "news",
            article_news_priority: body.news_priority || "routine",
            article_reporting_sources: body.reporting_sources || "",
            article_reporting_evidence: body.reporting_evidence || "",
            article_contact_status: body.contact_status || null,
            article_contact_notes: body.contact_notes || "",
            article_author_disclosure: body.author_disclosure || "",
            article_breaking_review_note: body.breaking_review_note || "",
            article_thumbnail_url: body.thumbnail_url || null,
            article_thumbnail_alt_text: body.thumbnail_alt_text || "",
            article_thumbnail_credit_line: body.thumbnail_credit_line || "",
            article_thumbnail_license_name: body.thumbnail_license_name || "",
            article_opinion_contributor_id: body.opinion_contributor_id ? Number(body.opinion_contributor_id) : null,
            article_opinion_column_name: body.opinion_column_name || "",
            article_conflict_disclosure: body.conflict_of_interest_disclosure || "",
            article_fact_sources: body.fact_sources || "",
            article_ai_use_disclosure: body.ai_use_disclosure || ""
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true, data: { id: result.payload } }
          : { error: apiErrorMessage(result.payload, "Story draft could not be created.") });
        return;
      }
      const iconKey = body.icon_key === undefined ? "newspaper" : body.icon_key;
      if (!categoryIconKeys.has(iconKey)) {
        sendJson(response, 400, { error: "Choose a valid category icon." });
        return;
      }
      const allowed = ["name", "slug", "is_active"];
      const record = Object.fromEntries(allowed.filter((key) => body[key] !== undefined).map((key) => [key, body[key]]));
      record.icon_key = iconKey;
      const result = await supabaseRequest("/rest/v1/categories", { method: "POST", token, body: record, prefer: "return=representation" });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload?.[0] }
        : { error: apiErrorMessage(result.payload, "Category could not be created.") });
      return;
    }

    const adminArticleTransition = pathname.match(/^\/api\/admin\/articles\/(\d+)\/transition$/);
    const articlePublish = pathname.match(/^\/api\/admin\/articles\/(\d+)\/publish$/);
    const articleBreakingReview = pathname.match(/^\/api\/admin\/articles\/(\d+)\/breaking-review$/);
    const articleItem = pathname.match(/^\/api\/admin\/articles\/(\d+)$/);
    const categoryItem = pathname.match(/^\/api\/admin\/categories\/(\d+)$/);
    const articleTypeItem = pathname.match(/^\/api\/admin\/article-types\/(\d+)$/);
    if (articleBreakingReview && request.method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.approve !== "boolean"
          || !Number.isInteger(body.validity_hours)
          || typeof body.review_note !== "string") {
        sendJson(response, 400, { error: "Provide a Breaking approval decision, validity hours, and review note." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_review_breaking_request", {
        method: "POST",
        token,
        body: {
          target_article: Number(articleBreakingReview[1]),
          approve_request: body.approve,
          validity_hours: body.validity_hours,
          review_note: body.review_note
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Breaking request could not be reviewed.") });
      return;
    }
    const roleItem = pathname.match(/^\/api\/admin\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/role$/i);
    const reporterAssignmentItem = pathname.match(/^\/api\/admin\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/reporter-assignment$/i);
    if (adminArticleTransition && request.method === "POST") {
      const body = await readJsonBody(request);
      if (body.action !== "reopen_rejected" || typeof body.note !== "string") {
        sendJson(response, 400, { error: "Choose a valid admin story workflow action and provide an audit reason." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_transition_article", {
        method: "POST",
        token,
        body: {
          target_article: Number(adminArticleTransition[1]),
          requested_action: body.action,
          action_note: body.note,
          scheduled_for: null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Story could not be returned to review.") });
      return;
    }
    if (articlePublish && request.method === "POST") {
      const body = await readJsonBody(request);
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_transition_article", {
        method: "POST",
        token,
        body: {
          target_article: Number(articlePublish[1]),
          requested_action: "publish",
          action_note: typeof body.reason === "string" ? body.reason : "",
          scheduled_for: null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Story could not be published.") });
      return;
    }
    if (articleItem && ["PATCH", "DELETE"].includes(request.method)) {
      if (request.method === "PATCH") {
        const body = await readJsonBody(request);
        const headlineError = validateHeadline(body.title);
        if (headlineError) {
          sendJson(response, 400, { error: headlineError });
          return;
        }
        if (typeof body.expected_updated_at !== "string"
            || !Number.isFinite(Date.parse(body.expected_updated_at))) {
          sendJson(response, 400, { error: "Reload the story before saving so the latest version can be checked." });
          return;
        }
        const existing = await supabaseRequest(
          `/rest/v1/articles?select=reporting_location_id&id=eq.${articleItem[1]}&limit=1`,
          { token }
        );
        if (!existing.response.ok || !existing.payload?.[0]) {
          sendJson(response, existing.response.ok ? 404 : existing.response.status, {
            error: apiErrorMessage(existing.payload, "Story could not be loaded for editing.")
          });
          return;
        }
        const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_update_opinion_story", {
          method: "POST",
          token,
          body: {
            target_article: Number(articleItem[1]),
            article_title: body.title,
            article_slug: body.slug,
            article_excerpt: body.excerpt || "",
            article_content: body.content,
            article_category_id: body.category_id ? Number(body.category_id) : null,
            article_image_url: body.image_url || null,
            article_video_url: body.video_url || null,
            article_audio_url: body.audio_url || null,
            article_reporting_location_id: existing.payload[0].reporting_location_id,
            change_reason: typeof body.change_reason === "string" ? body.change_reason : "",
            article_content_type: body.content_type || "news",
            article_news_priority: body.news_priority || "routine",
            article_reporting_sources: body.reporting_sources || "",
            article_reporting_evidence: body.reporting_evidence || "",
            article_contact_status: body.contact_status || null,
            article_contact_notes: body.contact_notes || "",
            article_author_disclosure: body.author_disclosure || "",
            article_breaking_review_note: body.breaking_review_note || "",
            article_thumbnail_url: body.thumbnail_url || null,
            article_thumbnail_alt_text: body.thumbnail_alt_text || "",
            article_thumbnail_credit_line: body.thumbnail_credit_line || "",
            article_thumbnail_license_name: body.thumbnail_license_name || "",
            article_opinion_contributor_id: body.opinion_contributor_id ? Number(body.opinion_contributor_id) : null,
            article_opinion_column_name: body.opinion_column_name || "",
            article_conflict_disclosure: body.conflict_of_interest_disclosure || "",
            article_fact_sources: body.fact_sources || "",
            article_ai_use_disclosure: body.ai_use_disclosure || "",
            expected_updated_at: body.expected_updated_at
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "Story could not be updated.") });
        return;
      }
      const endpoint = `/rest/v1/articles?id=eq.${articleItem[1]}`;
      const result = await supabaseRequest(endpoint, {
        method: "DELETE", token, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Story could not be updated.") });
      return;
    }

    if (categoryItem && ["PATCH", "DELETE"].includes(request.method)) {
      const endpoint = `/rest/v1/categories?id=eq.${categoryItem[1]}`;
      const body = request.method === "PATCH" ? await readJsonBody(request) : undefined;
      if (body?.icon_key !== undefined && !categoryIconKeys.has(body.icon_key)) {
        sendJson(response, 400, { error: "Choose a valid category icon." });
        return;
      }

      const safeBody = body && Object.fromEntries(
        ["name", "slug", "icon_key", "is_active"].filter((key) => body[key] !== undefined).map((key) => [key, body[key]])
      );
      const result = await supabaseRequest(endpoint, {
        method: request.method, token, body: safeBody, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Category could not be updated.") });
      return;
    }

    if (articleTypeItem && ["PATCH", "DELETE"].includes(request.method)) {
      const endpoint = `/rest/v1/article_types?id=eq.${articleTypeItem[1]}`;
      const body = request.method === "PATCH" ? await readJsonBody(request) : undefined;
      if (body && body.key !== undefined
          && (typeof body.key !== "string" || !/^[a-z][a-z0-9_-]{1,39}$/.test(body.key))) {
        sendJson(response, 400, { error: "Use a unique type key with 2–40 lowercase letters, numbers, hyphens, or underscores." });
        return;
      }
      if (body && body.name !== undefined
          && (typeof body.name !== "string" || body.name.trim().length < 2 || body.name.trim().length > 80)) {
        sendJson(response, 400, { error: "Enter a display name between 2 and 80 characters." });
        return;
      }
      if (body && body.minimum_word_count !== undefined
          && (!Number.isInteger(body.minimum_word_count)
            || body.minimum_word_count < 1 || body.minimum_word_count > 100000)) {
        sendJson(response, 400, { error: "Set a minimum word count between 1 and 100000." });
        return;
      }
      const booleanFields = [
        "requires_reporting_checklist", "requires_author_disclosure", "editorial_only", "is_active"
      ];
      if (body && (booleanFields.some((field) => body[field] !== undefined && typeof body[field] !== "boolean")
          || (body.description !== undefined
            && (typeof body.description !== "string" || body.description.length > 500)))) {
        sendJson(response, 400, { error: "Content type rules must be boolean values and the description cannot exceed 500 characters." });
        return;
      }
      const allowed = [
        "key", "name", "description", "minimum_word_count", "requires_reporting_checklist",
        "requires_author_disclosure", "editorial_only", "is_active"
      ];
      const safeBody = body && Object.fromEntries(
        allowed.filter((key) => body[key] !== undefined).map((key) => [key, body[key]])
      );
      if (safeBody?.name) safeBody.name = safeBody.name.trim();
      if (typeof safeBody?.description === "string") safeBody.description = safeBody.description.trim();
      const result = await supabaseRequest(endpoint, {
        method: request.method, token, body: safeBody, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Content type could not be updated or deleted.") });
      return;
    }

    if (roleItem && request.method === "PATCH") {
      const body = await readJsonBody(request);
      if (body.role === "reporter") {
        sendJson(response, 400, { error: "Reporter access is granted only after the applicant completes the reporter onboarding steps." });
        return;
      }
      const currentProfile = await supabaseRequest(
        `/rest/v1/profiles?select=role&id=eq.${roleItem[1]}&limit=1`,
        { token }
      );
      if (!currentProfile.response.ok) {
        sendJson(response, currentProfile.response.status, {
          error: apiErrorMessage(currentProfile.payload, "The current account role could not be verified.")
        });
        return;
      }
      const currentRole = currentProfile.payload?.[0]?.role;
      const newsroomRoles = ["moderator", "editor"];
      if ((newsroomRoles.includes(currentRole) || newsroomRoles.includes(body.role))
          && currentRole !== body.role) {
        sendJson(response, 400, {
          error: "Newsroom staff account workflows can only be changed through staff onboarding. Use the assigned newsroom role to change newsroom responsibilities and permissions."
        });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_admin_set_user_role", {
        method: "POST", token, body: { target_user: roleItem[1], new_role: body.role }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Role could not be updated.") });
      return;
    }

    if (reporterAssignmentItem && request.method === "POST") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      const body = await readJsonBody(request);
      const stateId = Number(body.state_id);
      const rtoId = Number(body.rto_office_id);
      if (![stateId, rtoId].every((value) => Number.isSafeInteger(value) && value > 0)) {
        sendJson(response, 400, { error: "Choose an active state and RTO/reporting area." });
        return;
      }
      const [profile, state, rto, currentAssignment] = await Promise.all([
        supabaseRequest(`/rest/v1/profiles?select=role&id=eq.${reporterAssignmentItem[1]}&limit=1`, { token }),
        supabaseRequest(`/rest/v1/states?select=id&id=eq.${stateId}&is_active=eq.true&limit=1`, { token }),
        supabaseRequest(`/rest/v1/rto_offices?select=id,state_id&id=eq.${rtoId}&is_active=eq.true&limit=1`, { token }),
        supabaseRequest(`/rest/v1/reporter_assignments?select=reporter_position_id&user_id=eq.${reporterAssignmentItem[1]}&effective_to=is.null&limit=1`, { token })
      ]);
      for (const result of [profile, state, rto, currentAssignment]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Reporter account options could not be validated.")
          });
          return;
        }
      }
      if (!profile.payload?.[0]) {
        sendJson(response, 404, { error: "User account not found." });
        return;
      }
      const reporterPositionId = Number(currentAssignment.payload?.[0]?.reporter_position_id);
      if (!state.payload?.[0] || !rto.payload?.[0]
          || !Number.isSafeInteger(reporterPositionId) || reporterPositionId < 1
          || Number(rto.payload[0].state_id) !== stateId) {
        sendJson(response, 400, {
          error: "Choose an active RTO/reporting area belonging to the selected state. The reporter also needs a current reporter position assignment."
        });
        return;
      }
      if (!await userHasActiveReporterAccess(token, reporterAssignmentItem[1])) {
        sendJson(response, 409, {
          error: "Reporter access is granted only after the applicant completes the reporter onboarding steps."
        });
        return;
      }
      const assigned = await supabaseRequest("/rest/v1/rpc/chowk_admin_assign_reporter_position", {
        method: "POST",
        token,
        body: { target_user: reporterAssignmentItem[1], target_rto: rtoId, target_position: reporterPositionId }
      });
      if (!assigned.response.ok) {
        sendJson(response, 502, {
          error: `Reporter assignment could not be updated. The existing reporter access remains active: ${apiErrorMessage(assigned.payload, "reporter assignment failed.")}`,
          recovery_required: true
        });
        return;
      }
      const reporterProfile = await supabaseRequest(
        `/rest/v1/reporter_profiles?select=reporter_code&user_id=eq.${reporterAssignmentItem[1]}&limit=1`,
        { token }
      );
      if (!reporterProfile.response.ok || !reporterProfile.payload?.[0]?.reporter_code) {
        sendJson(response, 502, {
          error: "Reporter assignment succeeded, but the generated reporter ID could not be loaded. Refresh the reporter directory.",
          recovery_required: true
        });
        return;
      }
      sendJson(response, 200, {
        success: true,
        data: { reporter_code: reporterProfile.payload[0].reporter_code }
      });
      return;
    }

    if (pathname === "/api/admin/users" && request.method === "POST") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      const body = await readJsonBody(request);
      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      const fullName = typeof body.full_name === "string" ? body.full_name.trim() : "";
      const phone = typeof body.phone === "string" ? body.phone.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      const role = typeof body.role === "string" ? body.role : "subscriber";
      if (role === "reporter") {
        sendJson(response, 400, {
          error: "Reporter accounts must apply from a subscriber account and complete the reporter onboarding steps."
        });
        return;
      }
      if (["moderator", "editor"].includes(role)) {
        sendJson(response, 400, {
          error: "Moderator and editor access is granted only after the invited staff member completes profile onboarding and Admin approves it."
        });
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        sendJson(response, 400, { error: "Enter a valid email address." });
        return;
      }
      if (fullName.length < 2 || fullName.length > 120) {
        sendJson(response, 400, { error: "Full name must be between 2 and 120 characters." });
        return;
      }
      if (phone && !/^\+?[1-9][0-9]{6,14}$/.test(phone)) {
        sendJson(response, 400, { error: "Enter a valid phone number." });
        return;
      }
      if (password.length < 8 || password.length > 72) {
        sendJson(response, 400, { error: "Temporary password must be between 8 and 72 characters." });
        return;
      }
      if (!["subscriber", "publisher", "admin", "super_admin"].includes(role)) {
        sendJson(response, 400, { error: "Select a valid account role." });
        return;
      }
      if (role === "super_admin" && session.identity.role !== "super_admin") {
        sendJson(response, 403, { error: "Only a super admin can create another super admin." });
        return;
      }
      const created = await supabaseRequest("/auth/v1/signup", {
        method: "POST",
        body: { email, password, data: { full_name: fullName, phone } }
      });
      const createdUser = created.payload?.user || created.payload;
      if (!created.response.ok || typeof createdUser?.id !== "string") {
        sendJson(response, created.response.status || 502, {
          error: apiErrorMessage(created.payload, "The account could not be created. The email may already be registered.")
        });
        return;
      }
      if (role !== "subscriber") {
        const assigned = await supabaseRequest("/rest/v1/rpc/chowk_admin_set_user_role", {
          method: "POST",
          token,
          body: { target_user: createdUser.id, new_role: role }
        });
        if (!assigned.response.ok) {
          sendJson(response, assigned.response.status, {
            error: `The account was created as a subscriber, but role assignment failed: ${apiErrorMessage(assigned.payload, "role assignment failed.")}`
          });
          return;
        }
      }
      const profile = await supabaseRequest(
        `/rest/v1/profiles?select=id,email,full_name,phone,role,created_at&id=eq.${createdUser.id}&limit=1`,
        { token }
      );
      if (!profile.response.ok || !profile.payload?.[0]) {
        sendJson(response, 502, { error: "The account was created, but its profile could not be loaded. Refresh the user list." });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: "USER_CREATED",
          target_table: "profiles",
          target_record_id: createdUser.id,
          event_data: {
            email,
            role: profile.payload[0].role,
            changed_fields: [
              { field: "email", before: null, after: email },
              { field: "role", before: null, after: profile.payload[0].role }
            ]
          }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The account was created, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      sendJson(response, 201, {
        success: true,
        confirmation_required: !createdUser.email_confirmed_at,
        data: profile.payload[0]
      });
      return;
    }

    if (pathname === "/api/admin/profile" && request.method === "PATCH") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      const body = await readJsonBody(request);
      const fullName = typeof body.full_name === "string" ? body.full_name.trim() : "";
      const phone = typeof body.phone === "string" ? body.phone.trim() : "";
      if (fullName.length < 2 || fullName.length > 120) {
        sendJson(response, 400, { error: "Full name must be between 2 and 120 characters." });
        return;
      }
      if (phone && !/^\+?[1-9][0-9]{6,14}$/.test(phone)) {
        sendJson(response, 400, { error: "Enter a valid phone number." });
        return;
      }
      const result = await supabaseRequest(
        `/rest/v1/profiles?id=eq.${session.identity.id}&select=id,email,full_name,phone,role,created_at`,
        { method: "PATCH", token, body: { full_name: fullName, phone }, prefer: "return=representation" }
      );
      if (!result.response.ok || !result.payload?.[0]) {
        sendJson(response, result.response.status || 502, {
          error: apiErrorMessage(result.payload, "Profile could not be updated.")
        });
        return;
      }
      sendJson(response, 200, { success: true, identity: { ...session.identity, ...result.payload[0], name: fullName } });
      return;
    }

    if (pathname === "/api/admin/password" && request.method === "PATCH") {
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      const body = await readJsonBody(request);
      if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 72) {
        sendJson(response, 400, { error: "New password must be between 8 and 72 characters." });
        return;
      }
      if (body.password !== body.confirm_password) {
        sendJson(response, 400, { error: "The new password and confirmation do not match." });
        return;
      }
      const result = await supabaseRequest("/auth/v1/user", {
        method: "PATCH",
        token,
        body: { password: body.password }
      });
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Password could not be changed.")
        });
        return;
      }
      const audit = await supabaseRequest("/rest/v1/rpc/chowk_record_admin_event", {
        method: "POST",
        token,
        body: {
          event_action: "PASSWORD_CHANGED",
          target_table: "profiles",
          target_record_id: session.identity.id,
          event_data: {
            changed_fields: [
              { field: "password", before: "Not recorded", after: "Changed (secret omitted)" }
            ]
          }
        }
      });
      if (!audit.response.ok) {
        sendJson(response, 502, {
          error: `The password was changed, but its audit event could not be recorded: ${apiErrorMessage(audit.payload, "audit logging failed.")}`
        });
        return;
      }
      sendJson(response, 200, { success: true });
      return;
    }

    sendJson(response, 404, { error: "This admin feature is not implemented in the Supabase edition yet." });
  } catch (error) {
    if (error.statusCode) {
      sendJson(response, error.statusCode, { error: error.message });
      return;
    }
    console.error("Supabase admin request failed:", error.message);
    sendJson(response, 503, { error: "Admin data service is unavailable. Check Supabase configuration and schema." });
  }
}

async function staffOnboardingRoute(request, response, requestUrl, session) {
  const { token, identity } = session;
  const profilePath = "/rest/v1/staff_onboarding?select=user_id,requested_role,staff_role_id,status,date_of_birth,emergency_contact_name,emergency_contact_relationship,emergency_contact_phone,permanent_address_line1,permanent_address_line2,permanent_address_city,permanent_address_district,permanent_address_state,permanent_address_postal_code,preferred_language,experience_years,experience_summary,profile_photo_path,review_note,submitted_at&user_id=eq.";
  try {
    if (request.method !== "GET" && !isSameOrigin(request)) {
      sendJson(response, 403, { error: "Cross-origin request rejected." });
      return;
    }

    if (requestUrl.pathname === "/api/staff/onboarding" && request.method === "GET") {
      const result = await supabaseRequest(
        `${profilePath}${encodeURIComponent(identity.id)}&limit=1`,
        { token }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Your staff invitation could not be loaded.")
        });
        return;
      }
      const onboarding = result.payload?.[0];
      if (!onboarding) {
        sendJson(response, 404, { error: "There is no staff invitation for this account." });
        return;
      }
      const roleChangeResult = onboarding.status === "active"
        ? await supabaseRequest(
          `/rest/v1/staff_role_change_requests?select=id,target_staff_role_id,requested_at&user_id=eq.${encodeURIComponent(identity.id)}&status=eq.pending&limit=1`,
          { token }
        )
        : { response: { ok: true }, payload: [] };
      if (!roleChangeResult.response.ok) {
        sendJson(response, roleChangeResult.response.status, {
          error: apiErrorMessage(roleChangeResult.payload, "A pending newsroom role change could not be loaded.")
        });
        return;
      }
      const pendingRoleChange = roleChangeResult.payload?.[0] || null;
      const agreementRoleId = pendingRoleChange?.target_staff_role_id || onboarding.staff_role_id;
      const staffRoleResult = agreementRoleId
        ? await supabaseRequest(
          `/rest/v1/staff_role_definitions?select=id,role_key,display_name,duties&id=eq.${encodeURIComponent(agreementRoleId)}&limit=1`,
          { token }
        )
        : { response: { ok: true }, payload: [] };
      if (!staffRoleResult.response.ok) {
        sendJson(response, staffRoleResult.response.status, {
          error: apiErrorMessage(staffRoleResult.payload, "Your assigned newsroom role could not be loaded.")
        });
        return;
      }
      const staffRole = staffRoleResult.payload?.[0] || null;
      if (!staffRole) {
        sendJson(response, 409, { error: "The assigned newsroom job role could not be verified." });
        return;
      }
      onboarding.staff_role_name = staffRole?.display_name || onboarding.requested_role;
      onboarding.staff_role_duties = staffRole?.duties || "";
      const agreementResult = await supabaseRequest(
        `/rest/v1/staff_role_agreement_versions?select=id,role,version,template_content,terms_snapshot,sha256,published_at&role=eq.${encodeURIComponent(staffRole.role_key)}&status=eq.published&order=published_at.desc&limit=1`,
        { token }
      );
      if (!agreementResult.response.ok) {
        sendJson(response, agreementResult.response.status, {
          error: apiErrorMessage(agreementResult.payload, "The current staff agreement could not be loaded.")
        });
        return;
      }
      const publishedAgreement = agreementResult.payload?.[0] || null;
      const acceptanceResult = publishedAgreement
        ? await supabaseRequest(
          `/rest/v1/staff_role_agreement_acceptances?select=id,agreement_version,agreement_sha256,rendered_content,rendered_sha256,accepted_at&user_id=eq.${encodeURIComponent(identity.id)}&role=eq.${encodeURIComponent(staffRole.role_key)}&agreement_version_id=eq.${encodeURIComponent(publishedAgreement.id)}&limit=1`,
          { token }
        )
        : { response: { ok: true }, payload: [] };
      if (!acceptanceResult.response.ok) {
        sendJson(response, acceptanceResult.response.status, {
          error: apiErrorMessage(acceptanceResult.payload, "Your agreement acceptance could not be checked.")
        });
        return;
      }
      const acceptance = acceptanceResult.payload?.[0];
      let accepted = false;
      let resolvedAgreement = null;
      if (publishedAgreement
          && ["submitted", "approved_pending_agreement", "active"].includes(onboarding.status)) {
        const [profileResult, organizationResult] = await Promise.all([
          supabaseRequest(
            `/rest/v1/profiles?select=full_name,email,phone&id=eq.${encodeURIComponent(identity.id)}&limit=1`,
            { token }
          ),
          supabaseRequest(
            "/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified&limit=1",
            { token }
          )
        ]);
        if (!profileResult.response.ok || !profileResult.payload?.[0]) {
          sendJson(response, profileResult.response.status || 404, {
            error: apiErrorMessage(profileResult.payload, "Your staff profile details could not be loaded for the agreement.")
          });
          return;
        }
        if (!organizationResult.response.ok) {
          sendJson(response, organizationResult.response.status, {
            error: apiErrorMessage(organizationResult.payload, "The organization identity for your staff agreement could not be loaded.")
          });
          return;
        }
        try {
          const resolvedContent = renderStaffAgreement(
            publishedAgreement.template_content,
            publishedAgreement.terms_snapshot || {},
            profileResult.payload[0],
            onboarding,
            organizationResult.payload?.[0] || {}
          );
          const renderedSha256 = createHash("sha256").update(resolvedContent, "utf8").digest("hex");
          accepted = Boolean(
            acceptance?.rendered_content === resolvedContent
            && acceptance?.rendered_sha256 === renderedSha256
          ) && !pendingRoleChange;
          resolvedAgreement = {
            ...publishedAgreement,
            template_content: undefined,
            resolved_content: resolvedContent,
            rendered_sha256: renderedSha256
          };
        } catch (error) {
          sendJson(response, 409, { error: error.message });
          return;
        }
      }
      const profilePhotoUrl = onboarding.profile_photo_path
        ? await signedStaffProfilePhotoUrl(onboarding.profile_photo_path, identity.id, token)
        : null;
      sendJson(response, 200, {
        success: true,
        data: {
          ...onboarding,
          role_change_pending: Boolean(pendingRoleChange),
          pending_role_change_requested_at: pendingRoleChange?.requested_at || null,
          email: identity.email,
          full_name: identity.full_name,
          phone: identity.phone,
          profile_photo_url: profilePhotoUrl,
          agreement: resolvedAgreement ? {
            ...resolvedAgreement,
            accepted
          } : null
        }
      });
      return;
    }

    if (requestUrl.pathname === "/api/staff/onboarding/agreement" && request.method === "POST") {
      const body = await readJsonBody(request, maxRequestBodyBytes);
      if (typeof body.agreement_version_id !== "string"
          || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.agreement_version_id)
          || typeof body.sha256 !== "string"
          || !/^[a-f0-9]{64}$/.test(body.sha256)
          || typeof body.rendered_content !== "string"
          || body.rendered_content.length > 200000
          || typeof body.rendered_sha256 !== "string"
          || !/^[a-f0-9]{64}$/.test(body.rendered_sha256)
          || createHash("sha256").update(body.rendered_content, "utf8").digest("hex") !== body.rendered_sha256) {
        sendJson(response, 400, { error: "Review the current published agreement before accepting it." });
        return;
      }
      const accepted = await supabaseRequest("/rest/v1/rpc/chowk_accept_current_staff_role_agreement", {
        method: "POST",
        token,
        body: {
          target_version: body.agreement_version_id,
          target_sha256: body.sha256,
          target_rendered_content: body.rendered_content,
          target_rendered_sha256: body.rendered_sha256
        }
      });
      sendJson(response, accepted.response.status, accepted.response.ok
        ? { success: true }
        : { error: apiErrorMessage(accepted.payload, "The staff agreement could not be accepted.") });
      return;
    }

    if (requestUrl.pathname === "/api/staff/onboarding/photo" && request.method === "POST") {
      const invitation = await supabaseRequest(
        `${profilePath}${encodeURIComponent(identity.id)}&limit=1`,
        { token }
      );
      const onboarding = invitation.payload?.[0];
      if (!invitation.response.ok || !onboarding
          || !["invited", "changes_requested"].includes(onboarding.status)) {
        sendJson(response, invitation.response.ok ? 409 : invitation.response.status, {
          error: "Your staff profile is not open for photo updates."
        });
        return;
      }
      const body = await readJsonBody(request, 7 * 1024 * 1024);
      const objectPath = await uploadStaffProfilePhoto(body, identity.id, token);
      const signedUrl = await signedStaffProfilePhotoUrl(objectPath, identity.id, token);
      sendJson(response, 201, { success: true, data: { profile_photo_path: objectPath, profile_photo_url: signedUrl } });
      return;
    }

    if (requestUrl.pathname === "/api/staff/onboarding/profile" && request.method === "POST") {
      const body = await readJsonBody(request);
      if (body.profile_confirmed !== true) {
        sendJson(response, 400, { error: "Confirm that your staff profile information is accurate before submitting." });
        return;
      }
      if (typeof body.password !== "string" || body.password.length < 8 || body.password.length > 72) {
        sendJson(response, 400, { error: "Set a password between 8 and 72 characters." });
        return;
      }
      if (body.password !== body.confirm_password) {
        sendJson(response, 400, { error: "Password and confirmation do not match." });
        return;
      }
      const requiredProfileFields = [
        ["full_name", 2, 120],
        ["emergency_contact_name", 2, 120],
        ["emergency_contact_relationship", 2, 80],
        ["permanent_address_line1", 2, 160],
        ["permanent_address_city", 2, 100],
        ["permanent_address_district", 2, 100],
        ["permanent_address_state", 2, 100]
      ];
      const profileFieldIsValid = ([field, minimum, maximum]) =>
        typeof body[field] === "string"
        && body[field].trim().length >= minimum
        && body[field].trim().length <= maximum;
      if (!requiredProfileFields.every(profileFieldIsValid)
          || typeof body.phone !== "string"
          || !/^\+?[1-9][0-9]{6,14}$/.test(body.phone.trim())
          || typeof body.emergency_contact_phone !== "string"
          || !/^\+?[1-9][0-9]{6,14}$/.test(body.emergency_contact_phone.trim())
          || typeof body.permanent_address_postal_code !== "string"
          || !/^[0-9]{6}$/.test(body.permanent_address_postal_code.trim())
          || typeof body.permanent_address_line2 !== "string"
          || body.permanent_address_line2.trim().length > 160
          || typeof body.preferred_language !== "string"
          || body.preferred_language.trim().length > 80
          || typeof body.experience_summary !== "string"
          || body.experience_summary.trim().length > 2000
          || (body.experience_years !== "" && body.experience_years !== null
            && (!Number.isFinite(Number(body.experience_years))
              || Number(body.experience_years) < 0 || Number(body.experience_years) > 80))) {
        sendJson(response, 400, { error: "Complete the required staff profile fields with valid values." });
        return;
      }
      const expectedPhotoPath = new RegExp(
        `^staff/${identity.id}/profile/[0-9a-f-]{36}\\.(jpg|png)$`,
        "i"
      );
      if (typeof body.profile_photo_path !== "string"
          || !expectedPhotoPath.test(body.profile_photo_path)) {
        sendJson(response, 400, { error: "Upload a valid profile photo before submitting your profile." });
        return;
      }
      if (body.date_of_birth) {
        const birthDate = typeof body.date_of_birth === "string"
          && /^\d{4}-\d{2}-\d{2}$/.test(body.date_of_birth)
          ? new Date(`${body.date_of_birth}T00:00:00.000Z`)
          : null;
        const today = new Date();
        const earliestBirthDate = new Date(Date.UTC(
          today.getUTCFullYear() - 100, today.getUTCMonth(), today.getUTCDate()
        ));
        if (!birthDate || Number.isNaN(birthDate.getTime())
            || birthDate.toISOString().slice(0, 10) !== body.date_of_birth
            || birthDate > new Date()
            || birthDate < earliestBirthDate) {
          sendJson(response, 400, { error: "Enter a valid date of birth." });
          return;
        }
      }

      const invitation = await supabaseRequest(
        `${profilePath}${encodeURIComponent(identity.id)}&limit=1`,
        { token }
      );
      const onboarding = invitation.payload?.[0];
      if (!invitation.response.ok || !onboarding
          || !["invited", "changes_requested"].includes(onboarding.status)) {
        sendJson(response, invitation.response.ok ? 409 : invitation.response.status, {
          error: "Your staff profile is not open for submission."
        });
        return;
      }

      const passwordUpdate = await supabaseRequest("/auth/v1/user", {
        method: "PUT",
        token,
        body: { password: body.password }
      });
      if (!passwordUpdate.response.ok) {
        sendJson(response, passwordUpdate.response.status, {
          error: apiErrorMessage(passwordUpdate.payload, "Your account password could not be set.")
        });
        return;
      }

      const profileData = {
        full_name: body.full_name,
        phone: body.phone,
        date_of_birth: body.date_of_birth,
        emergency_contact_name: body.emergency_contact_name,
        emergency_contact_relationship: body.emergency_contact_relationship,
        emergency_contact_phone: body.emergency_contact_phone,
        permanent_address_line1: body.permanent_address_line1,
        permanent_address_line2: body.permanent_address_line2,
        permanent_address_city: body.permanent_address_city,
        permanent_address_district: body.permanent_address_district,
        permanent_address_state: body.permanent_address_state,
        permanent_address_postal_code: body.permanent_address_postal_code,
        preferred_language: body.preferred_language,
        experience_years: body.experience_years,
        experience_summary: body.experience_summary,
        profile_photo_path: body.profile_photo_path,
        profile_confirmed: body.profile_confirmed
      };
      const submitted = await supabaseRequest("/rest/v1/rpc/chowk_submit_staff_onboarding", {
        method: "POST",
        token,
        body: { profile_data: profileData }
      });
      if (!submitted.response.ok) {
        sendJson(response, submitted.response.status, {
          error: apiErrorMessage(submitted.payload, "Your staff profile could not be submitted.")
        });
        return;
      }

      let cleanupWarning = "";
      if (onboarding.profile_photo_path
          && onboarding.profile_photo_path !== body.profile_photo_path) {
        const { url, key } = supabaseConfig();
        const encodedPath = onboarding.profile_photo_path.split("/").map(encodeURIComponent).join("/");
        const removed = await fetch(`${url}/storage/v1/object/chowk-staff-profiles/${encodedPath}`, {
          method: "DELETE",
          headers: { apikey: key, Authorization: `****** || key}` },
          signal: AbortSignal.timeout(apiTimeoutMs),
          cache: "no-store"
        });
        if (!removed.ok && removed.status !== 404) {
          const payload = await removed.json().catch(() => ({}));
          cleanupWarning = apiErrorMessage(payload, "The previous profile photo could not be removed.");
          console.error(`Could not remove a replaced staff profile photo for ${identity.id}:`, cleanupWarning);
        }
      }
      sendJson(response, 200, {
        success: true,
        status: "submitted",
        ...(cleanupWarning ? { cleanup_warning: cleanupWarning } : {})
      });
      return;
    }

    sendJson(response, 404, { error: "Staff onboarding endpoint not found." });
  } catch (error) {
    if (error.statusCode) {
      sendJson(response, error.statusCode, { error: error.message });
      return;
    }
    console.error("Staff onboarding request failed:", error.message);
    sendJson(response, 503, { error: "Staff onboarding is temporarily unavailable." });
  }
}

async function workspaceRoute(request, response, requestUrl, session) {
  const { token, identity } = session;
  try {
    if (request.method !== "GET" && !isSameOrigin(request)) {
      sendJson(response, 403, { error: "Cross-origin request rejected." });
      return;
    }
    const role = await workspaceRoleForSession(session);
    const pathname = requestUrl.pathname;
    const requiredModule = pathname.startsWith("/api/workspace/media")
      || pathname.startsWith("/api/workspace/assets") ? "media"
      : pathname.startsWith("/api/workspace/articles") ? "newsroom"
        : pathname.startsWith("/api/workspace/reporters") ? "reporters" : null;
    if (requiredModule && !await organizationModuleEnabled(token, requiredModule)) {
      sendJson(response, 403, { error: "This organization module is disabled." });
      return;
    }
    const requiredPermissions = pathname.startsWith("/api/workspace/articles")
      ? pathname.endsWith("/opinion-review")
        ? ["newsroom.opinion.review", "newsroom.opinion.publish", "newsroom.editorial.publish"]
        : pathname.endsWith("/breaking-review")
        ? ["newsroom.articles.publish"]
        : pathname.endsWith("/transition")
        ? ["newsroom.articles.create", "newsroom.articles.edit",
          "newsroom.articles.review", "newsroom.articles.publish",
          "newsroom.articles.reopen"]
        : request.method === "GET" ? ["newsroom.articles.read"]
        : request.method === "POST" && !pathname.endsWith("/transition")
          ? ["newsroom.articles.create"]
          : ["newsroom.articles.edit"]
      : pathname.startsWith("/api/workspace/media")
        || pathname.startsWith("/api/workspace/assets") ? ["newsroom.media.manage"]
        : pathname === "/api/workspace/reporters/territory" && request.method === "GET"
          ? ["reporters.applications.review"] : [];
    const hasOrganizationAdminRole = ["admin", "super_admin"].includes(role);
    const hasNativeNewsroomRole = ["reporter", "moderator", "editor", "publisher", "admin", "super_admin"].includes(role);
    if (requiredPermissions.length && !hasOrganizationAdminRole && !hasNativeNewsroomRole
        && !(await Promise.all(requiredPermissions.map((permission) =>
          userHasOrganizationCapability(token, permission)))).some(Boolean)) {
      sendJson(response, 403, { error: "Your organization access role does not grant this action." });
      return;
    }
    if (!hasNativeNewsroomRole && !requiredModule
        && !await hasOrganizationAdminAccess(token)) {
      sendJson(response, 403, { error: "A newsroom role is required to access this workspace." });
      return;
    }

    if (requestUrl.pathname === "/api/workspace/reporters/territory" && request.method === "GET") {
      const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_territory_dashboard", {
        method: "POST", token, body: {}
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload }
        : { error: apiErrorMessage(result.payload, "Territory reporter data could not be loaded.") });
      return;
    }

    if (requestUrl.pathname === "/api/workspace/media" && request.method === "POST") {
      const mimeType = String(request.headers["content-type"] || "").split(";")[0].toLowerCase();
      const allowedTypes = new Set([
        "image/jpeg", "image/png", "image/webp", "image/avif",
        "video/mp4", "video/webm", "audio/mpeg", "audio/mp4",
        "audio/ogg", "audio/wav"
      ]);
      if (!allowedTypes.has(mimeType)) {
        sendJson(response, 415, { error: "Choose a supported image, video, or audio file." });
        request.resume();
        return;
      }
      const bytes = await readRawBody(request, 25 * 1024 * 1024);
      if (!bytes.length) {
        sendJson(response, 400, { error: "The selected media file is empty." });
        return;
      }
      if (!matchesMediaSignature(mimeType, bytes)) {
        sendJson(response, 415, { error: "The uploaded file content does not match its declared media type." });
        return;
      }
      const { url, key } = supabaseConfig();
      const extensionByType = {
        "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
        "image/avif": ".avif", "video/mp4": ".mp4", "video/webm": ".webm",
        "audio/mpeg": ".mp3", "audio/mp4": ".m4a", "audio/ogg": ".ogg",
        "audio/wav": ".wav"
      };
      const objectPath = `${identity.id}/${randomUUID()}${extensionByType[mimeType]}`;
      const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
      const upload = await fetch(`${url}/storage/v1/object/chowk-newsroom/${encodedPath}`, {
        method: "POST",
        headers: {
          apikey: key,
          Authorization: `Bearer ${token}`,
          "Content-Type": mimeType,
          "x-upsert": "false"
        },
        body: bytes,
        signal: AbortSignal.timeout(apiTimeoutMs)
      });
      const payload = await upload.json().catch(() => ({}));
      if (!upload.ok) {
        sendJson(response, upload.status, {
          error: apiErrorMessage(payload, "Media upload failed. Confirm migration 0007 and storage permissions are active.")
        });
        return;
      }
      sendJson(response, 201, {
        success: true,
        data: {
          path: objectPath,
          mime_type: mimeType,
          size: bytes.length
        }
      });
      return;
    }

    if (requestUrl.pathname === "/api/workspace/media" && request.method === "DELETE") {
      const body = await readJsonBody(request);
      const objectPath = typeof body.path === "string" ? body.path : "";
      const ownerPrefix = `${identity.id}/`;
      if (!objectPath.startsWith(ownerPrefix)
          || !/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(?:jpg|png|webp|avif|mp4|webm|mp3|m4a|ogg|wav)$/.test(objectPath)) {
        sendJson(response, 400, { error: "Choose a media file uploaded by your own account." });
        return;
      }
      const registeredQuery = new URLSearchParams({
        select: "id",
        storage_path: `eq.${objectPath}`,
        limit: "1"
      });
      const registered = await supabaseRequest(`/rest/v1/newsroom_assets?${registeredQuery}`, { token });
      if (!registered.response.ok) {
        sendJson(response, registered.response.status, {
          error: apiErrorMessage(registered.payload, "The media file could not be checked against the Asset Library.")
        });
        return;
      }
      if (registered.payload?.length) {
        sendJson(response, 409, { error: "This file is in the Asset Library and cannot be deleted. Archive it instead." });
        return;
      }
      const { url, key } = supabaseConfig();
      const encodedPath = objectPath.split("/").map(encodeURIComponent).join("/");
      const deletion = await fetch(`${url}/storage/v1/object/chowk-newsroom/${encodedPath}`, {
        method: "DELETE",
        headers: { apikey: key, Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(apiTimeoutMs)
      });
      const payload = await deletion.json().catch(() => ({}));
      sendJson(response, deletion.ok ? 200 : deletion.status, deletion.ok
        ? { success: true }
        : { error: apiErrorMessage(payload, "Uploaded media could not be removed.") });
      return;
    }

    const assetVideoItem = pathname.match(/^\/api\/workspace\/assets\/([0-9a-f-]{36})\/video$/i);
    if (assetVideoItem && request.method === "GET") {
      const assetResult = await supabaseRequest(
        `/rest/v1/newsroom_assets?select=id,storage_path,mime_type,file_size&asset_type=eq.video&status=eq.active&id=eq.${assetVideoItem[1]}&limit=1`,
        { token }
      );
      if (!assetResult.response.ok) {
        sendJson(response, assetResult.response.status, {
          error: apiErrorMessage(assetResult.payload, "The library video could not be loaded.")
        });
        return;
      }
      const asset = assetResult.payload?.[0];
      if (!asset) {
        sendJson(response, 404, { error: "Active library video not found." });
        return;
      }
      if (!Number.isInteger(asset.file_size) || asset.file_size < 1 || asset.file_size > 25 * 1024 * 1024) {
        sendJson(response, 413, { error: "The library video exceeds the thumbnail processing limit." });
        return;
      }
      const signedUrl = await signedMediaUrl(asset.storage_path, token);
      const mediaResponse = await fetch(signedUrl, {
        signal: AbortSignal.timeout(Math.max(apiTimeoutMs, 60000)),
        cache: "no-store"
      });
      if (!mediaResponse.ok) {
        sendJson(response, mediaResponse.status, { error: "The library video could not be downloaded for thumbnail generation." });
        return;
      }
      const maxVideoSize = 25 * 1024 * 1024;
      const declaredSize = Number(mediaResponse.headers.get("content-length"));
      if (Number.isFinite(declaredSize) && declaredSize > maxVideoSize) {
        sendJson(response, 502, { error: "The library video is empty or exceeds the thumbnail processing limit." });
        return;
      }
      const reader = mediaResponse.body?.getReader();
      if (!reader) {
        sendJson(response, 502, { error: "The library video could not be read for thumbnail generation." });
        return;
      }
      const chunks = [];
      let totalSize = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalSize += value.byteLength;
        if (totalSize > maxVideoSize) {
          await reader.cancel();
          sendJson(response, 502, { error: "The library video exceeds the thumbnail processing limit." });
          return;
        }
        chunks.push(Buffer.from(value));
      }
      if (!totalSize) {
        sendJson(response, 502, { error: "The library video is empty." });
        return;
      }
      const bytes = Buffer.concat(chunks, totalSize);
      response.writeHead(200, {
        "Content-Type": asset.mime_type,
        "Content-Length": bytes.length,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff"
      });
      response.end(bytes);
      return;
    }

    if (requestUrl.pathname === "/api/workspace/assets" && request.method === "GET") {
      const requestedType = requestUrl.searchParams.get("type") || "";
      const requestedStatus = requestUrl.searchParams.get("status") || "active";
      const limitInput = requestUrl.searchParams.get("limit");
      const offsetInput = requestUrl.searchParams.get("offset");
      const pageLimit = limitInput === null ? 50 : Number(limitInput);
      const pageOffset = offsetInput === null ? 0 : Number(offsetInput);
      if (!["", "image", "video", "audio", "thumbnail"].includes(requestedType)) {
        sendJson(response, 400, { error: "Choose a valid Asset Library media type." });
        return;
      }
      if (!["active", "archived"].includes(requestedStatus)) {
        sendJson(response, 400, { error: "Choose active or archived assets." });
        return;
      }
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100
          || !Number.isSafeInteger(pageOffset) || pageOffset < 0 || pageOffset > 1000000) {
        sendJson(response, 400, { error: "Choose a valid Asset Library page and page size." });
        return;
      }
      const query = new URLSearchParams({
        select: "id,storage_path,asset_type,title,alt_text,description,tags,credit_line,license_name,mime_type,file_size,image_width,image_height,source_video_asset_id,status,created_at",
        status: `eq.${requestedStatus}`,
        order: "created_at.desc",
        limit: String(pageLimit),
        offset: String(pageOffset)
      });
      if (requestedType === "image") query.set("asset_type", "in.(image,video_thumbnail)");
      else if (requestedType === "thumbnail") query.set("asset_type", "eq.video_thumbnail");
      else if (requestedType) query.set("asset_type", `eq.${requestedType}`);
      const search = (requestUrl.searchParams.get("q") || "").trim().slice(0, 80)
        .replace(/[^\p{L}\p{N}\s._-]/gu, " ").trim();
      if (search) {
        const pattern = `*${search}*`;
        const conditions = [
          `title.ilike.${pattern}`, `description.ilike.${pattern}`,
          `credit_line.ilike.${pattern}`, `license_name.ilike.${pattern}`
        ];
        if (/^[\p{L}\p{N}_-]+$/u.test(search)) conditions.push(`tags.cs.{${search}}`);
        query.set("or", `(${conditions.join(",")})`);
      }
      const result = await supabaseRequest(`/rest/v1/newsroom_assets?${query}`, {
        token,
        prefer: "count=exact"
      });
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "The Asset Library could not be loaded.")
        });
        return;
      }
      const totalRange = result.response.headers.get("content-range")?.split("/").at(-1);
      const totalAssets = totalRange && totalRange !== "*" ? Number(totalRange) : null;
      if (!Number.isSafeInteger(totalAssets)) {
        sendJson(response, 503, { error: "The Asset Library count could not be verified. Refresh to try again." });
        return;
      }
      const assets = await Promise.all((result.payload || []).map(async (asset) => ({
        ...asset,
        preview_url: await signedMediaUrl(asset.storage_path, token)
      })));
      sendJson(response, 200, {
        success: true,
        data: assets,
        total_assets: totalAssets,
        page_limit: pageLimit,
        page_offset: pageOffset
      });
      return;
    }

    if (requestUrl.pathname === "/api/workspace/assets" && request.method === "POST") {
      const body = await readJsonBody(request);
      const { record, error } = validateAssetRegistration(body, identity.id);
      if (error) {
        sendJson(response, 400, { error });
        return;
      }
      if (record.source_video_asset_id) {
        const source = await supabaseRequest(
          `/rest/v1/newsroom_assets?select=id&asset_type=eq.video&id=eq.${record.source_video_asset_id}&limit=1`,
          { token }
        );
        if (!source.response.ok || !source.payload?.length) {
          sendJson(response, source.response.ok ? 400 : source.response.status, {
            error: apiErrorMessage(source.payload, "The source video could not be verified.")
          });
          return;
        }
      }
      const result = await supabaseRequest("/rest/v1/newsroom_assets?select=id,storage_path,asset_type,title,alt_text,credit_line,license_name,mime_type,created_at", {
        method: "POST", token, body: record, prefer: "return=representation"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload?.[0] }
        : { error: apiErrorMessage(result.payload, "The media file could not be added to the Asset Library.") });
      return;
    }

    const assetItem = requestUrl.pathname.match(/^\/api\/workspace\/assets\/([0-9a-f-]{36})$/i);
    if (assetItem && request.method === "PATCH") {
      const body = await readJsonBody(request);
      const { changes, error } = validateAssetMetadataChanges(body);
      if (error) {
        sendJson(response, 400, { error });
        return;
      }
      const result = await supabaseRequest(
        `/rest/v1/newsroom_assets?id=eq.${assetItem[1]}&select=id,status,title,alt_text,description,tags,credit_line,license_name`,
        { method: "PATCH", token, body: changes, prefer: "return=representation" }
      );
      if (!result.response.ok) {
        sendJson(response, result.response.status, {
          error: apiErrorMessage(result.payload, "Asset details could not be updated.")
        });
      } else if (!result.payload?.length) {
        sendJson(response, 404, { error: "Asset not found." });
      } else {
        sendJson(response, 200, { success: true, data: result.payload[0] });
      }
      return;
    }

    if (requestUrl.pathname === "/api/workspace/notifications" && request.method === "GET") {
      if (role === "reporter") {
        const preferences = await supabaseRequest(
          `/rest/v1/reporter_profile_preferences?select=notification_in_app&user_id=eq.${encodeURIComponent(identity.id)}&limit=1`,
          { token }
        );
        if (!preferences.response.ok) {
          sendJson(response, preferences.response.status, {
            error: apiErrorMessage(preferences.payload, "Notification preferences could not be loaded.")
          });
          return;
        }
        if (preferences.payload?.[0]?.notification_in_app === false) {
          sendJson(response, 200, { success: true, data: [] });
          return;
        }
      }
      const result = await supabaseRequest(
        "/rest/v1/user_notifications?select=id,article_id,title,message,action,is_read,created_at&order=created_at.desc&limit=50",
        { token }
      );
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, data: result.payload || [] }
        : { error: apiErrorMessage(result.payload, "Notifications could not be loaded.") });
      return;
    }

    if (requestUrl.pathname === "/api/workspace/notifications/read-all" && request.method === "POST") {
      const result = await supabaseRequest("/rest/v1/user_notifications?is_read=eq.false", {
        method: "PATCH",
        token,
        body: { is_read: true },
        prefer: "return=minimal"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Notifications could not be marked read.") });
      return;
    }

    const notificationMatch = requestUrl.pathname.match(/^\/api\/workspace\/notifications\/(\d+)\/read$/);
    if (notificationMatch && request.method === "POST") {
      const result = await supabaseRequest(`/rest/v1/user_notifications?id=eq.${notificationMatch[1]}`, {
        method: "PATCH",
        token,
        body: { is_read: true },
        prefer: "return=minimal"
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Notification could not be marked read.") });
      return;
    }

    if (requestUrl.pathname === "/api/workspace/articles" && request.method === "GET") {
      const limitInput = requestUrl.searchParams.get("limit");
      const offsetInput = requestUrl.searchParams.get("offset");
      const pageLimit = limitInput === null ? 50 : Number(limitInput);
      const pageOffset = offsetInput === null ? 0 : Number(offsetInput);
      const storyIdInput = requestUrl.searchParams.get("story_id");
      const storyId = storyIdInput === null ? null : Number(storyIdInput);
      if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > 100
          || !Number.isSafeInteger(pageOffset) || pageOffset < 0 || pageOffset > 1000000
          || (storyIdInput !== null && (!Number.isSafeInteger(storyId) || storyId < 1))) {
        sendJson(response, 400, { error: "Choose a valid story page and page size." });
        return;
      }
      const query = new URLSearchParams({
        select: "id,title,slug,excerpt,content_type,news_priority,reporting_sources,reporting_evidence,contact_status,contact_notes,author_disclosure,breaking_review_status,breaking_review_note,breaking_reviewed_at,breaking_expires_at,category_id,image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,fact_sources,ai_use_disclosure,opinion_review_status,opinion_reviewer_id,reporting_location_id,author_id,status,workflow_status,submitted_at,workflow_updated_at,review_note,published_at,created_at,updated_at,category:categories(name),author:profiles!articles_author_id_fkey(full_name,email),reporting_location:locations!articles_reporting_location_id_fkey(name,location_type)",
        order: "workflow_updated_at.desc,created_at.desc",
        limit: String(storyId === null ? pageLimit : 1),
        offset: String(storyId === null ? pageOffset : 0)
      });
      if (storyId !== null) query.set("id", `eq.${storyId}`);
      if (role === "reporter") query.set("author_id", `eq.${identity.id}`);
      if (role === "moderator") {
        query.set("workflow_status", "in.(submitted,moderator_review)");
        query.set("or", `(assigned_to.is.null,assigned_to.eq.${identity.id})`);
      }
      if (role === "editor" || role === "publisher") {
        query.set("or", `(author_id.eq.${identity.id},workflow_status.in.(editor_review,scheduled,published,archived))`);
      }
      const searchTerm = String(storyId === null ? requestUrl.searchParams.get("q") || "" : "")
        .slice(0, 200)
        .normalize("NFKC")
        .replace(/[^\p{L}\p{N}\s-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 100);
      if (searchTerm) {
        const searchOr = `(title.ilike.*${searchTerm}*,excerpt.ilike.*${searchTerm}*,content.ilike.*${searchTerm}*)`;
        const roleScopeOr = query.get("or");
        if (roleScopeOr) {
          query.delete("or");
          query.set("and", `(or${roleScopeOr},or${searchOr})`);
        } else {
          query.set("or", searchOr);
        }
      }
      const statusFilter = storyId === null ? requestUrl.searchParams.get("status") || "" : "";
      const validWorkflowStatuses = [
        "draft", "submitted", "moderator_review", "editor_review", "changes_requested",
        "rejected", "withdrawn", "scheduled", "published", "archived"
      ];
      const allowedStatuses = role === "moderator"
        ? ["submitted", "moderator_review"]
        : validWorkflowStatuses;
      if (statusFilter && !allowedStatuses.includes(statusFilter)) {
        sendJson(response, 400, { error: "Choose a valid story status filter." });
        return;
      }
      if (statusFilter) query.set("workflow_status", `eq.${statusFilter}`);
      const reporterMetricFilters = role === "reporter"
        ? [
          ["draft", "eq.draft"],
          ["in_review", "in.(submitted,moderator_review,editor_review)"],
          ["changes_requested", "eq.changes_requested"],
          ["published", "eq.published"]
        ]
        : [];
      const reporterMetricRequests = reporterMetricFilters.map(([key, status]) => {
        const metricQuery = new URLSearchParams({
          select: "id",
          author_id: `eq.${identity.id}`,
          workflow_status: status,
          limit: "1"
        });
        return [key, supabaseRequest(`/rest/v1/articles?${metricQuery}`, {
          token,
          prefer: "count=exact"
        })];
      });
      const reporterMetricsPromise = Promise.allSettled(reporterMetricRequests.map(([, result]) => result));
      const [articles, categories, locations, articleTypes, permissions, contributors, assignments] = await Promise.all([
        supabaseRequest(`/rest/v1/articles?${query}`, { token, prefer: "count=exact" }),
        supabaseRequest("/rest/v1/categories?select=id,name&is_active=eq.true&order=name.asc", { token }),
        supabaseRequest("/rest/v1/rpc/chowk_workspace_locations", { method: "POST", token }),
        supabaseRequest("/rest/v1/article_types?select=key,name,description,minimum_word_count,requires_reporting_checklist,requires_author_disclosure,editorial_only,is_active&order=name.asc", { token }),
        supabaseRequest("/rest/v1/rpc/chowk_org_my_permissions", { method: "POST", token, body: {} }),
        supabaseRequest("/rest/v1/newsroom_contributors?select=id,profile_id,display_name,slug,contributor_type,public_bio,institutional_affiliation,is_active&is_active=eq.true&order=display_name.asc", { token }),
        supabaseRequest(`/rest/v1/newsroom_content_assignments?select=profile_id,contributor_id,article_type_key,column_name,beat,effective_from,effective_to,is_active&profile_id=eq.${identity.id}&is_active=eq.true&order=effective_from.desc`, { token })
      ]);
      for (const result of [articles, categories, locations, articleTypes, permissions, contributors, assignments]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Newsroom workspace data could not be loaded.")
          });
          return;
        }
      }
      const totalRange = articles.response.headers.get("content-range")?.split("/").at(-1);
      const totalArticles = totalRange && totalRange !== "*" ? Number(totalRange) : null;
      if (!Number.isSafeInteger(totalArticles)) {
        sendJson(response, 503, { error: "The story count could not be verified. Refresh to try again." });
        return;
      }
      const reporterMetricResults = await reporterMetricsPromise;
      const workflowCounts = Object.fromEntries(reporterMetricResults.map((settlement, index) => {
        if (settlement.status === "rejected") {
          console.error("Reporter workspace metric query failed:", settlement.reason);
          return [reporterMetricFilters[index][0], null];
        }
        const { response: metricResponse, payload: metricPayload } = settlement.value;
        if (!metricResponse.ok) {
          console.error(
            "Reporter workspace metric query failed:",
            apiErrorMessage(metricPayload, "Reporter metric query failed.")
          );
          return [reporterMetricFilters[index][0], null];
        }
        const rangeTotal = metricResponse.headers.get("content-range")?.split("/").at(-1);
        const total = rangeTotal && rangeTotal !== "*" ? Number(rangeTotal) : null;
        if (!Number.isSafeInteger(total)) {
          console.error("Reporter workspace metric query returned no verifiable count.");
        }
        return [reporterMetricFilters[index][0], Number.isSafeInteger(total) ? total : null];
      }));
      sendJson(response, 200, { success: true, data: {
        articles: await signArticlesMedia(articles.payload || [], token),
        total_articles: totalArticles,
        page_limit: storyId === null ? pageLimit : 1,
        page_offset: storyId === null ? pageOffset : 0,
        search_term: searchTerm,
        status_filter: statusFilter,
        focused_article: storyId !== null,
        workflow_counts: workflowCounts,
        categories: categories.payload || [],
        locations: locations.payload || [],
        articleTypes: (articleTypes.payload || []).filter((type) => {
          if (!type.is_active) return false;
          const permissionKeys = permissions.payload || [];
          if (type.key === "editorial") {
            return permissionKeys.includes("newsroom.editorial.submit")
              || permissionKeys.includes("newsroom.articles.editorial");
          }
          if (type.key === "opinion") {
            return permissionKeys.includes("newsroom.opinion.submit")
              || permissionKeys.includes("newsroom.opinion.review")
              || (assignments.payload || []).some((assignment) =>
                assignment.article_type_key === "opinion" && assignment.is_active
              );
          }
          return !type.editorial_only
            || permissionKeys.includes("newsroom.articles.editorial");
        }),
        contributors: ((permissions.payload || []).some((permission) =>
          ["newsroom.opinion.review", "newsroom.opinion.publish", "newsroom.contributors.manage"].includes(permission)
        )
          ? contributors.payload || []
          : (contributors.payload || []).filter((contributor) =>
            contributor.profile_id === identity.id
            || (assignments.payload || []).some((assignment) =>
              assignment.contributor_id === contributor.id
            )
          )),
        contentAssignments: assignments.payload || [],
        canManageMedia: hasOrganizationAdminRole
          || (permissions.payload || []).includes("newsroom.media.manage"),
        canUploadMedia: role === "reporter" || hasOrganizationAdminRole
          || (permissions.payload || []).includes("newsroom.media.manage")
      } });
      return;
    }

    if (request.method === "POST" && requestUrl.pathname === "/api/workspace/articles") {
      const body = await readJsonBody(request);
      const headlineError = validateHeadline(body.title);
      if (headlineError) {
        sendJson(response, 400, { error: headlineError });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_create_opinion_story", {
        method: "POST",
        token,
        body: {
          article_title: body.title,
          article_slug: body.slug,
          article_excerpt: body.excerpt || "",
          article_content: body.content,
          article_category_id: body.category_id ? Number(body.category_id) : null,
          article_image_url: body.image_url || null,
          article_video_url: body.video_url || null,
          article_audio_url: body.audio_url || null,
          article_reporting_location_id: body.reporting_location_id ? Number(body.reporting_location_id) : null,
          article_content_type: body.content_type || "news",
          article_news_priority: body.news_priority || "routine",
          article_reporting_sources: body.reporting_sources || "",
          article_reporting_evidence: body.reporting_evidence || "",
          article_contact_status: body.contact_status || null,
          article_contact_notes: body.contact_notes || "",
          article_author_disclosure: body.author_disclosure || "",
          article_breaking_review_note: body.breaking_review_note || "",
          article_thumbnail_url: body.thumbnail_url || null,
          article_thumbnail_alt_text: body.thumbnail_alt_text || "",
          article_thumbnail_credit_line: body.thumbnail_credit_line || "",
          article_thumbnail_license_name: body.thumbnail_license_name || "",
          article_opinion_contributor_id: body.opinion_contributor_id ? Number(body.opinion_contributor_id) : null,
          article_opinion_column_name: body.opinion_column_name || "",
          article_conflict_disclosure: body.conflict_of_interest_disclosure || "",
          article_fact_sources: body.fact_sources || "",
          article_ai_use_disclosure: body.ai_use_disclosure || ""
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true, id: result.payload }
        : { error: apiErrorMessage(result.payload, "Story draft could not be created.") });
      return;
    }

    const historyMatch = requestUrl.pathname.match(/^\/api\/workspace\/articles\/(\d+)\/history$/);
    if (historyMatch && request.method === "GET") {
      const articleId = Number(historyMatch[1]);
      const article = await supabaseRequest(
        `/rest/v1/articles?select=id&id=eq.${articleId}&limit=1`,
        { token }
      );
      if (!article.response.ok || !article.payload?.[0]) {
        sendJson(response, article.response.ok ? 404 : article.response.status, {
          error: apiErrorMessage(article.payload, "Story history could not be loaded.")
        });
        return;
      }
      const [events, revisions] = await Promise.all([
        supabaseRequest(`/rest/v1/article_workflow_events?select=id,actor_name,actor_role,action,from_status,to_status,note,created_at&article_id=eq.${articleId}&order=created_at.desc&limit=100`, { token }),
        supabaseRequest(`/rest/v1/article_revisions?select=id,changed_by,title,slug,excerpt,content,category_id,image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,fact_sources,ai_use_disclosure,opinion_review_status,opinion_reviewer_id,reporting_location_id,workflow_status,change_reason,created_at&article_id=eq.${articleId}&order=created_at.desc&limit=50`, { token })
      ]);
      for (const result of [events, revisions]) {
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Story history could not be loaded.")
          });
          return;
        }
      }
      sendJson(response, 200, { success: true, data: {
        events: events.payload || [],
        revisions: revisions.payload || []
      } });
      return;
    }

    const articleMatch = requestUrl.pathname.match(/^\/api\/workspace\/articles\/(\d+)$/);
    if (articleMatch && request.method === "GET") {
      const articleId = Number(articleMatch[1]);
      const result = await supabaseRequest(
        `/rest/v1/articles?select=id,title,slug,excerpt,content,content_type,news_priority,reporting_sources,reporting_evidence,contact_status,contact_notes,author_disclosure,breaking_review_status,breaking_review_note,breaking_reviewed_at,breaking_expires_at,category_id,image_url,video_url,audio_url,thumbnail_url,thumbnail_asset_id,thumbnail_alt_text,thumbnail_credit_line,thumbnail_license_name,opinion_contributor_id,opinion_column_name,conflict_of_interest_disclosure,fact_sources,ai_use_disclosure,opinion_review_status,opinion_reviewer_id,reporting_location_id,author_id,status,workflow_status,submitted_at,workflow_updated_at,review_note,published_at,created_at,updated_at&id=eq.${articleId}&limit=1`,
        { token }
      );
      if (!result.response.ok || !result.payload?.[0]) {
        sendJson(response, result.response.ok ? 404 : result.response.status, {
          error: apiErrorMessage(result.payload, "Story details could not be loaded.")
        });
        return;
      }
      const [article] = await signArticlesMedia(result.payload, token);
      sendJson(response, 200, { success: true, data: article });
      return;
    }
    if (articleMatch && request.method === "PATCH") {
      const body = await readJsonBody(request);
      const headlineError = validateHeadline(body.title);
      if (headlineError) {
        sendJson(response, 400, { error: headlineError });
        return;
      }
      if (typeof body.expected_updated_at !== "string"
          || !Number.isFinite(Date.parse(body.expected_updated_at))) {
        sendJson(response, 400, { error: "Reload the story before saving so the latest version can be checked." });
        return;
      }

      const opinionReviewMatch = requestUrl.pathname.match(/^\/api\/workspace\/articles\/(\d+)\/opinion-review$/);
      if (opinionReviewMatch && request.method === "POST") {
        const body = await readJsonBody(request);
        if (!["approve", "request_changes", "reject"].includes(body.decision)) {
          sendJson(response, 400, { error: "Choose approve, request_changes, or reject." });
          return;
        }
        const result = await supabaseRequest("/rest/v1/rpc/chowk_review_opinion_story", {
          method: "POST",
          token,
          body: {
            target_article: Number(opinionReviewMatch[1]),
            decision: body.decision,
            action_note: typeof body.note === "string" ? body.note : ""
          }
        });
        sendJson(response, result.response.status, result.response.ok
          ? { success: true }
          : { error: apiErrorMessage(result.payload, "Opinion review could not be saved.") });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_update_opinion_story", {
        method: "POST",
        token,
        body: {
          target_article: Number(articleMatch[1]),
          article_title: body.title,
          article_slug: body.slug,
          article_excerpt: body.excerpt || "",
          article_content: body.content,
          article_category_id: body.category_id ? Number(body.category_id) : null,
          article_image_url: body.image_url || null,
          article_video_url: body.video_url || null,
          article_audio_url: body.audio_url || null,
          article_reporting_location_id: body.reporting_location_id ? Number(body.reporting_location_id) : null,
          change_reason: typeof body.change_reason === "string" ? body.change_reason : "",
          article_content_type: body.content_type || "news",
          article_news_priority: body.news_priority || "routine",
          article_reporting_sources: body.reporting_sources || "",
          article_reporting_evidence: body.reporting_evidence || "",
          article_contact_status: body.contact_status || null,
          article_contact_notes: body.contact_notes || "",
          article_author_disclosure: body.author_disclosure || "",
          article_breaking_review_note: body.breaking_review_note || "",
          article_thumbnail_url: body.thumbnail_url || null,
          article_thumbnail_alt_text: body.thumbnail_alt_text || "",
          article_thumbnail_credit_line: body.thumbnail_credit_line || "",
          article_thumbnail_license_name: body.thumbnail_license_name || "",
          article_opinion_contributor_id: body.opinion_contributor_id ? Number(body.opinion_contributor_id) : null,
          article_opinion_column_name: body.opinion_column_name || "",
          article_conflict_disclosure: body.conflict_of_interest_disclosure || "",
          article_fact_sources: body.fact_sources || "",
          article_ai_use_disclosure: body.ai_use_disclosure || "",
          expected_updated_at: body.expected_updated_at
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Story could not be saved.") });
      return;
    }

    const breakingReviewMatch = requestUrl.pathname.match(/^\/api\/workspace\/articles\/(\d+)\/breaking-review$/);
    if (breakingReviewMatch && request.method === "POST") {
      const body = await readJsonBody(request);
      if (typeof body.approve !== "boolean"
          || !Number.isInteger(body.validity_hours)
          || typeof body.review_note !== "string") {
        sendJson(response, 400, { error: "Provide a Breaking approval decision, validity hours, and review note." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_review_breaking_request", {
        method: "POST",
        token,
        body: {
          target_article: Number(breakingReviewMatch[1]),
          approve_request: body.approve,
          validity_hours: body.validity_hours,
          review_note: body.review_note
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Breaking request could not be reviewed.") });
      return;
    }

    const transitionMatch = requestUrl.pathname.match(/^\/api\/workspace\/articles\/(\d+)\/transition$/);
    if (transitionMatch && request.method === "POST") {
      const body = await readJsonBody(request);
      const actions = ["submit", "withdraw", "restore_withdrawn", "delete_withdrawn",
        "start_review", "send_to_editor", "request_changes", "reject", "publish",
        "schedule", "unschedule", "reopen_rejected", "archive"];
      if (!actions.includes(body.action)) {
        sendJson(response, 400, { error: "Choose a valid newsroom workflow action." });
        return;
      }
      const result = await supabaseRequest("/rest/v1/rpc/chowk_workspace_transition_article", {
        method: "POST",
        token,
        body: {
          target_article: Number(transitionMatch[1]),
          requested_action: body.action,
          action_note: typeof body.note === "string" ? body.note : "",
          scheduled_for: body.scheduled_for || null
        }
      });
      sendJson(response, result.response.status, result.response.ok
        ? { success: true }
        : { error: apiErrorMessage(result.payload, "Story workflow action could not be completed.") });
      return;
    }

    sendJson(response, 404, { error: "Workspace route not found." });
  } catch (error) {
    if (error.statusCode) {
      sendJson(response, error.statusCode, { error: error.message });
      return;
    }
    console.error("Newsroom workspace request failed:", error.message);
    sendJson(response, 503, { error: "Newsroom workspace service is temporarily unavailable." });
  }
}

function serveStatic(response, pathname) {
  const requestedPath = pathname === "/" ? "/index.html" : pathname;
  const filePath = path.resolve(publicDirectory, `.${requestedPath}`);
  if (!filePath.startsWith(`${publicDirectory}${path.sep}`)) {
    response.writeHead(404);
    response.end("Not found");
    return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      const statusCode = error.code === "ENOENT" ? 404 : 500;
      response.writeHead(statusCode, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(statusCode === 404 ? "Not found" : "Unable to read file");
      return;
    }
    response.writeHead(200, {
      "Content-Type": contentTypes[path.extname(filePath)] || "application/octet-stream",
      "X-Content-Type-Options": "nosniff"
    });
    response.end(content);
  });
}

const adminNotificationHub = new AdminNotificationHub();
void adminNotificationHub.start();
const reporterNotificationDelivery = new ReporterNotificationDelivery();
void reporterNotificationDelivery.start();

const server = http.createServer((request, response) => {
  let requestUrl;
  try {
    requestUrl = new URL(request.url, `http://${request.headers.host || host}`);
  } catch {
    sendJson(response, 400, { error: "Invalid request URL." });
    return;
  }

  if (requestUrl.pathname === "/reporter/") requestUrl.pathname = "/reporter";

  if (requestUrl.pathname === "/api/hooks/supabase/send-sms") {
    if (request.method !== "POST") {
      sendJson(response, 405, { error: "Method not allowed." });
      return;
    }
    void handleSupabaseSmsHook(request, response);
    return;
  }

  const publicReporterProfileApi = requestUrl.pathname.match(/^\/api\/reporters\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (publicReporterProfileApi && request.method === "GET") {
    void (async () => {
      try {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_public_profile", {
          method: "POST",
          body: { target_slug: publicReporterProfileApi[1] }
        });
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Public Reporter profile could not be loaded.")
          });
          return;
        }
        if (!result.payload) {
          sendJson(response, 404, { error: "This public Reporter profile is unavailable." });
          return;
        }
        sendJson(response, 200, { success: true, data: result.payload });
      } catch (error) {
        console.error("Public Reporter profile request failed:", error.message);
        sendJson(response, 503, { error: "Public Reporter profiles are temporarily unavailable." });
      }
    })();
    return;
  }

  if (requestUrl.pathname === "/api/articles" && request.method === "GET") {
    void publicArticles(response, requestUrl);
    return;
  }

  const isReporterDashboardApi = /^\/api\/reporter\/dashboard(?:\/|$)/.test(requestUrl.pathname);
  if (isReporterDashboardApi
      || requestUrl.pathname === "/api/reader/profile"
      || /^\/api\/articles\/\d+\/(feedback|like|comments|reports)$/.test(requestUrl.pathname)) {
    void (async () => {
      try {
        const session = isReporterDashboardApi
          ? await getSession(request, response, userCookie)
          : null;
        if (isReporterDashboardApi) {
          if (!session) {
            sendJson(response, 401, { error: "Sign in to access your Reporter dashboard." });
            return;
          }
          if (request.method !== "GET" && !isSameOrigin(request)) {
            sendJson(response, 403, { error: "Cross-origin request rejected." });
            return;
          }
          if (!await userHasActiveReporterAccess(session.token, session.identity.id)) {
            sendJson(response, 403, { error: "Active Reporter access is required." });
            return;
          }
        }
        if (requestUrl.pathname === "/api/reporter/dashboard" && request.method === "GET") {
          const [dashboard, status, notifications] = await Promise.all([
            supabaseRequest("/rest/v1/rpc/chowk_reporter_dashboard_summary", {
              method: "POST",
              token: session.token,
              body: {}
            }),
            supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
              method: "POST",
              token: session.token
            }),
            supabaseRequest(
              `/rest/v1/user_notifications?select=id,article_id,title,message,action,is_read,created_at&user_id=eq.${encodeURIComponent(session.identity.id)}&order=created_at.desc,id.desc&limit=50`,
              { token: session.token }
            )
          ]);
          for (const result of [dashboard, status, notifications]) {
            if (!result.response.ok) {
              sendJson(response, result.response.status, {
                error: apiErrorMessage(result.payload, "Reporter dashboard could not be loaded.")
              });
              return;
            }
          }
          const dashboardData = dashboard.payload || {};
          const inAppEnabled = dashboardData.profile?.notification_in_app !== false;
          sendJson(response, 200, {
            success: true,
            data: {
              ...dashboardData,
              reporter_status: {
                ...(status.payload || {}),
                active_reporter_access: true
              },
              delivery_channels: {
                email: reporterNotificationDelivery.isConfigured("email"),
                sms: reporterNotificationDelivery.isConfigured("sms")
              },
              notifications: inAppEnabled
                ? dedupeReporterNotifications(notifications.payload || []).slice(0, 20)
                : []
            }
          });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/profile" && request.method === "POST") {
          const body = await readJsonBody(request, 32 * 1024);
          const result = await supabaseRequest(
            "/rest/v1/rpc/chowk_reporter_save_profile_preferences",
            {
              method: "POST",
              token: session.token,
              body: {
                target_preferred_language: body.preferred_language || "",
                target_availability_note: body.availability_note || "",
                target_notification_email: body.notification_email !== false,
                target_notification_sms: body.notification_sms !== false,
                target_notification_in_app: body.notification_in_app !== false,
                target_public_profile_enabled: body.public_profile_enabled === true,
                target_public_profile_slug: body.public_profile_slug || "",
                target_public_bio: body.public_bio || "",
                target_safety_opt_in: body.emergency_safety_opt_in === true
              }
            }
          );
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Profile preferences could not be saved.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/pitches" && request.method === "POST") {
          const body = await readJsonBody(request, 32 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_create_pitch", {
            method: "POST",
            token: session.token,
            body: {
              target_title: body.title || "",
              target_summary: body.summary || "",
              target_location: body.location_id ? Number(body.location_id) : null
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true, data: { id: result.payload } }
            : { error: apiErrorMessage(result.payload, "Pitch could not be submitted.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/availability" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_save_availability", {
            method: "POST",
            token: session.token,
            body: { target_from: body.available_from, target_until: body.available_until, target_note: body.note || "" }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Availability could not be saved.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/calendar" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_create_calendar_event", {
            method: "POST",
            token: session.token,
            body: {
              target_title: body.title || "",
              target_description: body.description || "",
              target_type: body.event_type || "event",
              target_starts_at: body.starts_at,
              target_ends_at: body.ends_at || null,
              target_location: body.location_id ? Number(body.location_id) : null
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Calendar event could not be created.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/leave" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_create_leave", {
            method: "POST",
            token: session.token,
            body: { target_from: body.leave_from, target_until: body.leave_until, target_reason: body.reason || "" }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Leave request could not be submitted.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/expenses" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_create_expense", {
            method: "POST",
            token: session.token,
            body: {
              target_date: body.expense_date,
              target_category: body.category || "",
              target_amount: Number(body.amount),
              target_description: body.description || "",
              target_currency: body.currency || "INR"
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Expense could not be submitted.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/support" && request.method === "POST") {
          const body = await readJsonBody(request, 32 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_create_support_ticket", {
            method: "POST",
            token: session.token,
            body: { target_category: body.category || "General", target_subject: body.subject || "", target_description: body.description || "" }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Support ticket could not be created.") });
          return;
        }
        const supportReply = requestUrl.pathname.match(/^\/api\/reporter\/dashboard\/support\/(\d+)\/reply$/);
        if (supportReply && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_reply_support_ticket", {
            method: "POST",
            token: session.token,
            body: {
              target_ticket: Number(supportReply[1]),
              target_message: body.message || ""
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true }
            : { error: apiErrorMessage(result.payload, "Support reply could not be sent.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/training" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          if (typeof body.training_id !== "string" || body.attested !== true) {
            sendJson(response, 400, { error: "Choose a valid training item." });
            return;
          }
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_complete_training", {
            method: "POST",
            token: session.token,
            body: { target_training: body.training_id, target_attested: body.attested }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Training could not be completed.") });
          return;
        }
        if (requestUrl.pathname === "/api/reporter/dashboard/safety" && request.method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_safety_checkin", {
            method: "POST",
            token: session.token,
            body: { target_status: body.status || "", target_note: body.note || "", target_location: body.location || "" }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true } : { error: apiErrorMessage(result.payload, "Safety check-in could not be recorded.") });
          return;
        }
        if (isReporterDashboardApi) {
          sendJson(response, 404, { error: "Reporter dashboard route not found." });
          return;
        }
        const readerSession = request.method === "GET"
            && /^\/api\/articles\/\d+\/feedback$/.test(requestUrl.pathname)
          ? await getSession(request, response, userCookie)
          : null;
        await articleReaderRoute(request, response, requestUrl, readerSession);
      } catch (error) {
        if (error.statusCode) {
          sendJson(response, error.statusCode, { error: error.message });
          return;
        }
        if (isReporterDashboardApi) {
          console.error("Reporter dashboard request failed:", error.message);
          sendJson(response, 503, { error: "Reporter dashboard service is temporarily unavailable." });
          return;
        }
        console.error("Article interaction request failed:", error.message);
        sendJson(response, 503, { error: "Article interactions are temporarily unavailable." });
      }
    })();
    return;
  }

  if (requestUrl.pathname === "/api/opinion-submissions" && request.method === "POST") {
    void publicReaderOpinionSubmission(response, request);
    return;
  }

  const publicContributorMatch = requestUrl.pathname.match(/^\/api\/contributors\/([a-z0-9]+(?:-[a-z0-9]+)*)$/);
  if (publicContributorMatch && request.method === "GET") {
    void publicContributor(response, publicContributorMatch[1]);
    return;
  }

  const publicArticleMatch = requestUrl.pathname.match(/^\/api\/articles\/([^/]+)$/);
  if (publicArticleMatch && request.method === "GET") {
    let slug;
    try {
      slug = decodeURIComponent(publicArticleMatch[1]);
    } catch {
      sendJson(response, 400, { error: "Invalid article slug." });
      return;
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      sendJson(response, 400, { error: "Invalid article slug." });
      return;
    }
    void publicArticle(response, slug);
    return;
  }

  if (requestUrl.pathname === "/api/media" && request.method === "GET") {
    void publicMedia(response, requestUrl);
    return;
  }

  if (requestUrl.pathname === "/healthz" && request.method === "GET") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (requestUrl.pathname === "/api/categories" && request.method === "GET") {
    void (async () => {
      try {
        if (!await organizationModuleEnabled(null, "newsroom")) {
          sendJson(response, 404, { error: "The newsroom module is currently disabled." });
          return;
        }
        const categories = await listActiveCategories();
        sendJson(response, 200, { success: true, data: categories });
      } catch (error) {
        console.error("Prisma categories request failed:", error.message);
        sendJson(response, 503, { error: "News categories are unavailable. Check database configuration and schema." });
      }
    })();
    return;
  }

  if ((requestUrl.pathname === "/api/auth/employee-invite/accept"
      || requestUrl.pathname === "/api/auth/staff-invite/accept") && request.method === "POST") {
    void (async () => {
      const invitationType = requestUrl.pathname === "/api/auth/employee-invite/accept"
        ? "employee" : "staff";
      if (!isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      try {
        const body = await readJsonBody(request, 16 * 1024);
        if (typeof body.access_token !== "string" || body.access_token.length > 8192
            || typeof body.refresh_token !== "string" || body.refresh_token.length > 8192) {
          sendJson(response, 400, { error: `The ${invitationType} invitation link is invalid or incomplete.` });
          return;
        }
        const identity = await getIdentity(body.access_token);
        if (!identity || identity.role !== "subscriber") {
          sendJson(response, 401, { error: "The invitation could not be verified. Ask an admin to send a new invitation." });
          return;
        }
        const onboarding = await supabaseRequest(
          `/rest/v1/staff_onboarding?select=user_id,status&user_id=eq.${encodeURIComponent(identity.id)}&limit=1`,
          { token: body.access_token }
        );
        const isExistingInvitation = onboarding.response.ok && onboarding.payload?.[0]
          && ["invited", "changes_requested"].includes(onboarding.payload[0].status);
        const hrAssignment = isExistingInvitation ? null : await supabaseRequest(
          `/rest/v1/hr_employee_assignments?select=id,status&employee_id=eq.${encodeURIComponent(identity.id)}&status=eq.pending&limit=1`,
          { token: body.access_token }
        );
        if (!isExistingInvitation && (!hrAssignment?.response.ok || !hrAssignment.payload?.[0])) {
          sendJson(response, 403, { error: `This account does not have an active ${invitationType} invitation.` });
          return;
        }
        setSessionCookies(response, userCookie, body.access_token, body.refresh_token);
        sendJson(response, 200, { success: true });
      } catch (error) {
        if (error.statusCode) {
          sendJson(response, error.statusCode, { error: error.message });
          return;
        }
        console.error(`Could not accept ${invitationType} invitation:`, error.message);
        sendJson(response, 503, { error: `The ${invitationType} invitation could not be verified right now.` });
      }
    })();
    return;
  }

  if (requestUrl.pathname === "/api/auth/register" && request.method === "POST") {
    void handleAuth(request, response, true);
    return;
  }

  if (requestUrl.pathname === "/api/auth/confirm-email" && request.method === "POST") {
    void handleEmailConfirmation(request, response);
    return;
  }

  if (requestUrl.pathname === "/api/auth/login" && request.method === "POST") {
    void handleAuth(request, response, false);
    return;
  }

  if (requestUrl.pathname === "/api/auth/session" && request.method === "GET") {
    getSession(request, response, userCookie).then((session) => {
      if (!session) {
        sendJson(response, 401, { error: "Your session has expired." });
        return;
      }
      sendJson(response, 200, { identity: session.identity });
    }).catch((error) => {
      console.error("Could not verify account session:", error.message);
      sendJson(response, 503, { error: "Account service is temporarily unavailable." });
    });
    return;
  }

  if (requestUrl.pathname === "/api/auth/session" && request.method === "DELETE") {
    void handleLogout(request, response, userCookie);
    return;
  }

  if (requestUrl.pathname.startsWith("/api/staff/onboarding")) {
    void requireUser(request, response).then((session) => {
      if (!session) return;
      void organizationModuleEnabled(session.token, "newsroom").then((enabled) => {
        if (!enabled) {
          sendJson(response, 403, { error: "The newsroom module is disabled." });
          return;
        }
        void staffOnboardingRoute(request, response, requestUrl, session);
      }).catch((error) => {
        console.error("Could not verify staff onboarding module availability:", error.message);
        sendJson(response, 503, { error: "Staff onboarding is temporarily unavailable." });
      });
    });
    return;
  }

  if (requestUrl.pathname === "/api/admin/session" && request.method === "POST") {
    void handleAuth(request, response, false);
    return;
  }

  if (requestUrl.pathname === "/api/admin/session" && request.method === "GET") {
    void requireAdmin(request, response).then((session) => {
      if (!session) return;
      void supabaseRequest("/rest/v1/rpc/chowk_org_my_permissions", {
        method: "POST", token: session.token, body: {}
      }).then((permissions) => {
        if (!permissions.response.ok) {
          sendJson(response, permissions.response.status, {
            error: apiErrorMessage(permissions.payload, "Organization permissions could not be loaded.")
          });
          return;
        }
        sendJson(response, 200, {
          identity: session.identity,
          permissions: Array.isArray(permissions.payload) ? permissions.payload : []
        });
      });
    });
    return;
  }

  if (requestUrl.pathname === "/api/admin/session" && request.method === "DELETE") {
    void handleLogout(request, response, adminCookie);
    return;
  }

  const publicAgreementDocument = requestUrl.pathname.match(
    /^\/api\/reporter\/agreement-documents\/(application|service)\/([0-9a-f-]{36}\.pdf)$/
  );
  if (publicAgreementDocument && request.method === "GET") {
    void (async () => {
      try {
        const kind = publicAgreementDocument[1];
        const objectPath = `${kind}/${publicAgreementDocument[2]}`;
        const agreementSession = await getSession(request, response, userCookie);
        const table = kind === "application"
          ? "reporter_agreement_versions"
          : "reporter_service_agreement_versions";
        const query = new URLSearchParams({
          select: "storage_object_path",
          storage_object_path: `eq.${objectPath}`,
          limit: "1"
        });
        const result = await supabaseRequest(`/rest/v1/${table}?${query}`, {
          token: agreementSession?.token
        });
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Agreement document could not be loaded.")
          });
          return;
        }
        if (result.payload?.[0]?.storage_object_path !== objectPath) {
          sendJson(response, 404, { error: "This agreement document is not published or linked to an acceptance." });
          return;
        }
        const signedUrl = await signedReporterAgreementPdfUrl(
          objectPath,
          agreementSession?.token,
          requestUrl.searchParams.get("download") === "1"
        );
        response.writeHead(302, { Location: signedUrl, "Cache-Control": "no-store" });
        response.end();
      } catch (error) {
        console.error("Reporter agreement document request failed:", error.message);
        sendJson(response, 503, { error: "The reporter agreement document is temporarily unavailable." });
      }
    })();
    return;
  }

  if (requestUrl.pathname === "/api/reporter/options" && request.method === "GET") {
    void (async () => {
      try {
        const [result, coverageAreas] = await Promise.all([
          supabaseRequest("/rest/v1/rpc/chowk_reporter_options"),
          supabaseRequest("/rest/v1/rpc/chowk_reporter_coverage_area_options")
        ]);
        for (const optionResult of [result, coverageAreas]) {
          if (!optionResult.response.ok) {
            sendJson(response, optionResult.response.status, {
              error: apiErrorMessage(optionResult.payload, "Reporter options could not be loaded.")
            });
            return;
          }
        }
        sendJson(response, 200, {
          success: true,
          data: {
            ...Object.fromEntries(Object.entries(result.payload || {})
              .filter(([key]) => !["agreement", "application_agreement", "service_agreement"].includes(key))),
            coverage_areas: coverageAreas.payload || []
          }
        });
      } catch (error) {
        console.error("Reporter options request failed:", error.message);
        sendJson(response, 503, { error: "Reporter application options are unavailable." });
      }
    })();
    return;
  }

  if (requestUrl.pathname === "/api/reporter/verify"
      || /^\/api\/reporter\/verify\/(?![a-f0-9]{64}$)/.test(requestUrl.pathname)) {
    sendJson(response, 400, { error: "This credential verification token is invalid or incomplete." });
    return;
  }

  const credentialVerification = requestUrl.pathname.match(/^\/api\/reporter\/verify\/([a-f0-9]{64})$/);
  if (credentialVerification && request.method === "GET") {
    void (async () => {
      try {
        const result = await supabaseRequest("/rest/v1/rpc/chowk_verify_staff_credential", {
          method: "POST",
          body: { verification_code: credentialVerification[1] }
        });
        if (!result.response.ok) {
          sendJson(response, result.response.status, {
            error: apiErrorMessage(result.payload, "Credential verification failed.")
          });
          return;
        }
        if (!result.payload) {
          sendJson(response, 404, { error: "No matching Chowk credential was found." });
          return;
        }
        sendJson(response, 200, { success: true, data: result.payload });
      } catch (error) {
        console.error("Credential verification request failed:", error.message);
        sendJson(response, 503, { error: "Credential verification is unavailable." });
      }
    })();
    return;
  }

  if (requestUrl.pathname.startsWith("/api/reporter/")) {
    void requireUser(request, response).then((session) => {
      if (!session) return;
      const requiredModule = requestUrl.pathname.includes("staff-agreement") ? "agreements" : "reporters";
      void organizationModuleEnabled(session.token, requiredModule).then((enabled) => {
        if (!enabled) {
          sendJson(response, 403, { error: "This organization module is disabled." });
          return;
        }
      if (request.method !== "GET" && !isSameOrigin(request)) {
        sendJson(response, 403, { error: "Cross-origin request rejected." });
        return;
      }
      if ([
        "/api/reporter/agreement-preview",
        "/api/reporter/agreement-accepted-document",
        "/api/reporter/agreement/accept"
      ].includes(requestUrl.pathname)) {
        sendJson(response, 410, {
          error: "Application agreements are no longer used. After approval, review and accept the current Reporter job agreement, then acknowledge the authority letter issued for your area."
        });
        return;
      }
      void (async () => {
        try {
          if (requestUrl.pathname === "/api/reporter/mobile-otp/update-number" && request.method === "POST") {
            const body = await readJsonBody(request, 8 * 1024);
            if (typeof body.mobile_number !== "string" || !/^[0-9]{10}$/.test(body.mobile_number.trim())) {
              sendJson(response, 400, { error: "Enter a valid 10-digit mobile number." });
              return;
            }
            const updated = await supabaseRequest(
              "/rest/v1/rpc/chowk_reporter_update_application_mobile",
              {
                method: "POST",
                token: session.token,
                body: { target_mobile: body.mobile_number.trim() }
              }
            );
            sendJson(response, updated.response.status, updated.response.ok
              ? { success: true }
              : { error: apiErrorMessage(updated.payload, "The application mobile number could not be updated.") });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/mobile-otp/send" && request.method === "POST") {
            const { phone } = await reporterMobileForOtp(session.token, session.identity.id);
            const currentStatus = await supabaseRequest(
              "/rest/v1/rpc/chowk_reporter_mobile_otp_is_verified",
              { method: "POST", token: session.token }
            );
            if (!currentStatus.response.ok) {
              sendJson(response, currentStatus.response.status, {
                error: apiErrorMessage(currentStatus.payload, "Mobile OTP status could not be checked.")
              });
              return;
            }
            if (currentStatus.payload === true) {
              sendJson(response, 409, { error: "Your application mobile number is already verified by OTP." });
              return;
            }
            const reservation = await supabaseRequest(
              "/rest/v1/rpc/chowk_reporter_reserve_mobile_otp_send",
              { method: "POST", token: session.token }
            );
            if (!reservation.response.ok) {
              const errorMessage = apiErrorMessage(
                reservation.payload,
                "The SMS verification request could not be reserved."
              );
              sendJson(response, /Wait until .* before requesting another SMS code/i.test(errorMessage)
                ? 429
                : reservation.response.status, { error: errorMessage });
              return;
            }
            const sent = await supabaseRequest("/auth/v1/user", {
              method: "PUT",
              token: session.token,
              body: { phone }
            });
            if (!sent.response.ok) {
              const providerMessage = apiErrorMessage(
                sent.payload,
                "The mobile verification code could not be sent."
              );
              const duplicateOrRegistered = /already registered|already been taken|phone.*exists|phone.*used/i.test(providerMessage);
              sendJson(response, sent.response.status, {
                error: duplicateOrRegistered
                  ? "This mobile number is already registered to another account. Use a different application mobile number or contact an administrator."
                  : providerMessage
              });
              return;
            }
            sendJson(response, 200, {
              success: true,
              message: "A verification code was sent to the application mobile number. It does not need to match any previously registered account phone."
            });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/mobile-otp/verify" && request.method === "POST") {
            const body = await readJsonBody(request, 8 * 1024);
            if (typeof body.code !== "string" || !/^[0-9]{6}$/.test(body.code.trim())) {
              sendJson(response, 400, { error: "Enter the 6-digit verification code sent to your mobile number." });
              return;
            }
            const { phone } = await reporterMobileForOtp(session.token, session.identity.id);
            const verified = await supabaseRequest("/auth/v1/verify", {
              method: "POST",
              token: session.token,
              body: { type: "phone_change", phone, token: body.code.trim() }
            });
            if (!verified.response.ok) {
              const providerMessage = apiErrorMessage(verified.payload, "The mobile verification code was not accepted.");
              sendJson(response, verified.response.status, {
                error: /invalid|expired|wrong/i.test(providerMessage)
                  ? "The SMS code is invalid or expired. Send a new code and try again."
                  : /already registered|already been taken|phone.*used/i.test(providerMessage)
                    ? "This mobile number is already registered to another account. Update the application mobile number or contact an administrator."
                    : providerMessage
              });
              return;
            }
            const accessToken = typeof verified.payload?.access_token === "string"
              ? verified.payload.access_token
              : session.token;
            const verifiedIdentity = await getIdentity(accessToken);
            if (!verifiedIdentity || verifiedIdentity.id !== session.identity.id) {
              sendJson(response, 502, { error: "The verified mobile session could not be confirmed." });
              return;
            }
            const refreshToken = typeof verified.payload?.refresh_token === "string"
              ? verified.payload.refresh_token
              : getCookie(request, `${userCookie}_refresh`);
            if (refreshToken) setSessionCookies(response, userCookie, accessToken, refreshToken);
            const otpStatus = await supabaseRequest(
              "/rest/v1/rpc/chowk_reporter_mobile_otp_is_verified",
              { method: "POST", token: accessToken }
            );
            if (!otpStatus.response.ok) {
              sendJson(response, otpStatus.response.status, {
                error: apiErrorMessage(otpStatus.payload, "Verified mobile status could not be confirmed.")
              });
              return;
            }
            if (otpStatus.payload !== true) {
              sendJson(response, 409, {
                error: "The OTP was accepted, but it does not match the mobile number on your current approved application."
              });
              return;
            }
            sendJson(response, 200, { success: true, data: { mobile_otp_verified: true } });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/profile/name" && request.method === "POST") {
            const body = await readJsonBody(request, 16 * 1024);
            if (!isReporterPersonName(body.full_name, 2, 120)) {
              sendJson(response, 400, {
                error: "Enter a valid name between 2 and 120 characters."
              });
              return;
            }
            const updated = await supabaseRequest("/rest/v1/rpc/chowk_reporter_update_own_name", {
              method: "POST",
              token: session.token,
              body: { target_name: body.full_name.trim() }
            });
            sendJson(response, updated.response.status, updated.response.ok
              ? { success: true }
              : { error: apiErrorMessage(updated.payload, "Your account name could not be updated.") });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/notifications" && request.method === "GET") {
            const notifications = await supabaseRequest(
              `/rest/v1/user_notifications?select=id,title,message,action,is_read,created_at&user_id=eq.${encodeURIComponent(session.identity.id)}&action=eq.%2Freporter&order=created_at.desc,id.desc&limit=50`,
              { token: session.token }
            );
            sendJson(response, notifications.response.status, notifications.response.ok
              ? { success: true, data: dedupeReporterNotifications(notifications.payload || []).slice(0, 20) }
              : { error: apiErrorMessage(notifications.payload, "Application updates could not be loaded.") });
            return;
          }
          const reporterNotificationRead = requestUrl.pathname.match(/^\/api\/reporter\/notifications\/(\d+)\/read$/);
          if (reporterNotificationRead && request.method === "POST") {
            const notificationId = Number(reporterNotificationRead[1]);
            if (!Number.isSafeInteger(notificationId) || notificationId < 1) {
              sendJson(response, 400, { error: "Choose a valid application update." });
              return;
            }
            await readJsonBody(request, 16 * 1024);
            const marked = await supabaseRequest(
              `/rest/v1/user_notifications?id=eq.${notificationId}&user_id=eq.${encodeURIComponent(session.identity.id)}&action=eq.%2Freporter`,
              {
                method: "PATCH",
                token: session.token,
                body: { is_read: true },
                prefer: "return=representation"
              }
            );
            if (!marked.response.ok) {
              sendJson(response, marked.response.status, {
                error: apiErrorMessage(marked.payload, "The application update could not be marked as read.")
              });
              return;
            }
            if (!marked.payload?.length) {
              sendJson(response, 404, { error: "The application update could not be found." });
              return;
            }
            sendJson(response, 200, { success: true });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/application-draft") {
            if (session.identity.role !== "subscriber") {
              sendJson(response, 403, { error: "Only subscriber accounts can save a reporter application draft." });
              return;
            }
            if (request.method === "GET") {
              const result = await supabaseRequest(
                "/rest/v1/rpc/chowk_reporter_get_application_draft",
                { method: "POST", token: session.token }
              );
              sendJson(response, result.response.status, result.response.ok
                ? { success: true, data: result.payload }
                : { error: apiErrorMessage(result.payload, "The reporter application draft could not be loaded.") });
              return;
            }
            if (request.method === "PUT") {
              const body = await readJsonBody(request, 96 * 1024);
              const draftError = reporterApplicationDraftError(body, session.identity.id);
              if (draftError) {
                sendJson(response, 400, { error: draftError });
                return;
              }
              const result = await supabaseRequest(
                "/rest/v1/rpc/chowk_reporter_save_application_draft",
                {
                  method: "POST",
                  token: session.token,
                  body: { target_draft: body }
                }
              );
              sendJson(response, result.response.status, result.response.ok
                ? { success: true }
                : { error: apiErrorMessage(result.payload, "The reporter application draft could not be saved.") });
              return;
            }
            if (request.method === "DELETE") {
              const result = await supabaseRequest(
                "/rest/v1/rpc/chowk_reporter_delete_application_draft",
                { method: "POST", token: session.token }
              );
              if (!result.response.ok) {
                sendJson(response, result.response.status, {
                  error: apiErrorMessage(result.payload, "The reporter application draft could not be cleared.")
                });
                return;
              }
              const cleanupWarnings = [];
              for (const document of result.payload?.documents || []) {
                try {
                  await removeReporterApplicationDocument(
                    document.storage_path,
                    session.identity.id,
                    session.token,
                    { allowMissing: true }
                  );
                } catch (error) {
                  const queued = await supabaseRequest(
                    "/rest/v1/rpc/chowk_queue_reporter_document_cleanup",
                    {
                      method: "POST",
                      token: session.token,
                      body: {
                        target_user: session.identity.id,
                        target_path: document.storage_path,
                        target_reason: "upload_abandoned",
                        target_error: error.message
                      }
                    }
                  );
                  if (!queued.response.ok) {
                    sendJson(response, 502, {
                      error: `${error.message} The uploaded document could not be queued for secure cleanup.`
                    });
                    return;
                  }
                  cleanupWarnings.push("One or more uploaded files were queued for secure cleanup.");
                }
              }
              sendJson(response, 200, {
                success: true,
                data: { cleanup_warnings: cleanupWarnings }
              });
              return;
            }
          }
          const reporterPrint = requestUrl.pathname.match(/^\/api\/reporter\/credentials\/(\d+)\/print$/);
          if (reporterPrint && request.method === "GET") {
            const result = await supabaseRequest(
              `/rest/v1/staff_credentials?select=id,subject_user_id_snapshot,credential_type,reference_code,verification_token,status,name_snapshot,role_snapshot,reporter_code_snapshot,scope_snapshot,issued_by_name_snapshot,issued_by_role_snapshot,issued_at,valid_from,valid_until,authorized_signer_name,authorized_signer_designation,return_address,service_agreement_version_snapshot,avatar_url_snapshot,member_since_snapshot,details_snapshot,organization_snapshot&id=eq.${encodeURIComponent(reporterPrint[1])}&subject_user_id_snapshot=eq.${encodeURIComponent(session.identity.id)}&status=in.(active,pending_acceptance)&limit=1`,
              { token: session.token }
            );
            if (!result.response.ok) {
              sendJson(response, result.response.status, {
                error: apiErrorMessage(result.payload, "Credential could not be loaded for printing.")
              });
              return;
            }
            const credential = result.payload?.[0];
            if (!credential) {
              sendJson(response, 404, { error: "An active or pending credential for this account was not found." });
              return;
            }
            const html = await renderVerifiedCredentialPrintPage(credential, request, session.token);
            response.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
              "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
              "X-Content-Type-Options": "nosniff"
            });
            response.end(html);
            return;
          }
          if (requestUrl.pathname === "/api/reporter/status" && request.method === "GET") {
            const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
              method: "POST",
              token: session.token
            });
            if (!result.response.ok) {
              sendJson(response, result.response.status, {
                error: apiErrorMessage(result.payload, "Reporter status could not be loaded.")
              });
              return;
            }
            const accessResult = await supabaseRequest(
              "/rest/v1/rpc/chowk_user_has_active_reporter_access",
              {
                method: "POST",
                token: session.token,
                body: { target_user: session.identity.id }
              }
            );
            if (!accessResult.response.ok) {
              sendJson(response, accessResult.response.status, {
                error: apiErrorMessage(accessResult.payload, "Reporter newsroom access could not be verified.")
              });
              return;
            }
            const otpStatus = await supabaseRequest(
              "/rest/v1/rpc/chowk_reporter_mobile_otp_is_verified",
              { method: "POST", token: session.token }
            );
            if (!otpStatus.response.ok) {
              sendJson(response, otpStatus.response.status, {
                error: apiErrorMessage(otpStatus.payload, "Reporter mobile OTP status could not be verified.")
              });
              return;
            }
            let data = result.payload;
            if (data?.application) {
              const application = { ...data.application };
              Object.keys(application).forEach((key) => {
                if (key.startsWith("agreement_") || key === "acceptances") delete application[key];
              });
              data = { ...data, application };
            }
            const applicationId = data?.application?.id;
            if (applicationId) {
              const [privateDetails, documents, reviewRequests] = await Promise.all([
                supabaseRequest(
                  `/rest/v1/reporter_application_private_details?select=mobile_number,date_of_birth,emergency_contact_name,emergency_contact_relationship,emergency_contact_phone,father_first_name,father_last_name,permanent_address_line1,permanent_address_line2,permanent_address_city,permanent_address_district,permanent_address_state,permanent_address_postal_code,blood_group,masked_aadhaar_confirmed,document_processing_consent,preferred_language,coverage_localities,coverage_area_id,experience_years,experience_summary,availability,bank_account_holder,bank_name,bank_account_number,bank_ifsc&application_id=eq.${encodeURIComponent(applicationId)}&limit=1`,
                  { token: session.token }
                ),
                supabaseRequest(
                  `/rest/v1/reporter_application_documents?select=document_type,storage_path,mime_type,sha256&application_id=eq.${encodeURIComponent(applicationId)}&user_id=eq.${encodeURIComponent(session.identity.id)}&order=document_type.asc`,
                  { token: session.token }
                ),
                supabaseRequest(
                  `/rest/v1/reporter_applications?select=review_requests&id=eq.${encodeURIComponent(applicationId)}&user_id=eq.${encodeURIComponent(session.identity.id)}&limit=1`,
                  { token: session.token }
                )
              ]);
              for (const result of [privateDetails, documents, reviewRequests]) {
                if (!result.response.ok) {
                  sendJson(response, result.response.status, {
                    error: apiErrorMessage(result.payload, "Reporter application details could not be loaded.")
                  });
                  return;
                }
              }
              if (!Array.isArray(reviewRequests.payload) || !reviewRequests.payload[0]
                  || !Array.isArray(reviewRequests.payload[0].review_requests)) {
                sendJson(response, 500, { error: "Reporter review requests could not be loaded." });
                return;
              }
              let accessibleDocuments = [];
              try {
                accessibleDocuments = await Promise.all((documents.payload || []).map(async (document) => ({
                  ...document,
                  preview_url: await signedReporterApplicationDocumentUrl(
                    document.storage_path,
                    session.token
                  )
                })));
              } catch (error) {
                console.error("Reporter submitted document access failed:", error instanceof Error ? error.message : "Document unavailable");
                accessibleDocuments = (documents.payload || []).map((document) => ({
                  ...document,
                  preview_url: null
                }));
              }
              data = {
                ...data,
                application: {
                  ...data.application,
                  private_details: privateDetails.payload?.[0] || {},
                  documents: accessibleDocuments,
                  review_requests: reviewRequests.payload[0].review_requests
                }
              };
            }
            if (Array.isArray(data?.credentials)) {
              data.credentials = await credentialEffectiveStatuses(data.credentials, session.token);
            }
            sendJson(response, 200, {
              success: true,
              data: {
                ...data,
                active_reporter_access: accessResult.payload === true,
                mobile_otp_verified: otpStatus.payload === true
              }
            });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/applications" && request.method === "POST") {
            const body = await readJsonBody(request, 8 * 1024 * 1024);
            const statusResult = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
              method: "POST",
              token: session.token
            });
            if (!statusResult.response.ok) {
              sendJson(response, statusResult.response.status, {
                error: apiErrorMessage(statusResult.payload, "Reporter application status could not be loaded.")
              });
              return;
            }

            const currentApplication = statusResult.payload?.application || null;
            const requestedApplicationId = body.application_id == null || body.application_id === ""
              ? null
              : Number(body.application_id);
            if (requestedApplicationId !== null
                && (!Number.isSafeInteger(requestedApplicationId)
                  || requestedApplicationId < 1
                  || requestedApplicationId !== Number(currentApplication?.id))) {
              sendJson(response, 400, { error: "The reporter application reference is invalid." });
              return;
            }
            if (currentApplication && currentApplication.status !== "needs_information") {
              sendJson(response, 409, {
                error: "This application cannot be edited unless an administrator requests specific updates."
              });
              return;
            }
            if (!body.private_details || typeof body.private_details !== "object"
                || Array.isArray(body.private_details)
                || !Array.isArray(body.application_documents)
                || body.details_confirmed !== true) {
              sendJson(response, 400, { error: "Complete the required application details and document confirmations." });
              return;
            }
            const isResubmission = currentApplication?.status === "needs_information";
            const reviewRequests = currentApplication?.review_requests;
            if (isResubmission && !Array.isArray(reviewRequests)) {
              sendJson(response, 409, { error: "Requested application updates could not be loaded. Refresh and try again." });
              return;
            }
            const requestedFields = new Set((reviewRequests || [])
              .map((item) => item?.field)
              .filter((field) => typeof field === "string"));
            const detailsError = reporterApplicationDetailsError(
              body.private_details,
              isResubmission,
              requestedFields
            );
            if (detailsError) {
              sendJson(response, 400, { error: detailsError });
              return;
            }
            const confirmationRequired = !isResubmission || requestedFields.has("bank_account_number");
            if (confirmationRequired) {
              const accountNumber = String(body.private_details.bank_account_number || "").replace(/\s/g, "");
              const confirmation = typeof body.bank_account_number_confirmation === "string"
                ? body.bank_account_number_confirmation.replace(/\s/g, "")
                : "";
              if (!confirmation || confirmation !== accountNumber) {
                sendJson(response, 400, { error: "Bank account numbers do not match." });
                return;
              }
            }
            const requiredDocumentTypes = isResubmission
              ? reviewRequests
                .filter((item) => item?.kind === "reupload")
                .map((item) => item.field)
              : reporterApplicationDocumentTypes;
            const documentsError = reporterApplicationDocumentsError(
              body.application_documents,
              session.identity.id,
              requiredDocumentTypes,
              isResubmission
                ? "Upload each document requested for reupload, and no other documents."
                : "Upload a profile photo, both Aadhaar sides, PAN card and bank proof."
            );
            if (documentsError) {
              sendJson(response, 400, { error: documentsError });
              return;
            }
            const stateId = Number(body.state_id);
            const rtoId = Number(body.rto_office_id);
            if (![stateId, rtoId].every((id) => Number.isSafeInteger(id) && id > 0)) {
              sendJson(response, 400, { error: "Choose a valid State and District." });
              return;
            }

            if (currentApplication?.status === "needs_information") {
              if (requestedApplicationId !== Number(currentApplication.id)) {
                sendJson(response, 409, { error: "Reload the requested application update before submitting it." });
                return;
              }
              const resubmission = await supabaseRequest(
                "/rest/v1/rpc/chowk_resubmit_reporter_application",
                {
                  method: "POST",
                  token: session.token,
                  body: {
                    target_application: requestedApplicationId,
                    target_state: stateId,
                    target_rto: rtoId,
                    private_details: body.private_details,
                    application_documents: body.application_documents
                  }
                }
              );
              sendJson(response, resubmission.response.status, resubmission.response.ok
                ? { success: true, data: { application_id: requestedApplicationId } }
                : { error: apiErrorMessage(resubmission.payload, "Requested application updates could not be submitted.") });
              return;
            }

            if (currentApplication) {
              sendJson(response, 409, {
                error: "This application cannot be resubmitted in its current state."
              });
              return;
            }

            const submission = await supabaseRequest(
              "/rest/v1/rpc/chowk_submit_reporter_application_with_private_details",
              {
                method: "POST",
                token: session.token,
                body: {
                  target_state: stateId,
                  target_rto: rtoId,
                  target_position: null,
                  accepted_version: "",
                  accepted_sha256: "",
                  signer_name: "",
                  acceptance_statement: "",
                  details_confirmed: true,
                  target_document_sha256: null,
                  target_document_path: null,
                  private_details: body.private_details,
                  application_documents: body.application_documents
                }
              }
            );
            sendJson(response, submission.response.status, submission.response.ok
              ? { success: true, data: { application_id: submission.payload } }
              : { error: apiErrorMessage(submission.payload, "Reporter application could not be submitted.") });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/application-documents" && request.method === "POST") {
            const body = await readJsonBody(request, 7 * 1024 * 1024);
            if (session.identity.role !== "subscriber") {
              sendJson(response, 403, { error: "Only subscriber accounts can upload application documents." });
              return;
            }
            const statusResult = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
              method: "POST",
              token: session.token
            });
            if (!statusResult.response.ok) {
              sendJson(response, statusResult.response.status, {
                error: apiErrorMessage(statusResult.payload, "Reporter application status could not be loaded.")
              });
              return;
            }
            const application = statusResult.payload?.application;
            if (application && application.status !== "needs_information") {
              sendJson(response, 409, {
                error: "Application documents cannot be changed unless an administrator requests an update."
              });
              return;
            }
            if (application?.status === "needs_information") {
              const isRequestedDocument = Array.isArray(application.review_requests)
                && application.review_requests.some((item) =>
                  item?.kind === "reupload" && item.field === body.document_type
                );
              if (!isRequestedDocument) {
                sendJson(response, 403, {
                  error: "An administrator must request this document before you can replace it."
                });
                return;
              }
            }
            const document = await uploadReporterApplicationDocument(
              body,
              session.identity.id,
              session.token
            );
            sendJson(response, 201, { success: true, data: document });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/application-documents" && request.method === "DELETE") {
            const body = await readJsonBody(request);
            if (typeof body.storage_path !== "string"
                || !body.storage_path.startsWith(`applications/${session.identity.id}/`)
                || !/^applications\/[0-9a-f-]{36}\/(profile_photo|masked_aadhaar|aadhaar_front|aadhaar_back|pan_card|bank_proof)\/[0-9a-f-]{36}\.(jpg|png|pdf)$/.test(body.storage_path)) {
              sendJson(response, 400, { error: "The reporter application document reference is invalid." });
              return;
            }
            const cleanupReason = ["replaced_document", "submission_failed", "upload_abandoned"]
              .includes(body.reason)
              ? body.reason
              : "upload_abandoned";
            try {
              await removeReporterApplicationDocument(body.storage_path, session.identity.id, session.token);
            } catch (error) {
              const queued = await supabaseRequest(
                "/rest/v1/rpc/chowk_queue_reporter_document_cleanup",
                {
                  method: "POST",
                  token: session.token,
                  body: {
                    target_user: session.identity.id,
                    target_path: body.storage_path,
                    target_reason: cleanupReason,
                    target_error: error.message
                  }
                }
              );
              if (!queued.response.ok) {
                sendJson(response, 502, {
                  error: `${error.message} The failed deletion could not be added to the cleanup queue.`
                });
                return;
              }
              sendJson(response, 202, {
                success: true,
                cleanup_queued: true,
                message: "The document is no longer attached and has been queued for secure cleanup."
              });
              return;
            }
            sendJson(response, 200, { success: true });
            return;
          }
          if (requestUrl.pathname === "/api/reporter/agreement-preview" && request.method === "GET") {
            const stateId = requestUrl.searchParams.get("state_id");
            const rtoId = requestUrl.searchParams.get("rto_office_id");
            const context = await reporterAgreementContext(session, {
              stateId: stateId ? Number(stateId) : undefined,
              rtoId: rtoId ? Number(rtoId) : undefined
            });
            const pdf = await createReporterAgreementPdf(
              context.agreement.template_content,
              context.tokens
            );
            sendPdf(
              response,
              pdf,
              `reporter-engagement-agreement-${context.agreement.version}.pdf`,
              requestUrl.searchParams.get("download") === "1"
            );
            return;
          }
          if (requestUrl.pathname === "/api/reporter/agreement-accepted-document" && request.method === "GET") {
            const acceptanceId = requestUrl.searchParams.get("acceptance_id");
            if (acceptanceId !== null && !/^\d+$/.test(acceptanceId)) {
              sendJson(response, 400, { error: "The accepted agreement reference is invalid." });
              return;
            }
            const query = new URLSearchParams({
              select: "document_storage_path",
              user_id: `eq.${session.identity.id}`,
              document_storage_path: "not.is.null",
              limit: "1"
            });
            if (acceptanceId === null) query.set("order", "accepted_at.desc,id.desc");
            else query.set("id", `eq.${acceptanceId}`);
            const receipt = await supabaseRequest(
              `/rest/v1/reporter_agreement_acceptances?${query}`,
              { token: session.token }
            );
            if (!receipt.response.ok) {
              sendJson(response, receipt.response.status, {
                error: apiErrorMessage(receipt.payload, "Accepted agreement document could not be loaded.")
              });
              return;
            }
            const documentPath = receipt.payload?.[0]?.document_storage_path;
            if (!documentPath) {
              sendJson(response, 404, { error: "No generated agreement copy is recorded for this account." });
              return;
            }
            const signedUrl = await signedReporterAgreementPdfUrl(
              documentPath,
              session.token,
              requestUrl.searchParams.get("download") === "1"
            );
            response.writeHead(302, { Location: signedUrl, "Cache-Control": "no-store" });
            response.end();
            return;
          }
          if (requestUrl.pathname === "/api/reporter/staff-agreement" && request.method === "GET") {
            const status = await supabaseRequest("/rest/v1/rpc/chowk_reporter_status", {
              method: "POST",
              token: session.token
            });
            if (!status.response.ok) {
              sendJson(response, status.response.status, {
                error: apiErrorMessage(status.payload, "Reporter status could not be loaded.")
              });
              return;
            }
            const application = status.payload?.application;
            if (!application || !["approved", "active"].includes(application.status)) {
              sendJson(response, 403, { error: "Only an approved reporter can review the staff agreement." });
              return;
            }
            const [agreementResult, profileResult, reporterDetailsResult, acceptanceResult, assignmentResult, organizationResult] = await Promise.all([
              supabaseRequest("/rest/v1/staff_role_agreement_versions?select=id,role,version,template_content,terms_snapshot,sha256,published_at&role=eq.reporter&status=eq.published&order=published_at.desc&limit=1", { token: session.token }),
              supabaseRequest(`/rest/v1/profiles?select=full_name,email,phone&id=eq.${encodeURIComponent(session.identity.id)}&limit=1`, { token: session.token }),
              supabaseRequest(
                `/rest/v1/reporter_application_private_details?select=mobile_number,date_of_birth,permanent_address_line1,permanent_address_line2,permanent_address_city,permanent_address_district,permanent_address_state,permanent_address_postal_code&application_id=eq.${encodeURIComponent(application.id)}&user_id=eq.${encodeURIComponent(session.identity.id)}&limit=1`,
                { token: session.token }
              ),
              supabaseRequest(`/rest/v1/staff_role_agreement_acceptances?select=id,agreement_version_id,agreement_version,agreement_sha256,rendered_content,rendered_sha256,accepted_at&user_id=eq.${encodeURIComponent(session.identity.id)}&role=eq.reporter&order=accepted_at.desc&limit=1`, { token: session.token }),
              supabaseRequest(`/rest/v1/reporter_job_agreement_assignments?select=id,agreement_version_id,status,assigned_at,notified_at&user_id=eq.${encodeURIComponent(session.identity.id)}&order=assigned_at.desc&limit=100`, { token: session.token }),
              supabaseRequest("/rest/v1/reporter_organization_profile?select=legal_name,trade_name,entity_type,registered_address,registration_number,official_email,official_phone,website_url,is_verified&limit=1", { token: session.token })
            ]);
            for (const result of [agreementResult, profileResult, reporterDetailsResult, acceptanceResult, assignmentResult, organizationResult]) {
              if (!result.response.ok) {
                sendJson(response, result.response.status, {
                  error: apiErrorMessage(result.payload, "The Reporter job agreement could not be loaded.")
                });
                return;
              }
            }
            const agreement = agreementResult.payload?.[0];
            if (!agreement) {
              sendJson(response, 404, { error: "No Reporter job agreement is published yet." });
              return;
            }
            const assignment = (assignmentResult.payload || []).find((item) =>
              item.agreement_version_id === agreement.id
              && item.status !== "superseded"
            );
            if (!assignment) {
              sendJson(response, 409, { error: "The current Reporter job agreement has not been assigned to your account yet." });
              return;
            }
            const profile = profileResult.payload?.[0];
            if (!profile) {
              sendJson(response, 404, { error: "Your reporter profile could not be loaded." });
              return;
            }
            const reporterDetails = reporterDetailsResult.payload?.[0];
            if (!reporterDetails) {
              sendJson(response, 409, { error: "Your reporter application details could not be loaded for agreement personalization." });
              return;
            }
            try {
              const resolvedContent = renderStaffAgreement(
                agreement.template_content,
                agreement.terms_snapshot || {},
                {
                  ...profile,
                  phone: String(reporterDetails.mobile_number || "").trim() || profile.phone
                },
                {
                  ...reporterDetails,
                  requested_role: "reporter",
                  staff_role_name: "Reporter"
                },
                organizationResult.payload?.[0] || {}
              );
              const renderedSha256 = createHash("sha256").update(resolvedContent, "utf8").digest("hex");
              const hasPriorAcceptance = (acceptanceResult.payload || []).length > 0;
              const acceptance = (acceptanceResult.payload || []).find((item) =>
                item.agreement_version_id === agreement.id
                && item.agreement_sha256 === agreement.sha256
                && item.rendered_content === resolvedContent
                && item.rendered_sha256 === renderedSha256
              );
              sendJson(response, 200, {
                success: true,
                data: {
                  agreement: {
                    id: agreement.id,
                    version: agreement.version,
                    sha256: agreement.sha256,
                    published_at: agreement.published_at,
                    resolved_content: resolvedContent,
                    rendered_sha256: renderedSha256,
                    organization_identity_verified: organizationResult.payload?.[0]?.is_verified === true,
                    accepted: Boolean(acceptance),
                    acceptance_id: acceptance?.id || null,
                    assignment_id: assignment.id,
                    assigned_at: assignment.assigned_at,
                    notified_at: assignment.notified_at,
                    previous_acceptance_exists: hasPriorAcceptance,
                    name_edit_allowed: session.identity.role === "subscriber"
                      && !hasPriorAcceptance,
                    accepted_at: acceptance?.accepted_at || null
                  }
                }
              });
            } catch (error) {
              sendJson(response, 409, { error: error.message });
            }
            return;
          }
          if (requestUrl.pathname === "/api/reporter/staff-agreement/receipt" && request.method === "GET") {
            const acceptanceId = requestUrl.searchParams.get("acceptance_id");
            if (!acceptanceId || !/^[1-9]\d*$/.test(acceptanceId)) {
              sendJson(response, 400, { error: "Choose a valid accepted agreement record." });
              return;
            }
            const accepted = await supabaseRequest(
              `/rest/v1/staff_role_agreement_acceptances?select=id,agreement_version,rendered_content,rendered_sha256,signer_name,accepted_at&user_id=eq.${encodeURIComponent(session.identity.id)}&role=eq.reporter&id=eq.${encodeURIComponent(acceptanceId)}&limit=1`,
              { token: session.token }
            );
            if (!accepted.response.ok) {
              sendJson(response, accepted.response.status, {
                error: apiErrorMessage(accepted.payload, "The accepted Reporter agreement could not be loaded.")
              });
              return;
            }
            const acceptance = accepted.payload?.[0];
            if (!acceptance) {
              sendJson(response, 404, { error: "No accepted Reporter agreement was found for this account." });
              return;
            }
            const acceptedAt = new Intl.DateTimeFormat("en-IN", {
              dateStyle: "long",
              timeStyle: "long",
              timeZone: "Asia/Kolkata"
            }).format(new Date(acceptance.accepted_at));
            const pdf = await createReporterAgreementReceiptPdf({
              renderedContent: acceptance.rendered_content,
              version: acceptance.agreement_version,
              signerName: acceptance.signer_name,
              acceptedAt,
              renderedSha256: acceptance.rendered_sha256
            });
            sendPdf(
              response,
              pdf,
              `reporter-job-agreement-${acceptance.agreement_version}-receipt.pdf`,
              true
            );
            return;
          }
          if (requestUrl.pathname === "/api/reporter/staff-agreement/accept" && request.method === "POST") {
            const body = await readJsonBody(request);
            if (typeof body.agreement_version_id !== "string"
                || typeof body.sha256 !== "string"
                || typeof body.rendered_content !== "string"
                || typeof body.rendered_sha256 !== "string"
                || typeof body.signer_name !== "string"
                || body.signer_name.trim().length < 2
                || body.signer_name.trim().length > 120
                || body.acceptance_statement !== "I have reviewed and accept this Reporter job agreement."
                || createHash("sha256").update(body.rendered_content, "utf8").digest("hex") !== body.rendered_sha256) {
              sendJson(response, 400, { error: "Review the current Reporter agreement before accepting it." });
              return;
            }
            const accepted = await supabaseRequest("/rest/v1/rpc/chowk_accept_current_reporter_staff_role_agreement", {
              method: "POST",
              token: session.token,
              body: {
                target_version: body.agreement_version_id,
                target_sha256: body.sha256,
                target_rendered_content: body.rendered_content,
                target_rendered_sha256: body.rendered_sha256,
                target_signer_name: body.signer_name,
                target_acceptance_statement: body.acceptance_statement
              }
            });
            const acceptanceError = apiErrorMessage(
              accepted.payload,
              "The Reporter job agreement could not be accepted."
            );
            const errorReference = accepted.response.status >= 409
              ? databaseErrorReference(accepted.payload)
              : "";
            sendJson(response, accepted.response.status, accepted.response.ok
              ? { success: true }
              : { error: `${acceptanceError}${errorReference}` });
            return;
          }
          const acknowledgement = requestUrl.pathname.match(/^\/api\/reporter\/credentials\/(\d+)\/acknowledge$/);
          if (acknowledgement && request.method === "POST") {
            const body = await readJsonBody(request);
            const result = await supabaseRequest("/rest/v1/rpc/chowk_reporter_acknowledge_credential", {
              method: "POST",
              token: session.token,
              body: { target_credential: Number(acknowledgement[1]), typed_name: body.typed_name }
            });
            sendJson(response, result.response.status, result.response.ok
              ? { success: true }
              : { error: apiErrorMessage(result.payload, "Credential acknowledgement failed.") });
            return;
          }
          sendJson(response, 404, { error: "Reporter route not found." });
        } catch (error) {
          if (error.statusCode) {
            sendJson(response, error.statusCode, { error: error.message });
            return;
          }
          console.error("Reporter API request failed:", error.message);
          sendJson(response, 503, { error: "Reporter service is temporarily unavailable." });
        }
      })();
      }).catch((error) => {
        console.error("Could not verify reporter module availability:", error.message);
        sendJson(response, 503, { error: "Reporter services are temporarily unavailable." });
      });
    });
    return;
  }

  if (requestUrl.pathname === "/api/workspace/session" && request.method === "GET") {
    void (async () => {
      const session = await requireWorkspaceSession(request, response);
      if (!session) return;
      const workspaceRole = await workspaceRoleForSession(session);
      sendJson(response, 200, {
        identity: { ...session.identity, workspace_role: workspaceRole }
      });
    })().catch((error) => {
      console.error("Could not verify newsroom workspace role:", error.message);
      sendJson(response, 503, { error: "Newsroom workspace access is temporarily unavailable." });
    });
    return;
  }

  if (requestUrl.pathname === "/api/workspace/session" && request.method === "DELETE") {
    void (async () => {
      const userSession = await getSession(request, response, userCookie);
      await handleLogout(request, response, userSession ? userCookie : adminCookie);
    })();
    return;
  }

  if (requestUrl.pathname.startsWith("/api/workspace/")) {
    void requireWorkspaceSession(request, response).then((session) => {
      if (session) void workspaceRoute(request, response, requestUrl, session);
    });
    return;
  }

  if (requestUrl.pathname.startsWith("/api/organization/workflows")) {
    void requireUser(request, response).then((session) => {
      if (session) void organizationWorkflowsRoute(request, response, requestUrl, session);
    });
    return;
  }

  const employeeModelPath = requestUrl.pathname.replace(/^\/api\/staff\//, "/api/employee/");
  if (employeeModelPath.startsWith("/api/employee/org-models")
      || employeeModelPath.startsWith("/api/employee/org-model-records/")) {
    void requireUser(request, response).then((session) => {
      if (!session) return;
      void (async () => {
        if (request.method !== "GET" && !isSameOrigin(request)) {
          sendJson(response, 403, { error: "Cross-origin request rejected." });
          return;
        }
        if (!await organizationModuleEnabled(session.token, "organization-models")) {
          sendJson(response, 403, { error: "Organization data models are disabled." });
          return;
        }
        if (employeeModelPath === "/api/employee/org-models" && request.method === "GET") {
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_snapshot", {
            method: "POST", token: session.token, body: {}
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true, data: result.payload }
            : { error: apiErrorMessage(result.payload, "Organization models could not be loaded.") });
          return;
        }
        const recordsRoute = employeeModelPath.match(
          /^\/api\/employee\/org-models\/([0-9a-f-]{36})\/records$/i
        );
        if (recordsRoute && request.method === "GET") {
          const limit = Number(requestUrl.searchParams.get("limit") || 50);
          const offset = Number(requestUrl.searchParams.get("offset") || 0);
          if (!Number.isInteger(limit) || !Number.isInteger(offset)) {
            sendJson(response, 400, { error: "Use whole-number record page values." });
            return;
          }
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_list_records", {
            method: "POST",
            token: session.token,
            body: {
              target_model: recordsRoute[1],
              target_limit: limit,
              target_offset: offset
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true, data: result.payload || [] }
            : { error: apiErrorMessage(result.payload, "Model records could not be loaded.") });
          return;
        }
        if (recordsRoute && request.method === "POST") {
          const body = await readJsonBody(request);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_save_record", {
            method: "POST",
            token: session.token,
            body: {
              target_model: recordsRoute[1],
              target_id: null,
              target_data: body.data,
              target_revision: null
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true, data: result.payload }
            : { error: apiErrorMessage(result.payload, "The model record could not be created.") });
          return;
        }
        const historyRoute = employeeModelPath.match(
          /^\/api\/employee\/org-model-records\/([0-9a-f-]{36})\/history$/i
        );
        if (historyRoute && request.method === "GET") {
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_record_history", {
            method: "POST",
            token: session.token,
            body: { target_record: historyRoute[1] }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true, data: result.payload || [] }
            : { error: apiErrorMessage(result.payload, "Record history could not be loaded.") });
          return;
        }
        const transitionRoute = employeeModelPath.match(
          /^\/api\/employee\/org-model-records\/([0-9a-f-]{36})\/transitions$/i
        );
        if (transitionRoute && request.method === "POST") {
          const body = await readJsonBody(request);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_transition_record", {
            method: "POST",
            token: session.token,
            body: {
              target_record: transitionRoute[1],
              target_transition: body.transition_id,
              target_revision: body.revision
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true }
            : { error: apiErrorMessage(result.payload, "The workflow action could not be completed.") });
          return;
        }
        const recordRoute = employeeModelPath.match(
          /^\/api\/employee\/org-model-records\/([0-9a-f-]{36})$/i
        );
        if (recordRoute && request.method === "PATCH") {
          const body = await readJsonBody(request);
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_save_record", {
            method: "POST",
            token: session.token,
            body: {
              target_model: body.model_id,
              target_id: recordRoute[1],
              target_data: body.data,
              target_revision: body.revision
            }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true, data: result.payload }
            : { error: apiErrorMessage(result.payload, "The model record could not be saved.") });
          return;
        }
        if (recordRoute && request.method === "DELETE") {
          const result = await supabaseRequest("/rest/v1/rpc/chowk_org_model_delete_record", {
            method: "POST",
            token: session.token,
            body: { target_record: recordRoute[1] }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true }
            : { error: apiErrorMessage(result.payload, "The model record could not be deleted.") });
          return;
        }
        sendJson(response, 404, { error: "Organization model route not found." });
      })().catch((error) => {
        console.error("Organization model request failed:", error.message);
        sendJson(response, 503, { error: "Organization model service is temporarily unavailable." });
      });
    });
    return;
  }

  const employeePolicyPath = requestUrl.pathname.replace(
    "/api/staff/hr-policies", "/api/employee/hr-policies"
  );
  if (employeePolicyPath.startsWith("/api/employee/hr-policies")) {
    void requireUser(request, response).then((session) => {
      if (!session) return;
      void (async () => {
        if (request.method !== "GET" && !isSameOrigin(request)) {
          sendJson(response, 403, { error: "Cross-origin request rejected." });
          return;
        }
        if (!await organizationModuleEnabled(session.token, "human-resources")) {
          sendJson(response, 403, { error: "The human resources module is disabled." });
          return;
        }
        if (employeePolicyPath === "/api/employee/hr-policies" && request.method === "GET") {
          const [policies, access] = await Promise.all([
            supabaseRequest("/rest/v1/rpc/chowk_hr_current_policies", {
              method: "POST", token: session.token, body: {}
            }),
            supabaseRequest("/rest/v1/rpc/chowk_hr_my_access_ready", {
              method: "POST", token: session.token, body: {}
            })
          ]);
          const failed = [policies, access].find((result) => !result.response.ok);
          sendJson(response, failed?.response.status || 200, failed
            ? { error: apiErrorMessage(failed.payload, "Required HR policies could not be loaded.") }
            : {
              success: true,
              data: policies.payload || [],
              access_paused: access.payload === false
            });
          return;
        }
        if (employeePolicyPath === "/api/employee/hr-policies/accept" && request.method === "POST") {
          const body = await readJsonBody(request);
          if (typeof body.policy_version_id !== "string"
              || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.policy_version_id)) {
            sendJson(response, 400, { error: "Choose a valid published policy version." });
            return;
          }
          const result = await supabaseRequest("/rest/v1/rpc/chowk_hr_accept_current_policy", {
            method: "POST",
            token: session.token,
            body: { target_version_id: body.policy_version_id }
          });
          sendJson(response, result.response.status, result.response.ok
            ? { success: true }
            : { error: apiErrorMessage(result.payload, "Policy acceptance could not be recorded.") });
          return;
        }
        sendJson(response, 404, { error: "HR policy route not found." });
      })().catch((error) => {
        console.error("Employee HR policy request failed:", error.message);
        sendJson(response, 503, { error: "HR policies are temporarily unavailable." });
      });
    });
    return;
  }

  const employeeProfilePath = requestUrl.pathname.replace(
    "/api/staff/hr-profile", "/api/employee/hr-profile"
  );
  if (employeeProfilePath.startsWith("/api/employee/hr-profile")) {
    void requireUser(request, response).then((session) => {
      if (!session) return;
      void (async () => {
        if (request.method !== "GET" && !isSameOrigin(request)) {
          sendJson(response, 403, { error: "Cross-origin request rejected." });
          return;
        }
        if (!await organizationModuleEnabled(session.token, "human-resources")) {
          sendJson(response, 403, { error: "The human resources module is disabled." });
          return;
        }
        if (employeeProfilePath === "/api/employee/hr-profile" && request.method === "GET") {
          sendJson(response, 200, {
            success: true,
            data: {
              full_name: session.identity.full_name || "",
              email: session.identity.email || "",
              phone: session.identity.phone || ""
            }
          });
          return;
        }
        if (employeeProfilePath === "/api/employee/hr-profile" && request.method === "PATCH") {
          const body = await readJsonBody(request);
          const fullName = typeof body.full_name === "string" ? body.full_name.trim() : "";
          const phone = typeof body.phone === "string"
            ? body.phone.trim().replace(/[\s().-]/g, "")
            : "";
          if (fullName.length < 2 || fullName.length > 120
              || (phone && !/^\+?[1-9][0-9]{6,14}$/.test(phone))) {
            sendJson(response, 400, { error: "Enter a full name and a valid phone number." });
            return;
          }
          const updated = await supabaseRequest(
            `/rest/v1/profiles?id=eq.${encodeURIComponent(session.identity.id)}`,
            {
              method: "PATCH",
              token: session.token,
              body: { full_name: fullName, phone: phone || null },
              prefer: "return=representation"
            }
          );
          sendJson(response, updated.response.status, updated.response.ok
            ? { success: true, data: updated.payload?.[0] || null }
            : { error: apiErrorMessage(updated.payload, "Your HR profile could not be saved.") });
          return;
        }
        sendJson(response, 404, { error: "HR profile route not found." });
      })().catch((error) => {
        console.error("Employee HR profile request failed:", error.message);
        sendJson(response, 503, { error: "HR profile service is temporarily unavailable." });
      });
    });
    return;
  }

  if (requestUrl.pathname.startsWith("/api/admin/")) {
    void requireAdmin(request, response).then((session) => {
      if (session) {
        const forwardedAddress = request.headers["x-forwarded-for"]?.split(",")[0].trim();
        const clientAddress = request.headers["x-real-ip"] || forwardedAddress || request.socket.remoteAddress || "";
        requestContext.run({
          requestId: randomUUID(),
          ipAddress: String(clientAddress).slice(0, 64),
          userAgent: String(request.headers["user-agent"] || "").slice(0, 500)
        }, () => {
          void adminRoute(request, response, requestUrl, session).catch((error) => {
            console.error("Admin API request failed:", error.message);
            if (response.headersSent) {
              if (!response.writableEnded) response.destroy();
              return;
            }
            const statusCode = Number.isInteger(error.statusCode)
              && error.statusCode >= 400
              && error.statusCode <= 599
              ? error.statusCode
              : 503;
            sendJson(response, statusCode, {
              error: error.statusCode
                ? error.message
                : "The admin request failed unexpectedly. Please retry; contact support if it continues."
            });
          });
        });
      }
    });
    return;
  }

  if (requestUrl.pathname.startsWith("/api/")) {
    sendJson(response, 404, { error: "API route not found." });
    return;
  }

  if (request.method !== "GET") {
    response.writeHead(405, { Allow: "GET" });
    response.end("Method not allowed");
    return;
  }

  let pathname;
  try {
    pathname = decodeURIComponent(requestUrl.pathname);
  } catch {
    response.writeHead(400);
    response.end("Invalid path");
    return;
  }
  if (pathname === "/admin-dashboard.html") {
    response.writeHead(302, { Location: "/admin/dashboard", "Cache-Control": "no-store" });
    response.end();
    return;
  }
  if (pathname === "/admin/dashboard") {
    void getSession(request, response, adminCookie).then(async (session) => {
      if (!session || (!["admin", "super_admin"].includes(session.identity.role)
          && !await hasOrganizationAdminAccess(session.token))) {
        clearSessionCookies(response, adminCookie);
        response.writeHead(302, { Location: "/admin", "Cache-Control": "no-store" });
        response.end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/admin-dashboard.html");
    }).catch((error) => {
      console.error("Could not verify admin page access:", error.message);
      sendJson(response, 503, { error: "Admin service is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/admin") {
    getSession(request, response, adminCookie).then(async (session) => {
      if (session && (["admin", "super_admin"].includes(session.identity.role)
          || await hasOrganizationAdminAccess(session.token))) {
        response.writeHead(302, { Location: "/admin/dashboard", "Cache-Control": "no-store" });
        response.end();
      } else {
        clearSessionCookies(response, adminCookie);
        serveStatic(response, "/admin.html");
      }
    }).catch((error) => {
      console.error("Could not verify admin sign-in page access:", error.message);
      serveStatic(response, "/admin.html");
    }).catch((error) => {
      console.error("Could not verify admin page access:", error.message);
      serveStatic(response, "/admin.html");
    });
    return;
  }
  if (pathname === "/organization") {
    void getSession(request, response, userCookie).then((session) => {
      if (!session) {
        response.writeHead(302, {
          Location: "/auth?mode=login&next=%2Forganization",
          "Cache-Control": "no-store"
        });
        response.end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/organization-workspace.html");
    }).catch((error) => {
      console.error("Could not verify organization workspace access:", error.message);
      sendJson(response, 503, { error: "Organization workspace is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/organization-workflows") {
    void getSession(request, response, userCookie).then((session) => {
      if (!session) {
        response.writeHead(302, {
          Location: "/auth?mode=login&next=%2Forganization-workflows",
          "Cache-Control": "no-store"
        });
        response.end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/organization-workflows.html");
    }).catch((error) => {
      console.error("Could not verify organization workflow access:", error.message);
      sendJson(response, 503, { error: "Organization workflow service is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/employee-policies" || pathname === "/hr-policies") {
    void getSession(request, response, userCookie).then((session) => {
      if (!session) {
        response.writeHead(302, {
          Location: "/auth?mode=login&next=%2Femployee-policies",
          "Cache-Control": "no-store"
        });
        response.end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/hr-policies.html");
    }).catch((error) => {
      console.error("Could not verify employee policy access:", error.message);
      sendJson(response, 503, { error: "Organization policy service is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/reporter/dashboard") {
    void (async () => {
      const session = await getSession(request, response, userCookie);
      if (!session) {
        response.writeHead(302, {
          Location: "/auth?mode=login&next=%2Freporter%2Fdashboard",
          "Cache-Control": "no-store"
        });
        response.end();
        return;
      }
      const hasAccess = await userHasActiveReporterAccess(session.token, session.identity.id);
      if (!hasAccess) {
        const applicationStatus = await reporterApplicationStatus(session.token);
        if (!["approved", "active"].includes(applicationStatus)) {
          response.writeHead(302, { Location: "/reporter", "Cache-Control": "no-store" });
          response.end();
          return;
        }
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/reporter-dashboard.html");
    })().catch((error) => {
      console.error("Could not verify Reporter dashboard access:", error.message);
      sendJson(response, 503, { error: "Reporter dashboard is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/reporter" && requestUrl.searchParams.get("manage") !== "1") {
    void (async () => {
      const session = await getSession(request, response, userCookie);
      if (!session || !["subscriber", "reporter"].includes(session.identity.role)) {
        response.setHeader("Cache-Control", "no-store");
        serveStatic(response, "/reporter.html");
        return;
      }
      const hasAccess = await userHasActiveReporterAccess(session.token, session.identity.id);
      if (hasAccess) {
        response.writeHead(302, { Location: "/reporter/dashboard", "Cache-Control": "no-store" });
        response.end();
        return;
      }
      const applicationStatus = await reporterApplicationStatus(session.token);
      if (["approved", "active"].includes(applicationStatus)) {
        response.writeHead(302, { Location: "/reporter/dashboard", "Cache-Control": "no-store" });
        response.end();
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/reporter.html");
    })().catch((error) => {
      console.error("Could not verify Reporter account destination:", error.message);
      sendJson(response, 503, { error: "Reporter account status is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/workspace") {
    void (async () => {
      const userSession = await getSession(request, response, userCookie);
      return userSession || await getSession(request, response, adminCookie);
    })().then(async (session) => {
      if (!session) {
        if (requestUrl.searchParams.get("embedded") === "reporter") {
          response.setHeader("Cache-Control", "no-store");
          serveStatic(response, "/workspace.html");
          return;
        }
        response.writeHead(302, { Location: "/auth?mode=login&next=%2Fworkspace", "Cache-Control": "no-store" });
        response.end();
        return;
      }
      const workspaceRole = await workspaceRoleForSession(session);
      if (workspaceRole === "reporter" && requestUrl.searchParams.get("embedded") !== "reporter") {
        const destination = requestUrl.searchParams.get("open") === "assets"
          ? "/reporter/dashboard?open=assets#stories"
          : "/reporter/dashboard#stories";
        response.writeHead(302, { Location: destination, "Cache-Control": "no-store" });
        response.end();
        return;
      }
      if (requestUrl.searchParams.get("embedded") === "reporter" && workspaceRole !== "reporter") {
        response.setHeader("Cache-Control", "no-store");
        serveStatic(response, "/workspace.html");
        return;
      }
      if (requestUrl.searchParams.get("open") === "assets"
          && ["admin", "super_admin"].includes(workspaceRole)) {
        response.writeHead(302, {
          Location: "/admin/dashboard?section=asset-library",
          "Cache-Control": "no-store"
        });
        response.end();
        return;
      }
      if (!["reporter", "moderator", "editor", "publisher", "admin", "super_admin"].includes(workspaceRole)) {
        response.writeHead(302, { Location: "/reporter", "Cache-Control": "no-store" });
        response.end();
        return;
      }
      if (["moderator", "editor"].includes(workspaceRole)) {
        const agreementReview = await supabaseRequest(
          "/rest/v1/rpc/chowk_staff_must_review_current_agreement",
          { method: "POST", token: session.token, body: {} }
        );
        if (!agreementReview.response.ok) {
          sendJson(response, 503, {
            error: apiErrorMessage(agreementReview.payload, "The current staff agreement status could not be verified.")
          });
          return;
        }
        if (agreementReview.payload === true) {
          response.writeHead(302, { Location: "/staff-onboarding", "Cache-Control": "no-store" });
          response.end();
          return;
        }
      }
      response.setHeader("Cache-Control", "no-store");
      serveStatic(response, "/workspace.html");
    }).catch((error) => {
      console.error("Could not verify newsroom workspace access:", error.message);
      sendJson(response, 503, { error: "Newsroom workspace is temporarily unavailable." });
    });
    return;
  }
  if (pathname === "/staff-onboarding") {
    response.setHeader("Cache-Control", "no-store");
    serveStatic(response, "/staff-onboarding.html");
    return;
  }
  if (/^\/article\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pathname)) {
    serveStatic(response, "/article.html");
    return;
  }
  if (/^\/contributor\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pathname)) {
    serveStatic(response, "/contributor.html");
    return;
  }
  if (/^\/reporters\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pathname)) {
    serveStatic(response, "/reporter-profile.html");
    return;
  }
  const staticPath = {
    "/auth": "/auth.html",
    "/reporter": "/reporter.html",
    "/credential": "/credential.html",
    "/chowk-patrika": "/media.html",
    "/chowk-charcha": "/media.html",
    "/podcasts": "/media.html",
    "/legal": "/legal.html",
    "/legal/terms-of-use": "/legal.html",
    "/legal/privacy-policy": "/legal.html",
    "/legal/corrections-takedown-grievance": "/legal.html"
    ,"/opinion-submit": "/opinion-submit.html"
  }[pathname] || pathname;
  if (pathname === "/reporter") response.setHeader("Cache-Control", "no-store");
  serveStatic(response, staticPath);
});

server.on("close", () => {
  void adminNotificationHub.stop();
  void reporterNotificationDelivery.stop();
});

server.listen(port, host, () => {
  console.log(`Chowk News is running on ${host}:${port}`);
});
