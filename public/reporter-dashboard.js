let dashboardData = null;
let workspaceArticles = [];
let workspaceWorkflowCounts = null;
let workspaceArticlesError = "";
let activePage = "overview";
let notificationPopover = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : new Intl.DateTimeFormat("en-IN", { dateStyle: "medium" }).format(date);
}

function indiaDateKey(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function formatMoney(amount, currency = "INR") {
  const number = Number(amount || 0);
  const currencyCode = /^[A-Z]{3}$/.test(String(currency || "").toUpperCase())
    ? String(currency).toUpperCase()
    : "INR";
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: currencyCode,
    maximumFractionDigits: 2
  }).format(number);
}

function statusPill(status) {
  return el("span", `reporter-dashboard-status ${String(status || "").toLowerCase().replaceAll("_", "-")}`, status || "—");
}

function showDashboardMessage(message, error = false) {
  const panel = document.querySelector("#reporter-dashboard-message");
  panel.textContent = message;
  panel.classList.toggle("error", error);
  panel.hidden = false;
  window.clearTimeout(showDashboardMessage.timer);
  showDashboardMessage.timer = window.setTimeout(() => { panel.hidden = true; }, 6000);
}

async function dashboardRequest(path, method = "GET", body) {
  const response = await fetch(path, {
    method,
    cache: "no-store",
    ...(body === undefined ? {} : {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The request could not be completed.");
  return result.data ?? result;
}

function pageHeading(eyebrow, title, description, action = null) {
  const heading = el("div", "reporter-dashboard-page-heading");
  const copy = el("div");
  copy.append(el("span", "reporter-dashboard-eyebrow", eyebrow), el("h1", "", title), el("p", "", description));
  heading.append(copy);
  if (action) heading.append(action);
  return heading;
}

function card(span, title) {
  const node = el("section", `reporter-dashboard-card reporter-dashboard-span-${span}`);
  if (title) node.append(el("h2", "", title));
  return node;
}

function metricCard(span, label, value) {
  const node = card(span);
  node.classList.add("reporter-dashboard-metric");
  node.append(el("strong", "", String(value)), el("span", "", label));
  return node;
}

function listItem(title, description, right) {
  const item = el("article", "reporter-dashboard-list-item");
  const copy = el("div");
  copy.append(el("strong", "", title), el("span", "", description));
  item.append(copy);
  if (right !== undefined) item.append(typeof right === "string" ? el("span", "", right) : right);
  return item;
}

function onboardingStep(title, description, state, action = null) {
  const item = el("li", "reporter-dashboard-onboarding-step");
  const content = el("div", "reporter-dashboard-onboarding-step-copy");
  content.append(el("strong", "", title), el("p", "", description));
  if (action) content.append(action);
  const badge = statusPill(state === "Complete" ? "completed"
    : state === "Waiting" ? "scheduled"
      : state === "Check needed" ? "error" : "pending");
  badge.textContent = state;
  item.append(content, badge);
  return item;
}

function currentAuthorityLetter(credentials) {
  const today = indiaDateKey(new Date());
  return (credentials || []).find((credential) =>
    credential.credential_type === "authority_letter"
      && credential.status === "active"
      && credential.acknowledged_at
      && credential.valid_from <= today
      && credential.valid_until >= today
  );
}

function currentReporterIdCard(credentials) {
  const today = indiaDateKey(new Date());
  return (credentials || []).find((credential) =>
    credential.credential_type === "id_card"
      && credential.status === "active"
      && credential.valid_from <= today
      && credential.valid_until >= today
  );
}

function renderOnboarding(status, agreement, agreementError = "") {
  document.body.classList.add("reporter-dashboard-onboarding");
  document.querySelector(".reporter-dashboard-nav").hidden = true;
  document.querySelector(".workspace-nav-label").hidden = true;
  document.querySelector(".workspace-sidebar-note").hidden = true;
  document.querySelector("#reporter-dashboard-notifications").hidden = true;
  document.querySelector("#reporter-dashboard-page-label").textContent = "Onboarding";
  document.querySelector("#reporter-dashboard-code").textContent =
    status.reporter?.reporter_code || "Onboarding";

  const root = document.querySelector("#reporter-dashboard-page");
  const accountUrl = "/reporter?manage=1#reporter-status";
  const accountAction = (label) => {
    const link = el("a", "reporter-dashboard-button", label);
    link.href = accountUrl;
    return link;
  };
  const application = status.application || {};
  const reporterCode = status.reporter?.reporter_code || "";
  const hasCurrentAssignment = (status.reporter?.assignments || [])
    .some((assignment) => !assignment.effective_to);
  const hasAcceptedAgreement = agreement?.accepted === true;
  const authorityLetter = currentAuthorityLetter(status.credentials);
  const idCard = currentReporterIdCard(status.credentials);
  const pendingAuthority = (status.credentials || []).some((credential) =>
    credential.credential_type === "authority_letter"
      && credential.status === "pending_acceptance"
  );
  const steps = [
    onboardingStep(
      "Application approved",
      "Your application review is complete.",
      "Complete"
    ),
    onboardingStep(
      "Stable Reporter Code",
      reporterCode || "No Reporter Code is recorded. Contact the newsroom to check your approved application.",
      reporterCode ? "Complete" : "Action needed"
    ),
    onboardingStep(
      "Current reporting assignment",
      hasCurrentAssignment
        ? "Your current reporting area and position are recorded."
        : "A current reporting area and position are required for access. Contact the newsroom if they are missing.",
      hasCurrentAssignment ? "Complete" : "Action needed"
    ),
    onboardingStep(
      "Current Reporter job agreement",
      agreementError
        ? `The agreement status could not be verified. ${agreementError}`
        : hasAcceptedAgreement
          ? `Version ${agreement.version || ""} is accepted.`
          : "Review and accept the current agreement in your Reporter account.",
      hasAcceptedAgreement ? "Complete" : "Action needed",
      hasAcceptedAgreement ? null : accountAction("Review agreement")
    ),
    onboardingStep(
      "Authority letter",
      authorityLetter
        ? "Your current authority letter is acknowledged and valid."
        : pendingAuthority
          ? "Acknowledge the authority letter issued for your assignment."
          : "Waiting for the newsroom to issue a valid authority letter.",
      authorityLetter ? "Complete" : pendingAuthority ? "Action needed" : "Waiting",
      authorityLetter ? null : accountAction(pendingAuthority ? "Review authority letter" : "View Reporter account")
    ),
    onboardingStep(
      "Reporter workspace access",
      status.active_reporter_access === true
        ? "Your Reporter workspace is active."
        : hasAcceptedAgreement && Boolean(authorityLetter)
          ? "Your agreement and authority letter are complete, but access is still inactive. There is no separate role-promotion step; refresh, then contact the newsroom if this persists."
          : "Access activates when the required agreement and authority-letter steps are complete.",
      status.active_reporter_access === true ? "Complete"
        : hasAcceptedAgreement && Boolean(authorityLetter) ? "Check needed" : "Waiting"
    ),
    onboardingStep(
      "Reporter ID card",
      idCard
        ? "Your current Reporter ID card is issued."
        : "The newsroom issues the card separately after you acknowledge the authority letter; the card does not activate access.",
      idCard ? "Complete" : "Waiting"
    )
  ];
  const list = el("ol", "reporter-dashboard-onboarding-list");
  steps.forEach((step) => list.append(step));

  const cardNode = card(12, "Your activation checklist");
  cardNode.append(list);
  const completeRequirements = hasAcceptedAgreement && Boolean(authorityLetter);
  const message = completeRequirements
    ? "Your required acknowledgements are complete. If access is not active, refresh once; no administrator role promotion is required. Contact the newsroom if the access check still fails."
    : application.status === "active"
      ? "Your Reporter account needs an onboarding or access review. Check the steps above, then contact the newsroom if access remains pending."
      : "Your application is approved. Complete the remaining steps above to activate your Reporter workspace.";
  const summary = el("section", "reporter-dashboard-onboarding-summary");
  const accessBadge = statusPill("pending");
  accessBadge.textContent = application.status === "active" ? "Access review" : "Onboarding";
  summary.append(
    accessBadge,
    el("p", "", message),
    accountAction("Open Reporter account")
  );
  root.replaceChildren(
    pageHeading("Reporter onboarding", "Welcome to your Reporter workspace", "Your application and onboarding are together here. Complete the required steps to unlock newsroom tools."),
    summary,
    cardNode
  );
}

function field(labelText, name, type = "text", value = "", options = {}) {
  const wrapper = el("label", `reporter-dashboard-field${options.full ? " full" : ""}`);
  wrapper.append(el("span", "", labelText));
  const control = document.createElement(type === "textarea" ? "textarea" : type === "select" ? "select" : "input");
  control.name = name;
  if (type !== "textarea" && type !== "select") control.type = type;
  if (options.required) control.required = true;
  if (options.min) control.min = options.min;
  if (options.max) control.max = options.max;
  if (type !== "select") control.value = value || "";
  if (type === "textarea") control.value = value || "";
  if (options.placeholder) control.placeholder = options.placeholder;
  if (type === "select") {
    (options.values || []).forEach((optionValue) => {
      const option = el("option", "", typeof optionValue === "string" ? optionValue : optionValue.label);
      option.value = typeof optionValue === "string" ? optionValue : optionValue.value;
      option.selected = option.value === value;
      control.append(option);
    });
  }
  wrapper.append(control);
  return { wrapper, control };
}

async function loadDashboard() {
  const page = document.querySelector("#reporter-dashboard-page");
  page.innerHTML = '<div class="reporter-dashboard-loading">Loading your Reporter dashboard…</div>';
  try {
    const status = await dashboardRequest("/api/reporter/status");
    if (status.active_reporter_access !== true) {
      if (!["approved", "active"].includes(status.application?.status)) {
        window.location.replace("/reporter");
        return;
      }
      const agreementResult = await dashboardRequest("/api/reporter/staff-agreement")
        .then((agreement) => ({ agreement, error: "" }))
        .catch((error) => ({ agreement: null, error: error.message }));
      renderOnboarding(status, agreementResult.agreement, agreementResult.error);
      return;
    }
    const [dashboard, articlesResult] = await Promise.all([
      dashboardRequest("/api/reporter/dashboard"),
      dashboardRequest("/api/workspace/articles").then(
        (articles) => ({ articles, error: "" }),
        (error) => ({ articles: { articles: [] }, error: error.message })
      )
    ]);
    dashboardData = dashboard;
    workspaceArticlesError = articlesResult.error;
    const articles = articlesResult.articles;
    workspaceArticles = Array.isArray(articles.articles) ? articles.articles : [];
    workspaceWorkflowCounts = articles.workflow_counts || null;
    const profile = dashboard.reporter_status?.profile || dashboard.reporter_status?.application?.profile || {};
    const identityName = profile.full_name || "Reporter";
    document.querySelector("#reporter-dashboard-name").textContent = identityName;
    document.querySelector("#reporter-dashboard-code").textContent = dashboard.reporter_profile?.reporter_code || "Reporter account";
    document.querySelector("#reporter-dashboard-avatar").textContent = identityName.slice(0, 1).toUpperCase();
    renderPage(activePage);
    renderNotificationPopover();
    if (new URLSearchParams(window.location.search).get("welcome") === "1") {
      showDashboardMessage("Your Reporter access is active. Welcome to your Dashboard.");
    }
  } catch (error) {
    page.replaceChildren(el("div", "reporter-dashboard-empty", error.message));
  }
}

function renderOverview(root) {
  const status = dashboardData.reporter_status || {};
  const assignment = dashboardData.assignment;
  const pitches = dashboardData.pitches || [];
  const tasks = dashboardData.tasks || [];
  const calendar = dashboardData.calendar || [];
  const notifications = dashboardData.notifications || [];
  const storyCount = (status) => {
    const count = workspaceWorkflowCounts?.[status];
    return Number.isSafeInteger(count) ? count : null;
  };
  const draftCount = storyCount("draft");
  const reviewCount = storyCount("in_review");
  const changesCount = storyCount("changes_requested");
  const publishedCount = storyCount("published");
  const action = el("div", "reporter-dashboard-actions");
  const newStory = el("button", "reporter-dashboard-button primary", "New story");
  newStory.type = "button";
  newStory.addEventListener("click", () => renderPage("stories"));
  action.append(newStory);
  root.append(pageHeading("Reporter dashboard", "Good to have you here", "Your home for newsroom stories, field assignments, documents, finance, training and support.", action));

  const grid = el("div", "reporter-dashboard-grid");
  grid.append(
    metricCard(3, "Draft / active stories", workspaceArticlesError || draftCount === null || reviewCount === null || changesCount === null ? "—" : draftCount + reviewCount + changesCount),
    metricCard(3, "Published stories", workspaceArticlesError || publishedCount === null ? "—" : publishedCount),
    metricCard(3, "Open pitches", pitches.filter((pitch) => ["submitted", "draft"].includes(pitch.status)).length),
    metricCard(3, "Open tasks", tasks.filter((task) => task.status !== "completed" && task.status !== "cancelled").length)
  );
  if (workspaceArticlesError) {
    const storyError = card(12, "Story data unavailable");
    storyError.append(el("p", "", `Your Reporter data loaded, but the story workspace could not be reached: ${workspaceArticlesError}`));
    grid.append(storyError);
  }

  const assignmentCard = card(8, "Current assignment");
  if (assignment) {
    assignmentCard.append(
      el("p", "", `${assignment.user_id ? "Active coverage assignment" : "No assignment"}`),
      statusPill("active"),
      el("p", "reporter-dashboard-list-item", [
        assignment.position_name,
        [assignment.state_name, assignment.rto_code, assignment.location_name].filter(Boolean).join(" · ")
      ].filter(Boolean).join(" · ") || "Assigned reporting area details are unavailable."),
      el("p", "reporter-dashboard-list-item", `Assignment from ${formatDate(assignment.effective_from)}. Review your territory and scheduled duties below.`)
    );
  } else {
    assignmentCard.append(el("div", "reporter-dashboard-empty", "No active assignment is currently recorded."));
  }
  grid.append(assignmentCard);

  const profileCard = card(4, "Reporter identity");
  const authorityLetter = currentAuthorityLetter(status.credentials);
  profileCard.append(
    el("strong", "", dashboardData.reporter_profile?.reporter_code || "Reporter ID pending"),
    el("p", "", authorityLetter ? "Current authority letter acknowledged" : "Authority letter needs review."),
    statusPill(status.active_reporter_access ? "active" : status.application?.status || "subscriber")
  );
  grid.append(profileCard);

  const recentCard = card(7, "Recent activity");
  const activity = (dashboardData.activity || []).slice(0, 5);
  if (!activity.length) recentCard.append(el("div", "reporter-dashboard-empty", "No recent activity is recorded."));
  else activity.forEach((item) => recentCard.append(listItem(item.title, item.description, formatDate(item.created_at))));
  grid.append(recentCard);

  const notificationCard = card(5, "Notifications");
  if (!notifications.length) notificationCard.append(el("div", "reporter-dashboard-empty", "You are all caught up."));
  else notifications.slice(0, 5).forEach((item) => notificationCard.append(listItem(item.title, item.message, statusPill(item.is_read ? "Read" : "Unread"))));
  grid.append(notificationCard);

  const upcomingCard = card(12, "Upcoming calendar");
  if (!calendar.length) upcomingCard.append(el("div", "reporter-dashboard-empty", "No calendar events are scheduled."));
  else calendar.slice(0, 6).forEach((item) => upcomingCard.append(listItem(item.title, item.description || item.event_type, formatDate(item.starts_at))));
  grid.append(upcomingCard);
  root.append(grid);
}

function renderPitches(root) {
  root.append(pageHeading("Editorial planning", "Story pitches", "Pitch an idea and track its editorial review."));
  const grid = el("div", "reporter-dashboard-grid");
  const pitchesCard = card(7, "Your pitches");
  const pitches = dashboardData.pitches || [];
  if (!pitches.length) pitchesCard.append(el("div", "reporter-dashboard-empty", "You have not submitted any pitches."));
  else pitches.forEach((pitch) => pitchesCard.append(listItem(pitch.title, pitch.summary, statusPill(pitch.status))));
  grid.append(pitchesCard);

  const formCard = card(5, "Create pitch");
  const form = el("form", "reporter-dashboard-form");
  const title = field("Pitch title", "title", "text", "", { required: true, full: true });
  const summary = field("Story summary", "summary", "textarea", "", { required: true, full: true, placeholder: "What is the story, why now, and what sources or evidence will you use?" });
  form.append(title.wrapper, summary.wrapper);
  const submit = el("button", "reporter-dashboard-button primary", "Submit pitch");
  submit.type = "submit";
  form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/pitches", "POST", {
        title: title.control.value,
        summary: summary.control.value
      });
      showDashboardMessage("Pitch submitted.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  formCard.append(form);
  grid.append(formCard);
  root.append(grid);
}

function renderAssignments(root) {
  root.append(pageHeading("Field operations", "Assignments & coverage", "View your assignment, active territory, tasks and leave status."));
  const grid = el("div", "reporter-dashboard-grid");
  const assignmentCard = card(8, "Current assignment");
  const assignment = dashboardData.assignment;
  if (assignment) {
    assignmentCard.append(
      el("p", "", [
        assignment.position_name,
        [assignment.state_name, assignment.rto_code, assignment.location_name].filter(Boolean).join(" · ")
      ].filter(Boolean).join(" · ") || "Assigned reporting area details are unavailable."),
      el("p", "", `Effective from ${formatDate(assignment.effective_from)}${assignment.effective_to ? ` to ${formatDate(assignment.effective_to)}` : ""}.`),
      statusPill("active")
    );
  } else assignmentCard.append(el("div", "reporter-dashboard-empty", "No active assignment."));
  grid.append(assignmentCard);

  const taskCard = card(4, "Tasks");
  const tasks = dashboardData.tasks || [];
  if (!tasks.length) taskCard.append(el("div", "reporter-dashboard-empty", "No assigned tasks."));
  else tasks.forEach((task) => taskCard.append(listItem(task.title, task.description || "No details", statusPill(task.status))));
  grid.append(taskCard);

  const availabilityCard = card(6, "Availability");
  const availability = dashboardData.availability || [];
  if (!availability.length) availabilityCard.append(el("div", "reporter-dashboard-empty", "No availability periods added."));
  else availability.forEach((item) => availabilityCard.append(listItem(`${formatDate(item.available_from)} – ${formatDate(item.available_until)}`, item.note || "Available", statusPill("Active"))));

  const form = el("form", "reporter-dashboard-form");
  const from = field("Available from", "available_from", "date", "", { required: true });
  const until = field("Available until", "available_until", "date", "", { required: true });
  const note = field("Availability note", "note", "text", "", { full: true, placeholder: "Contact preference or field availability" });
  form.append(from.wrapper, until.wrapper, note.wrapper);
  const submit = el("button", "reporter-dashboard-button primary", "Save availability");
  submit.type = "submit";
  form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/availability", "POST", {
        available_from: from.control.value,
        available_until: until.control.value,
        note: note.control.value
      });
      showDashboardMessage("Availability saved.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  availabilityCard.append(form);
  grid.append(availabilityCard);

  const leaveCard = card(6, "Leave requests");
  const leaves = dashboardData.leave || [];
  if (!leaves.length) leaveCard.append(el("div", "reporter-dashboard-empty", "No leave requests."));
  else leaves.forEach((item) => leaveCard.append(listItem(`${formatDate(item.leave_from)} – ${formatDate(item.leave_until)}`, item.reason, statusPill(item.status))));
  const leaveForm = el("form", "reporter-dashboard-form");
  const lf = field("From", "leave_from", "date", "", { required: true });
  const lu = field("Until", "leave_until", "date", "", { required: true });
  const lr = field("Reason", "reason", "textarea", "", { required: true, full: true });
  leaveForm.append(lf.wrapper, lu.wrapper, lr.wrapper);
  const leaveSubmit = el("button", "reporter-dashboard-button primary", "Submit leave request");
  leaveSubmit.type = "submit";
  leaveForm.append(leaveSubmit);
  leaveForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    leaveSubmit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/leave", "POST", {
        leave_from: lf.control.value,
        leave_until: lu.control.value,
        reason: lr.control.value
      });
      showDashboardMessage("Leave request submitted.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      leaveSubmit.disabled = false;
    }
  });
  leaveCard.append(leaveForm);
  grid.append(leaveCard);
  root.append(grid);
}

