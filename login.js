const form = document.querySelector("#login-form");
const button = document.querySelector("#login-button");
const message = document.querySelector("#login-message");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  message.hidden = true;
  const identity = form.elements.identity.value;
  const password = form.elements.password.value;
  if (!identity.trim()) {
    message.textContent = "Enter your username or email.";
    message.hidden = false;
    return;
  }

  button.disabled = true;
  button.textContent = "Logging in…";
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identity, password }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Login failed.");
    const next = new URLSearchParams(window.location.search).get("next");
    const safeNext = next?.startsWith("/") && !next.startsWith("//") ? next : "me.html";
    window.location.assign(safeNext);
  } catch (error) {
    message.textContent = error.message;
    message.hidden = false;
  } finally {
    button.disabled = false;
    button.textContent = "Log in";
  }
});
