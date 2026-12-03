(() => {
  const maxFileSize = 25 * 1024 * 1024;
  const acceptedTypes = [
    "image/jpeg", "image/png", "image/webp", "image/avif",
    "video/mp4", "video/webm", "audio/mpeg", "audio/mp4",
    "audio/ogg", "audio/wav"
  ];

  function makeElement(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function field(labelText, name, value, { textarea = false, wide = false } = {}) {
    const label = makeElement(
      "label",
      `admin-form-field${wide ? " admin-asset-library-wide" : ""}`
    );
    label.append(makeElement("span", "", labelText));
    const control = makeElement(textarea ? "textarea" : "input");
    control.name = name;
    control.maxLength = name === "description" ? 1000 : name === "alt_text" ? 500 : 200;
    if (textarea) control.rows = 3;
    control.value = name === "tags"
      ? (Array.isArray(value) ? value.join(", ") : "")
      : (value || "");
    label.append(control);
    return label;
  }

  async function request(path, method = "GET", body, contentType) {
    const options = { method, cache: "no-store" };
    if (body !== undefined) {
      if (contentType) {
        options.headers = { "Content-Type": contentType };
        options.body = body;
      } else {
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify(body);
      }
    }
    const response = await fetch(path, options);
    let result;
    try {
      result = await response.json();
    } catch {
      throw new Error(`The server returned an invalid response (HTTP ${response.status}).`);
    }
    if (response.status === 401) {
      window.location.replace("/admin");
      throw new Error("Your admin session has expired.");
    }
    if (!response.ok) {
      throw new Error(result.error || "The Asset Library request could not be completed.");
    }
    return result;
  }

  function setStatus(status, message, state = "") {
    status.textContent = message;
    status.dataset.state = state;
  }

  function mediaLabel(type) {
    if (type === "video_thumbnail") return "Video thumbnail";
    return type.charAt(0).toUpperCase() + type.slice(1);
  }

  function renderPreview(asset) {
    const preview = makeElement("div", "admin-asset-library-preview");
    if (asset.asset_type === "image" || asset.asset_type === "video_thumbnail") {
      if (asset.preview_url) {
        const image = makeElement("img");
        image.src = asset.preview_url;
        image.alt = asset.alt_text || asset.title;
        image.loading = "lazy";
        preview.append(image);
      } else {
        preview.append(makeElement("span", "", "Image preview unavailable"));
      }
    } else if (asset.asset_type === "video" && asset.preview_url) {
      const video = makeElement("video");
      video.src = asset.preview_url;
      video.controls = true;
      video.preload = "metadata";
      video.setAttribute("aria-label", `Preview ${asset.title}`);
      preview.append(video);
    } else if (asset.asset_type === "audio" && asset.preview_url) {
      const audio = makeElement("audio");
      audio.src = asset.preview_url;
      audio.controls = true;
      audio.preload = "none";
      audio.setAttribute("aria-label", `Preview ${asset.title}`);
      preview.append(audio);
    } else {
      preview.append(makeElement("span", "", mediaLabel(asset.asset_type)));
    }
    return preview;
  }

  function renderCard(asset, status, reload) {
    const card = makeElement("article", "admin-asset-library-card");
    card.append(renderPreview(asset));

    const title = makeElement("h3", "", asset.title);
    card.append(title);
    const meta = makeElement("p", "admin-asset-library-meta",
      `${mediaLabel(asset.asset_type)} · ${asset.status}`);
    card.append(meta);

    const details = [];
    if (asset.description) details.push(["Description", asset.description]);
    if (asset.tags?.length) details.push(["Tags", asset.tags.join(", ")]);
    if (asset.credit_line) details.push(["Credit / source", asset.credit_line]);
    if (asset.license_name) details.push(["License", asset.license_name]);
    details.forEach(([label, value]) => {
      const row = makeElement("p", "admin-asset-library-detail");
      row.append(makeElement("strong", "", `${label}: `), document.createTextNode(value));
      card.append(row);
    });

    const actions = makeElement("div", "admin-asset-library-actions");
    const copy = makeElement("button", "admin-secondary-button", "Copy file path");
    copy.type = "button";
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(asset.storage_path);
        setStatus(status, "Asset path copied.");
      } catch (error) {
        setStatus(status, error instanceof Error ? error.message : "Could not copy the asset path.", "error");
      }
    });
    const archive = makeElement(
      "button",
      asset.status === "active" ? "admin-row-button danger" : "admin-secondary-button",
      asset.status === "active" ? "Archive" : "Restore"
    );
    archive.type = "button";
    archive.addEventListener("click", async () => {
      const nextStatus = asset.status === "active" ? "archived" : "active";
      if (nextStatus === "archived"
          && !window.confirm(`Archive “${asset.title}”? It will no longer be offered for reuse.`)) return;
      archive.disabled = true;
      try {
        await request(`/api/workspace/assets/${encodeURIComponent(asset.id)}`, "PATCH", {
          status: nextStatus
        });
        await reload();
        setStatus(status, nextStatus === "archived" ? "Asset archived." : "Asset restored.", "success");
      } catch (error) {
        setStatus(status, error.message, "error");
        archive.disabled = false;
      }
    });
    actions.append(copy, archive);
    card.append(actions);

    const edit = makeElement("details", "admin-asset-library-edit");
    edit.append(makeElement("summary", "", "Edit metadata"));
    const form = makeElement("form", "admin-asset-library-edit-form");
    form.append(
      field("Asset title", "title", asset.title),
      field("Alternative text", "alt_text", asset.alt_text),
      field("Description", "description", asset.description, { textarea: true, wide: true }),
      field("Tags (comma-separated)", "tags", asset.tags),
      field("Credit / source", "credit_line", asset.credit_line),
      field("License", "license_name", asset.license_name)
    );
    const save = makeElement("button", "admin-primary-button", "Save metadata");
    save.type = "submit";
    form.append(save);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      save.disabled = true;
      const values = new FormData(form);
      const tags = String(values.get("tags") || "")
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean);
      try {
        await request(`/api/workspace/assets/${encodeURIComponent(asset.id)}`, "PATCH", {
          title: values.get("title"),
          alt_text: values.get("alt_text"),
          description: values.get("description"),
          tags,
          credit_line: values.get("credit_line"),
          license_name: values.get("license_name")
        });
        await reload();
        setStatus(status, "Asset metadata saved.", "success");
      } catch (error) {
        setStatus(status, error.message, "error");
        save.disabled = false;
      }
    });
    edit.append(form);
    card.append(edit);
    return card;
  }

  async function uploadAsset(file, status) {
    if (!acceptedTypes.includes(file.type)) {
      throw new Error("Choose a supported image, video, or audio file.");
    }
    if (file.size < 1 || file.size > maxFileSize) {
      throw new Error("Choose a non-empty file no larger than 25 MB.");
    }

    setStatus(status, "Uploading media securely…");
    const upload = await request("/api/workspace/media", "POST", file, file.type);
    if (typeof upload.data?.path !== "string") {
      throw new Error("The media upload returned no file path, so it could not be registered.");
    }
    try {
      if (upload.data.mime_type !== file.type || upload.data.size !== file.size) {
        throw new Error("The media upload returned incomplete file details.");
      }
      await request("/api/workspace/assets", "POST", {
        path: upload.data.path,
        asset_type: file.type.startsWith("image/")
          ? "image"
          : file.type.startsWith("video/")
            ? "video"
            : "audio",
        title: file.name.slice(0, 160),
        alt_text: "",
        description: "",
        credit_line: "",
        license_name: "",
        mime_type: upload.data.mime_type,
        file_size: upload.data.size
      });
    } catch (error) {
      try {
        await request("/api/workspace/media", "DELETE", { path: upload.data.path });
      } catch (cleanupError) {
        throw new Error(`${error.message} Uploaded file cleanup also failed: ${cleanupError.message}`);
      }
      throw error;
    }
  }

  function render(root) {
    const panel = makeElement("section", "admin-panel admin-asset-library-panel");
    const panelHeading = makeElement("div", "admin-panel-heading");
    panelHeading.append(
      makeElement("h2", "", "Reusable newsroom media"),
      makeElement("span", "", "Images · Video · Audio")
    );
    panel.append(panelHeading);
    panel.append(makeElement(
      "p",
      "admin-asset-library-intro",
      "Upload and organize media for reuse in newsroom stories. Add accurate alt text, credit, and license details before use."
    ));

    const controls = makeElement("div", "admin-asset-library-controls");
    const searchLabel = makeElement("label", "admin-form-field");
    searchLabel.append(makeElement("span", "", "Search assets"));
    const search = makeElement("input");
    search.type = "search";
    search.maxLength = 80;
    search.placeholder = "Search title, description, credit, or license";
    searchLabel.append(search);

    const typeLabel = makeElement("label", "admin-form-field");
    typeLabel.append(makeElement("span", "", "Media type"));
    const type = makeElement("select");
    [["", "All media"], ["image", "Images"], ["video", "Videos"], ["thumbnail", "Video thumbnails"], ["audio", "Audio"]]
      .forEach(([value, text]) => {
        const option = makeElement("option", "", text);
        option.value = value;
        type.append(option);
      });
    typeLabel.append(type);

    const filterLabel = makeElement("label", "admin-form-field");
    filterLabel.append(makeElement("span", "", "Asset status"));
    const filter = makeElement("select");
    [["active", "Active"], ["archived", "Archived"]].forEach(([value, text]) => {
      const option = makeElement("option", "", text);
      option.value = value;
      filter.append(option);
    });
    filterLabel.append(filter);

    const uploadLabel = makeElement("label", "admin-asset-library-upload");
    uploadLabel.append(
      makeElement("span", "", "Upload reusable media"),
      makeElement("small", "", "JPEG, PNG, WebP, AVIF, MP4, WebM, MP3, M4A, OGG, WAV · Max 25 MB")
    );
    const upload = makeElement("input");
    upload.type = "file";
    upload.accept = acceptedTypes.join(",");
    uploadLabel.append(upload);
    controls.append(searchLabel, typeLabel, filterLabel, uploadLabel);
    panel.append(controls);

    const status = makeElement("p", "admin-asset-library-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    panel.append(status);
    const grid = makeElement("div", "admin-asset-library-grid");
    panel.append(grid);
    root.append(panel);

    let searchTimer = null;
    let requestVersion = 0;
    const loadAssets = async () => {
      const currentVersion = ++requestVersion;
      setStatus(status, "Loading assets…");
      const query = new URLSearchParams();
      if (search.value.trim()) query.set("q", search.value.trim());
      if (type.value) query.set("type", type.value);
      query.set("status", filter.value);
      try {
        const result = await request(`/api/workspace/assets?${query}`);
        if (currentVersion !== requestVersion || !panel.isConnected) return false;
        const assets = Array.isArray(result.data) ? result.data : [];
        grid.replaceChildren();
        if (!assets.length) {
          grid.append(makeElement(
            "p",
            "admin-asset-library-empty",
            `No ${filter.value} assets match your filters. Upload media or adjust the search.`
          ));
        } else {
          assets.forEach((asset) => grid.append(renderCard(asset, status, loadAssets)));
        }
        setStatus(status, `${assets.length} ${assets.length === 1 ? "asset" : "assets"}`);
        return true;
      } catch (error) {
        if (currentVersion !== requestVersion || !panel.isConnected) return false;
        grid.replaceChildren();
        setStatus(status, error.message, "error");
        return false;
      }
    };

    search.addEventListener("input", () => {
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void loadAssets(), 250);
    });
    type.addEventListener("change", () => void loadAssets());
    filter.addEventListener("change", () => void loadAssets());
    upload.addEventListener("change", async () => {
      const file = upload.files?.[0];
      if (!file) return;
      upload.disabled = true;
      try {
        await uploadAsset(file, status);
        if (await loadAssets()) {
          setStatus(status, "Media uploaded and added to the Asset Library.", "success");
        }
      } catch (error) {
        setStatus(status, error.message, "error");
      } finally {
        upload.value = "";
        upload.disabled = false;
      }
    });

    void loadAssets();
  }

  window.ChowkAdminAssetLibrary = { render };
})();
