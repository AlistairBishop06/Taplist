const listId = new URL(window.location.href).searchParams.get("id") || "";
const statusElement = document.querySelector("#list-detail-status");
const detail = document.querySelector("#list-detail");
const nameElement = document.querySelector("#list-detail-name");
const descriptionElement = document.querySelector("#list-detail-description");
const metaElement = document.querySelector("#list-detail-meta");
const ownerActions = document.querySelector("#list-owner-actions");
const pubList = document.querySelector("#list-pubs");
const editForm = document.querySelector("#list-edit-form");
const editMessage = document.querySelector("#list-edit-message");
let currentList = null;

function showEditMessage(message, isError = false) {
  editMessage.hidden = false;
  editMessage.classList.toggle("is-error", isError);
  editMessage.textContent = message;
}

function renderItems(items) {
  pubList.replaceChildren();
  if (!items.length) {
    const empty = document.createElement("li");
    empty.className = "data-empty";
    empty.textContent = "This list has no pubs yet. Open any pub profile to add one.";
    pubList.append(empty);
    return;
  }
  items.forEach((pub, index) => {
    const row = document.createElement("li");
    row.className = "list-pub-row";
    const position = document.createElement("span");
    position.className = "rank";
    position.textContent = String(index + 1).padStart(2, "0");
    const link = document.createElement("a");
    link.href = `pub.html?id=${encodeURIComponent(pub.id)}`;
    const name = document.createElement("strong");
    name.textContent = pub.name;
    const address = document.createElement("small");
    address.textContent = pub.address;
    link.append(name, address);
    row.append(position, link);
    if (currentList.isOwn) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "list-remove-pub";
      remove.textContent = "Remove";
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try {
          const response = await fetch(`/api/list-items?listId=${encodeURIComponent(listId)}&pubId=${encodeURIComponent(pub.id)}`, { method: "DELETE" });
          const result = await response.json();
          if (!response.ok) throw new Error(result.error || "The pub could not be removed.");
          currentList.items = currentList.items.filter((item) => item.id !== pub.id);
          currentList.itemCount = currentList.items.length;
          renderList();
        } catch (error) {
          window.alert(error.message);
          remove.disabled = false;
        }
      });
      row.append(remove);
    }
    pubList.append(row);
  });
}

function renderList() {
  document.title = `${currentList.name} · Taproom`;
  nameElement.textContent = currentList.name;
  descriptionElement.textContent = currentList.description || "No description.";
  metaElement.textContent = `${currentList.itemCount} ${currentList.itemCount === 1 ? "pub" : "pubs"} · by ${currentList.username}`;
  ownerActions.hidden = !currentList.isOwn;
  renderItems(currentList.items || []);
}

async function loadList() {
  if (!listId) {
    statusElement.textContent = "No list was selected.";
    return;
  }
  try {
    const response = await fetch(`/api/lists?id=${encodeURIComponent(listId)}`);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The list could not be loaded.");
    currentList = result.list;
    renderList();
    statusElement.hidden = true;
    detail.hidden = false;
  } catch (error) {
    statusElement.className = "data-empty";
    statusElement.textContent = error.message;
  }
}

document.querySelector("[data-edit-list]").addEventListener("click", () => {
  editForm.hidden = false;
  editForm.elements.name.value = currentList.name;
  editForm.elements.description.value = currentList.description;
  editForm.elements.name.focus();
});

document.querySelector("[data-cancel-edit]").addEventListener("click", () => {
  editForm.hidden = true;
  editMessage.hidden = true;
});

editForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = editForm.querySelector('[type="submit"]');
  submit.disabled = true;
  try {
    const response = await fetch(`/api/lists?id=${encodeURIComponent(listId)}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: editForm.elements.name.value, description: editForm.elements.description.value }),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The list could not be updated.");
    currentList = { ...currentList, ...result.list, itemCount: currentList.itemCount };
    renderList();
    editForm.hidden = true;
  } catch (error) {
    showEditMessage(error.message, true);
  } finally {
    submit.disabled = false;
  }
});

document.querySelector("[data-delete-list]").addEventListener("click", async () => {
  if (!window.confirm(`Delete “${currentList.name}”? This cannot be undone.`)) return;
  try {
    const response = await fetch(`/api/lists?id=${encodeURIComponent(listId)}`, { method: "DELETE" });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "The list could not be deleted.");
    window.location.assign("lists.html");
  } catch (error) {
    window.alert(error.message);
  }
});

loadList();
