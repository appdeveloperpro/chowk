const profileRoot = document.querySelector("#profile");
const profileSlug = window.location.pathname.split("/").filter(Boolean).at(-1) || "";

fetch(`/api/reporters/${encodeURIComponent(profileSlug)}`, { cache: "no-store" })
  .then(async (response) => {
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "This public profile is unavailable.");
    return result.data;
  })
  .then((profile) => {
    if (!profile || typeof profile !== "object") throw new Error("This public profile is unavailable.");
    const heading = document.createElement("h1");
    heading.textContent = profile.full_name || "Reporter";
    const biography = document.createElement("p");
    biography.textContent = profile.public_bio || "No public biography has been added.";
    const details = document.createElement("div");
    details.className = "details";
    [profile.reporter_position, profile.rto, profile.state].filter(Boolean).forEach((value) => {
      const item = document.createElement("span");
      item.textContent = value;
      details.append(item);
    });
    profileRoot.replaceChildren(heading, biography, details);
  })
  .catch((error) => {
    const message = document.createElement("p");
    message.textContent = error.message;
    profileRoot.replaceChildren(message);
  });