function renderCalendar(root) {
  root.append(pageHeading("Schedule", "Calendar", "Assignments, interviews, deadlines, travel and training."));
  const grid = el("div", "reporter-dashboard-grid");
  const calendarCard = card(12, "Next 30 days");
  const calendar = el("div", "reporter-dashboard-calendar");
  const events = dashboardData.calendar || [];
  for (let index = 0; index < 30; index += 1) {
    const date = new Date();
    date.setDate(date.getDate() + index);
    const day = el("article", "reporter-dashboard-calendar-day");
    day.append(el("strong", "", date.toLocaleDateString("en-IN", { weekday: "short", day: "numeric" })));
    events.filter((event) => indiaDateKey(event.starts_at) === indiaDateKey(date))
      .forEach((event) => day.append(el("div", "reporter-dashboard-calendar-event", event.title)));
    calendar.append(day);
  }
  calendarCard.append(calendar);
  grid.append(calendarCard);

  const formCard = card(12, "Add calendar event");
  const form = el("form", "reporter-dashboard-form");
  const title = field("Event title", "title", "text", "", { required: true, full: true });
  const type = field("Event type", "event_type", "select", "event", {
    values: ["interview", "travel", "meeting", "event"]
  });
  const starts = field("Starts", "starts_at", "datetime-local", "", { required: true });
  const ends = field("Ends", "ends_at", "datetime-local", "", {});
  const description = field("Description", "description", "textarea", "", { full: true });
  form.append(title.wrapper, type.wrapper, starts.wrapper, ends.wrapper, description.wrapper);
  const submit = el("button", "reporter-dashboard-button primary", "Add event");
  submit.type = "submit";
  form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/calendar", "POST", {
        title: title.control.value,
        event_type: type.control.value,
        starts_at: starts.control.value ? new Date(starts.control.value).toISOString() : null,
        ends_at: ends.control.value ? new Date(ends.control.value).toISOString() : null,
        description: description.control.value
      });
      showDashboardMessage("Calendar event added.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  formCard.append(form);
  grid.append(formCard);
  root.append(grid);
}

