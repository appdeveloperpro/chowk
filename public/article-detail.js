const articleContainer = document.querySelector("#article-detail");
const articleSlug = window.location.pathname.slice("/article/".length);

function addArticleMedia(article, content) {
  const imageUrl = !article.video_url && (article.thumbnail_url || article.image_url);
  if (imageUrl) {
    const image = document.createElement("img");
    image.className = "article-detail-image";
    image.src = imageUrl;
    image.alt = article.thumbnail_url
      ? article.thumbnail_alt_text || article.title || ""
      : article.image_alt || article.title || "";
    image.loading = "lazy";
    content.append(image);
  }
  if (article.video_url) {
    const video = document.createElement("video");
    video.className = "article-detail-media";
    video.src = article.video_url;
    if (article.thumbnail_url || article.image_url) video.poster = article.thumbnail_url || article.image_url;
    video.controls = true;
    video.preload = "metadata";
    content.append(video);
  }
  if (article.audio_url) {
    const audio = document.createElement("audio");
    audio.className = "article-detail-media";
    audio.src = article.audio_url;
    audio.controls = true;
    audio.preload = "metadata";
    content.append(audio);
  }
  const attribution = [];
  if (article.thumbnail_credit_line) attribution.push(`चित्र श्रेय: ${article.thumbnail_credit_line}`);
  if (article.thumbnail_license_name) attribution.push(`लाइसेंस: ${article.thumbnail_license_name}`);
  if (attribution.length) {
    content.append(makeArticleElement("p", "article-media-attribution", attribution.join(" · ")));
  }
}

function renderArticle(article) {
  document.title = `${article.title || "खबर"} — CHOWK NEWS`;
  const description = document.querySelector('meta[name="description"]');
  if (description && article.excerpt) description.content = article.excerpt;

  const content = document.createElement("div");
  content.className = "article-detail-content";
  const meta = document.createElement("div");
  meta.className = "article-meta";
  if (article.content_type === "opinion") {
    meta.append(makeArticleElement("span", "article-type-label", "Opinion"));
  }
  if (article.category_name) {
    meta.append(makeArticleElement("span", "eyebrow", article.category_name));
  }
  if (article.article_type?.name) {
    meta.append(makeArticleElement("span", "article-type-label", article.article_type.name));
  }
  if (article.news_priority === "breaking"
      && article.breaking_review_status === "approved"
      && article.breaking_expires_at
      && new Date(article.breaking_expires_at) > new Date()) {
    meta.append(makeArticleElement("span", "article-breaking-label", "ब्रेकिंग"));
  }
  if (article.published_at) {
    const date = new Date(article.published_at);
    if (!Number.isNaN(date.getTime())) {
      const time = document.createElement("time");
      time.dateTime = date.toISOString();
      time.textContent = new Intl.DateTimeFormat("hi-IN", {
        day: "numeric",
        month: "long",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit"
      }).format(date);
      meta.append(time);
    }
  }

  content.append(meta, makeArticleElement("h1", "article-detail-title", article.title));
  if (article.content_type === "opinion") {
    const contributor = article.opinion_contributor;
    const byline = makeArticleElement("p", "article-opinion-byline");
    if (contributor?.display_name) {
      byline.append(document.createTextNode("Opinion by "));
      if (contributor.slug) {
        const link = document.createElement("a");
        link.href = `/contributor/${encodeURIComponent(contributor.slug)}`;
        link.textContent = contributor.display_name;
        byline.append(link);
      } else {
        byline.append(document.createTextNode(contributor.display_name));
      }
      byline.append(document.createTextNode(
        `${article.opinion_column_name ? ` · ${article.opinion_column_name}` : ""} — personal viewpoint`
      ));
    } else {
      byline.textContent = "Opinion — personal viewpoint";
    }
    content.append(byline);
    if (contributor?.institutional_affiliation) {
      content.append(makeArticleElement("p", "article-opinion-affiliation", `Affiliation: ${contributor.institutional_affiliation}`));
    }
    if (article.conflict_of_interest_disclosure) {
      content.append(makeArticleElement("p", "article-opinion-disclosure", `Conflict / disclosure: ${article.conflict_of_interest_disclosure}`));
    }
  }
  if (article.excerpt) content.append(makeArticleElement("p", "article-detail-excerpt", article.excerpt));
  addArticleMedia(article, content);
  const body = makeArticleElement("div", "article-detail-body", article.content || "");
  content.append(body);
  content.append(renderArticleInteractions(article));
  articleContainer.replaceChildren(content);
  articleContainer.setAttribute("aria-busy", "false");
}

