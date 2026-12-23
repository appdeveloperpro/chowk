import Cropper from "/vendor/cropperjs/cropper.esm.min.js";

const sessionPanel = document.querySelector("#reporter-session");
const applicationPanel = document.querySelector("#reporter-application");
const statusPanel = document.querySelector("#reporter-status");
const credentialsPanel = document.querySelector("#reporter-credentials");
const workflowBoard = document.querySelector("#reporter-workflow-board");
const completedSteps = document.querySelector("#reporter-completed-steps");
const currentSteps = document.querySelector("#reporter-current-steps");
const pendingSteps = document.querySelector("#reporter-pending-steps");
const completedLane = document.querySelector("#reporter-workflow-completed");
const pendingLane = document.querySelector("#reporter-workflow-pending");
const messagePanel = document.querySelector("#reporter-message");
const personNameFields = new Map([
  ["emergency_contact_name", { minimum: 2, maximum: 120 }],
  ["emergency_contact_relationship", { minimum: 2, maximum: 80 }],
  ["father_first_name", { minimum: 1, maximum: 80 }],
  ["father_last_name", { minimum: 1, maximum: 80 }],
  ["bank_account_holder", { minimum: 2, maximum: 120 }]
]);
const tenDigitPhoneFields = new Set(["mobile_number", "emergency_contact_phone"]);

let identity = null;
let options = null;
let reporterData = null;
let reporterJobAgreement = null;
let reporterJobAgreementError = "";
let reporterOtpSentFor = "";
let reporterOtpCooldownUntil = 0;
let reporterDirty = false;
let reporterUploadInProgress = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

function formatReporterAgreementForDisplay(content) {
  const lines = String(content || "").replace(/\r\n?/g, "\n").split("\n");
  const formatted = [];
  let paragraph = [];
  const flushParagraph = () => {
    if (paragraph.length) {
      formatted.push(paragraph.join(" "));
      paragraph = [];
    }
  };
  const startsStructuredLine = /^(?:\d+(?:\.\d+)*\.?\s|Schedule\s+[A-Z]\b|Background\b|Signatures\b|For\s+Chowk\b|Reporter\b|Witness\s+\d+\b|Name:\s|(?:[A-Z]\.\s|\([a-z]\)\s|[a-z]\)\s))/;
  const isStandaloneHeading = /^(?:[A-Z][A-Z\s'’.-]{3,}|\d+\.\s+[A-Z][A-Za-z ’'-]{1,60}|Schedule\s+[A-Z]\b.*|Background|Signatures|For\s+Chowk\b.*|Reporter|Witness\s+\d+\b|Name:.*)$/;

  lines.forEach((line) => {
    const text = line.trim();
    if (!text) {
      flushParagraph();
      if (formatted.length && formatted[formatted.length - 1] !== "") formatted.push("");
      return;
    }
    if (isStandaloneHeading.test(text)) {
      flushParagraph();
      formatted.push(text);
      return;
    }
    if (startsStructuredLine.test(text)) flushParagraph();
    paragraph.push(text);
  });
  flushParagraph();
  return formatted.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function reporterCityLabel(rto) {
  if (!rto) return "—";
  const city = rto.city_name || rto.rto_code || "Reporting area";
  return rto.rto_code && rto.city_name
    ? `${city} (${rto.rto_code})`
    : city;
}

function reporterDistrictLabel(district) {
  if (!district) return "—";
  return district.district_name;
}

function showMessage(text, success = false) {
  if (window.ChowkInlineFeedback?.show(success ? "success" : "error", text)) return;
  messagePanel.textContent = text;
  messagePanel.classList.remove("info");
  messagePanel.classList.toggle("success", success);
  messagePanel.hidden = false;
}

function showProgressMessage(text) {
  if (window.ChowkInlineFeedback?.show("info", text)) return;
  messagePanel.textContent = text;
  messagePanel.classList.remove("success");
  messagePanel.classList.add("info");
  messagePanel.hidden = false;
}

function openReporterConfirmation(title, description, confirmLabel = "Confirm") {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "reporter-confirm-dialog";
    const form = element("form", "reporter-confirm-form");
    form.method = "dialog";
    form.append(
      element("h2", "", title),
      element("p", "reporter-card-copy", description)
    );
    const actions = element("div", "reporter-confirm-actions");
    const cancel = element("button", "reporter-button secondary", "Cancel");
    cancel.type = "button";
    const confirm = element("button", "reporter-button", confirmLabel);
    confirm.type = "submit";
    actions.append(cancel, confirm);
    form.append(actions);
    dialog.append(form);
    document.body.append(dialog);
    cancel.addEventListener("click", () => dialog.close("cancel"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      dialog.close("confirm");
    });
    dialog.addEventListener("close", () => {
      resolve(dialog.returnValue === "confirm");
      dialog.remove();
    }, { once: true });
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      dialog.close("cancel");
    });
    dialog.showModal();
    cancel.focus();
  });
}

function setReporterIntro(application, reporter, activeAccess) {
  const eyebrow = document.querySelector("#reporter-intro-eyebrow");
  const heading = document.querySelector("#reporter-intro-heading");
  const copy = document.querySelector("#reporter-intro-copy");
  if (!eyebrow || !heading || !copy) return;
  if (activeAccess) {
    eyebrow.textContent = "NEWSROOM · REPORTER DASHBOARD";
    heading.textContent = "Your Reporter account";
    copy.textContent = "Your Reporter Dashboard is your home for stories, assignments, training, finance, and support. This page keeps your application and credential records available.";
  } else if (application || reporter) {
    eyebrow.textContent = "REPORTER ACCOUNT";
    heading.textContent = "Your reporter application";
    copy.textContent = "Track review progress, complete requested updates, accept the current Reporter job agreement and acknowledge your authority letter. SMS mobile verification is optional.";
  }
}

function fieldHeading(text, required = true) {
  const heading = element("span", "reporter-field-label");
  heading.dataset.label = text;
  heading.append(document.createTextNode(text));
  if (required) {
    const marker = element("span", "reporter-required-marker", "*");
    marker.setAttribute("aria-hidden", "true");
    heading.append(" ", marker);
  } else {
    heading.append(" ", element("span", "reporter-optional-marker", "Optional"));
  }
  return heading;
}

function updateFieldHeading(control, text = control.closest(".reporter-field")?.querySelector(".reporter-field-label")?.dataset.label || "") {
  const heading = control.closest(".reporter-field")?.querySelector(".reporter-field-label");
  if (heading) heading.replaceWith(fieldHeading(text, control.required));
}

function reporterTodayParts() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());
  return Object.fromEntries(parts.map(({ type, value }) => [type, Number(value)]));
}

function reporterTodayValue() {
  const today = reporterTodayParts();
  return `${today.year}-${String(today.month).padStart(2, "0")}-${String(today.day).padStart(2, "0")}`;
}