function renderAnalytics(root) {
  root.append(pageHeading("Performance", "Analytics", "Story volume, publication outcomes and engagement indicators."));
  const grid = el("div", "reporter-dashboard-grid");
  const storyCounts = workspaceWorkflowCounts || {};
  const exactCount = (status) => Number.isSafeInteger(storyCounts[status]) ? storyCounts[status] : "—";
  grid.append(
    metricCard(3, "Published", workspaceArticlesError ? "—" : exactCount("published")),
    metricCard(3, "In review", workspaceArticlesError ? "—" : exactCount("in_review")),
    metricCard(3, "Changes requested", workspaceArticlesError ? "—" : exactCount("changes_requested")),
    metricCard(3, "Drafts", workspaceArticlesError ? "—" : exactCount("draft"))
  );
  const chartCard = card(8, "Monthly publication trend");
  const chart = el("div", "reporter-dashboard-chart");
  const publishedByMonth = dashboardData.story_analytics?.published_by_month || [];
  const maxMonthlyCount = Math.max(1, ...publishedByMonth.map((month) => Number(month.count) || 0));
  publishedByMonth.forEach((month) => {
    const monthColumn = el("div", "reporter-dashboard-chart-month");
    const monthCount = Number(month.count) || 0;
    const bar = el("span", "reporter-dashboard-chart-bar");
    bar.style.height = `${Math.max(8, (monthCount / maxMonthlyCount) * 145)}px`;
    bar.title = `${month.label}: ${monthCount} stories`;
    monthColumn.append(bar, el("small", "", month.label));
    chart.append(monthColumn);
  });
  if (workspaceArticlesError) chartCard.append(el("div", "reporter-dashboard-empty", `Story analytics could not be loaded: ${workspaceArticlesError}`));
  else if (!publishedByMonth.length) chartCard.append(el("div", "reporter-dashboard-empty", "No publication history is available."));
  else chartCard.append(chart);
  grid.append(chartCard);
  const outcomesCard = card(4, "Latest outcomes");
  if (workspaceArticlesError) outcomesCard.append(el("div", "reporter-dashboard-empty", `Story outcomes could not be loaded: ${workspaceArticlesError}`));
  else if (!workspaceArticles.length) outcomesCard.append(el("div", "reporter-dashboard-empty", "No reporting activity yet."));
  else workspaceArticles.slice(0, 8).forEach((article) => outcomesCard.append(listItem(article.title || "Untitled", formatDate(article.updated_at), statusPill(article.workflow_status))));
  grid.append(outcomesCard);
  root.append(grid);
}