function renderArticleInteractions(article) {
  const section = document.createElement("section");
  section.className = "article-interactions";
  section.setAttribute("aria-label", "खबर पर प्रतिक्रिया");

  const actions = document.createElement("div");
  actions.className = "article-interaction-actions";
  const likeButton = makeArticleElement("button", "article-interaction-button", "♡ पसंद करें");
  likeButton.type = "button";
  likeButton.disabled = true;
  likeButton.setAttribute("aria-busy", "true");
  likeButton.textContent = "पसंद लोड हो रही है…";
  const shareButton = makeArticleElement("button", "article-interaction-button", "↗ साझा करें");
  shareButton.type = "button";
  const reportButton = makeArticleElement("button", "article-interaction-button article-report-button", "खबर रिपोर्ट करें");
  reportButton.type = "button";
  actions.append(likeButton, shareButton, reportButton);

  const status = makeArticleElement("p", "article-interaction-status");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const commentsHeading = makeArticleElement("h2", "article-comments-heading", "पाठकों की टिप्पणियां");
  const comments = document.createElement("div");
  comments.className = "article-comments";
  const commentsNote = makeArticleElement("p", "article-comments-note");
  const commentForm = document.createElement("form");
  commentForm.className = "article-comment-form";
  const commentLabel = document.createElement("label");
  commentLabel.textContent = "अपनी टिप्पणी लिखें";
  const commentInput = document.createElement("textarea");
  commentInput.name = "comment";
  commentInput.rows = 3;
  commentInput.maxLength = 2000;
  commentInput.required = true;
  commentInput.placeholder = "इस खबर पर अपनी बात साझा करें…";
  const commentSubmit = makeArticleElement("button", "article-interaction-submit", "टिप्पणी भेजें");
  commentSubmit.type = "submit";
  commentLabel.append(commentInput);
  commentForm.append(commentLabel, commentSubmit);

  const reportForm = document.createElement("form");
  reportForm.className = "article-report-form";
  reportForm.hidden = true;
  const reportTitle = makeArticleElement("h2", "article-comments-heading", "खबर के बारे में शिकायत");
  const reportArticle = makeArticleElement("p", "article-report-context", `रिपोर्ट की जा रही खबर: ${article.title || ""}`);
  const reportAccount = document.createElement("div");
  reportAccount.className = "article-report-account";
  const reportFields = [
    ["name", "नाम"],
    ["email", "ईमेल"],
    ["phone", "फोन नंबर"]
  ];
  reportFields.forEach(([name, labelText]) => {
    const label = document.createElement("label");
    label.textContent = labelText;
    const input = document.createElement("input");
    input.name = name;
    input.type = name === "email" ? "email" : "text";
    input.readOnly = true;
    label.append(input);
    reportAccount.append(label);
  });
  const reasonLabel = document.createElement("label");
  reasonLabel.textContent = "शिकायत का कारण";
  const reason = document.createElement("select");
  reason.name = "reason";
  reason.required = true;
  [
    ["", "कारण चुनें"],
    ["Factual error", "तथ्यात्मक गलती"],
    ["Misleading content", "भ्रामक सामग्री"],
    ["Harmful or inappropriate", "हानिकारक या अनुचित सामग्री"],
    ["Copyright or privacy concern", "कॉपीराइट या निजता संबंधी चिंता"],
    ["Other", "अन्य"]
  ].forEach(([value, label]) => {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    reason.append(option);
  });
  reasonLabel.append(reason);
  const detailLabel = document.createElement("label");
  detailLabel.textContent = "विवरण (वैकल्पिक)";
  const details = document.createElement("textarea");
  details.name = "details";
  details.rows = 3;
  details.maxLength = 2000;
  detailLabel.append(details);
  const proofLabel = document.createElement("label");
  proofLabel.textContent = "सबूत संलग्न करें (वैकल्पिक; JPG, PNG, WebP या PDF; अधिकतम 5 MB)";
  const proof = document.createElement("input");
  proof.name = "proof";
  proof.type = "file";
  proof.accept = "image/jpeg,image/png,image/webp,application/pdf";
  proofLabel.append(proof);
  const reportSubmit = makeArticleElement("button", "article-interaction-submit", "शिकायत भेजें");
  reportSubmit.type = "submit";
  reportForm.append(reportTitle, reportArticle, reportAccount, reasonLabel, detailLabel, proofLabel, reportSubmit);

  section.append(actions, status, commentsHeading, commentsNote, comments, commentForm, reportForm);

  let feedbackState = { likes_count: 0, liked: false, comments_count: 0, comments: [] };
  let feedbackLoaded = false;
  function renderFeedback(feedback) {
    feedbackState = {
      ...feedbackState,
      ...feedback,
      likes_count: Number(feedback.likes_count) || 0,
      comments_count: Number(feedback.comments_count) || 0,
      comments: Array.isArray(feedback.comments) ? feedback.comments : []
    };
    feedbackLoaded = true;
    likeButton.textContent = `${feedbackState.liked ? "♥ पसंद किया" : "♡ पसंद करें"} · ${feedbackState.likes_count}`;
    commentsHeading.textContent = `पाठकों की टिप्पणियां · ${feedbackState.comments_count}`;
    commentsNote.textContent = feedbackState.comments_count > feedbackState.comments.length
      ? `नवीनतम ${feedbackState.comments.length} टिप्पणियां दिखाई जा रही हैं।`
      : "";
    comments.replaceChildren();
    feedbackState.comments.forEach((comment) => {
      const card = document.createElement("article");
      card.className = "article-comment";
      const byline = makeArticleElement("p", "article-comment-byline", comment.name || "पाठक");
      const date = new Date(comment.created_at);
      if (!Number.isNaN(date.getTime())) {
        byline.append(document.createTextNode(` · ${new Intl.DateTimeFormat("hi-IN", { dateStyle: "medium" }).format(date)}`));
      }
      card.append(byline, makeArticleElement("p", "article-comment-content", comment.content));
      comments.append(card);
    });
    if (!comments.childElementCount) {
      comments.append(makeArticleElement("p", "article-comments-empty", "अभी तक कोई स्वीकृत टिप्पणी नहीं है।"));
    }
  }

  async function loadFeedback() {
    const response = await fetch(`/api/articles/${encodeURIComponent(article.id)}/feedback`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "प्रतिक्रियाएं लोड नहीं हुईं।");
    renderFeedback(result.data || {});
  }

  likeButton.addEventListener("click", async () => {
    if (likeButton.disabled) return;
    clearInteractionStatus(status);
    likeButton.disabled = true;
    likeButton.setAttribute("aria-busy", "true");
    likeButton.textContent = "अपडेट हो रहा है…";
    try {
      if (!feedbackLoaded) await loadFeedback();
      const shouldLike = !feedbackState.liked;
      const response = await fetch(`/api/articles/${encodeURIComponent(article.id)}/like`, {
        method: shouldLike ? "PUT" : "DELETE"
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "पसंद दर्ज नहीं हो सकी।");
      feedbackState.liked = result.data?.liked === true;
      feedbackState.likes_count = Number(result.data?.likes_count) || 0;
      likeButton.textContent = `${feedbackState.liked ? "♥ पसंद किया" : "♡ पसंद करें"} · ${feedbackState.likes_count}`;
      status.textContent = "आपकी पसंद अपडेट हो गई।";
    } catch (error) {
      showInteractionError(status, error);
    } finally {
      likeButton.disabled = false;
      likeButton.removeAttribute("aria-busy");
      likeButton.textContent = `${feedbackState.liked ? "♥ पसंद किया" : "♡ पसंद करें"} · ${feedbackState.likes_count}`;
    }
  });

  shareButton.addEventListener("click", async () => {
    clearInteractionStatus(status);
    const shareData = { title: article.title || "CHOWK NEWS", url: window.location.href };
    try {
      if (navigator.share) {
        await navigator.share(shareData);
        status.textContent = "खबर साझा कर दी गई।";
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareData.url);
        status.textContent = "खबर का लिंक कॉपी हो गया।";
      } else {
        window.prompt("इस खबर का लिंक कॉपी करें:", shareData.url);
      }
    } catch (error) {
      if (error?.name === "AbortError") return;
      showInteractionError(status, new Error("लिंक साझा या कॉपी नहीं हो सका। कृपया ब्राउज़र की अनुमति जांचें।"));
    }
  });

  reportButton.addEventListener("click", async () => {
    if (reportButton.disabled) return;
    reportForm.hidden = !reportForm.hidden;
    if (reportForm.hidden || reportForm.dataset.profileLoaded === "true") return;
    reportButton.disabled = true;
    reportButton.setAttribute("aria-busy", "true");
    clearInteractionStatus(status);
    status.textContent = "आपके अकाउंट की जानकारी लोड हो रही है…";
    try {
      const response = await fetch("/api/reader/profile", { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) {
        reportForm.hidden = true;
        if (response.status === 401) {
          showReportAccountPrompt(status);
          return;
        }
        throw new Error(result.error || "आपके अकाउंट की जानकारी उपलब्ध नहीं है।");
      }
      reportFields.forEach(([name]) => {
        reportForm.elements[name].value = result.data?.[name] || "";
      });
      reportForm.dataset.profileLoaded = "true";
      status.textContent = "";
      reason.focus();
    } catch (error) {
      reportForm.hidden = true;
      showInteractionError(status, error);
    } finally {
      reportButton.disabled = false;
      reportButton.removeAttribute("aria-busy");
    }
  });

  commentInput.addEventListener("input", () => {
    commentInput.setCustomValidity(commentInput.value.trim() ? "" : "टिप्पणी लिखें।");
  });

  commentForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (commentForm.dataset.submitting === "true") return;
    if (!commentForm.reportValidity()) return;
    commentForm.dataset.submitting = "true";
    commentSubmit.disabled = true;
    commentSubmit.setAttribute("aria-busy", "true");
    commentSubmit.textContent = "भेज रहे हैं…";
    clearInteractionStatus(status);
    try {
      const response = await fetch(`/api/articles/${encodeURIComponent(article.id)}/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: commentInput.value })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "टिप्पणी भेजी नहीं जा सकी।");
      commentForm.reset();
      status.textContent = result.message || "आपकी टिप्पणी समीक्षा के लिए भेजी गई है।";
    } catch (error) {
      showInteractionError(status, error);
    } finally {
      commentForm.dataset.submitting = "false";
      commentSubmit.disabled = false;
      commentSubmit.removeAttribute("aria-busy");
      commentSubmit.textContent = "टिप्पणी भेजें";
    }
  });

  reason.addEventListener("change", () => {
    details.required = reason.value === "Other";
    details.setCustomValidity(
      details.required && details.value.trim().length < 5
        ? "अन्य कारण का कम से कम 5 अक्षरों में विवरण दें।"
        : ""
    );
  });
  details.addEventListener("input", () => {
    details.setCustomValidity(
      details.required && details.value.trim().length < 5
        ? "अन्य कारण का कम से कम 5 अक्षरों में विवरण दें।"
        : ""
    );
  });

  reportForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (reportForm.dataset.submitting === "true") return;
    if (!reportForm.reportValidity()) return;
    reportForm.dataset.submitting = "true";
    reportSubmit.disabled = true;
    reportSubmit.setAttribute("aria-busy", "true");
    reportSubmit.textContent = "शिकायत भेजी जा रही है…";
    clearInteractionStatus(status);
    try {
      const file = proof.files[0];
      if (file && file.size > 5 * 1024 * 1024) {
        throw new Error("सबूत फ़ाइल 5 MB से छोटी होनी चाहिए।");
      }
      if (file && !["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.type)) {
        throw new Error("सबूत के लिए JPG, PNG, WebP या PDF फ़ाइल चुनें।");
      }
      const attachment = file
        ? {
            name: file.name,
            content_type: file.type,
            file_base64: await fileToBase64(file)
          }
        : null;
      const response = await fetch(`/api/articles/${encodeURIComponent(article.id)}/reports`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          reason: reason.value,
          details: details.value,
          ...(attachment ? { attachment } : {})
        })
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "शिकायत भेजी नहीं जा सकी।");
      reportForm.reset();
      details.required = false;
      details.setCustomValidity("");
      reportForm.hidden = true;
      reportForm.dataset.profileLoaded = "false";
      reportFields.forEach(([name]) => { reportForm.elements[name].value = ""; });
      status.textContent = result.message || "आपकी शिकायत भेज दी गई है।";
      reportButton.focus();
    } catch (error) {
      showInteractionError(status, error);
    } finally {
      reportForm.dataset.submitting = "false";
      reportSubmit.disabled = false;
      reportSubmit.removeAttribute("aria-busy");
      reportSubmit.textContent = "शिकायत भेजें";
    }
  });

  void loadFeedback()
    .catch((error) => { showInteractionError(status, error); })
    .finally(() => {
      likeButton.disabled = false;
      likeButton.removeAttribute("aria-busy");
      likeButton.textContent = `${feedbackState.liked ? "♥ पसंद किया" : "♡ पसंद करें"} · ${feedbackState.likes_count}`;
    });
  return section;
}

function showInteractionError(target, error) {
  const message = error instanceof Error ? error.message : "अनुरोध पूरा नहीं हो सका।";
  if (message.toLowerCase().includes("sign in")) {
    showAccountPrompt(target, "कृपया पहले अपने अकाउंट में लॉगिन करें।", "/auth?mode=login", "लॉगिन करें");
    return;
  }
  target.setAttribute("role", "alert");
  target.textContent = message;
  target.classList.add("is-error");
}

function clearInteractionStatus(target) {
  target.replaceChildren();
  target.classList.remove("is-error");
  target.setAttribute("role", "status");
}

function showAccountPrompt(target, message, href, label) {
  target.classList.remove("is-error");
  target.setAttribute("role", "status");
  target.replaceChildren(document.createTextNode(`${message} `));
  const link = document.createElement("a");
  link.href = href;
  link.textContent = label;
  target.append(link);
}

function showReportAccountPrompt(target) {
  target.classList.remove("is-error");
  target.setAttribute("role", "status");
  target.replaceChildren(
    document.createTextNode(
      "Please register first before reporting this article/news. (इस खबर की रिपोर्ट करने से पहले कृपया रजिस्टर करें।) "
    )
  );
  const registerLink = document.createElement("a");
  registerLink.href = "/auth?mode=register";
  registerLink.textContent = "रजिस्टर करें";
  const loginLink = document.createElement("a");
  loginLink.href = "/auth?mode=login";
  loginLink.textContent = "लॉगिन करें";
  target.append(registerLink, document.createTextNode(" · "), loginLink);
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener("load", () => {
      const result = String(reader.result || "");
      resolve(result.slice(result.indexOf(",") + 1));
    }, { once: true });
    reader.addEventListener("error", () => reject(new Error("Proof file could not be read.")), { once: true });
    reader.readAsDataURL(file);
  });
}

function makeArticleElement(tag, className, text) {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text || "";
  return element;
}

async function loadArticle() {
  if (!articleSlug || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(articleSlug)) {
    showArticleError("खबर का पता सही नहीं है।");
    return;
  }
  try {
    const response = await fetch(`/api/articles/${encodeURIComponent(articleSlug)}`, { cache: "no-store" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "खबर लोड नहीं हुई।");
    if (!result?.data || typeof result.data.content !== "string") {
      throw new Error("खबर की सामग्री उपलब्ध नहीं है।");
    }
    renderArticle(result.data);
  } catch (error) {
    showArticleError(error instanceof Error ? error.message : "खबर लोड नहीं हुई।");
  }
}

function showArticleError(message) {
  articleContainer.replaceChildren(makeArticleElement("p", "article-detail-error", message));
  articleContainer.setAttribute("aria-busy", "false");
}

void loadArticle();