function reporterControlError(control) {
  const rawValue = control.value;
  const value = rawValue.trim();
  const personNameRules = personNameFields.get(control.name);
  if (personNameRules && rawValue) {
    if (!/^\p{L}[\p{L}\p{M}]*(?:[ .'\u2019-][\p{L}\p{M}]+)*$/u.test(value)) {
      return "Enter a name using letters; spaces, apostrophes, periods, and hyphens are allowed.";
    }
    if (value.length < personNameRules.minimum || value.length > personNameRules.maximum) {
      return `Enter between ${personNameRules.minimum} and ${personNameRules.maximum} characters.`;
    }
  }
  if (tenDigitPhoneFields.has(control.name) && rawValue && !/^[0-9]{10}$/.test(rawValue)) {
    return "Enter exactly 10 digits.";
  }
  if (control.name === "date_of_birth" && value) {
    const [year, month, day] = value.split("-").map(Number);
    const today = reporterTodayParts();
    let age = today.year - year;
    if (today.month < month || (today.month === month && today.day < day)) age -= 1;
    if (age < 18) return "Applicants must be at least 18 years old.";
  }
  if (control.name === "experience_years" && value) {
    const years = Number(value);
    if (!Number.isFinite(years) || years < 0 || years > 80) {
      return "Enter experience between 0 and 80 years.";
    }
  }
  return [
    "emergency_contact_name", "father_first_name", "father_last_name",
    "bank_account_holder", "mobile_number", "emergency_contact_phone",
    "emergency_contact_relationship", "date_of_birth", "experience_years"
  ].includes(control.name) ? "" : null;
}

function clearInlineFieldError(control) {
  const describedBy = (control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
  const feedbackIds = describedBy.filter((id) => id.startsWith("inline-field-feedback-"));
  control.removeAttribute("aria-invalid");
  control.setAttribute("aria-describedby", describedBy.filter((id) => !feedbackIds.includes(id)).join(" "));
  if (!control.getAttribute("aria-describedby")) control.removeAttribute("aria-describedby");
  feedbackIds.forEach((id) => document.getElementById(id)?.remove());
}

function renderInlineFieldError(control, message) {
  const container = control.closest(".reporter-field") || control.closest(".reporter-check") || control.parentElement;
  if (!container) return;
  const describedBy = (control.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean);
  let feedback = container.querySelector(":scope > .inline-field-feedback");
  if (!message) {
    clearInlineFieldError(control);
    return;
  }
  if (!feedback) {
    feedback = element("span", "inline-field-feedback");
    feedback.id = `inline-field-feedback-${crypto.randomUUID()}`;
    feedback.setAttribute("role", "alert");
    container.append(feedback);
  }
  feedback.textContent = message;
  control.setAttribute("aria-invalid", "true");
  control.setAttribute("aria-describedby", [...new Set([...describedBy, feedback.id])].join(" "));
}

function attachReporterLiveValidation(form) {
  form.querySelectorAll("input, select, textarea").forEach((control) => {
    let touched = false;
    if (personNameFields.has(control.name) || tenDigitPhoneFields.has(control.name)) {
      control.addEventListener("input", (event) => {
        if (event.isComposing) return;
        const cursor = control.selectionStart;
        const prefix = cursor === null ? "" : control.value.slice(0, cursor);
        const normalize = personNameFields.has(control.name)
          ? (value) => value.replace(/[^\p{L}\p{M} ]/gu, "")
          : (value) => value.replace(/\D/g, "").slice(0, 10);
        const cleaned = normalize(control.value);
        if (cleaned !== control.value) {
          control.value = cleaned;
          if (cursor !== null) {
            const nextCursor = normalize(prefix).length;
            control.setSelectionRange(nextCursor, nextCursor);
          }
        }
      });
    }
    const update = () => {
      const customError = reporterControlError(control);
      if (customError !== null) control.setCustomValidity(customError);
      const valid = control.checkValidity();
      if (valid) clearInlineFieldError(control);
      else if (touched) renderInlineFieldError(control, control.validationMessage || "Check this field.");
    };
    ["input", "change"].forEach((eventName) => {
      control.addEventListener(eventName, () => {
        touched = true;
        update();
      });
    });
    control.addEventListener("blur", () => {
      touched = true;
      update();
    });
    update();
  });
}

async function request(path, method = "GET", body, timeoutMs = 45_000) {
  const controller = timeoutMs > 0 ? new AbortController() : null;
  const timeout = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;
  const makeRequestError = (name, message) => {
    const error = new Error(message);
    error.name = name;
    error.requestPath = path;
    error.requestMethod = method;
    return error;
  };
  const timeoutError = () => makeRequestError(
    "RequestTimeoutError",
    "The request timed out. The server may have completed this action; refresh your reporter desk before retrying."
  );
  let response;
  let result;
  try {
    response = await fetch(path, {
      method,
      cache: "no-store",
      ...(controller ? { signal: controller.signal } : {}),
      ...(body === undefined ? {} : {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      })
    });
  } catch {
    if (timeout !== null) clearTimeout(timeout);
    if (controller?.signal.aborted) {
      throw timeoutError();
    }
    throw makeRequestError(
      "RequestNetworkError",
      "The network request failed. Check your connection and try again."
    );
  }
  try {
    result = await response.json();
  } catch {
    if (controller?.signal.aborted) {
      throw timeoutError();
    }
    if (response.ok) {
      throw makeRequestError(
        "RequestResponseError",
        "The server response could not be read. The action may have completed; refresh your reporter desk before retrying."
      );
    }
    result = {};
  } finally {
    if (timeout !== null) clearTimeout(timeout);
  }
  if (response.status === 401) {
    window.location.replace("/auth?mode=login");
    throw new Error("Sign in to access your reporter account.");
  }
  if (!response.ok) throw new Error(result.error || "The request could not be completed.");
  return result;
}

function addField(form, labelText, name, type, value = "", fieldOptions = true) {
  const label = element("label", "reporter-field");
  const input = document.createElement("input");
  input.type = type;
  input.name = name;
  const config = typeof fieldOptions === "boolean" ? { required: fieldOptions } : fieldOptions;
  input.required = config.required !== false;
  label.append(fieldHeading(labelText, input.required));
  ["minLength", "maxLength", "min", "max", "step", "pattern", "autocomplete", "inputMode"].forEach((key) => {
    if (config[key] !== undefined) input[key] = config[key];
  });
  if (value !== null && value !== undefined) input.value = String(value);
  label.append(input);
  form.append(label);
  return input;
}

function addSelect(form, name, labelText, values, selected, placeholder) {
  const label = element("label", "reporter-field");
  const select = document.createElement("select");
  select.name = name;
  select.required = true;
  label.append(fieldHeading(labelText, true));
  const first = element("option", "", placeholder);
  first.value = "";
  first.disabled = true;
  first.selected = !selected;
  select.append(first);
  values.forEach((value) => {
    const option = element("option", "", value.label);
    option.value = String(value.id);
    option.selected = String(value.id) === String(selected);
    select.append(option);
  });
  label.append(select);
  form.append(label);
  return select;
}

function addSelectField(form, labelText, name, values, selected = "", placeholder = "Choose an option", required = true) {
  const label = element("label", "reporter-field");
  const select = document.createElement("select");
  select.name = name;
  select.required = required;
  label.append(fieldHeading(labelText, required));
  const first = element("option", "", placeholder);
  first.value = "";
  first.disabled = true;
  first.selected = !selected;
  select.append(first);
  values.forEach((value) => {
    const option = element("option", "", value.label);
    option.value = String(value.id);
    option.selected = String(value.id) === String(selected);
    select.append(option);
  });
  label.append(select);
  form.append(label);
  return select;
}

function addTextareaField(form, labelText, name, { required = false, minLength = 0, maxLength = 1000, rows = 3, value = "", placeholder = "" } = {}) {
  const label = element("label", "reporter-field reporter-field-full");
  label.append(fieldHeading(labelText, required));
  const textarea = document.createElement("textarea");
  textarea.name = name;
  textarea.required = required;
  textarea.minLength = minLength;
  textarea.maxLength = maxLength;
  textarea.rows = rows;
  textarea.value = value || "";
  textarea.placeholder = placeholder;
  label.append(textarea);
  form.append(label);
  return textarea;
}

function createReporterPhotoCropper(container) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/jpeg,image/png";
  input.required = true;
  input.setAttribute("aria-label", "Upload passport-size reporter photo");
  const label = element("label", "reporter-field reporter-field-full");
  label.append(fieldHeading("Profile photo (JPG or PNG)", true));
  label.append(input);
  container.append(label);

  const cropPanel = element("div", "reporter-photo-crop");
  cropPanel.hidden = true;
  const viewport = element("div", "reporter-photo-crop-viewport");
  viewport.setAttribute("aria-label", "Square crop preview of reporter photo");
  cropPanel.append(viewport);
  const controls = element("div", "reporter-photo-crop-controls");
  const rotate = element("button", "reporter-photo-crop-button", "Rotate 90°");
  rotate.type = "button";
  rotate.disabled = true;
  const reset = element("button", "reporter-photo-crop-button", "Reset crop");
  reset.type = "button";
  reset.disabled = true;
  controls.append(rotate, reset);
  cropPanel.append(controls);
  cropPanel.append(element(
    "small",
    "reporter-field-help",
    "Drag the photo to reposition it. Use the mouse wheel or pinch to zoom; rotate or reset if needed. The saved photo is square."
  ));
  container.append(cropPanel);

  const template = '<cropper-canvas background>' +
    '<cropper-image rotatable scalable skewable translatable></cropper-image>' +
    '<cropper-shade hidden></cropper-shade>' +
    '<cropper-handle action="select" plain></cropper-handle>' +
    '<cropper-selection initial-coverage="0.8" initial-aspect-ratio="1" aspect-ratio="1" movable resizable>' +
    '<cropper-grid role="grid" bordered covered></cropper-grid>' +
    '<cropper-crosshair centered></cropper-crosshair>' +
    '<cropper-handle action="move"></cropper-handle>' +
    '<cropper-handle action="n-resize"></cropper-handle>' +
    '<cropper-handle action="e-resize"></cropper-handle>' +
    '<cropper-handle action="s-resize"></cropper-handle>' +
    '<cropper-handle action="w-resize"></cropper-handle>' +
    '<cropper-handle action="ne-resize"></cropper-handle>' +
    '<cropper-handle action="nw-resize"></cropper-handle>' +
    '<cropper-handle action="se-resize"></cropper-handle>' +
    '<cropper-handle action="sw-resize"></cropper-handle>' +
    '</cropper-selection>' +
    '</cropper-canvas>';
  let sourceImage = null;
  let cropper = null;
  let cropperReady = false;
  let sourceUrl = "";
  const cropperOptions = { container: viewport, template };
  const initializeCropper = async (image) => {
    cropperReady = false;
    cropper = new Cropper(image, cropperOptions);
    const cropperImage = cropper.getCropperImage();
    const selection = cropper.getCropperSelection();
    if (!cropperImage || !selection) {
      throw new Error("The photo crop tool could not be initialized.");
    }
    await cropperImage.$ready();
    if (sourceImage !== image) return;
    selection.aspectRatio = 1;
    selection.initialAspectRatio = 1;
    cropperReady = true;
    input.setCustomValidity("");
    rotate.disabled = false;
    reset.disabled = false;
  };
  const clearCropper = () => {
    cropper?.destroy();
    cropper = null;
    cropperReady = false;
    rotate.disabled = true;
    reset.disabled = true;
  };
  rotate.addEventListener("click", () => {
    cropper?.getCropperImage()?.$rotate("90deg");
  });
  reset.addEventListener("click", async () => {
    if (!sourceImage) return;
    clearCropper();
    try {
      await initializeCropper(sourceImage);
    } catch (error) {
      input.setCustomValidity(error.message);
      input.reportValidity();
    }
  });
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    clearCropper();
    if (sourceImage?.parentElement === viewport) sourceImage.remove();
    if (sourceUrl) URL.revokeObjectURL(sourceUrl);
    sourceUrl = "";
    sourceImage = null;
    if (!file) {
      cropPanel.hidden = true;
      return;
    }
    if (!["image/jpeg", "image/png"].includes(file.type) || file.size > 5 * 1024 * 1024) {
      input.setCustomValidity("Choose a JPG or PNG photo no larger than 5 MB.");
      input.reportValidity();
      input.value = "";
      cropPanel.hidden = true;
      return;
    }
    input.setCustomValidity("");
    sourceUrl = URL.createObjectURL(file);
    const selectedImage = new Image();
    sourceImage = selectedImage;
    selectedImage.onload = () => {
      if (sourceImage !== selectedImage) return;
      cropPanel.hidden = false;
      viewport.append(selectedImage);
      initializeCropper(selectedImage).catch((error) => {
        if (sourceImage !== selectedImage) return;
        clearCropper();
        input.setCustomValidity(error.message || "The selected photo could not be prepared for cropping.");
        input.reportValidity();
      });
    };
    selectedImage.onerror = () => {
      if (sourceImage !== selectedImage) return;
      input.setCustomValidity("The selected photo could not be read.");
      input.reportValidity();
      input.value = "";
      cropPanel.hidden = true;
      URL.revokeObjectURL(sourceUrl);
      sourceUrl = "";
      sourceImage = null;
    };
    selectedImage.src = sourceUrl;
  });
  return {
    input,
    async file() {
      if (!sourceImage || !cropperReady || !cropper) {
        throw new Error("Wait for the photo crop preview to finish loading, then submit again.");
      }
      const selection = cropper.getCropperSelection();
      if (!selection) throw new Error("The photo crop selection is unavailable. Select the photo again.");
      const exportCanvas = await selection.$toCanvas({ width: 512, height: 512 });
      return new Promise((resolve, reject) => {
        exportCanvas.toBlob((blob) => {
          if (!blob) {
            reject(new Error("The cropped photo could not be prepared."));
            return;
          }
          resolve(new File([blob], "reporter-photo.jpg", { type: "image/jpeg" }));
        }, "image/jpeg", 0.9);
      });
    },
    dispose() {
      clearCropper();
      if (sourceUrl) URL.revokeObjectURL(sourceUrl);
      sourceUrl = "";
      if (sourceImage?.parentElement === viewport) sourceImage.remove();
      sourceImage = null;
    }
  };
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name || "the selected document"}.`));
    reader.onload = () => {
      const result = String(reader.result || "");
      const separator = result.indexOf(",");
      if (separator < 0) {
        reject(new Error(`Could not encode ${file.name || "the selected document"}.`));
        return;
      }
      resolve(result.slice(separator + 1));
    };
    reader.readAsDataURL(file);
  });
}

async function allSettledBatches(items, batchSize, operation) {
  const results = [];
  for (let offset = 0; offset < items.length; offset += batchSize) {
    const batch = items.slice(offset, offset + batchSize);
    results.push(...await Promise.allSettled(batch.map(operation)));
  }
  return results;
}

function renderApplicationForm(action, existing = null) {
  const resubmitting = action === "resubmit";
  if (resubmitting) {
    if (existing?.status === "needs_information") {
      renderTargetedReporterResubmission(existing);
      return;
    }
    applicationPanel.replaceChildren(
      element("h2", "", "Application already submitted"),
      element("p", "reporter-card-copy", "You can only edit fields an administrator has specifically requested.")
    );
    applicationPanel.hidden = false;
    return;
  }
  applicationPanel.replaceChildren();
  applicationPanel.hidden = false;
  const draftStatus = element(
    "p",
    "reporter-draft-status",
    existing
      ? "Your application draft was restored. Changes save automatically to your account."
      : "Your draft saves automatically to your account. Documents upload privately after you confirm processing consent."
  );
  draftStatus.setAttribute("aria-live", "polite");
  const clearDraftButton = element("button", "reporter-button secondary", "Clear saved draft");
  clearDraftButton.type = "button";
  clearDraftButton.hidden = !existing;
  applicationPanel.append(
    element("h2", "", "Reporter application"),
    element("p", "reporter-card-copy", "Share your details, preferred reporting area and required documents. Your application is reviewed separately; your account remains a subscriber until onboarding is complete."),
    draftStatus,
    clearDraftButton
  );

  const form = element("form", "reporter-form-grid");
  form.noValidate = true;
  const applicationFiles = new Map();
  const persistedDocuments = new Map();
  const pendingDraftUploads = new Map();
  const replacedDraftDocuments = new Map();
  let draftSaveQueue = Promise.resolve();
  let draftSaveTimer = null;
  let draftRevision = 0;
  let isClearingDraft = false;
  clearDraftButton.addEventListener("click", async () => {
    const confirmed = await openReporterConfirmation(
      "Clear saved application draft?",
      "This removes saved details and uploaded draft documents. Submitted applications are not changed.",
      "Clear draft"
    );
    if (!confirmed) return;
    clearDraftButton.disabled = true;
    isClearingDraft = true;
    clearTimeout(draftSaveTimer);
    draftRevision += 1;
    const formControls = [...form.querySelectorAll("input, select, textarea, button")];
    formControls.forEach((control) => { control.disabled = true; });
    try {
      await Promise.all([...pendingDraftUploads.values()].map(({ promise }) => promise.catch(() => {})));
      await draftSaveQueue.catch(() => {});
      const result = await request("/api/reporter/application-draft", "DELETE");
      showMessage(
        result.data?.cleanup_warnings?.length
          ? "Your saved draft was cleared. Any remaining uploaded files were queued for secure cleanup."
          : "Your saved application draft was cleared.",
        true
      );
      await loadReporterDesk();
    } catch (error) {
      isClearingDraft = false;
      formControls.forEach((control) => { control.disabled = false; });
      showMessage(error.message);
    } finally {
      clearDraftButton.disabled = false;
    }
  });
  (existing?.documents || []).forEach((document) => {
    applicationFiles.set(document.document_type, document);
    persistedDocuments.set(document.document_type, document);
  });
  let cropper = null;
  let activeStep = Number.isSafeInteger(existing?.current_step)
    ? Math.max(0, Math.min(existing.current_step, 3))
    : 0;
  const steps = [];
  let updateSteps = () => {};
  const progress = element("ol", "reporter-form-progress");
  const stepContainers = element("div", "reporter-form-steps");
  const navigation = element("div", "reporter-form-navigation");
  const backButton = element("button", "reporter-button secondary", "Back");
  backButton.type = "button";
  const nextButton = element("button", "reporter-button", "Next");
  nextButton.type = "button";
  const submit = element("button", "reporter-button", "Review and submit application");
  submit.type = "submit";
  navigation.append(backButton, nextButton, submit);

  const addStep = (title, helpText) => {
    const index = steps.length;
    const step = document.createElement("fieldset");
    step.className = "reporter-form-step reporter-form-grid";
    step.hidden = true;
    const legend = element("legend", "", `${index + 1}. ${title}`);
    step.append(legend);
    if (helpText) step.append(element("p", "reporter-card-copy reporter-field-full", helpText));
    steps.push(step);
    stepContainers.append(step);
    const indicator = document.createElement("li");
    const indicatorButton = element("button", "reporter-progress-button");
    indicatorButton.type = "button";
    indicatorButton.setAttribute("aria-label", `Go to step ${index + 1}: ${title}`);
    indicatorButton.append(element("span", "", String(index + 1)), element("strong", "", title));
    indicator.append(indicatorButton);
    indicatorButton.addEventListener("click", () => {
      if (index > activeStep) {
        if (!validateCurrentStep()) return;
      }
      activeStep = index;
      updateSteps();
      const heading = steps[index].querySelector("legend");
      heading?.setAttribute("tabindex", "-1");
      heading?.focus();
      applicationPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    progress.append(indicator);
    return step;
  };
  const requestedFields = new Map((existing?.review_requests || []).map((item) => [item.field, item]));
  const highlightRequestedField = (fieldName, control) => {
    const request = requestedFields.get(fieldName);
    if (!request || !control) return;
    const field = control.matches(".reporter-preferred-locations")
      ? control
      : control.closest(".reporter-field") || control.closest("label") || control.parentElement;
    if (!field) return;
    if ("required" in control && request.kind !== "other") {
      control.required = true;
      updateFieldHeading(control);
    }
    field.classList.add("reporter-review-requested");
    const instruction = element(
      "small",
      "reporter-review-request-inline",
      `${request.kind === "reupload" ? "Reupload requested" : request.kind === "other" ? "Action requested" : "Correction requested"}: ${request.instruction}`
    );
    field.append(instruction);
  };

  let bankAccountConfirmationRequired;
  let validateAccountNumber;
  let returnToBankAccountConfirmation;
  let validateApplicationSteps;

  {
    const profileStep = addStep("Personal details", "Confirm your account details and provide the information needed to contact you safely.");
    const accountSummary = element("div", "reporter-account-summary reporter-field-full");
    accountSummary.append(
      dataItem("Name", identity.full_name || identity.name || "—"),
      dataItem("Email address", identity.email || "—")
    );
    profileStep.append(accountSummary);
    profileStep.append(element("p", "reporter-required-hint reporter-field-full", "Fields marked * are required."));
    const savedMobile = String(existing?.private_details?.mobile_number || "").replace(/\D/g, "").slice(-10);
    const mobileNumber = addField(profileStep, "Primary mobile number", "mobile_number", "tel", savedMobile, { minLength: 10, maxLength: 10, pattern: "[0-9]{10}", inputMode: "numeric", autocomplete: "tel" });
    mobileNumber.closest(".reporter-field").append(element("small", "reporter-field-help", "Enter the 10-digit number for this application. It must be able to receive SMS OTP; it does not need to match a previously registered account phone."));
    highlightRequestedField("mobile_number", mobileNumber);
    const dateOfBirth = addField(profileStep, "Date of birth", "date_of_birth", "date", existing?.private_details?.date_of_birth || "", { max: reporterTodayValue(), autocomplete: "bday" });
    dateOfBirth.closest(".reporter-field").append(element("small", "reporter-field-help", "Applicants must be at least 18 years old."));
    highlightRequestedField("date_of_birth", dateOfBirth);
    const emergencyName = addField(profileStep, "Emergency contact full name", "emergency_contact_name", "text", existing?.private_details?.emergency_contact_name, { minLength: 2, maxLength: 120, autocomplete: "name" });
    highlightRequestedField("emergency_contact_name", emergencyName);
    const emergencyRelationship = addField(profileStep, "Relationship to you", "emergency_contact_relationship", "text", existing?.private_details?.emergency_contact_relationship, { minLength: 2, maxLength: 80 });
    highlightRequestedField("emergency_contact_relationship", emergencyRelationship);
    const savedEmergencyPhone = String(existing?.private_details?.emergency_contact_phone || "").replace(/\D/g, "").slice(-10);
    const emergencyPhone = addField(profileStep, "Emergency contact mobile number", "emergency_contact_phone", "tel", savedEmergencyPhone, { minLength: 10, maxLength: 10, pattern: "[0-9]{10}", inputMode: "numeric", autocomplete: "tel" });
    emergencyPhone.closest(".reporter-field").append(element("small", "reporter-field-help", "Enter 10 digits without spaces or a country code."));
    highlightRequestedField("emergency_contact_phone", emergencyPhone);
    const fatherFirstName = addField(profileStep, "Father's first name", "father_first_name", "text", existing?.private_details?.father_first_name, { minLength: 1, maxLength: 80, autocomplete: "given-name" });
    highlightRequestedField("father_first_name", fatherFirstName);
    const fatherLastName = addField(profileStep, "Father's last name", "father_last_name", "text", existing?.private_details?.father_last_name, { minLength: 1, maxLength: 80, autocomplete: "family-name" });
    highlightRequestedField("father_last_name", fatherLastName);
    profileStep.append(element("h3", "reporter-section-title reporter-field-full", "Permanent address"));
    const permanentAddressLine1 = addField(profileStep, "Building and street", "permanent_address_line1", "text", existing?.private_details?.permanent_address_line1, { minLength: 2, maxLength: 160, autocomplete: "address-line1" });
    highlightRequestedField("permanent_address_line1", permanentAddressLine1);
    const permanentAddressLine2 = addField(profileStep, "Area or locality (optional)", "permanent_address_line2", "text", existing?.private_details?.permanent_address_line2, { required: false, minLength: 2, maxLength: 160, autocomplete: "address-line2" });
    highlightRequestedField("permanent_address_line2", permanentAddressLine2);
    const permanentAddressCity = addField(profileStep, "City, town or village", "permanent_address_city", "text", existing?.private_details?.permanent_address_city, { minLength: 2, maxLength: 100, autocomplete: "address-level2" });
    highlightRequestedField("permanent_address_city", permanentAddressCity);
    const permanentAddressDistrict = addField(profileStep, "District", "permanent_address_district", "text", existing?.private_details?.permanent_address_district, { minLength: 2, maxLength: 100 });
    highlightRequestedField("permanent_address_district", permanentAddressDistrict);
    const permanentAddressState = addField(profileStep, "State", "permanent_address_state", "text", existing?.private_details?.permanent_address_state, { minLength: 2, maxLength: 100, autocomplete: "address-level1" });
    highlightRequestedField("permanent_address_state", permanentAddressState);
    const permanentAddressPostalCode = addField(profileStep, "PIN code", "permanent_address_postal_code", "text", existing?.private_details?.permanent_address_postal_code, { minLength: 6, maxLength: 6, autocomplete: "postal-code" });
    permanentAddressPostalCode.inputMode = "numeric";
    permanentAddressPostalCode.pattern = "[0-9]{6}";
    highlightRequestedField("permanent_address_postal_code", permanentAddressPostalCode);
    addSelectField(profileStep, "Blood group", "blood_group", [
      ...["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"].map((value) => ({ id: value, label: value })),
      { id: "Prefer not to say", label: "Prefer not to say" }
    ], existing?.private_details?.blood_group || "Prefer not to say", "Choose blood group");
    highlightRequestedField("blood_group", profileStep.querySelector('[name="blood_group"]'));
    const preferredLanguage = addField(profileStep, "Preferred language", "preferred_language", "text", existing?.private_details?.preferred_language, { required: false, maxLength: 80 });
    highlightRequestedField("preferred_language", preferredLanguage);
    const experienceYears = addField(profileStep, "Relevant experience (years)", "experience_years", "number", existing?.private_details?.experience_years, { min: 0, max: 80, step: 0.5 });
    highlightRequestedField("experience_years", experienceYears);
    addTextareaField(profileStep, "Journalism or community reporting experience", "experience_summary", { maxLength: 2000, value: existing?.private_details?.experience_summary });
    highlightRequestedField("experience_summary", profileStep.querySelector('[name="experience_summary"]'));

    const areaStep = addStep("Reporting area", "Choose an active State, District and coverage area. Your selection is reviewed before any assignment is made.");
    const states = (options.states || []).map((state) => ({ id: state.id, label: `${state.state_name} (${state.state_code})` }));
    const stateSelect = addSelectField(areaStep, "State", "state_id", states, existing?.state?.id || existing?.state_id || "", "Choose a state");
    highlightRequestedField("state_id", stateSelect);
    const existingRtoId = existing?.rto?.id || existing?.rto_office_id || "";
    const existingRto = (options.rtos || []).find((rto) => String(rto.id) === String(existingRtoId));
    const rtoSelect = addSelectField(areaStep, "District", "rto_office_id", [], existingRtoId, "Choose a state first");
    highlightRequestedField("rto_office_id", rtoSelect);
    rtoSelect.disabled = true;
    const existingCoverageAreaId = existing?.private_details?.coverage_area_id || "";
    const coverageAreaSelect = addSelectField(areaStep, "Coverage Area", "coverage_area_id", [], existingCoverageAreaId, "Choose a District first");
    highlightRequestedField("coverage_area_id", coverageAreaSelect);
    coverageAreaSelect.disabled = true;
    const preferredLocations = element("div", "reporter-preferred-locations reporter-field-full");
    preferredLocations.append(
      element("span", "", "Preferred locations (optional)"),
      element("small", "reporter-field-help", "Add any neighborhoods, towns, or other areas where you would prefer to work. These are a request for review.")
    );
    const preferredLocationFields = element("div", "reporter-preferred-location-fields");
    preferredLocations.append(preferredLocationFields);
    highlightRequestedField("coverage_localities", preferredLocations);
    const validatePreferredLocations = () => {
      const fields = [...preferredLocationFields.querySelectorAll("input")];
      const totalLength = fields.map((field) => field.value.trim()).filter(Boolean).join("\n").length;
      const valid = totalLength === 0 || (totalLength >= 2 && totalLength <= 1000);
      fields.forEach((field) => field.setCustomValidity(valid ? "" : "Enter at least two characters, and keep preferred locations within 1000 characters total."));
      return valid;
    };
    const addPreferredLocation = (value = "") => {
      const row = element("div", "reporter-preferred-location-row");
      const input = document.createElement("input");
      input.type = "text";
      input.name = "preferred_location";
      input.maxLength = 160;
      input.value = value;
      input.placeholder = "Enter a preferred location";
      input.setAttribute("aria-label", "Preferred location");
      input.required = ["correction", "reupload"].includes(requestedFields.get("coverage_localities")?.kind);
      input.addEventListener("input", () => {
        validatePreferredLocations();
        scheduleDraftSave();
      });
      const remove = element("button", "reporter-button secondary reporter-preferred-location-remove", "Remove");
      remove.type = "button";
      remove.setAttribute("aria-label", "Remove preferred location");
      remove.addEventListener("click", () => {
        if (preferredLocationFields.children.length === 1) input.value = "";
        else row.remove();
        validatePreferredLocations();
        scheduleDraftSave();
      });
      row.append(input, remove);
      preferredLocationFields.append(row);
      if (form.isConnected) attachReporterLiveValidation(row);
      validatePreferredLocations();
    };
    (existing?.private_details?.coverage_localities || "")
      .split(/\r?\n/)
      .map((location) => location.trim())
      .filter(Boolean)
      .forEach(addPreferredLocation);
    if (!preferredLocationFields.children.length) addPreferredLocation();
    const addPreferredLocationButton = element("button", "reporter-button secondary reporter-preferred-location-add", "Add another location");
    addPreferredLocationButton.type = "button";
    addPreferredLocationButton.addEventListener("click", () => addPreferredLocation());
    preferredLocations.append(addPreferredLocationButton);
    areaStep.append(preferredLocations);
    const preferredLocationHint = element(
      "p",
      "reporter-card-copy reporter-field-full",
      "The coverage area is your requested location. Preferred locations are optional preferences, not approved assignments."
    );
    areaStep.append(preferredLocationHint);
    areaStep.append(element(
      "p",
      "reporter-card-copy reporter-category-note reporter-field-full",
      "Your Reporter position is assigned by the review team after your application is reviewed."
    ));
    const refreshCoverageAreas = (rtoOfficeId = "", selectedCoverageAreaId = "") => {
      const selectedDistrict = (options.rtos || []).find((district) =>
        String(district.id) === String(rtoOfficeId)
      );
      const eligibleCoverageAreas = (options.coverage_areas || []).filter((coverageArea) =>
        String(coverageArea.district_id) === String(selectedDistrict?.district_id)
      );
      coverageAreaSelect.replaceChildren();
      const placeholder = element(
        "option",
        "",
        eligibleCoverageAreas.length ? "Choose a Coverage Area" : "No active Coverage Areas for this District"
      );
      placeholder.value = "";
      placeholder.disabled = true;
      placeholder.selected = true;
      coverageAreaSelect.append(placeholder);
      eligibleCoverageAreas.forEach((coverageArea) => {
        const option = element("option", "", coverageArea.path || coverageArea.name);
        option.value = String(coverageArea.id);
        option.selected = String(coverageArea.id) === String(selectedCoverageAreaId);
        coverageAreaSelect.append(option);
      });
      coverageAreaSelect.disabled = !selectedDistrict;
    };
    const refreshDistricts = (selectedDistrictId = "") => {
      const eligibleDistricts = (options.rtos || []).filter((district) =>
        String(district.state_id) === stateSelect.value
      );
      rtoSelect.replaceChildren();
      const placeholder = element("option", "", eligibleDistricts.length ? "Choose a District" : "No active Districts for this State");
      placeholder.value = "";
      placeholder.disabled = true;
      placeholder.selected = true;
      rtoSelect.append(placeholder);
      eligibleDistricts.forEach((district) => {
        const option = element("option", "", reporterDistrictLabel(district));
        option.value = String(district.id);
        option.selected = String(district.id) === String(selectedDistrictId);
        rtoSelect.append(option);
      });
      rtoSelect.disabled = eligibleDistricts.length === 0;
      refreshCoverageAreas(rtoSelect.value, existingCoverageAreaId);
    };
    rtoSelect.addEventListener("change", () => refreshCoverageAreas(rtoSelect.value));
    stateSelect.addEventListener("change", () => refreshDistricts());
    if (stateSelect.value) refreshDistricts(existingRto?.id || "");

    const documentsStep = addStep("Documents & bank details", "Upload clear, readable documents. They are stored privately and are visible only to authorized reviewers.");
    const privacyNote = element("p", "reporter-sensitive-data-note reporter-field-full",
      "Aadhaar: upload both sides of a MASKED Aadhaar only. Hide the first 8 digits so only the last 4 are visible on both sides. Never upload an unmasked Aadhaar copy. Avoid uploading unrelated personal documents.");
    documentsStep.append(privacyNote);
    const photoGroup = element("div", "reporter-field-full");
    cropper = createReporterPhotoCropper(photoGroup);
    const photoStatus = element("small", "reporter-file-status");
    photoStatus.setAttribute("aria-live", "polite");
    photoStatus.textContent = applicationFiles.has("profile_photo")
      ? "Current profile photo on file."
      : "No profile photo selected.";
    photoGroup.append(photoStatus);
    if (!resubmitting) {
      const removePhoto = element("button", "reporter-button secondary", "Remove selected photo");
      removePhoto.type = "button";
      removePhoto.hidden = !applicationFiles.has("profile_photo");
      removePhoto.addEventListener("click", async () => {
        const persisted = persistedDocuments.get("profile_photo");
        removePhoto.disabled = true;
        try {
          if (persisted?.storage_path) {
            await request("/api/reporter/application-documents", "DELETE", {
              storage_path: persisted.storage_path,
              reason: "upload_abandoned"
            });
          }
          applicationFiles.delete("profile_photo");
          persistedDocuments.delete("profile_photo");
          cropper.input.value = "";
          cropper.input.required = true;
          updateFieldHeading(cropper.input);
          photoStatus.textContent = "No profile photo selected.";
          removePhoto.hidden = true;
          await saveDraftNow();
        } catch (error) {
          showMessage(error.message);
        } finally {
          removePhoto.disabled = false;
        }
      });
      photoGroup.append(removePhoto);
      cropper.input.addEventListener("change", () => {
        if (cropper.input.files?.[0]) removePhoto.hidden = false;
      });
    }
    cropper.input.addEventListener("change", () => {
      const file = cropper.input.files?.[0];
      if (file) {
        applicationFiles.set("profile_photo", file);
        photoStatus.textContent = `Selected: ${file.name} (${Math.ceil(file.size / 1024)} KB)`;
        scheduleDraftSave();
        if (!resubmitting && form.querySelector('[name="document_processing_consent"]').checked) {
          saveDraftPhoto(file).catch((error) => {
            draftStatus.textContent = `Draft photo could not be saved: ${error.message}`;
            showMessage(error.message);
          });
        }
      } else {
        const savedDocument = persistedDocuments.get("profile_photo");
        if (savedDocument) applicationFiles.set("profile_photo", savedDocument);
        else applicationFiles.delete("profile_photo");
      }
    });
    cropper.input.required = resubmitting
      ? requestedFields.get("profile_photo")?.kind === "reupload"
      : !applicationFiles.has("profile_photo");
    updateFieldHeading(cropper.input, "Profile photo (JPG or PNG)");
    if (applicationFiles.has("profile_photo")
        && requestedFields.get("profile_photo")?.kind !== "reupload") {
      photoGroup.append(element("small", "reporter-field-help", "Your current profile photo is already on file; no new upload is needed."));
    }
    highlightRequestedField("profile_photo", cropper.input);
    documentsStep.append(photoGroup);
    const addDocumentInput = (type, labelText, helpText) => {
      const label = element("label", "reporter-field reporter-field-full");
      const input = document.createElement("input");
      input.type = "file";
      input.dataset.documentType = type;
      input.accept = "image/jpeg,image/png,application/pdf,.jpg,.jpeg,.png,.pdf";
      input.required = resubmitting
        ? requestedFields.get(type)?.kind === "reupload"
        : !applicationFiles.has(type);
      label.append(fieldHeading(labelText, input.required));
      const fileStatus = element("small", "reporter-file-status");
      fileStatus.setAttribute("aria-live", "polite");
      fileStatus.textContent = applicationFiles.has(type)
        ? "Current document on file. Choose a replacement if needed."
        : "No document selected.";
      label.append(fileStatus);
      if (!resubmitting) {
        const removeDocument = element("button", "reporter-button secondary", "Remove selected document");
        removeDocument.type = "button";
        removeDocument.hidden = !applicationFiles.has(type);
        removeDocument.addEventListener("click", async () => {
          const persisted = persistedDocuments.get(type);
          removeDocument.disabled = true;
          try {
            if (persisted?.storage_path) {
              await request("/api/reporter/application-documents", "DELETE", {
                storage_path: persisted.storage_path,
                reason: "upload_abandoned"
              });
            }
            applicationFiles.delete(type);
            persistedDocuments.delete(type);
            input.value = "";
            input.required = true;
            updateFieldHeading(input);
            fileStatus.textContent = "No document selected.";
            removeDocument.hidden = true;
            await saveDraftNow();
          } catch (error) {
            showMessage(error.message);
          } finally {
            removeDocument.disabled = false;
          }
        });
        label.append(removeDocument);
        input.addEventListener("change", () => {
          if (input.files?.[0]) removeDocument.hidden = false;
        });
      }
      input.addEventListener("change", () => {
        const file = input.files?.[0];
        if (!file) return;
        if (file.size > 5 * 1024 * 1024) {
          input.setCustomValidity("Choose a JPG, PNG or PDF document no larger than 5 MB.");
          input.reportValidity();
          input.value = "";
          return;
        }
        input.setCustomValidity("");
        applicationFiles.set(type, file);
        fileStatus.textContent = `Selected: ${file.name} (${Math.ceil(file.size / 1024)} KB)`;
        if (!resubmitting && form.querySelector('[name="document_processing_consent"]').checked) {
          uploadDraftDocument(type, file).catch((error) => {
            draftStatus.textContent = `Draft document could not be saved: ${error.message}`;
            showMessage(error.message);
          });
        }
      });
      label.append(input, element("small", "reporter-field-help", helpText));
      if (applicationFiles.has(type) && requestedFields.get(type)?.kind !== "reupload") {
        label.append(element("small", "reporter-field-help", "This document is already on file; no new upload is needed."));
      }
      highlightRequestedField(type, input);
      documentsStep.append(label);
    };
    addDocumentInput("aadhaar_front", "Masked Aadhaar front", "Upload the front side with only the last four Aadhaar digits visible · JPG, PNG or PDF · maximum 5 MB");
    addDocumentInput("aadhaar_back", "Masked Aadhaar back", "Upload the back side; mask any Aadhaar number so only the last four digits are visible · JPG, PNG or PDF · maximum 5 MB");
    const maskedAadhaarCheck = document.createElement("label");
    maskedAadhaarCheck.className = "reporter-check reporter-field-full";
    const maskedAadhaarConfirmed = document.createElement("input");
    maskedAadhaarConfirmed.type = "checkbox";
    maskedAadhaarConfirmed.name = "masked_aadhaar_confirmed";
    maskedAadhaarConfirmed.required = true;
    maskedAadhaarConfirmed.checked = existing?.private_details?.masked_aadhaar_confirmed === true;
    maskedAadhaarCheck.append(maskedAadhaarConfirmed, fieldHeading("I confirm both Aadhaar sides are masked, with only the last four digits visible.", true));
    documentsStep.append(maskedAadhaarCheck);
    const privacyConsent = document.createElement("label");
    privacyConsent.className = "reporter-check reporter-field-full";
    const privacyConsentInput = document.createElement("input");
    privacyConsentInput.type = "checkbox";
    privacyConsentInput.name = "document_processing_consent";
    privacyConsentInput.required = true;
    privacyConsentInput.checked = existing?.private_details?.document_processing_consent === true;
    privacyConsent.append(
      privacyConsentInput,
      fieldHeading("I consent to Chowk securely storing and using these documents only for application review, identity verification and newsroom onboarding. Authorized reviewers may access them.", true)
    );
    documentsStep.append(privacyConsent);
    addDocumentInput("pan_card", "PAN card", "JPG, PNG or PDF · maximum 5 MB");
    const bankAccountHolder = addField(documentsStep, "Bank account holder name", "bank_account_holder", "text", existing?.private_details?.bank_account_holder || identity.full_name || identity.name, { minLength: 2, maxLength: 120, autocomplete: "name" });
    highlightRequestedField("bank_account_holder", bankAccountHolder);
    const bankName = addField(documentsStep, "Bank name", "bank_name", "text", existing?.private_details?.bank_name || "", { minLength: 2, maxLength: 160, autocomplete: "organization" });
    highlightRequestedField("bank_name", bankName);
    const accountNumber = addField(documentsStep, "Bank account number", "bank_account_number", "text", existing?.private_details?.bank_account_number || "", { minLength: 6, maxLength: 24, autocomplete: "off" });
    highlightRequestedField("bank_account_number", accountNumber);
    accountNumber.inputMode = "numeric";
    accountNumber.pattern = "[0-9 ]{6,29}";
    const accountNumberConfirm = addField(documentsStep, "Confirm bank account number", "bank_account_number_confirm", "text", existing?.private_details?.bank_account_number || "", { minLength: 6, maxLength: 24, autocomplete: "off" });
    accountNumberConfirm.inputMode = "numeric";
    accountNumberConfirm.pattern = "[0-9 ]{6,29}";
    bankAccountConfirmationRequired = () =>
      !resubmitting || requestedFields.has("bank_account_number");
    validateAccountNumber = () => {
      const matches = accountNumber.value.replace(/\s/g, "") === accountNumberConfirm.value.replace(/\s/g, "");
      const bankStepIsActive = steps[activeStep]?.contains(accountNumberConfirm) === true;
      accountNumberConfirm.setCustomValidity(
        bankStepIsActive && bankAccountConfirmationRequired() && !matches
          ? "Bank account numbers do not match."
          : ""
      );
      return matches;
    };
    accountNumber.addEventListener("input", validateAccountNumber);
    accountNumberConfirm.addEventListener("input", validateAccountNumber);
    validateAccountNumber();
    const ifsc = addField(documentsStep, "IFSC code", "bank_ifsc", "text", "", { minLength: 11, maxLength: 11, autocomplete: "off" });
    ifsc.value = existing?.private_details?.bank_ifsc || "";
    ifsc.pattern = "[A-Za-z]{4}0[A-Za-z0-9]{6}";
    highlightRequestedField("bank_ifsc", ifsc);
    ifsc.addEventListener("input", () => { ifsc.value = ifsc.value.toUpperCase(); });
    addDocumentInput("bank_proof", "Cancelled cheque / bank proof", "Upload a cancelled cheque or bank passbook first page showing the account holder, account number and IFSC · JPG, PNG or PDF · maximum 5 MB");

    const reviewStep = addStep("Review & submit", "Check your application details before sending them for admin review.");
    const declaration = document.createElement("label");
    declaration.className = "reporter-check reporter-field-full";
    const confirmed = document.createElement("input");
    confirmed.type = "checkbox";
    confirmed.name = "details_confirmed";
    confirmed.required = true;
    declaration.append(confirmed, fieldHeading("I confirm that my application details and submitted documents are accurate and belong to me.", true));
    reviewStep.append(declaration);

    if (resubmitting && existing?.review_note) {
      const note = element("p", "reporter-review-note reporter-field-full", `Admin requested an update: ${existing.review_note}`);
      profileStep.prepend(note);
    }
    if (resubmitting && requestedFields.size) {
      const requestedNames = new Set(requestedFields.keys());
      const visibleNames = new Set(requestedNames);
      if (requestedNames.has("state_id") || requestedNames.has("rto_office_id")) {
        visibleNames.add("state_id");
        visibleNames.add("rto_office_id");
        visibleNames.add("coverage_area_id");
      }

      steps.forEach((step) => {
        [...step.querySelectorAll("input[name], select[name], textarea[name]")].forEach((control) => {
          const name = control.name === "preferred_location"
            ? "coverage_localities"
            : control.name === "bank_account_number_confirm"
              ? "bank_account_number"
              : control.name;
          const visible = name === "details_confirmed" || visibleNames.has(name);
          const field = control === cropper.input
            ? photoGroup
            : name === "coverage_localities"
              ? preferredLocations
              : control.closest(".reporter-field")
                || control.closest(".reporter-check")
                || control.closest("label")
                || control.parentElement;
          if (field && name !== "details_confirmed") field.hidden = !visible;
          if (!visible) {
            control.required = false;
            control.disabled = true;
          }
        });
      });

      profileStep.querySelector(".reporter-account-summary")?.setAttribute("hidden", "");
      documentsStep.querySelector(".reporter-sensitive-data-note")?.toggleAttribute(
        "hidden",
        !requestedNames.has("aadhaar_front") && !requestedNames.has("aadhaar_back")
      );
      const visibleSteps = steps.filter((step) =>
        step === reviewStep || [...step.querySelectorAll("input, select, textarea")]
          .some((control) => !control.disabled && control.name !== "details_confirmed")
      );
      steps.splice(0, steps.length, ...visibleSteps);
      progress.replaceChildren(...visibleSteps.map((step, index) => {
        const indicator = document.createElement("li");
        indicator.append(element("span", "", String(index + 1)), element("strong", "", step.querySelector("legend")?.textContent.replace(/^\d+\.\s*/, "") || "Update"));
        return indicator;
      }));
      activeStep = 0;
      nextButton.textContent = "Review update";
      submit.textContent = "Confirm and resubmit";
      reviewStep.querySelector(".reporter-card-copy")?.replaceWith(
        element("p", "reporter-card-copy reporter-field-full", "Review only the information requested by the admin. Your other details and documents will remain on file.")
      );
      if (!requestedNames.has("masked_aadhaar_confirmed")) maskedAadhaarCheck.hidden = true;
      if (!requestedNames.has("document_processing_consent")) privacyConsent.hidden = true;
    }
    updateSteps = () => {
      steps.forEach((step, index) => {
        step.hidden = index !== activeStep;
        progress.children[index].classList.toggle("is-active", index === activeStep);
        progress.children[index].classList.toggle("is-complete", index < activeStep);
        progress.children[index].setAttribute("aria-current", index === activeStep ? "step" : "false");
        const progressButton = progress.children[index].querySelector("button");
        if (progressButton) progressButton.setAttribute("aria-current", index === activeStep ? "step" : "false");
      });
      const bankStepIsActive = steps[activeStep]?.contains(accountNumberConfirm) === true;
      const bankFieldsRequired = bankStepIsActive && bankAccountConfirmationRequired();
      accountNumber.required = bankFieldsRequired;
      accountNumberConfirm.required = bankFieldsRequired;
      validateAccountNumber();
      backButton.hidden = activeStep === 0;
      nextButton.hidden = activeStep === steps.length - 1;
      submit.hidden = activeStep !== steps.length - 1;
    };
    returnToBankAccountConfirmation = () => {
      summary.hidden = true;
      const stepIndex = steps.findIndex((step) => step.contains(accountNumberConfirm));
      if (stepIndex >= 0) {
        activeStep = stepIndex;
        updateSteps();
        accountNumberConfirm.setCustomValidity("Bank account numbers do not match.");
        accountNumberConfirm.focus();
        accountNumberConfirm.reportValidity();
      }
      showMessage("Bank account numbers do not match. Re-enter both numbers and try again.");
      applicationPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    const validateCurrentStep = () => {
      if (steps[activeStep].contains(accountNumberConfirm)
          && bankAccountConfirmationRequired()
          && !validateAccountNumber()) {
        accountNumberConfirm.reportValidity();
        return false;
      }
      const invalidField = [...steps[activeStep].querySelectorAll("input, select, textarea")]
        .find((field) => !field.checkValidity());
      if (invalidField) invalidField.reportValidity();
      return !invalidField;
    };
    validateApplicationSteps = () => {
      const bankFieldsRequired = bankAccountConfirmationRequired();
      accountNumber.required = bankFieldsRequired;
      accountNumberConfirm.required = bankFieldsRequired;
      for (let index = 0; index < steps.length; index += 1) {
        const invalidField = [...steps[index].querySelectorAll("input, select, textarea")]
          .find((field) => !field.disabled && !field.checkValidity());
        if (invalidField) {
          summary.hidden = true;
          activeStep = index;
          updateSteps();
          invalidField.reportValidity();
          applicationPanel.scrollIntoView({ behavior: "smooth", block: "start" });
          return false;
        }
      }
      updateSteps();
      return true;
    };
    nextButton.addEventListener("click", async () => {
      if (!validateCurrentStep()) return;
      nextButton.disabled = true;
      try {
        if (activeStep === 2) await persistDraftDocuments();
        activeStep = Math.min(activeStep + 1, steps.length - 1);
        updateSteps();
        await saveDraftNow();
        applicationPanel.scrollIntoView({ behavior: "smooth", block: "start" });
      } catch (error) {
        draftStatus.textContent = `Draft could not be saved: ${error.message}`;
        showMessage(error.message);
      } finally {
        nextButton.disabled = false;
      }
    });
    backButton.addEventListener("click", () => {
      activeStep = Math.max(activeStep - 1, 0);
      updateSteps();
      saveDraftNow().catch((error) => {
        draftStatus.textContent = `Draft could not be saved: ${error.message}`;
        showMessage(error.message);
      });
    });
    updateSteps();
    if (resubmitting && existing?.review_note) {
      form.dataset.resubmitting = "true";
    }
    form.append(progress, stepContainers);
  }
  const summary = element("section", "reporter-application-review");
  summary.hidden = true;
  form.append(summary);
  form.append(navigation);
  applicationPanel.append(form);
  attachReporterLiveValidation(form);
  form.addEventListener("input", () => scheduleDraftSave());
  const markReporterDirty = () => {
    reporterDirty = true;
  };
  form.addEventListener("input", () => {
    markReporterDirty();
    scheduleDraftSave();
  });
  form.addEventListener("change", (event) => {
    reporterDirty = true;
    if (event.target.name === "document_processing_consent" && event.target.checked) {
      persistDraftDocuments(false).then(() => {
        const selectedPhoto = cropper.input.files?.[0];
        if (selectedPhoto) return saveDraftPhoto(selectedPhoto);
      }).catch((error) => {
        draftStatus.textContent = `Draft document could not be saved: ${error.message}`;
        showMessage(error.message);
      });
    }
    scheduleDraftSave(true).catch((error) => {
      draftStatus.textContent = `Draft could not be saved: ${error.message}`;
      showMessage(error.message);
    });
  });

  function collectPrivateDetails(values) {
    return {
      emergency_contact_name: String(values.get("emergency_contact_name") || "").trim(),
      father_first_name: String(values.get("father_first_name") || "").trim(),
      father_last_name: String(values.get("father_last_name") || "").trim(),
      permanent_address_line1: String(values.get("permanent_address_line1") || "").trim(),
      permanent_address_line2: String(values.get("permanent_address_line2") || "").trim(),
      permanent_address_city: String(values.get("permanent_address_city") || "").trim(),
      permanent_address_district: String(values.get("permanent_address_district") || "").trim(),
      permanent_address_state: String(values.get("permanent_address_state") || "").trim(),
      permanent_address_postal_code: String(values.get("permanent_address_postal_code") || "").trim(),
      mobile_number: String(values.get("mobile_number") || "").trim(),
      date_of_birth: String(values.get("date_of_birth") || ""),
      emergency_contact_relationship: String(values.get("emergency_contact_relationship") || "").trim(),
      emergency_contact_phone: String(values.get("emergency_contact_phone") || "").trim(),
      blood_group: String(values.get("blood_group") || "Prefer not to say"),
      masked_aadhaar_confirmed: values.get("masked_aadhaar_confirmed") === "on",
      document_processing_consent: values.get("document_processing_consent") === "on",
      preferred_language: String(values.get("preferred_language") || "").trim(),
      coverage_area_id: String(values.get("coverage_area_id") || ""),
      coverage_localities: values.getAll("preferred_location")
        .map((location) => String(location).trim())
        .filter(Boolean)
        .join("\n"),
      experience_years: String(values.get("experience_years") || ""),
      experience_summary: String(values.get("experience_summary") || "").trim(),
      bank_account_holder: String(values.get("bank_account_holder") || "").trim(),
      bank_name: String(values.get("bank_name") || "").trim(),
      bank_account_number: String(values.get("bank_account_number") || "").replace(/\s/g, ""),
      bank_ifsc: String(values.get("bank_ifsc") || "").trim().toUpperCase()
    };
  }

  function collectDraft() {
    const values = new FormData(form);
    return {
      current_step: activeStep,
      state_id: String(values.get("state_id") || ""),
      rto_office_id: String(values.get("rto_office_id") || ""),
      private_details: collectPrivateDetails(values),
      documents: [...persistedDocuments.values()]
    };
  }

  async function cleanupReplacedDraftDocuments() {
    for (const [type, oldDocument] of replacedDraftDocuments) {
      const currentDocument = persistedDocuments.get(type);
      if (!currentDocument || currentDocument.storage_path === oldDocument.storage_path) continue;
      try {
        await request("/api/reporter/application-documents", "DELETE", {
          storage_path: oldDocument.storage_path,
          reason: "replaced_document"
        });
        replacedDraftDocuments.delete(type);
      } catch (error) {
        draftStatus.textContent = `Draft saved, but an older uploaded file could not be cleaned up: ${error.message}`;
      }
    }
  }

  function enqueueDraftSave(revision) {
    const operation = draftSaveQueue.catch(() => {}).then(async () => {
      if (isClearingDraft || revision !== draftRevision) return;
      draftStatus.textContent = "Saving your draft…";
      await request("/api/reporter/application-draft", "PUT", collectDraft());
      if (revision !== draftRevision) return;
      draftStatus.textContent = "Draft saved to your account.";
      reporterDirty = false;
      clearDraftButton.hidden = false;
      await cleanupReplacedDraftDocuments();
    });
    draftSaveQueue = operation;
    return operation.catch((error) => {
      if (revision === draftRevision) {
        draftStatus.textContent = `Draft could not be saved: ${error.message}`;
      }
      throw error;
    });
  }

  function scheduleDraftSave(immediate = false) {
    if (resubmitting || isClearingDraft) return Promise.resolve();
    clearTimeout(draftSaveTimer);
    const revision = ++draftRevision;
    draftStatus.textContent = "Unsaved changes…";
    if (immediate) return enqueueDraftSave(revision);
    draftSaveTimer = setTimeout(() => {
      enqueueDraftSave(revision).catch(() => {});
    }, 500);
    return Promise.resolve();
  }

  function saveDraftNow() {
    if (resubmitting || isClearingDraft) return Promise.resolve();
    clearTimeout(draftSaveTimer);
    return enqueueDraftSave(++draftRevision);
  }

  async function uploadDraftDocument(type, file) {
    if (resubmitting) return;
    const pending = pendingDraftUploads.get(type);
    if (pending?.file === file) return pending.promise;
    const previousDocument = persistedDocuments.get(type);
    const promise = (async () => {
      const uploaded = (await request("/api/reporter/application-documents", "POST", {
        document_type: type,
        mime_type: file.type,
        file_base64: await readFileAsBase64(file)
      }, 90_000)).data;
      if (isClearingDraft || applicationFiles.get(type) !== file) {
        await request("/api/reporter/application-documents", "DELETE", {
          storage_path: uploaded.storage_path,
          reason: "upload_abandoned"
        });
        return;
      }
      applicationFiles.set(type, uploaded);
      persistedDocuments.set(type, uploaded);
      const input = type === "profile_photo"
        ? cropper.input
        : form.querySelector(`[data-document-type="${type}"]`);
      if (input) {
        input.required = false;
        updateFieldHeading(input);
      }
      if (previousDocument && previousDocument.storage_path !== uploaded.storage_path) {
        replacedDraftDocuments.set(type, previousDocument);
      }
      await saveDraftNow();
    })();
    pendingDraftUploads.set(type, { file, promise });
    promise.finally(() => {
      if (pendingDraftUploads.get(type)?.promise === promise) pendingDraftUploads.delete(type);
    }).catch(() => {});
    return promise;
  }

  async function saveDraftPhoto(sourceFile) {
    let croppedPhoto;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      if (cropper.input.files?.[0] !== sourceFile) return;
      try {
        croppedPhoto = await cropper.file();
        break;
      } catch (error) {
        if (!error.message.startsWith("Wait for the photo crop preview")) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!croppedPhoto) {
      throw new Error("The photo crop preview did not finish loading. Try selecting the photo again.");
    }
    if (cropper.input.files?.[0] !== sourceFile) return;
    applicationFiles.set("profile_photo", croppedPhoto);
    await uploadDraftDocument("profile_photo", croppedPhoto);
  }

  async function persistDraftDocuments(includePhoto = true) {
    if (resubmitting || !form.querySelector('[name="document_processing_consent"]').checked) return;
    const pending = [];
    for (const type of ["aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"]) {
      const file = applicationFiles.get(type);
      if (file instanceof File) pending.push(uploadDraftDocument(type, file));
    }
    const photoInputFile = cropper.input.files?.[0];
    if (includePhoto && photoInputFile) {
      pending.push(saveDraftPhoto(photoInputFile));
    }
    for (const [type, upload] of pendingDraftUploads) {
      if (!pending.some((promise) => promise === upload.promise)) pending.push(upload.promise);
    }
    await Promise.all(pending);
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (bankAccountConfirmationRequired() && !validateAccountNumber()) {
      returnToBankAccountConfirmation();
      return;
    }
    if (!validateApplicationSteps()) return;
    if (summary.hidden) {
      const values = new FormData(form);
      const selectedState = options.states.find((state) => String(state.id) === String(values.get("state_id")));
      const selectedRto = options.rtos.find((rto) => String(rto.id) === String(values.get("rto_office_id")));
      const selectedCoverageArea = (options.coverage_areas || []).find((coverageArea) =>
        String(coverageArea.id) === String(values.get("coverage_area_id"))
      );
      const preferredLocationValues = values.getAll("preferred_location")
        .map((location) => String(location).trim())
        .filter(Boolean);
      summary.replaceChildren(
        element("strong", "", "Check your application before sending"),
        ...(resubmitting
          ? [
            ...[...requestedFields.values()].map((request) => {
              const label = request.field.replaceAll("_", " ");
              if (request.kind === "reupload") return element("span", "", `${label}: replacement uploaded`);
              if (request.field === "permanent_address_postal_code") {
                return element("span", "", `${label}: ${String(values.get(request.field) || "")}`);
              }
              if (request.field === "coverage_localities") {
                return element("span", "", `${label}: ${preferredLocationValues.join(", ") || "No locations entered"}`);
              }
              return element("span", "", `${label}: ${String(values.get(request.field) || "Updated as requested")}`);
            }),
            element("span", "", "Other application information and documents remain unchanged.")
          ]
          : [
            element("span", "", `State: ${selectedState?.state_name || "—"}`),
            element("span", "", `District and RTO code: ${selectedRto ? `${reporterDistrictLabel(selectedRto)} · RTO ${selectedRto.rto_code}` : "—"}`),
            element("span", "", `Coverage Area: ${selectedCoverageArea?.name || "—"}`),
            element("span", "", "Reporter position: Assigned by the review team."),
            element("span", "", `Preferred locations: ${preferredLocationValues.join(", ") || "None provided"}`),
            element("span", "", `Date of birth: ${String(values.get("date_of_birth") || "—")}`),
            element("span", "", `Permanent address: ${[
              values.get("permanent_address_line1"),
              values.get("permanent_address_line2"),
              values.get("permanent_address_city"),
              values.get("permanent_address_district"),
              values.get("permanent_address_state"),
              values.get("permanent_address_postal_code")
            ].filter(Boolean).join(", ") || "—"}`),
            element("span", "", `Emergency contact: ${String(values.get("emergency_contact_name") || "—")} · ${String(values.get("emergency_contact_relationship") || "—")} · ${String(values.get("emergency_contact_phone") || "—")}`),
            element("span", "", `Documents attached: ${new Set([...applicationFiles.keys(), ...(cropper.input.files?.length ? ["profile_photo"] : [])]).size} of 5 · profile photo, masked Aadhaar, PAN and bank proof`),
            element("span", "", `Bank account ending: ${String(values.get("bank_account_number") || "").replace(/\s/g, "").slice(-4) || "—"}`),
            element("span", "", "An admin reviews this application. Your account stays a subscriber until onboarding is complete.")
          ])
      );
      const edit = element("button", "reporter-button secondary", "Edit application details");
      edit.type = "button";
      edit.addEventListener("click", () => {
        summary.hidden = true;
        activeStep = 0;
        updateSteps();
        const firstHeading = steps[0]?.querySelector("legend");
        firstHeading?.setAttribute("tabindex", "-1");
        firstHeading?.focus();
        applicationPanel.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      summary.append(edit);
      summary.hidden = false;
      submit.textContent = "Confirm and submit";
      nextButton.hidden = true;
      backButton.hidden = true;
      summary.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    submit.disabled = true;
    submit.textContent = "Submitting…";
    reporterUploadInProgress = true;
    const values = new FormData(form);
    const uploadedDocuments = [];
    const newlyUploadedDocuments = [];
    const cleanupWarnings = [];
    const cleanupErrors = [];
    let applicationSubmitted = false;
    try {
      if (!resubmitting) {
        await persistDraftDocuments(false);
        await saveDraftNow();
      } else if (cropper.input.files?.length) {
        applicationFiles.set("profile_photo", await cropper.file());
      }
      const documentTypes = ["profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"];
      if (!resubmitting) {
        const remainingUploads = documentTypes.filter((type) =>
          applicationFiles.get(type) instanceof File
        ).length;
        let completedUploads = 0;
        if (remainingUploads) {
          showProgressMessage(`Uploading ${remainingUploads} remaining application document${remainingUploads === 1 ? "" : "s"}…`);
        }
        const results = await allSettledBatches(documentTypes, 2, async (documentType) => {
          const file = applicationFiles.get(documentType);
          if (!file) {
            throw new Error(`Upload the required ${documentType.replaceAll("_", " ")} document.`);
          }
          if (!(file instanceof File)) return file;
          const uploaded = (await request("/api/reporter/application-documents", "POST", {
            document_type: documentType,
            mime_type: file.type,
            file_base64: await readFileAsBase64(file)
          }, 90_000)).data;
          newlyUploadedDocuments.push(uploaded);
          completedUploads += 1;
          showProgressMessage(`Uploaded ${completedUploads} of ${remainingUploads} remaining documents…`);
          return uploaded;
        });
        uploadedDocuments.push(...results
          .filter((result) => result.status === "fulfilled")
          .map((result) => result.value));
        const failedUpload = results.find((result) => result.status === "rejected");
        if (failedUpload) throw failedUpload.reason;
      } else {
        for (const documentType of documentTypes) {
          const file = applicationFiles.get(documentType);
          if (!file) continue;
          if (file instanceof File) {
            showProgressMessage(`Uploading ${documentType.replaceAll("_", " ")}…`);
            const uploaded = (await request("/api/reporter/application-documents", "POST", {
              document_type: documentType,
              mime_type: file.type,
              file_base64: await readFileAsBase64(file)
            }, 90_000)).data;
            uploadedDocuments.push(uploaded);
            newlyUploadedDocuments.push(uploaded);
          }
        }
      }
      const payload = {
        details_confirmed: values.get("details_confirmed") === "on",
        state_id: values.get("state_id"),
        rto_office_id: values.get("rto_office_id"),
        application_id: existing?.id || null,
        bank_account_number_confirmation: String(values.get("bank_account_number_confirm") || "").replace(/\s/g, ""),
        private_details: collectPrivateDetails(values)
      };
      payload.application_documents = uploadedDocuments;
      await request("/api/reporter/applications", "POST", payload);
      applicationSubmitted = true;
      for (const oldDocument of existing?.documents || []) {
        const replacement = uploadedDocuments.find((item) => item.document_type === oldDocument.document_type);
        if (!replacement || replacement.storage_path === oldDocument.storage_path) continue;
        try {
          const cleanup = await request("/api/reporter/application-documents", "DELETE", {
            storage_path: oldDocument.storage_path,
            reason: "replaced_document"
          });
          if (cleanup.cleanup_queued) cleanupWarnings.push(cleanup.message);
        } catch (cleanupError) {
          cleanupWarnings.push(cleanupError.message);
          cleanupErrors.push(cleanupError.message);
        }
      }
      showMessage(
        cleanupWarnings.length
          ? `Your reporter application was submitted. ${cleanupWarnings.join(" ")}`
          : "Your reporter application was submitted.",
        cleanupErrors.length === 0
      );
      cropper?.dispose();
      await loadReporterDesk();
    } catch (error) {
      if (applicationSubmitted) {
        showMessage(`Your reporter application was submitted, but its latest status could not be loaded: ${error.message}`);
        return;
      }
      if (await reconcileReporterApplicationTimeout(error, resubmitting)) return;
      for (const document of newlyUploadedDocuments) {
        try {
          const cleanup = await request("/api/reporter/application-documents", "DELETE", {
            storage_path: document.storage_path,
            reason: "submission_failed"
          });
          if (cleanup.cleanup_queued) cleanupWarnings.push(cleanup.message);
        } catch (cleanupError) {
          cleanupWarnings.push(cleanupError.message);
          cleanupErrors.push(cleanupError.message);
        }
      }
      showMessage(cleanupWarnings.length
        ? `${error.message} ${cleanupWarnings.join(" ")}`
        : error.message);
      if (error.message === "Bank account numbers do not match.") {
        returnToBankAccountConfirmation();
      }
    } finally {
      reporterUploadInProgress = false;
      reporterDirty = false;
      submit.disabled = false;
      submit.textContent = resubmitting ? "Confirm and resubmit" : "Confirm and submit";
    }
  });

}

function renderTargetedReporterResubmission(application) {
  applicationPanel.replaceChildren();
  applicationPanel.hidden = false;
  applicationPanel.append(
    element("h2", "", "Update requested information"),
    element("p", "reporter-card-copy", "Only the fields the admin requested are shown. Your other application details and documents remain unchanged.")
  );

  const requests = Array.isArray(application?.review_requests) ? application.review_requests : [];
  if (!requests.length) {
    applicationPanel.append(element(
      "p",
      "reporter-review-note",
      "Your application needs more information, but no specific fields were included in the request. Contact an admin and ask them to send a field-specific request before resubmitting."
    ));
    return;
  }

  const documentFields = new Set([
    "profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"
  ]);
  const unsupportedAction = requests.find((request) =>
    !request || typeof request !== "object" || Array.isArray(request)
      || (documentFields.has(request.field)
        ? request.kind !== "reupload"
        : request.kind !== "correction")
  );
  if (unsupportedAction) {
    applicationPanel.append(element(
      "p",
      "reporter-review-note",
      "This update request cannot be completed safely online. Contact the administrator and ask them to resend it as a field correction or document reupload."
    ));
    return;
  }

  const form = element("form", "reporter-form-grid");
  const requestedFields = new Map(requests.map((request) => [request.field, request]));
  const requestedNames = new Set(requestedFields.keys());
  const supportedFields = new Set([
    "state_id", "rto_office_id", "mobile_number", "date_of_birth",
    "father_first_name", "father_last_name", "permanent_address_line1",
    "permanent_address_line2", "permanent_address_city", "permanent_address_district",
    "permanent_address_state", "permanent_address_postal_code",
    "emergency_contact_name", "emergency_contact_relationship", "emergency_contact_phone",
    "blood_group", "preferred_language", "coverage_area_id", "coverage_localities",
    "experience_years", "experience_summary", "availability", "bank_account_holder",
    "bank_name", "bank_account_number", "bank_ifsc", "profile_photo", "aadhaar_front",
    "aadhaar_back", "pan_card", "bank_proof"
  ]);
  const unsupportedField = [...requestedNames].find((field) => !supportedFields.has(field));
  if (unsupportedField) {
    applicationPanel.append(element(
      "p",
      "reporter-review-note",
      `The admin requested an unsupported field (“${unsupportedField}”). Contact an administrator before resubmitting.`
    ));
    return;
  }
  const isLocationUpdate = ["state_id", "rto_office_id", "coverage_area_id"]
    .some((field) => requestedNames.has(field));
  const fieldNames = [...requestedNames];
  if (isLocationUpdate) {
    ["state_id", "rto_office_id", "coverage_area_id"].forEach((field) => {
      if (!fieldNames.includes(field)) fieldNames.push(field);
    });
  }

  const privateDetails = application?.private_details || {};
  const documentRecords = new Map((application?.documents || [])
    .map((document) => [document.document_type, document]));
  const fieldLabels = {
    state_id: "State",
    rto_office_id: "District",
    mobile_number: "Primary mobile number",
    date_of_birth: "Date of birth",
    emergency_contact_name: "Emergency contact full name",
    emergency_contact_relationship: "Relationship to you",
    emergency_contact_phone: "Emergency contact mobile number",
    father_first_name: "Father's first name",
    father_last_name: "Father's last name",
    permanent_address_line1: "Building and street",
    permanent_address_line2: "Area or locality",
    permanent_address_city: "City, town or village",
    permanent_address_district: "District",
    permanent_address_state: "State",
    permanent_address_postal_code: "PIN code",
    blood_group: "Blood group",
    preferred_language: "Preferred language",
    coverage_area_id: "Coverage Area",
    coverage_localities: "Preferred locations",
    experience_years: "Relevant experience (years)",
    experience_summary: "Experience summary",
    availability: "Availability",
    bank_account_holder: "Bank account holder",
    bank_name: "Bank name",
    bank_account_number: "Bank account number",
    bank_ifsc: "IFSC",
    profile_photo: "Profile photo",
    aadhaar_front: "Masked Aadhaar front",
    aadhaar_back: "Masked Aadhaar back",
    pan_card: "PAN card",
    bank_proof: "Bank proof"
  };
  const controls = new Map();
  const optionalFields = new Set([
    "preferred_language", "experience_summary",
    "availability", "coverage_localities"
  ]);
  const addControl = (field, control, label) => {
    control.name = field;
    const request = requestedFields.get(field);
    control.required = !optionalFields.has(field);
    label.replaceChildren(fieldHeading(fieldLabels[field] || field.replaceAll("_", " "), control.required));
    label.append(control);
    if (request?.instruction) {
      label.append(element("small", "reporter-review-request-inline", request.instruction));
    }
    form.append(label);
    controls.set(field, control);
  };

  let stateSelect = null;
  let districtSelect = null;
  let coverageAreaSelect = null;
  if (isLocationUpdate) {
    const locationField = (field) => {
      const label = element("label", "reporter-field");
      const select = document.createElement("select");
      addControl(field, select, label);
      return select;
    };
    stateSelect = locationField("state_id");
    districtSelect = locationField("rto_office_id");
    coverageAreaSelect = locationField("coverage_area_id");
    const statePlaceholder = element("option", "", "Choose a State");
    statePlaceholder.value = "";
    statePlaceholder.disabled = true;
    statePlaceholder.selected = !(options.states || []).some((state) =>
      String(state.id) === String(application?.state?.id || "")
    );
    stateSelect.prepend(statePlaceholder);
    (options.states || []).forEach((state) => {
      const option = element("option", "", `${state.state_name} (${state.state_code})`);
      option.value = String(state.id);
      option.selected = String(state.id) === String(application?.state?.id || "");
      stateSelect.append(option);
    });
    const fillDistricts = (selectedId = "") => {
      districtSelect.replaceChildren();
      const districts = (options.rtos || []).filter((district) =>
        String(district.state_id) === stateSelect.value
      );
      const districtPlaceholder = element("option", "", "Choose a District");
      districtPlaceholder.value = "";
      districtPlaceholder.disabled = true;
      districtPlaceholder.selected = !districts.some((district) =>
        String(district.id) === String(selectedId)
      );
      districtSelect.append(districtPlaceholder);
      districts.forEach((district) => {
        const option = element("option", "", reporterDistrictLabel(district));
        option.value = String(district.id);
        option.selected = String(district.id) === String(selectedId);
        districtSelect.append(option);
      });
      fillCoverageAreas(application?.private_details?.coverage_area_id || "");
    };
    const fillCoverageAreas = (selectedId = "") => {
      const selectedDistrict = (options.rtos || []).find((district) =>
        String(district.id) === String(districtSelect.value)
      );
      coverageAreaSelect.replaceChildren();
      const coverageAreas = (options.coverage_areas || [])
        .filter((area) => String(area.district_id) === String(selectedDistrict?.district_id));
      const coveragePlaceholder = element("option", "", "Choose a Coverage Area");
      coveragePlaceholder.value = "";
      coveragePlaceholder.disabled = true;
      coveragePlaceholder.selected = !coverageAreas.some((area) =>
        String(area.id) === String(selectedId)
      );
      coverageAreaSelect.append(coveragePlaceholder);
      coverageAreas.forEach((area) => {
        const option = element("option", "", area.path || area.name);
        option.value = String(area.id);
        option.selected = String(area.id) === String(selectedId);
        coverageAreaSelect.append(option);
      });
    };
    const currentDistrict = (options.rtos || []).find((district) =>
      String(district.id) === String(application?.rto?.id || "")
    );
    fillDistricts(currentDistrict?.id || "");
    stateSelect.addEventListener("change", () => fillDistricts());
    districtSelect.addEventListener("change", () => fillCoverageAreas());
  }

  const privateFieldTypes = {
    mobile_number: "tel",
    date_of_birth: "date",
    emergency_contact_name: "text",
    emergency_contact_relationship: "text",
    emergency_contact_phone: "tel",
    father_first_name: "text",
    father_last_name: "text",
    permanent_address_line1: "text",
    permanent_address_line2: "text",
    permanent_address_city: "text",
    permanent_address_district: "text",
    permanent_address_state: "text",
    permanent_address_postal_code: "text",
    preferred_language: "text",
    experience_years: "number",
    experience_summary: "textarea",
    availability: "text",
    bank_account_holder: "text",
    bank_name: "text",
    bank_account_number: "text",
    bank_ifsc: "text",
    coverage_localities: "textarea"
  };
  const documentInputs = new Map();
  fieldNames.forEach((field) => {
    if (["state_id", "rto_office_id", "coverage_area_id"].includes(field) && isLocationUpdate) return;
    const label = element("div", "reporter-field reporter-field-full");
    if (["profile_photo", "aadhaar_front", "aadhaar_back", "pan_card", "bank_proof"].includes(field)) {
      const reviewRequest = requestedFields.get(field);
      if (reviewRequest?.kind !== "reupload") {
        label.append(fieldHeading(fieldLabels[field] || field.replaceAll("_", " "), false));
        label.append(element("small", "reporter-review-request-inline", reviewRequest?.instruction || "Follow the admin's instruction; no replacement upload was requested."));
        form.append(label);
        return;
      }
      const fileContainer = element("div", "reporter-field-full");
      if (field === "profile_photo") {
        const cropper = createReporterPhotoCropper(fileContainer);
        cropper.input.required = true;
        documentInputs.set(field, { input: cropper.input, cropper });
      } else {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/jpeg,image/png,application/pdf,.jpg,.jpeg,.png,.pdf";
        input.required = true;
        documentInputs.set(field, { input });
        fileContainer.append(input);
      }
      fileContainer.append(element("small", "reporter-field-help", "Only this requested document needs to be reuploaded. JPG, PNG or PDF · maximum 5 MB."));
      label.append(fileContainer);
      const request = requestedFields.get(field);
      if (request?.instruction) label.append(element("small", "reporter-review-request-inline", request.instruction));
      label.prepend(fieldHeading(fieldLabels[field] || field.replaceAll("_", " "), true));
      form.append(label);
      return;
    }

    if (field === "blood_group") return;
    const type = privateFieldTypes[field];
    if (!type) {
      form.append(element("p", "reporter-review-note", `The requested field “${field}” cannot be edited here. Contact an administrator.`));
      return;
    }
    const control = type === "textarea" ? document.createElement("textarea") : document.createElement("input");
    if (type !== "textarea") control.type = type;
    control.value = privateDetails[field] == null ? "" : String(privateDetails[field]);
    if (field === "date_of_birth") {
      control.max = reporterTodayValue();
    }
    if (field === "experience_years") {
      control.min = "0";
      control.max = "80";
      control.step = "0.5";
    }
    if (["mobile_number", "emergency_contact_phone"].includes(field)) {
      control.minLength = 10;
      control.maxLength = 10;
      control.inputMode = "numeric";
      control.pattern = "[0-9]{10}";
    }
    if (field === "permanent_address_postal_code") {
      control.minLength = 6;
      control.maxLength = 6;
      control.inputMode = "numeric";
      control.pattern = "[0-9]{6}";
    }
    if (["father_first_name", "father_last_name"].includes(field)) {
      control.minLength = 1;
      control.maxLength = 80;
    }
    if (["permanent_address_line1", "permanent_address_line2"].includes(field)) {
      control.maxLength = 160;
      control.minLength = 2;
    }
    if (["permanent_address_city", "permanent_address_district", "permanent_address_state"].includes(field)) {
      control.minLength = 2;
      control.maxLength = 100;
    }
    if (field === "preferred_language") control.maxLength = 80;
    if (field === "coverage_localities") control.maxLength = 1000;
    if (field === "experience_summary") control.maxLength = 2000;
    if (field === "availability") control.maxLength = 120;
    if (field === "emergency_contact_name") {
      control.minLength = 2;
      control.maxLength = 120;
    }
    if (field === "emergency_contact_relationship") {
      control.minLength = 2;
      control.maxLength = 80;
    }
    if (field === "bank_account_holder") {
      control.minLength = 2;
      control.maxLength = 120;
    }
    if (field === "bank_name") {
      control.minLength = 2;
      control.maxLength = 160;
    }
    if (field === "bank_ifsc") {
      control.maxLength = 11;
      control.pattern = "[A-Za-z]{4}0[A-Za-z0-9]{6}";
      control.addEventListener("input", () => { control.value = control.value.toUpperCase(); });
    }
    if (field === "bank_account_number") {
      control.minLength = 6;
      control.maxLength = 24;
      control.pattern = "[0-9]{6,24}";
    }
    addControl(field, control, label);
  });

  if (requestedNames.has("blood_group")) {
    const label = element("label", "reporter-field");
    const select = document.createElement("select");
    ["A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-", "Prefer not to say"].forEach((value) => {
      const option = element("option", "", value);
      option.value = value;
      option.selected = value === privateDetails.blood_group;
      select.append(option);
    });
    addControl("blood_group", select, label);
  }

  const submit = element("button", "reporter-button reporter-field-full", "Send requested update");
  submit.type = "submit";
  form.append(submit);
  applicationPanel.append(form);
  attachReporterLiveValidation(form);

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    submit.disabled = true;
    submit.textContent = "Submitting update…";
    const uploadedDocuments = [];
    const cleanupWarnings = [];
    const cleanupErrors = [];
    let applicationSubmitted = false;
    try {
      for (const [field, { input, cropper }] of documentInputs) {
        let file = input.files?.[0];
        if (field === "profile_photo" && file) file = await cropper.file();
        if (!file) throw new Error(`Upload the requested ${fieldLabels[field] || field} document.`);
        if (file.size > 5 * 1024 * 1024) {
          throw new Error("Choose a supported JPG, PNG or PDF file no larger than 5 MB.");
        }
        showProgressMessage(`Uploading ${fieldLabels[field] || field}…`);
        const uploaded = (await request("/api/reporter/application-documents", "POST", {
          document_type: field,
          mime_type: file.type,
          file_base64: await readFileAsBase64(file)
        }, 90_000)).data;
        uploadedDocuments.push(uploaded);
      }

      const values = new FormData(form);
      const updatedPrivateDetails = {};
      for (const field of requestedNames) {
        if (controls.has(field) && !["state_id", "rto_office_id"].includes(field)) {
          updatedPrivateDetails[field] = values.get(field);
        }
      }
      if (isLocationUpdate) updatedPrivateDetails.coverage_area_id = values.get("coverage_area_id");
      const payload = {
        application_id: application?.id,
        details_confirmed: true,
        state_id: isLocationUpdate ? values.get("state_id") : application.state?.id,
        rto_office_id: isLocationUpdate ? values.get("rto_office_id") : application.rto?.id,
        private_details: updatedPrivateDetails,
        application_documents: uploadedDocuments
      };
      await request("/api/reporter/applications", "POST", payload);
      applicationSubmitted = true;

      for (const replacement of uploadedDocuments) {
        const oldDocument = documentRecords.get(replacement.document_type);
        if (!oldDocument || oldDocument.storage_path === replacement.storage_path) continue;
        try {
          const cleanup = await request("/api/reporter/application-documents", "DELETE", {
            storage_path: oldDocument.storage_path,
            reason: "replaced_document"
          });
          if (cleanup.cleanup_queued) cleanupWarnings.push(cleanup.message);
        } catch (cleanupError) {
          cleanupWarnings.push(cleanupError.message);
          cleanupErrors.push(cleanupError.message);
        }
      }
      showMessage(
        cleanupWarnings.length
          ? `Your requested updates were sent to the admin for review. ${cleanupWarnings.join(" ")}`
          : "Your requested updates were sent to the admin for review.",
        cleanupErrors.length === 0
      );
      await loadReporterDesk();
    } catch (error) {
      if (applicationSubmitted) {
        showMessage(`Your requested updates were submitted, but the latest status could not be loaded: ${error.message}`);
        return;
      }
      if (await reconcileReporterApplicationTimeout(error, true)) return;
      for (const document of uploadedDocuments) {
        try {
          const cleanup = await request("/api/reporter/application-documents", "DELETE", {
            storage_path: document.storage_path,
            reason: "submission_failed"
          });
          if (cleanup.cleanup_queued) cleanupWarnings.push(cleanup.message);
        } catch (cleanupError) {
          cleanupWarnings.push(cleanupError.message);
          cleanupErrors.push(cleanupError.message);
        }
      }
      showMessage(cleanupWarnings.length
        ? `${error.message} ${cleanupWarnings.join(" ")}`
        : error.message);
    } finally {
      submit.disabled = false;
      submit.textContent = "Send requested update";
    }
  });
}

function dataItem(label, value, code = false) {
  const item = element("div", "reporter-data-item");
  item.append(element("span", "", label), element("strong", code ? "reporter-code" : "", value || "—"));
  return item;
}

function workflowStep({ label, state, detail, action }) {
  const item = element("li", `reporter-workflow-step is-${state}`);
  item.append(
    element("strong", "", label),
    element("span", "", detail)
  );
  if (state === "optional") {
    item.append(element("span", "reporter-workflow-step-tag", "Optional"));
  }
  if (action === "resume-mobile-verification") {
    const resume = element("button", "reporter-workflow-resume", "Resume verification");
    resume.type = "button";
    resume.addEventListener("click", () => {
      const panel = document.querySelector("#reporter-mobile-verification");
      if (!panel) return;
      panel.open = true;
      panel.scrollIntoView({ behavior: "smooth", block: "center" });
      panel.querySelector("summary")?.focus({ preventScroll: true });
    });
    item.append(resume);
  }
  return item;
}

function fillWorkflowLane(list, stages, emptyMessage) {
  list.replaceChildren();
  stages.forEach((stage) => list.append(workflowStep(stage)));
  if (!stages.length) {
    const empty = element("li", "reporter-workflow-empty", emptyMessage);
    list.append(empty);
  }
  return stages.length;
}

function renderWorkflowLanes(stages) {
  const completed = stages.filter((stage) => stage.state === "complete");
  const current = stages.filter((stage) => stage.state === "current");
  const pending = stages.filter((stage) => stage.state === "waiting");
  const optional = stages.filter((stage) => stage.state === "optional");
  const completedCount = fillWorkflowLane(completedSteps, completed, "Nothing completed yet.");
  const currentCount = fillWorkflowLane(currentSteps, current, "No action is needed right now.");
  const pendingCount = fillWorkflowLane(
    pendingSteps,
    pending,
    optional.length ? "No required steps pending." : "No pending steps."
  );
  optional.forEach((stage) => pendingSteps.append(workflowStep(stage)));
  completedLane.querySelector(".reporter-workflow-count").textContent = String(completedCount);
  workflowBoard.querySelector("#reporter-workflow-current .reporter-workflow-count").textContent = String(currentCount);
  pendingLane.querySelector(".reporter-workflow-count").textContent = String(pendingCount + optional.length);
}

function startReporterOtpCooldown(sendButton) {
  reporterOtpCooldownUntil = Date.now() + 60_000;
  sendButton.disabled = true;
  const tick = () => {
    const remaining = Math.max(0, Math.ceil((reporterOtpCooldownUntil - Date.now()) / 1000));
    sendButton.textContent = remaining
      ? `Resend available in ${remaining}s`
      : (reporterOtpSentFor ? "Resend OTP" : "Send OTP");
    if (remaining) {
      window.setTimeout(tick, 250);
    } else {
      sendButton.disabled = false;
    }
  };
  tick();
}

function renderReporterMobileOtp(application) {
  if (!["approved", "active"].includes(application.status)) return;
  const panel = element("details", "reporter-onboarding-step");
  panel.id = "reporter-mobile-verification";
  panel.open = reporterOtpSentFor === String(application.id);
  panel.append(element("summary", "reporter-onboarding-summary", "Optional mobile verification"));
  const digits = String(application.private_details?.mobile_number || "").replace(/\D/g, "");
  const mobileHint = digits.length >= 4 ? `+91 ••••••${digits.slice(-4)}` : "your application mobile number";
  const agreementAccepted = reporterJobAgreement?.accepted === true;
  if (reporterData.mobile_otp_verified === true) {
    panel.append(element("span", "reporter-status-pill active", "Verified by OTP"));
    panel.append(element("p", "reporter-card-copy", `${mobileHint} was verified by SMS OTP.`));
  } else if (!agreementAccepted) {
    panel.append(element(
      "p",
      "reporter-card-copy",
      "Accept the current Reporter job agreement before requesting an SMS verification code."
    ));
  } else {
    panel.append(element(
      "p",
      "reporter-card-copy",
      `SMS verification is optional. You can receive your Reporter ID card and authority letter without it. If you choose to verify ${mobileHint}, it does not need to match a previously registered account phone. Resending is limited to once every 60 seconds.`
    ));
    const send = element(
      "button",
      "reporter-button secondary",
      reporterOtpSentFor === String(application.id) ? "Resend OTP" : "Send OTP"
    );
    send.type = "button";
    send.addEventListener("click", async () => {
      send.disabled = true;
      try {
        const result = await request("/api/reporter/mobile-otp/send", "POST", {});
        reporterOtpSentFor = String(application.id);
        showMessage(result.message || "A verification code was sent to your application mobile number.", true);
        startReporterOtpCooldown(send);
        renderStatus();
      } catch (error) {
        showMessage(error.message);
        send.disabled = false;
      }
    });
    if (Date.now() < reporterOtpCooldownUntil) startReporterOtpCooldown(send);
    panel.append(send);
    if (reporterOtpSentFor === String(application.id)) {
      const form = element("form", "staff-agreement-form");
      const code = addField(form, "SMS verification code", "code", "text", "", {
        minLength: 6,
        maxLength: 6,
        pattern: "[0-9]{6}",
        inputMode: "numeric",
        autocomplete: "one-time-code"
      });
      code.required = true;
      const verify = element("button", "reporter-button", "Verify mobile number");
      verify.type = "submit";
      form.append(verify);
      form.addEventListener("submit", async (event) => {
        event.preventDefault();
        verify.disabled = true;
        try {
          await request("/api/reporter/mobile-otp/verify", "POST", { code: code.value.trim() });
          reporterOtpSentFor = "";
          showMessage("Your application mobile number is verified by SMS OTP.", true);
          await loadReporterDesk();
        } catch (error) {
          showMessage(error.message);
        } finally {
          verify.disabled = false;
        }
      });
      panel.append(form);
    }
  }
  if (reporterData.mobile_otp_verified !== true) {
    panel.append(element(
      "p",
      "reporter-card-copy",
      "Wrong number? Update the application mobile below. If the agreement includes the old number, review and accept the updated copy before requesting OTP."
    ));
    const updateForm = element("form", "staff-agreement-form");
    const newMobile = addField(updateForm, "Correct 10-digit application mobile number", "mobile_number", "tel", "", {
      minLength: 10,
      maxLength: 10,
      pattern: "[0-9]{10}",
      inputMode: "numeric",
      autocomplete: "tel"
    });
    newMobile.required = true;
    const updateButton = element("button", "reporter-button secondary", "Update mobile number");
    updateButton.type = "submit";
    updateForm.append(updateButton);
    updateForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      updateButton.disabled = true;
      try {
        await request("/api/reporter/mobile-otp/update-number", "POST", {
          mobile_number: newMobile.value.trim()
        });
        reporterOtpSentFor = "";
        showMessage("Application mobile updated. Review and accept the current agreement before requesting OTP.", true);
        await loadReporterDesk();
      } catch (error) {
        showMessage(error.message);
        updateButton.disabled = false;
      }
    });
    panel.append(updateForm);
  }
  statusPanel.append(panel);
}

function renderReporterJobAgreement(application) {
  if (!["approved", "active"].includes(application.status)) return;
  const agreement = reporterJobAgreement;
  const panel = element("details", "reporter-onboarding-step");
  panel.open = agreement?.accepted !== true;
  panel.append(element(
    "summary",
    "reporter-onboarding-summary",
    agreement?.accepted ? "Reporter job agreement · Accepted" : "Review and accept Reporter job agreement"
  ));
  if (!agreement) {
    const agreementUnavailable = reporterJobAgreementError === "No Reporter job agreement is published yet.";
    const accessNote = identity?.role === "subscriber"
      ? "Your account remains a subscriber until onboarding is complete."
      : "Your current reporter access is unchanged while the agreement status is checked.";
    panel.append(element(
      "p",
      "reporter-review-note",
      agreementUnavailable
        ? `No current Reporter job agreement is published. ${accessNote}`
        : reporterJobAgreementError
          ? `The current Reporter job agreement could not be verified: ${reporterJobAgreementError} ${accessNote}`
          : `The current Reporter job agreement is unavailable. ${accessNote}`
    ));
    if (!agreementUnavailable) {
      const retry = element("button", "reporter-button", "Retry agreement check");
      retry.type = "button";
      retry.addEventListener("click", () => void loadReporterDesk());
      panel.append(retry);
    }
    applicationPanel.hidden = false;
    applicationPanel.append(panel);
    return;
  }
  panel.append(element("p", "reporter-card-copy", `Review the exact personalized agreement, version ${agreement.version}.`));
  panel.append(element(
    "p",
    "reporter-card-copy",
    "This is an in-app acknowledgment recorded with your account, not a certified electronic signature."
  ));
  if (agreement.organization_identity_verified !== true) {
    panel.append(element(
      "p",
      "reporter-review-note",
      "The publisher's legal identity is awaiting administrator verification. Those details are marked as pending; if you accept now, you will need to review and accept the updated copy again after verification."
    ));
  }
  panel.append(element(
    "pre",
    "staff-agreement-copy",
    formatReporterAgreementForDisplay(agreement.resolved_content)
  ));
  if (agreement.accepted) {
    panel.append(element("span", "reporter-status-pill active", `Accepted · v${agreement.version}`));
    panel.append(element("p", "reporter-card-copy", `Accepted on ${formatDate(agreement.accepted_at)}.`));
    if (agreement.acceptance_id) {
      const receipt = element("a", "reporter-button secondary", "Download accepted agreement copy");
      receipt.href = `/api/reporter/staff-agreement/receipt?acceptance_id=${encodeURIComponent(agreement.acceptance_id)}`;
      receipt.target = "_blank";
      receipt.rel = "noopener noreferrer";
      panel.append(receipt);
    }
  } else {
    if (agreement.name_edit_allowed) {
      const nameCorrection = document.createElement("details");
      nameCorrection.className = "reporter-review-note";
      nameCorrection.append(element("summary", "", "Is the name on your account incorrect?"));
      nameCorrection.append(element(
        "p",
        "reporter-card-copy",
        "Update it before accepting. Your account name cannot be changed through this page after you accept the Reporter job agreement."
      ));
      const nameForm = element("form", "staff-agreement-form");
      const correctedName = addField(
        nameForm,
        "Correct account name",
        "full_name",
        "text",
        identity?.full_name || identity?.name || "",
        { minLength: 2, maxLength: 120, autocomplete: "name" }
      );
      correctedName.required = true;
      const saveName = element("button", "reporter-button secondary", "Save account name");
      saveName.type = "submit";
      nameForm.append(saveName);
      nameForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        saveName.disabled = true;
        try {
          await request("/api/reporter/profile/name", "POST", {
            full_name: correctedName.value.trim()
          });
          showMessage("Your account name was updated. Review the refreshed agreement before accepting.", true);
          await loadReporterDesk();
        } catch (error) {
          showMessage(error.message);
        } finally {
          saveName.disabled = false;
        }
      });
      nameCorrection.append(nameForm);
      panel.append(nameCorrection);
    } else {
      panel.append(element(
        "p",
        "reporter-review-note",
        agreement.previous_acceptance_exists
          ? "A prior Reporter agreement acceptance is on record, but it does not match this current personalized copy. This version still needs acceptance. Your account name cannot be changed here; contact an administrator if it is incorrect."
          : "Your account name cannot be changed here. Contact an administrator if it is incorrect."
      ));
    }

    const form = element("form", "staff-agreement-form");
    const acceptance = element("label", "reporter-check");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.required = true;
    acceptance.append(checkbox, element("span", "", "I have reviewed and accept this Reporter job agreement."));
    form.append(acceptance);
    const signerName = addField(
      form,
      "Type your full name as shown on your account",
      "signer_name",
      "text",
      identity?.full_name || identity?.name || "",
      { minLength: 2, maxLength: 120, autocomplete: "name" }
    );
    signerName.required = true;
    const submit = element("button", "reporter-button", "Accept Reporter job agreement");
    submit.type = "submit";
    form.append(submit);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      try {
        await request("/api/reporter/staff-agreement/accept", "POST", {
          agreement_version_id: agreement.id,
          sha256: agreement.sha256,
          rendered_content: agreement.resolved_content,
          rendered_sha256: agreement.rendered_sha256,
          signer_name: signerName.value.trim(),
          acceptance_statement: "I have reviewed and accept this Reporter job agreement."
        });
        showMessage("Your Reporter job agreement acceptance was recorded.", true);
        await loadReporterDesk();
      } catch (error) {
        if (isAmbiguousRequestError(error)
            && error.requestPath === "/api/reporter/staff-agreement/accept") {
          const statusLoaded = await loadReporterDesk();
          showMessage(statusLoaded && reporterJobAgreement?.accepted
            ? "Your agreement acceptance was recorded and is shown below."
            : "The acceptance status could not be confirmed. Refresh this page before trying again.");
        } else if (/current published Reporter agreement|copy changed/i.test(error.message)) {
          await loadReporterDesk();
          showMessage("The agreement changed before acceptance. Review the refreshed copy below and accept it again.");
        } else {
          showMessage(error.message);
        }
      } finally {
        submit.disabled = false;
      }
    });
    panel.append(form);
  }
  applicationPanel.hidden = false;
  applicationPanel.append(panel);
}
function renderStatus() {
  statusPanel.replaceChildren();
  statusPanel.hidden = false;
  workflowBoard.hidden = false;
  workflowBoard.classList.remove("has-onboarding", "is-application-form");
  completedLane.hidden = true;
  pendingLane.hidden = true;
  completedSteps.replaceChildren();
  currentSteps.replaceChildren();
  pendingSteps.replaceChildren();
  const application = reporterData.application;
  const reporter = reporterData.reporter;
  document.querySelector("#reporter-current-heading").textContent = application || reporter
    ? "In progress"
    : identity.role === "subscriber" ? "Your application" : "Account status";
  const today = reporterTodayValue();
  const activeAuthority = reporterData.credentials?.some((credential) =>
    credential.credential_type === "authority_letter"
      && credential.status === "active"
      && credential.acknowledged_at
      && credential.valid_from <= today
      && credential.valid_until >= today
  );
  const mobileVerified = reporterData.mobile_otp_verified === true;
  const acceptedCurrentJobAgreement = Boolean(reporterJobAgreement?.accepted);
  const hasReporterAccess = reporterData.active_reporter_access === true;
  const pendingAuthority = reporterData.credentials?.some((credential) =>
    credential.credential_type === "authority_letter"
      && credential.status === "pending_acceptance"
  );
  if (!application && !reporter) {
    if (identity.role === "subscriber") {
      statusPanel.hidden = true;
      workflowBoard.classList.add("is-application-form");
      renderApplicationForm("new", reporterData.draft || null);
    } else {
      statusPanel.append(
        element("h2", "", "Reporter access is not assigned"),
        element("p", "reporter-card-copy", "Reporter applications are available to subscriber accounts. Contact an administrator if you need newsroom access.")
      );
      applicationPanel.hidden = true;
    }
    return;
  }
  statusPanel.append(element("h2", "", reporter ? "Reporter profile" : "Reporter application progress"));
  if (hasReporterAccess) {
    const actions = element("div", "reporter-credential-actions");
    const reporterHub = element("a", "reporter-button", "Open Reporter dashboard");
    reporterHub.href = "/reporter/dashboard";
    actions.append(reporterHub);
    statusPanel.append(actions);
  }
  if (application) {
    const isRejected = application.status === "rejected";
    const reporterCode = reporter?.reporter_code || "";
    const hasCurrentAssignment = (reporter?.assignments || [])
      .some((assignment) => !assignment.effective_to);
    const hasCurrentIdCard = reporterData.credentials?.some((credential) =>
      credential.credential_type === "id_card"
        && currentCredentialStatus(credential) === "active"
    );
    const stages = [
      { label: "Application", state: "complete", detail: "Submitted" },
      {
        label: "Review",
        state: application.status === "pending" ? "current"
          : application.status === "needs_information" ? "current"
            : isRejected ? "rejected" : "complete",
        detail: application.status === "pending" ? "Under review"
          : application.status === "needs_information" ? "Update needed"
            : isRejected ? "Not approved" : "Complete"
      },
      {
        label: "Reporter Code and assignment",
        state: isRejected ? "not-applicable"
          : reporterCode && hasCurrentAssignment ? "complete"
            : ["approved", "active"].includes(application.status) ? "current" : "waiting",
        detail: isRejected ? "Not applicable"
          : reporterCode && hasCurrentAssignment ? `${reporterCode} · Current assignment recorded`
            : "The newsroom assigns these at approval"
      },
      {
        label: "Job agreement",
        state: isRejected ? "not-applicable"
          : acceptedCurrentJobAgreement ? "complete"
            : ["approved", "active"].includes(application.status) ? "current" : "waiting",
        detail: isRejected ? "Not applicable"
          : acceptedCurrentJobAgreement ? "Accepted"
            : ["approved", "active"].includes(application.status) ? "Your action" : "After approval"
      },
      {
        label: "Mobile number verification",
        state: isRejected ? "not-applicable"
          : mobileVerified ? "complete"
            : ["approved", "active"].includes(application.status) ? "optional" : "not-applicable",
        detail: isRejected ? "Not applicable"
          : mobileVerified ? "Verified by SMS OTP · optional"
            : "Not verified; optional and does not affect Reporter access",
        action: !mobileVerified && ["approved", "active"].includes(application.status)
          ? "resume-mobile-verification" : ""
      },
      {
        label: "Authority letter",
        state: isRejected ? "not-applicable"
          : activeAuthority ? "complete"
            : application.status === "approved" && acceptedCurrentJobAgreement
              ? "current"
              : application.status === "active" ? "current" : "waiting",
        detail: isRejected ? "Not applicable"
          : activeAuthority ? "Valid"
            : application.status === "approved" && acceptedCurrentJobAgreement
              ? "Admin issues letter"
              : application.status === "active" ? "Check validity" : "After onboarding"
      },
      {
        label: "Reporter workspace access",
        state: isRejected ? "not-applicable"
          : hasReporterAccess ? "complete"
            : acceptedCurrentJobAgreement && activeAuthority ? "current"
              : ["approved", "active"].includes(application.status) ? "current" : "waiting",
        detail: isRejected ? "Not applicable"
          : hasReporterAccess ? "Active"
            : acceptedCurrentJobAgreement && activeAuthority
              ? "Access check failed; refresh and contact the newsroom if it remains inactive"
              : application.status === "approved" ? "After letter acceptance"
              : ["approved", "active"].includes(application.status) ? "Complete onboarding checks" : "After onboarding"
      },
      {
        label: "Reporter ID card",
        state: isRejected ? "not-applicable"
          : hasCurrentIdCard ? "complete"
            : hasReporterAccess ? "current" : "waiting",
        detail: isRejected ? "Not applicable"
          : hasCurrentIdCard ? "Issued"
            : hasReporterAccess ? "Issued separately by the newsroom; it does not activate access"
              : "Issued separately after authority-letter acknowledgment"
      }
    ];
    workflowBoard.classList.add("has-onboarding");
    completedLane.hidden = false;
    pendingLane.hidden = false;
    renderWorkflowLanes(stages);
    renderReporterMobileOtp(application);
    const statusLabel = {
      pending: "Under review",
      needs_information: "Action needed",
      approved: "Approved · onboarding required",
      active: hasReporterAccess
        ? "Active Reporter"
        : acceptedCurrentJobAgreement && activeAuthority
          ? "Access activation pending"
          : "Onboarding action needed",
      rejected: "Not approved"
    }[application.status] || application.status;
    const statusClass = ["approved", "active"].includes(application.status) && !hasReporterAccess
      ? "pending_acceptance"
      : application.status;
    const status = element("span", `reporter-status-pill ${statusClass}`, statusLabel);
    statusPanel.append(status);
    const details = element("div", "reporter-data-grid");
    details.append(
      dataItem("Submitted", formatDate(application.created_at)),
      dataItem("Requested state", `${application.state?.state_name || "—"} (${application.state?.state_code || ""})`),
      dataItem("District / RTO code", reporterCityLabel(application.rto)),
      dataItem("Review completed", formatDate(application.reviewed_at)),
      dataItem("Reviewed by", application.reviewer_name || "—"),
      dataItem("Decision recorded", application.company_signer_name || "—")
    );
    statusPanel.append(details);
    if (application.review_note) {
      statusPanel.append(element("h3", "", application.status === "needs_information"
        ? "What you need to do"
        : application.status === "rejected"
          ? "Decision reason"
          : "Review note"));
      statusPanel.append(element("p", "reporter-card-copy", application.review_note));
    }
    if (application.status === "needs_information" && application.review_requests?.length) {
      const requestList = element("ul", "reporter-review-request-list");
      const fieldLabels = {
        state_id: "State",
        rto_office_id: "District",
        mobile_number: "Primary mobile number",
        date_of_birth: "Date of birth",
        father_first_name: "Father's first name",
        father_last_name: "Father's last name",
        permanent_address_line1: "Building and street",
        permanent_address_line2: "Area or locality",
        permanent_address_city: "City, town or village",
        permanent_address_district: "District",
        permanent_address_state: "State",
        permanent_address_postal_code: "PIN code",
        emergency_contact_name: "Emergency contact",
        emergency_contact_relationship: "Relationship to you",
        emergency_contact_phone: "Emergency contact mobile number",
        blood_group: "Blood group",
        coverage_area_id: "Coverage Area",
        coverage_localities: "Preferred locations",
        preferred_language: "Preferred language",
        experience_years: "Relevant experience (years)",
        experience_summary: "Experience summary",
        availability: "Availability",
        bank_account_holder: "Bank account holder",
        bank_name: "Bank name",
        bank_account_number: "Bank account number",
        bank_ifsc: "IFSC",
        profile_photo: "Profile photo",
        aadhaar_front: "Aadhaar front",
        aadhaar_back: "Aadhaar back",
        pan_card: "PAN card",
        bank_proof: "Bank proof"
      };
      application.review_requests.forEach((request) => {
        const label = fieldLabels[request.field] || request.field.replaceAll("_", " ");
        requestList.append(element(
          "li",
          "",
          `${request.kind === "reupload" ? "Reupload" : request.kind === "other" ? "Other action" : "Correction"} · ${label}: ${request.instruction}`
        ));
      });
      statusPanel.append(element("h3", "", "Requested field updates"), requestList);
    }
    if (reporterData.notifications?.length || reporterData.notificationError) {
      const updates = element("section", "reporter-review-note");
      updates.append(element("h3", "", "Application updates"));
      if (reporterData.notificationError) {
        updates.append(element("p", "", `Notifications could not be loaded: ${reporterData.notificationError}`));
      }
      const updateList = element("ul", "reporter-review-request-list");
      for (const notification of reporterData.notifications || []) {
        const item = element("li", "");
        item.append(
          element("strong", "", notification.title),
          element("span", "", ` ${notification.message}`),
          element("small", "", ` ${formatDate(notification.created_at)}`)
        );
        if (!notification.is_read) {
          const markRead = element("button", "reporter-button secondary", "Mark as read");
          markRead.type = "button";
          markRead.addEventListener("click", async () => {
            markRead.disabled = true;
            try {
              await request(`/api/reporter/notifications/${notification.id}/read`, "POST", {});
              notification.is_read = true;
              markRead.remove();
            } catch (error) {
              showMessage(error.message);
              markRead.disabled = false;
            }
          });
          item.append(markRead);
        }
        updateList.append(item);
      }
      if (updateList.childElementCount) updates.append(updateList);
      statusPanel.append(updates);
    }
    if (application.status === "approved") {
      statusPanel.append(element(
        "p",
        "reporter-next-step",
        !acceptedCurrentJobAgreement
          ? "Next: accept the current Reporter job agreement above. Then acknowledge the valid authority letter issued for your area. Mobile verification is optional."
          : pendingAuthority
            ? "Next: acknowledge the authority letter issued for your area. Mobile verification is optional."
            : activeAuthority
              ? "Your agreement and authority letter are complete, but access is still inactive. Refresh once; if the access check still fails, contact the newsroom. No separate role promotion is required."
              : "Your agreement is accepted. The newsroom will issue a valid authority letter for your assigned area."
      ));
    } else if (application.status === "active") {
      statusPanel.append(element(
        "p",
        hasReporterAccess ? "reporter-next-step success" : "reporter-next-step",
        hasReporterAccess
          ? "Your valid authority letter is acknowledged and reporter access is active."
          : !acceptedCurrentJobAgreement
            ? "Your current Reporter job agreement needs acceptance before newsroom access can be active."
            : pendingAuthority
              ? "Acknowledge the current authority letter issued for your area."
          : activeAuthority
              ? "Your agreement and authority letter are complete, but access is still inactive. Refresh once; if the access check still fails, contact the newsroom. No separate role promotion is required."
              : "No currently valid acknowledged authority letter was found. Contact an administrator to review your credential."
      ));
    } else if (application.status === "pending") {
      statusPanel.append(element("p", "reporter-next-step", "No action is needed now. Your account remains a subscriber while your application is reviewed."));
    }
  }
  if (reporter) {
    const details = element("div", "reporter-data-grid");
    details.append(dataItem("Reporter ID", reporter.reporter_code, true));
    statusPanel.append(details);
    if (Array.isArray(reporter.assignments) && reporter.assignments.length) {
      statusPanel.append(element("h3", "", "Reporter assignment history"));
      const history = element("div", "reporter-data-grid");
      reporter.assignments.forEach((assignment) => {
        history.append(dataItem(
          assignment.effective_to ? "Past assignment" : "Current assignment",
          `${assignment.state_name || ""} ${assignment.rto_code || ""} ${assignment.city_name || ""} · ${formatDate(assignment.effective_from)} – ${assignment.effective_to ? formatDate(assignment.effective_to) : "Current"}`
        ));
      });
      statusPanel.append(history);
    }
  }
  const submittedDocuments = Array.isArray(application?.documents) ? application.documents : [];
  if (submittedDocuments.length) {
    statusPanel.append(element("h3", "", "Your submitted documents"));
    const refreshDocuments = element("button", "reporter-button secondary", "Refresh document links");
    refreshDocuments.type = "button";
    refreshDocuments.addEventListener("click", async () => {
      refreshDocuments.disabled = true;
      await loadReporterDesk();
    });
    statusPanel.append(refreshDocuments);
    const documentGrid = element("div", "reporter-data-grid");
    const documentLabels = {
      profile_photo: "Profile photo",
      aadhaar_front: "Masked Aadhaar front",
      aadhaar_back: "Masked Aadhaar back",
      pan_card: "PAN card",
      bank_proof: "Bank proof"
    };
    submittedDocuments.forEach((document) => {
      const item = element("div", "reporter-data-item");
      item.append(element("span", "", documentLabels[document.document_type] || document.document_type));
      if (document.preview_url) {
        const link = element("a", "", "View / download");
        link.href = document.preview_url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        item.append(link);
      } else {
        item.append(element("strong", "", "Private document"));
      }
      documentGrid.append(item);
    });
    statusPanel.append(documentGrid);
  }
  if (application?.status === "needs_information") {
    renderApplicationForm("resubmit", application);
  } else if (application?.status === "rejected") {
    applicationPanel.replaceChildren();
    applicationPanel.hidden = true;
    statusPanel.append(element(
      "p",
      "reporter-next-step",
      "This application was not approved. Editing and resubmission are unavailable unless an administrator requests specific updates."
    ));
  } else if (!application && identity.role === "subscriber") {
    renderApplicationForm("new", reporterData.draft || null);
  }
  else {
    applicationPanel.replaceChildren();
    applicationPanel.hidden = true;
  }
  if (["approved", "active"].includes(application?.status)) renderReporterJobAgreement(application);
}

function renderCredentials() {
  const heading = element("div", "reporter-credential-header");
  heading.append(element("h2", "", "Staff credentials"));
  const refresh = element("button", "reporter-button secondary", "Check for new credentials");
  refresh.type = "button";
  refresh.addEventListener("click", async () => {
    refresh.disabled = true;
    try {
      const [statusResult, agreementResult] = await Promise.all([
        request("/api/reporter/status"),
        request("/api/reporter/staff-agreement")
      ]);
      reporterData = { ...reporterData, ...(statusResult.data || {}) };
      reporterJobAgreement = agreementResult.data?.agreement || null;
      reporterJobAgreementError = "";
      renderCredentials();
      showMessage("Reporter credentials refreshed.", true);
    } catch (error) {
      showMessage(`Reporter credentials could not be refreshed. ${error.message}`);
      refresh.disabled = false;
    }
  });
  heading.append(refresh);
  credentialsPanel.replaceChildren(heading);
  const credentials = Array.isArray(reporterData.credentials) ? reporterData.credentials : [];
  if (!credentials.length) {
    credentialsPanel.append(element("p", "reporter-empty", "No staff ID card or authority letter has been issued to this account."));
  }
  let expandedActionCard = false;
  credentials.forEach((credential) => {
    let displayStatus = currentCredentialStatus(credential);
    if (!credential.effective_status
        && credential.role === "reporter"
        && ["active", "pending_acceptance"].includes(displayStatus)) {
      const scope = credential.scope || credential.scope_snapshot || {};
      const reporterCode = reporterData.reporter?.reporter_code || "";
      const credentialReporterCode = credential.reporter_code_snapshot || credential.reporter_code || "";
      const assignmentMatches = reporterData.reporter?.assignments?.some((assignment) =>
        !assignment.effective_to
          && assignment.state_name === scope.state_name
          && assignment.rto_code === scope.rto_code
          && assignment.position_code === (
            scope.reporter_position_code
              || scope.reporter_type_code
              || scope.reporter_designation_code
          )
      );
      const reporterPrerequisites = reporterJobAgreement?.accepted === true
        && reporterCode
        && reporterCode === credentialReporterCode
        && assignmentMatches;
      if (credential.credential_type === "id_card") {
        displayStatus = reporterData.active_reporter_access === true && assignmentMatches
          ? "active"
          : reporterPrerequisites ? "pending_acceptance" : "inactive";
      } else if (credential.credential_type === "authority_letter") {
        displayStatus = credential.status === "active"
            && credential.acknowledged_at
            && reporterData.active_reporter_access === true
            && assignmentMatches
            && reporterCode === credentialReporterCode
          ? "active"
          : credential.status === "pending_acceptance" && reporterPrerequisites
            ? "pending_acceptance"
            : "inactive";
      }
    }
    const isPendingAuthority = credential.credential_type === "authority_letter"
      && credential.status === "pending_acceptance";
    const needsAgreementAcceptance = isPendingAuthority
      && reporterJobAgreement?.accepted !== true
      && ["inactive", "pending_acceptance"].includes(displayStatus);
    const needsAuthorityAcknowledgement = isPendingAuthority
      && reporterJobAgreement?.accepted === true
      && displayStatus === "pending_acceptance";
    const hasApplicantAction = needsAgreementAcceptance || needsAuthorityAcknowledgement;
    const isActionRequired = hasApplicantAction && !expandedActionCard;
    if (isActionRequired) expandedActionCard = true;
    const hasReporterIdCard = credentials.some((item) =>
      item.credential_type === "id_card"
        && ["active", "pending_acceptance"].includes(currentCredentialStatus(item))
    );
    const summaryMessage = isActionRequired
      ? needsAgreementAcceptance
        ? "Next: accept the current Reporter job agreement above."
        : "Next: acknowledge this authority letter."
      : credential.credential_type === "authority_letter"
          && displayStatus === "active"
          && !hasReporterIdCard
        ? "Accepted. The newsroom can issue your Reporter ID card next."
        : "";
    const statusLabel = isActionRequired
      ? "Action required"
      : displayStatus.replaceAll("_", " ");
    const statusClass = hasApplicantAction ? "pending_acceptance" : displayStatus;
    const card = element("details", "reporter-credential");
    card.open = isActionRequired;
    card.addEventListener("toggle", () => {
      if (!card.open) return;
      credentialsPanel.querySelectorAll("details.reporter-credential[open]").forEach((openCard) => {
        if (openCard !== card) openCard.open = false;
      });
    });
    const header = element("summary", "reporter-credential-summary");
    const summaryRow = element("div", "reporter-credential-summary-row");
    const summaryCopy = element("div", "reporter-credential-summary-copy");
    summaryCopy.append(element(
      "h3",
      "",
      credential.credential_type === "id_card" ? "Staff ID card" : "Reporter authority letter"
    ));
    if (summaryMessage) {
      summaryCopy.append(element("p", "reporter-credential-summary-note", summaryMessage));
    }
    summaryRow.append(
      summaryCopy,
      element("span", `reporter-status-pill ${statusClass}`, statusLabel)
    );
    header.append(summaryRow);
    card.append(header);
    const content = element("div", "reporter-credential-content");
    const values = element("div", "reporter-data-grid");
    values.append(
      dataItem("Reference", credential.reference_code, true),
      dataItem("Valid from", formatDate(credential.valid_from)),
      dataItem("Valid until", formatDate(credential.valid_until)),
      dataItem("Reporter ID", reporterData.reporter?.reporter_code || credential.reporter_code),
      dataItem(
        "Reporter position",
        credential.scope?.reporter_position
          || credential.scope?.reporter_type
          || credential.scope?.reporter_designation
          || credential.scope?.designation
      ),
      dataItem("Scope", [
        credential.scope?.state_name,
        credential.scope?.rto_code,
        credential.scope?.city_name
      ].filter(Boolean).join(" · ") || "—")
    );
    if (credential.credential_type === "authority_letter") {
      values.append(
        dataItem("Agreement version on record", credential.service_agreement_version),
        dataItem("Authorized by", [
          credential.authorized_signer_name,
          credential.authorized_signer_designation
        ].filter(Boolean).join(" · "))
      );
    }
    content.append(values);
    const actions = element("div", "reporter-credential-actions");
    const verify = element("a", "", "Verify credential");
    verify.href = `/credential?token=${encodeURIComponent(credential.verification_token)}`;
    verify.target = "_blank";
    verify.rel = "noopener noreferrer";
    actions.append(verify);
    if (["active", "pending_acceptance"].includes(displayStatus)) {
      const print = element("a", "", "Print / Save PDF");
      print.href = `/api/reporter/credentials/${encodeURIComponent(credential.id)}/print`;
      print.target = "_blank";
      print.rel = "noopener noreferrer";
      actions.append(print);
    }
    if (credential.credential_type === "authority_letter" && displayStatus === "pending_acceptance") {
      if (reporterJobAgreement?.accepted) {
        const form = element("form", "reporter-credential-actions");
        const typedName = addField(form, "Type your account name to acknowledge", "typed_name", "text", "", true);
        typedName.autocomplete = "name";
        const accountName = String(identity?.full_name || "").trim();
        form.append(element(
          "p",
          "reporter-field-help",
          accountName
            ? `Type your account name exactly as shown: ${accountName}`
            : "Your account profile has no saved full name. Contact the newsroom before acknowledging this letter."
        ));
        const acknowledge = element("button", "reporter-button", "Acknowledge");
        acknowledge.type = "submit";
        form.append(acknowledge);
        form.addEventListener("submit", async (event) => {
          event.preventDefault();
          acknowledge.disabled = true;
          try {
            await request(`/api/reporter/credentials/${credential.id}/acknowledge`, "POST", {
              typed_name: typedName.value.trim()
            });
            showMessage("Authority letter acknowledged. The newsroom can now issue your Reporter ID card.", true);
            const refreshed = await loadReporterDesk();
            if (refreshed && reporterData.active_reporter_access === true) {
              window.location.replace("/reporter/dashboard?welcome=1");
            }
          } catch (error) {
            showMessage(error.message);
          } finally {
            acknowledge.disabled = false;
          }
        });
        content.append(form);
      } else if (credential.status === "pending_acceptance" && !reporterJobAgreement?.accepted) {
        content.append(element(
          "p",
          "reporter-card-copy",
          "Accept the current Reporter job agreement above before acknowledging this letter. SMS OTP verification is optional."
        ));
      }
    }
    if (credential.credential_type === "authority_letter"
        && credential.status === "pending_acceptance"
        && displayStatus === "inactive"
        && reporterJobAgreement?.accepted) {
      content.append(element(
        "p",
        "reporter-card-copy",
        "This authority letter is not ready to acknowledge. Contact the newsroom and ask them to verify the account, Reporter ID, current assignment and accepted agreement."
      ));
    }
    if (credential.credential_type === "authority_letter" && displayStatus === "active"
        && !credentials.some((item) => item.credential_type === "id_card"
          && ["active", "pending_acceptance"].includes(currentCredentialStatus(item)))) {
      content.append(element(
        "p",
        "reporter-next-step success",
        "Your authority letter is acknowledged. The newsroom can now issue your Reporter ID card; it will appear here when ready."
      ));
    }
    actions.append(element("span", "", `Issued ${formatDate(credential.issued_at)}`));
    content.append(actions);
    card.append(content);
    credentialsPanel.append(card);
  });
  credentialsPanel.hidden = false;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function currentCredentialStatus(credential) {
  if (credential.effective_status) return credential.effective_status;
  if (!["active", "pending_acceptance"].includes(credential.status)) return credential.status;
  const today = new Date().toISOString().slice(0, 10);
  if (credential.valid_until < today) return "expired";
  if (credential.valid_from > today) return "not_yet_valid";
  return credential.status;
}

async function loadReporterDesk() {
  if (new URLSearchParams(window.location.search).get("confirmed") === "1") {
    showMessage("Your email is confirmed and your account is ready. You can now submit a reporter application; your account remains a subscriber until approval.", true);
    const url = new URL(window.location.href);
    url.searchParams.delete("confirmed");
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  }

  let sessionResult;
  try {
    sessionResult = await request("/api/auth/session");
  } catch (error) {
    if (error.message === "Sign in to access your reporter account.") {
      const signInLink = element("a", "reporter-button", "Sign in or create an account");
      signInLink.href = "/auth?mode=login&next=%2Freporter";
      renderReporterDeskFailure("Sign in to continue", error.message, signInLink);
    } else {
      const retry = element("button", "reporter-button", "Try again");
      retry.type = "button";
      retry.addEventListener("click", () => void loadReporterDesk());
      renderReporterDeskFailure(
        "We couldn't check your account",
        `Please check your connection and try again. ${error.message}`,
        retry
      );
      return false;
    }
    return false;
  }

  identity = sessionResult.identity;
  sessionPanel.className = "reporter-card";
  sessionPanel.removeAttribute("aria-busy");
  try {
    const draftRequest = identity.role === "subscriber"
      ? request("/api/reporter/application-draft")
      : Promise.resolve({ data: null });
    const [optionResult, statusResult, agreementResult, draftResult, notificationResult] = await Promise.all([
      request("/api/reporter/options"),
      request("/api/reporter/status"),
      request("/api/reporter/staff-agreement").catch((error) => ({ error: error.message })),
      draftRequest,
      request("/api/reporter/notifications").catch((error) => ({ error: error.message }))
    ]);
    options = optionResult.data || {};
    reporterData = {
      ...(statusResult.data || {}),
      draft: draftResult.data || null,
      notifications: notificationResult.data || [],
      notificationError: notificationResult.error || ""
    };
    reporterJobAgreement = agreementResult.data?.agreement || null;
    reporterJobAgreementError = agreementResult.error || "";
    sessionPanel.replaceChildren(
      element("h2", "", `Welcome, ${identity.name || identity.email}`),
      element(
        "p",
        "reporter-card-copy",
        reporterData.active_reporter_access
          ? "Your account remains a subscriber; your active Reporter assignment grants your newsroom access."
          : `Account role: ${identity.role}. Reporter access activates after application approval and required onboarding acknowledgements.`
      )
    );
    setReporterIntro(
      reporterData.application,
      reporterData.reporter,
      reporterData.active_reporter_access === true
    );
    renderStatus();
    renderCredentials();
    return true;
  } catch (error) {
    const missingDraftFunction = /chowk_reporter_get_application_draft|schema cache/i.test(error.message);
    const retry = element("button", "reporter-button", missingDraftFunction ? "Check again" : "Try again");
    retry.type = "button";
    retry.addEventListener("click", () => void loadReporterDesk());
    renderReporterDeskFailure(
      missingDraftFunction ? "Reporter database update required" : "We couldn't load your reporter desk",
      missingDraftFunction
        ? "Reporter application autosave needs migration 0103_reporter_application_drafts.sql. Ask the site administrator to apply pending Supabase migrations, then check again. Do not start the application until draft saving is available."
        : `You are signed in, but we couldn't load your reporter information. ${error.message}`,
      retry
    );
  }
}