function renderDocuments(root) {
  root.append(pageHeading("Records", "Documents & legal records", "Application documents, agreements, credentials and verified records."));
  const grid = el("div", "reporter-dashboard-grid");
  const applicationCard = card(6, "Application documents");
  const documents = dashboardData.reporter_status?.application?.documents || [];
  if (!documents.length) applicationCard.append(el("div", "reporter-dashboard-empty", "No submitted application documents."));
  else documents.forEach((document) => {
    const item = listItem(document.document_type.replaceAll("_", " "), "Private authorized document", formatDate(document.created_at));
    if (document.preview_url) {
      const link = el("a", "reporter-dashboard-button", "Open");
      link.href = document.preview_url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      item.lastElementChild?.replaceWith(link);
    }
    applicationCard.append(item);
  });
  grid.append(applicationCard);

  const credentialCard = card(6, "Credentials");
  const credentials = dashboardData.reporter_status?.credentials || [];
  if (!credentials.length) credentialCard.append(el("div", "reporter-dashboard-empty", "No credentials issued."));
  else credentials.forEach((credential) => {
    credentialCard.append(listItem(
      credential.credential_type === "id_card" ? "Staff ID card" : "Authority letter",
      `${credential.reference_code || "No reference"} · Valid to ${formatDate(credential.valid_until)}`,
      statusPill(credential.status)
    ));
  });
  grid.append(credentialCard);

  const agreementCard = card(12, "Legal agreements");
  agreementCard.append(
    el("a", "reporter-dashboard-button", "Open Reporter account"),
    el("p", "", "Accepted agreement receipts and the current Reporter job agreement are available from your Reporter account.")
  );
  agreementCard.querySelector("a").href = "/reporter?manage=1";
  grid.append(agreementCard);
  root.append(grid);
}

