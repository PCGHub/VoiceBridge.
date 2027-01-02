// Pure contact editor helpers. Keep each PUN independently addressable within
// the existing account-scoped contact storage; never silently replace a PUN.
export function contactNameParts(name = "") {
  const [first = "", ...last] = name.trim().split(/\s+/);
  return [first, last.join(" ")];
}

export function contactDisplayName(first = "", last = "") {
  return [first.trim(), last.trim()].filter(Boolean).join(" ");
}

export function applyContactSave(contacts, { mode, pun, name, originalPun }) {
  if (!["create", "existing", "edit"].includes(mode)) throw new Error("Unknown contact action.");
  if (!/^[1-9][0-9]{9}$/.test(pun ?? "")) throw new Error("This PCGH number could not be verified.");
  const cleanName = name?.trim();
  if (!cleanName || cleanName.length > 60) throw new Error("Use a contact name of 60 characters or fewer.");
  const alreadySaved = contacts.some(contact => contact.pun === pun);
  if (mode === "edit" && (!alreadySaved || originalPun !== pun)) {
    throw new Error("The original number has changed. Reopen the contact.");
  }
  if (mode !== "edit" && alreadySaved) {
    throw new Error("This PCGH number is already saved. Open its contact to edit it.");
  }
  const remaining = contacts.filter(contact => contact.pun !== pun);
  if (remaining.length >= 200) throw new Error("Remove a contact before saving another.");
  return [...remaining, { name: cleanName, pun }].sort((left,right)=>left.name.localeCompare(right.name));
}
