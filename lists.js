const newListButton = document.querySelector("#new-list-button");
const createPanel = document.querySelector("#list-create-panel");
const createForm = document.querySelector("#list-create-form");
const formMessage = document.querySelector("#list-form-message");
const loginPrompt = document.querySelector("#list-login-prompt");
const listGrid = document.querySelector("#community-lists");
const listCount = document.querySelector("#list-count");

function showListMessage(message, isError = false) {
  formMessage.hidden = false;
  formMessage.classList.toggle("is-error", isError);
  formMessage.textContent = message;
}

function renderLists(lists) {
  listGrid.replaceChildren();
  listCount.textContent = `${lists.length.toLocaleString("en-GB")} ${lists.length === 1 ? "list" : "lists"}`;
  if (!lists.length) {
    const empty = document.createElement("p");
    empty.className = "data-empty";
    empty.textContent = "No pub lists have been created yet.";
    listGrid.append(empty);
    return;
  }

  lists.forEach((list, index) => {
    const card = document.createElement("article");
    card.className = "database-list-card";
    const art = document.createElement("a");
    art.className = "database-list-art";
    art.href = `list.html?id=${encodeURIComponent(list.id)}`;
    art.setAttribute("aria-label", `Open ${list.name}`);
    const stack = document.createElement("span");
    stack.className = `list-stack ${["", "stack-green", "stack-blue", "stack-rust"][index % 4]}`.trim();
    stack.setAttribute("aria-hidden", "true");
    stack.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
    art.append(stack);
    const copy = document.createElement("div");
    const title = document.createElement("h3");
    const titleLink = document.createElement("a");
    titleLink.href = art.href;
    titleLink.textContent = list.name;
    title.append(titleLink);
    const description = document.createElement("p");
    description.textContent = list.description || "No description.";
    const meta = document.createElement("small");
    meta.textContent = `${list.itemCount} ${list.itemCount === 1 ? "pub" : "pubs"} · by ${list.username}`;
    copy.append(title, description, meta);
    card.append(art, copy);
    listGrid.append(card);
  });
}

async function loadListsPage() {
  try {
    const [accountResponse, listsResponse] = await Promise.all([fetch("/api/me"), fetch("/api/lists")]);
    if (!accountResponse.ok || !listsResponse.ok) throw new Error("Lists could not be loaded.");
    const [accountData, listsData] = await Promise.all([accountResponse.json(), listsResponse.json()]);
    renderLists(listsData.lists || []);
    if (accountData.account) {
      newListButton.hidden = false;
    } else {
      loginPrompt.hidden = false;
    }
  } catch (error) {
    listCount.textContent = "Unavailable";
    listGrid.replaceChildren();
    const message = document.createElement("p");
    message.className = "data-empty";
    message.textContent = error.message;
    listGrid.append(message);
  }
}

newListButton.addEventListener("click", () => {
  createPanel.hidden = false;
  createForm.elements.name.focus();
});

document.querySelector("[data-cancel-list]").addEventListener("click", () => {
  createPanel.hidden = true;
  createForm.reset();
  formMessage.hidden = true;
});

createForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = createForm.querySelector('[type="submit"]');
  submit.disabled = true;
  formMessage.hidden = true;
  try {
    const response = await fetch("/api/lists", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: createForm.elements.name.value,
        description: createForm.elements.description.value,
      }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The list could not be created.");
    window.location.assign(`list.html?id=${encodeURIComponent(result.list.id)}`);
  } catch (error) {
    showListMessage(error.message, true);
  } finally {
    submit.disabled = false;
  }
});

loadListsPage();