function renderFinance(root) {
  root.append(pageHeading("Finance", "Expenses & payouts", "Submit field expenses and track payout cycles."));
  const grid = el("div", "reporter-dashboard-grid");
  const payoutCard = card(6, "Payouts");
  const payouts = dashboardData.payouts || [];
  if (!payouts.length) payoutCard.append(el("div", "reporter-dashboard-empty", "No payouts have been issued."));
  else payouts.forEach((payout) => payoutCard.append(listItem(
    `${formatDate(payout.period_start)} – ${formatDate(payout.period_end)}`,
    `Net ${formatMoney(payout.net_amount, payout.currency)}${payout.reference ? ` · ${payout.reference}` : ""}`,
    statusPill(payout.status)
  )));
  grid.append(payoutCard);

  const expenseCard = card(6, "Submit expense");
  const form = el("form", "reporter-dashboard-form");
  const date = field("Expense date", "expense_date", "date", "", { required: true });
  const category = field("Category", "category", "text", "", { required: true, placeholder: "Travel, equipment, mobile..." });
  const amount = field("Amount", "amount", "number", "", { required: true, min: "0.01" });
  const description = field("Description", "description", "textarea", "", { required: true, full: true });
  form.append(date.wrapper, category.wrapper, amount.wrapper, description.wrapper);
  const submit = el("button", "reporter-dashboard-button primary", "Submit expense");
  submit.type = "submit";
  form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/expenses", "POST", {
        expense_date: date.control.value,
        category: category.control.value,
        amount: amount.control.value,
        description: description.control.value,
        currency: "INR"
      });
      showDashboardMessage("Expense submitted.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  expenseCard.append(form);
  grid.append(expenseCard);

  const historyCard = card(12, "Expense history");
  const expenses = dashboardData.expenses || [];
  if (!expenses.length) historyCard.append(el("div", "reporter-dashboard-empty", "No expense claims."));
  else expenses.forEach((expense) => historyCard.append(listItem(
    expense.category,
    `${expense.description || "No description"} · ${formatDate(expense.expense_date)}`,
    el("span", "", `${formatMoney(expense.amount, expense.currency)} · ${expense.status}`)
  )));
  grid.append(historyCard);
  root.append(grid);
}