async function reconcileReporterApplicationTimeout(error, resubmitting = false) {
  if (!isAmbiguousRequestError(error)
      || error.requestPath !== "/api/reporter/applications"
      || error.requestMethod !== "POST") return false;
  const statusLoaded = await loadReporterDesk();
  const application = statusLoaded ? reporterData.application : null;
  const updateConfirmed = application
    && (!resubmitting || application.status !== "needs_information");
  showMessage(updateConfirmed
    ? "The request timed out, but the updated application is shown below. Do not submit it again."
    : "The request timed out and its status could not be confirmed. Refresh your reporter desk before trying again.");
  return true;
}

function isAmbiguousRequestError(error) {
  return ["RequestTimeoutError", "RequestNetworkError", "RequestResponseError"].includes(error.name);
}

function renderReporterDeskFailure(title, description, action) {
  sessionPanel.className = "reporter-card reporter-session-notice";
  const actions = element("div", "reporter-session-actions");
  actions.append(action);
  sessionPanel.replaceChildren(
    element("h2", "", title),
    element("p", "reporter-card-copy", description),
    actions
  );
  applicationPanel.hidden = true;
  statusPanel.hidden = true;
  credentialsPanel.hidden = true;
  workflowBoard.hidden = true;
}

window.addEventListener("beforeunload", (event) => {
  if (!reporterDirty && !reporterUploadInProgress) return;
  event.preventDefault();
  event.returnValue = "";
});

loadReporterDesk();
