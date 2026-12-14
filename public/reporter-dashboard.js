let dashboardData = null;
let workspaceArticles = [];
let workspaceArticlesError = "";
let activePage = "overview";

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

function formatMoney(amount, currency = "INR") {
  const number = Number(amount || 0);
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: String(currency || "INR"),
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
    const profile = dashboard.reporter_status?.profile || dashboard.reporter_status?.application?.profile || {};
    const identityName = profile.full_name || "Reporter";
    document.querySelector("#reporter-dashboard-name").textContent = identityName;
    document.querySelector("#reporter-dashboard-code").textContent = dashboard.reporter_profile?.reporter_code || "Reporter account";
    document.querySelector("#reporter-dashboard-avatar").textContent = identityName.slice(0, 1).toUpperCase();
    renderPage(activePage);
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
  const action = el("div", "reporter-dashboard-actions");
  const newStory = el("button", "reporter-dashboard-button primary", "New story");
  newStory.type = "button";
  newStory.addEventListener("click", () => renderPage("stories"));
  action.append(newStory);
  root.append(pageHeading("Reporter dashboard", "Good to have you here", "Your home for newsroom stories, field assignments, documents, finance, training and support.", action));

  const grid = el("div", "reporter-dashboard-grid");
  grid.append(
    metricCard(3, "Draft / active stories", workspaceArticlesError ? "—" : workspaceArticles.filter((article) => ["draft", "changes_requested", "submitted", "moderator_review", "editor_review"].includes(article.workflow_status)).length),
    metricCard(3, "Published stories", workspaceArticlesError ? "—" : workspaceArticles.filter((article) => article.workflow_status === "published").length),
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
      el("p", "reporter-dashboard-list-item", `Assignment from ${formatDate(assignment.effective_from)}. Review your territory and scheduled duties below.`)
    );
  } else {
    assignmentCard.append(el("div", "reporter-dashboard-empty", "No active assignment is currently recorded."));
  }
  grid.append(assignmentCard);

  const profileCard = card(4, "Reporter identity");
  profileCard.append(
    el("strong", "", dashboardData.reporter_profile?.reporter_code || "Reporter ID pending"),
    el("p", "", status.active_authority ? "Authority letter acknowledged" : "Complete onboarding and authority acknowledgement."),
    statusPill(status.application?.status || "subscriber")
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
  for (let index = 0; index < 14; index += 1) {
    const date = new Date();
    date.setDate(date.getDate() + index);
    const day = el("article", "reporter-dashboard-calendar-day");
    day.append(el("strong", "", date.toLocaleDateString("en-IN", { weekday: "short", day: "numeric" })));
    events.filter((event) => new Date(event.starts_at).toISOString().slice(0, 10) === date.toISOString().slice(0, 10))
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
  const published = workspaceArticles.filter((article) => article.workflow_status === "published");
  const inReview = workspaceArticles.filter((article) => ["submitted", "moderator_review", "editor_review"].includes(article.workflow_status));
  grid.append(
    metricCard(3, "Published", workspaceArticlesError ? "—" : published.length),
    metricCard(3, "In review", workspaceArticlesError ? "—" : inReview.length),
    metricCard(3, "Changes requested", workspaceArticlesError ? "—" : workspaceArticles.filter((article) => article.workflow_status === "changes_requested").length),
    metricCard(3, "Drafts", workspaceArticlesError ? "—" : workspaceArticles.filter((article) => article.workflow_status === "draft").length)
  );
  const chartCard = card(8, "Monthly publication trend");
  const chart = el("div", "reporter-dashboard-chart");
  for (let index = 0; index < 12; index += 1) {
    const monthCount = published.filter((article) => new Date(article.published_at || article.updated_at).getMonth() === index).length;
    const bar = el("span", "reporter-dashboard-chart-bar");
    bar.style.height = `${Math.max(8, monthCount * 24)}px`;
    bar.title = `${monthCount} stories`;
    chart.append(bar);
  }
  if (workspaceArticlesError) chartCard.append(el("div", "reporter-dashboard-empty", `Story analytics could not be loaded: ${workspaceArticlesError}`));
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
  agreementCard.querySelector("a").href = "/reporter";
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
    item.append(statusPill(entry.completion ? "Completed" : entry.training.is_required ? "Required" : "Optional"));
    if (!entry.completion) {
      const complete = el("button", "reporter-dashboard-button primary", "Mark completed");
      complete.type = "button";
      complete.addEventListener("click", async () => {
        complete.disabled = true;
        try {
          await dashboardRequest("/api/reporter/dashboard/training", "POST", { training_id: entry.training.id });
          showDashboardMessage("Training completion recorded.", false);
          await loadDashboard();
        } catch (error) {
          showDashboardMessage(error.message, true);
          complete.disabled = false;
        }
      });
      item.append(complete);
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
  else tickets.forEach((ticket) => ticketCard.append(listItem(ticket.subject, ticket.description, statusPill(ticket.status))));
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
  else safety.forEach((item) => historyCard.append(listItem(item.location_text || "Location not provided", item.note || "No note", statusPill(item.status))));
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
  accountLink.href = "/reporter";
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

function setupNotifications() {
  const button = document.querySelector("#reporter-dashboard-notifications");
  const popover = el("aside", "reporter-dashboard-notification-popover");
  popover.hidden = true;
  popover.append(el("h2", "", "Notifications"));
  const notifications = dashboardData?.notifications || [];
  if (!notifications.length) popover.append(el("div", "reporter-dashboard-empty", "You are all caught up."));
  else notifications.forEach((item) => popover.append(listItem(item.title, item.message, formatDate(item.created_at))));
  document.body.append(popover);
  button.addEventListener("click", () => {
    popover.hidden = !popover.hidden;
  });
  document.addEventListener("click", (event) => {
    if (!popover.contains(event.target) && event.target !== button) popover.hidden = true;
  });
}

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