function renderTraining(root) {
  root.append(pageHeading("Learning", "Training & compliance", "Complete required policy, safety, ethics and systems training."));
  const grid = el("div", "reporter-dashboard-grid");
  const training = dashboardData.training || [];
  if (!training.length) {
    const empty = card(12, "Training");
    empty.append(el("div", "reporter-dashboard-empty", "No training assigned."));
    grid.append(empty);
  }
  training.forEach((entry) => {
    const item = card(6, entry.training.title);
    item.append(el("p", "", entry.training.description || "Chowk training module"));
    if (entry.training.content_text) item.append(el("p", "", entry.training.content_text));
    if (entry.training.content_url) {
      const material = el("a", "reporter-dashboard-button", "Open training material");
      material.href = entry.training.content_url;
      material.target = "_blank";
      material.rel = "noopener noreferrer";
      item.append(material);
    }
    const completionExpired = Boolean(
      entry.completion?.expires_at
      && new Date(entry.completion.expires_at).getTime() < Date.now()
    );
    const completed = Boolean(entry.completion) && !completionExpired;
    item.append(statusPill(completed ? "Completed" : entry.training.is_required ? "Required" : "Optional"));
    if (completionExpired) item.append(el("p", "", "Your completion has expired; review and attest again."));
    if (!completed) {
      const attestation = el("label", "reporter-dashboard-check");
      const confirmed = document.createElement("input");
      confirmed.type = "checkbox";
      confirmed.required = true;
      attestation.append(confirmed, el("span", "", "I confirm that I completed this training."));
      const complete = el("button", "reporter-dashboard-button primary", completionExpired ? "Confirm again" : "Confirm completion");
      complete.type = "button";
      complete.disabled = true;
      confirmed.addEventListener("change", () => { complete.disabled = !confirmed.checked; });
      complete.addEventListener("click", async () => {
        complete.disabled = true;
        try {
          await dashboardRequest("/api/reporter/dashboard/training", "POST", {
            training_id: entry.training.id,
            attested: confirmed.checked
          });
          showDashboardMessage("Training completion recorded.", false);
          await loadDashboard();
        } catch (error) {
          showDashboardMessage(error.message, true);
          complete.disabled = false;
        }
      });
      item.append(attestation, complete);
    } else {
      item.append(el("p", "", `Completed ${formatDate(entry.completion.completed_at)}${entry.completion.certificate_reference ? ` · ${entry.completion.certificate_reference}` : ""}`));
    }
    grid.append(item);
  });
  root.append(grid);
}

function renderSupport(root) {
  root.append(pageHeading("Help", "Support centre", "Create and track technical, editorial, finance and safety support requests."));
  const grid = el("div", "reporter-dashboard-grid");
  const ticketCard = card(7, "Support tickets");
  const tickets = dashboardData.tickets || [];
  if (!tickets.length) ticketCard.append(el("div", "reporter-dashboard-empty", "No support tickets."));
  else tickets.forEach((entry) => {
    const ticket = entry.ticket || entry;
    const row = listItem(ticket.subject, ticket.description, statusPill(ticket.status));
    (entry.messages || []).forEach((message) => {
      row.append(listItem(
        message.is_admin ? "Support team" : "You",
        message.message,
        formatDate(message.created_at)
      ));
    });
    if (ticket.status !== "closed") {
      const replyForm = el("form", "reporter-dashboard-form");
      const reply = field("Reply", "message", "textarea", "", { required: true, full: true });
      const send = el("button", "reporter-dashboard-button", "Send reply");
      send.type = "submit";
      replyForm.append(reply.wrapper, send);
      replyForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        send.disabled = true;
        try {
          await dashboardRequest(`/api/reporter/dashboard/support/${ticket.id}/reply`, "POST", {
            message: reply.control.value
          });
          showDashboardMessage("Support reply sent.", false);
          await loadDashboard();
        } catch (error) {
          showDashboardMessage(error.message, true);
          send.disabled = false;
        }
      });
      row.append(replyForm);
    }
    ticketCard.append(row);
  });
  grid.append(ticketCard);

  const formCard = card(5, "Create ticket");
  const form = el("form", "reporter-dashboard-form");
  const category = field("Category", "category", "select", "General", {
    full: true,
    values: ["General", "Editorial", "Technical", "Finance", "Credentials", "Safety"]
  });
  const subject = field("Subject", "subject", "text", "", { required: true, full: true });
  const description = field("Description", "description", "textarea", "", { required: true, full: true });
  form.append(category.wrapper, subject.wrapper, description.wrapper);
  const submit = el("button", "reporter-dashboard-button primary", "Create ticket");
  submit.type = "submit";
  form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/support", "POST", {
        category: category.control.value,
        subject: subject.control.value,
        description: description.control.value
      });
      showDashboardMessage("Support ticket created.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  formCard.append(form);
  grid.append(formCard);
  root.append(grid);
}

