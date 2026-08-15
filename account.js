const form = document.querySelector("#account-form");
const submitButton = document.querySelector("#create-account");
const message = document.querySelector("#account-message");

function showMessage(text, isError = false) {
  message.textContent = text;
  message.classList.toggle("is-error", isError);
  message.hidden = false;
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  message.hidden = true;

  const username = form.elements.username.value;
  const email = form.elements.email.value;
  const password = form.elements.password.value;

  if (!username.trim() || !email.trim()) {
    showMessage("Enter a username and email. The password may be any value.", true);
    return;
  }

  submitButton.disabled = true;
  submitButton.textContent = "Creating account…";

  try {
    const response = await fetch("/api/accounts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, email, password }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "The account could not be created.");

    form.reset();
    showMessage(`Account created for ${result.account.username}.`);
  } catch (error) {
    showMessage(error.message, true);
  } finally {
    submitButton.disabled = false;
    submitButton.textContent = "Create account";
  }
});