function renderSafety(root) {
  root.append(pageHeading("Safety", "Safety check-in", "Share your status and location for newsroom safety support."));
  const grid = el("div", "reporter-dashboard-grid");
  const checkinCard = card(6, "Create check-in");
  const form = el("form", "reporter-dashboard-form");
  const status = field("Status", "status", "select", "safe", {
    required: true,
    full: true,
    values: [
      { value: "safe", label: "Safe" },
      { value: "needs_help", label: "Needs help" },
      { value: "incident", label: "Incident" },
      { value: "overdue", label: "Overdue" }
    ]
  });
  const location = field("Location", "location", "text", "", { required: false, full: true, placeholder: "Area, city or assignment location" });
  const note = field("Note", "note", "textarea", "", { required: false, full: true });
  form.append(status.wrapper, location.wrapper, note.wrapper);
  const submit = el("button", "reporter-dashboard-button primary", "Send check-in");
  submit.type = "submit";
  form.append(submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      await dashboardRequest("/api/reporter/dashboard/safety", "POST", {
        status: status.control.value,
        location: location.control.value,
        note: note.control.value
      });
      showDashboardMessage("Safety check-in recorded.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  checkinCard.append(form);
  grid.append(checkinCard);

  const historyCard = card(6, "Check-in history");
  const safety = dashboardData.safety || [];
  if (!safety.length) historyCard.append(el("div", "reporter-dashboard-empty", "No safety check-ins."));
  else safety.forEach((item) => historyCard.append(listItem(
    item.location_text || "Location not provided",
    [item.note, item.reviewer_note ? `Admin follow-up: ${item.reviewer_note}` : ""].filter(Boolean).join(" · ") || "No note",
    statusPill(item.status)
  )));
  grid.append(historyCard);
  root.append(grid);
}

function renderProfile(root) {
  root.append(pageHeading("Account", "Profile & preferences", "Manage dashboard notifications, language, public profile and safety preferences."));
  const grid = el("div", "reporter-dashboard-grid");
  const cardNode = card(8, "Preferences");
  const profile = dashboardData.profile || {};
  const form = el("form", "reporter-dashboard-form");
  const language = field("Preferred language", "preferred_language", "text", profile.preferred_language || "", { full: true });
  const availability = field("Availability note", "availability_note", "textarea", profile.availability_note || "", { full: true });
  const slug = field("Public profile slug", "public_profile_slug", "text", profile.public_profile_slug || "", { placeholder: "for-example-name" });
  slug.control.pattern = "[a-z0-9]+(?:-[a-z0-9]+)*";
  slug.control.maxLength = 80;
  const bio = field("Public bio", "public_bio", "textarea", profile.public_bio || "", { full: true });
  form.append(language.wrapper, availability.wrapper, slug.wrapper, bio.wrapper);
  [
    ["notification_email", "Email notifications", profile.notification_email !== false],
    ["notification_sms", "SMS notifications", profile.notification_sms !== false],
    ["notification_in_app", "In-app notifications", profile.notification_in_app !== false],
    ["public_profile_enabled", "Enable public profile", profile.public_profile_enabled === true],
    ["emergency_safety_opt_in", "Enable safety check-in reminders", profile.emergency_safety_opt_in === true]
  ].forEach(([name, label, checked]) => {
    const wrapper = el("label", "reporter-dashboard-check");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.name = name;
    input.checked = checked;
    wrapper.append(input, el("span", "", label));
    form.append(wrapper);
  });
  const submit = el("button", "reporter-dashboard-button primary", "Save preferences");
  submit.type = "submit";
  form.append(submit);
  const deliveryNote = el(
    "p",
    "reporter-dashboard-help",
    `Delivery services: email ${dashboardData.delivery_channels?.email ? "configured" : "not configured"}; SMS ${dashboardData.delivery_channels?.sms ? "configured" : "not configured"}.`
  );
  form.append(deliveryNote);
  const profileLink = el("a", "reporter-dashboard-button", "Preview public profile");
  profileLink.href = `/reporters/${encodeURIComponent(profile.public_profile_slug || "")}`;
  profileLink.target = "_blank";
  profileLink.rel = "noopener noreferrer";
  profileLink.hidden = profile.public_profile_enabled !== true || !profile.public_profile_slug;
  form.append(profileLink);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const values = new FormData(form);
    try {
      await dashboardRequest("/api/reporter/dashboard/profile", "POST", {
        preferred_language: language.control.value,
        availability_note: availability.control.value,
        public_profile_slug: slug.control.value,
        public_bio: bio.control.value,
        notification_email: values.has("notification_email"),
        notification_sms: values.has("notification_sms"),
        notification_in_app: values.has("notification_in_app"),
        public_profile_enabled: values.has("public_profile_enabled"),
        emergency_safety_opt_in: values.has("emergency_safety_opt_in")
      });
      profileLink.href = `/reporters/${encodeURIComponent(slug.control.value.trim())}`;
      profileLink.hidden = !values.has("public_profile_enabled") || !slug.control.value.trim();
      showDashboardMessage("Preferences saved.", false);
      await loadDashboard();
    } catch (error) {
      showDashboardMessage(error.message, true);
      submit.disabled = false;
    }
  });
  cardNode.append(form);
  grid.append(cardNode);

  const identityCard = card(4, "Reporter identity");
  identityCard.append(
    el("strong", "", dashboardData.reporter_profile?.reporter_code || "Reporter ID pending"),
    el("p", "", "Stable Reporter ID"),
    el("p", "", "For credentials and assignment changes, use the Reporter account page.")
  );
  const accountLink = el("a", "reporter-dashboard-button", "Open Reporter account");
  accountLink.href = "/reporter?manage=1";
  identityCard.append(accountLink);
  grid.append(identityCard);
  root.append(grid);
}

function renderPage(page) {
  activePage = page;
  const root = document.querySelector("#reporter-dashboard-page");
  const storiesSection = document.querySelector("#reporter-dashboard-stories");
  const storiesFrame = document.querySelector("#reporter-dashboard-story-workspace");
  const label = document.querySelector("#reporter-dashboard-page-label");
  const renderers = {
    overview: ["Overview", renderOverview],
    stories: ["Stories", null],
    assignments: ["Assignments", renderAssignments],
    pitches: ["Pitches", renderPitches],
    calendar: ["Calendar", renderCalendar],
    analytics: ["Analytics", renderAnalytics],
    documents: ["Documents", renderDocuments],
    finance: ["Expenses & payouts", renderFinance],
    training: ["Training", renderTraining],
    support: ["Support", renderSupport],
    safety: ["Safety", renderSafety],
    profile: ["Profile", renderProfile]
  };
  const selected = renderers[page] || renderers.overview;
  label.textContent = selected[0];
  document.querySelectorAll(".reporter-dashboard-nav-item").forEach((button) => {
    button.classList.toggle("active", button.dataset.page === page);
  });
  if (page === "stories") {
    root.hidden = true;
    storiesSection.hidden = false;
    if (!storiesFrame.dataset.loaded) {
      const workspaceQuery = new URLSearchParams({ embedded: "reporter" });
      if (new URLSearchParams(window.location.search).get("open") === "assets") {
        workspaceQuery.set("open", "assets");
      }
      storiesFrame.src = `/workspace?${workspaceQuery}`;
      storiesFrame.dataset.loaded = "true";
    }
  } else {
    storiesSection.hidden = true;
    root.hidden = false;
    root.replaceChildren();
    selected[1](root);
  }
  window.history.replaceState(null, "", `#${page}`);
  document.querySelector(".reporter-dashboard-sidebar")?.classList.remove("open");
}

const dashboardPages = ["overview", "stories", "assignments", "pitches", "calendar", "analytics", "documents", "finance", "training", "support", "safety", "profile"];
window.addEventListener("hashchange", () => {
  const page = window.location.hash.slice(1);
  if (dashboardData && dashboardPages.includes(page) && page !== activePage) renderPage(page);
});

function renderNotificationPopover() {
  if (!notificationPopover) return;
  notificationPopover.replaceChildren(el("h2", "", "Notifications"));
  const notifications = dashboardData?.notifications || [];
  if (!notifications.length) notificationPopover.append(el("div", "reporter-dashboard-empty", "You are all caught up."));
  else notifications.forEach((item) => {
    const row = listItem(item.title, item.message, formatDate(item.created_at));
    const actions = el("div", "reporter-dashboard-notification-actions");
    if (!item.is_read) {
      const markRead = el("button", "reporter-dashboard-notification-action", "Mark read");
      markRead.type = "button";
      markRead.addEventListener("click", async () => {
        markRead.disabled = true;
        try {
          await dashboardRequest(`/api/workspace/notifications/${item.id}/read`, "POST", {});
          item.is_read = true;
          renderNotificationPopover();
          document.querySelector("#reporter-dashboard-story-workspace").contentWindow?.postMessage(
            { type: "reporter-notifications-changed" },
            window.location.origin
          );
        } catch (error) {
          showDashboardMessage(error.message, true);
          markRead.disabled = false;
        }
      });
      actions.append(markRead);
    }
    if (item.article_id) {
      const openStory = el("button", "reporter-dashboard-notification-action", "View story");
      openStory.type = "button";
      openStory.addEventListener("click", () => {
        renderPage("stories");
        const frame = document.querySelector("#reporter-dashboard-story-workspace");
        const open = () => frame.contentWindow?.postMessage(
          { type: "reporter-open-story", storyId: Number(item.article_id) },
          window.location.origin
        );
        if (frame.dataset.loaded === "true" && frame.contentDocument?.readyState === "complete") open();
        else frame.addEventListener("load", open, { once: true });
        notificationPopover.hidden = true;
      });
      actions.append(openStory);
    }
    if (actions.childElementCount) row.append(actions);
    notificationPopover.append(row);
  });
}

function setupNotifications() {
  const button = document.querySelector("#reporter-dashboard-notifications");
  notificationPopover = el("aside", "reporter-dashboard-notification-popover");
  notificationPopover.hidden = true;
  renderNotificationPopover();
  document.body.append(notificationPopover);
  button.addEventListener("click", () => {
    notificationPopover.hidden = !notificationPopover.hidden;
  });
  document.addEventListener("click", (event) => {
    if (!notificationPopover.contains(event.target) && event.target !== button) notificationPopover.hidden = true;
  });
}

window.addEventListener("message", (event) => {
  const frame = document.querySelector("#reporter-dashboard-story-workspace");
  if (event.origin !== window.location.origin || event.source !== frame.contentWindow) return;
  if (event.data?.type === "reporter-notifications-changed") {
    void loadDashboard();
  } else if (event.data?.type === "reporter-session-expired") {
    window.location.replace("/auth?mode=login&next=%2Fworkspace");
  }
});

document.querySelectorAll(".reporter-dashboard-nav-item").forEach((button) => {
  button.addEventListener("click", () => {
    if (dashboardData) renderPage(button.dataset.page);
  });
});

document.querySelector("#reporter-dashboard-menu").addEventListener("click", () => {
  document.querySelector(".reporter-dashboard-sidebar").classList.toggle("open");
});

document.querySelector("#reporter-dashboard-sign-out").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const response = await fetch("/api/workspace/session", { method: "DELETE", cache: "no-store" });
    if (!response.ok) throw new Error("Could not sign out. Please try again.");
    window.location.replace("/");
  } catch (error) {
    showDashboardMessage(error instanceof Error ? error.message : "Could not sign out. Please try again.", true);
    button.disabled = false;
  }
});

const initialPage = window.location.hash.slice(1);
if (dashboardPages.includes(initialPage)) {
  activePage = initialPage;
}

loadDashboard().then(() => setupNotifications());
