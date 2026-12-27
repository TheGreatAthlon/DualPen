import "./style.css";
import "./monaco-setup";
import * as monaco from "monaco-editor/editor/editor.api.js";
// monaco-editor/editor/editor.api.js is Monaco's bare API surface - since
// 0.56 most editing commands (word navigation, clipboard, find,
// multicursor, etc.) are opt-in "feature" modules that self-register their
// commands and default keybindings only once imported. Without this,
// Ctrl+Left/Right (and Ctrl+Shift+Left/Right, Ctrl+Delete/Backspace) are
// silently no-ops: the keydown reaches the browser, but no command exists
// to run, on any browser or OS.
import "monaco-editor/features/wordOperations/register.js";
// Same opt-in pattern: registers the find controller and its default
// keybindings - Ctrl+F (find), Ctrl+H (find & replace), F3/Shift+F3 (next/
// previous match), plus the find widget. This build's register.js also
// patches the widget so its inputs drop out of the tab order while hidden.
import "monaco-editor/features/find/register.js";
import { MonacoBinding } from "y-monaco";
import * as api from "./api";
import type { NodeOut } from "./api";
import { FileTree } from "./tree";
import { DocSyncConnection, CLOSE_FORBIDDEN, CLOSE_REPLACED_BY_NEWER_SESSION } from "./sync";
import type { ChatMessage } from "./sync";
import { attachRemoteCursorStyles } from "./remote-cursors";
import {
  attachPresenceSounds,
  getPresenceSoundMuted,
  getPresenceSoundVolume,
  setPresenceSoundMuted,
  setPresenceSoundVolume,
  playChatNotifySound,
} from "./presence-sounds";
import { CollaboratorCycler } from "./jump-to-collaborator";
import { ChatPanel, QuickComposer } from "./chat";
import {
  SettingsPanel,
  applyAccessibilitySupportBodyClass,
  loadAccessibilitySupportPref,
  loadFontFamily,
  loadFontSize,
  loadScreenReaderLines,
  loadWordWrapPref,
  saveWordWrapPref,
} from "./settings";
import { MarkdownPreviewPanel } from "./markdown-preview";
import { attachDocCollaboratorsList, type DocCollaboratorsList } from "./doc-collaborators";
import { PresenceRosterPanel } from "./presence-roster";
import { ShortcutsHelpPanel } from "./shortcuts-help";
import { OutlineViewPanel } from "./outline-view";
import { RecentModificationsPanel } from "./recent-modifications";
import { setUpToolbar } from "./toolbar";
import { AdminPanel } from "./admin";
import { ShareDialog, clearJoinHash, joinTokenFromHash, renderJoinForm } from "./share";

// Set from /api/config on startup so the client and server agree on which folder is Trash.
let trashFolderName = "Trash";
// Idle threshold after the last keystroke before a peer's isTyping flips back
// to false, matching the "clean boolean edge, not a raw timestamp" design so
// peers don't each have to interpret staleness themselves.
const TYPING_IDLE_MS = 1500;
// Slightly longer than the presence roster's 5s poll since tree changes are
// rarer and this interval runs continuously for the whole logged-in session,
// not just while a dialog is open.
const TREE_POLL_INTERVAL_MS = 8000;

const app = document.querySelector<HTMLDivElement>("#app")!;

let currentUser: api.CurrentUser | null = null;
let currentDocument: NodeOut | null = null;
let fileTree: FileTree | null = null;
let monacoEditor: monaco.editor.IStandaloneCodeEditor | null = null;
let currentModel: monaco.editor.ITextModel | null = null;
let currentSync: DocSyncConnection | null = null;
let currentBinding: MonacoBinding | null = null;
let currentCursorListener: monaco.IDisposable | null = null;
let currentContentListener: monaco.IDisposable | null = null;
let detachRemoteCursorStyles: (() => void) | null = null;
let detachPresenceSounds: (() => void) | null = null;
let docCollaboratorsList: DocCollaboratorsList | null = null;
// Set by bindVerticalArrowTracking() immediately before triggering an
// Up/Down cursor-move command, then read-and-cleared in the
// onDidChangeCursorSelection handler below, so only that one move counts as
// vertical (not e.g. a Left/Right press arriving right after).
let lastCursorMoveWasVertical = false;
let typingIdleTimer: number | null = null;
let collaboratorCycler: CollaboratorCycler | null = null;
let chatPanel: ChatPanel | null = null;
let quickComposer: QuickComposer | null = null;
let settingsPanel: SettingsPanel | null = null;
let markdownPreviewPanel: MarkdownPreviewPanel | null = null;
let presenceRosterPanel: PresenceRosterPanel | null = null;
let shortcutsHelpPanel: ShortcutsHelpPanel | null = null;
let outlineViewPanel: OutlineViewPanel | null = null;
let recentModificationsPanel: RecentModificationsPanel | null = null;
let adminPanel: AdminPanel | null = null;
let shareDialog: ShareDialog | null = null;
let treeRefreshTimer: number | null = null;
// Tracks whether #move-status's live-region text was last set for "moving"
// or "not moving", so updateTreeToolbar() (which reruns on every arrow-key
// selection change while a move is pending) only re-announces on the actual
// mark-for-move/cancel/complete transition, not on every navigation.
let lastAnnouncedMoving = false;
// Bumped on every openDocument()/teardown call so a slow-to-connect previous
// document can't win a race and bind itself after the user has already
// moved on to a different one.
let openGeneration = 0;

function renderLogin(): void {
  app.innerHTML = `
    <main class="login-screen">
      <form id="login-form" aria-label="Log in">
        <h1>DualPen</h1>
        <label for="username">Username</label>
        <input id="username" name="username" type="text" autocomplete="username" required />
        <label for="password">Password</label>
        <input id="password" name="password" type="password" autocomplete="current-password" required />
        <button type="submit">Log in</button>
        <p id="login-error" role="alert"></p>
      </form>
    </main>
  `;

  const form = document.querySelector<HTMLFormElement>("#login-form")!;
  const errorEl = document.querySelector<HTMLParagraphElement>("#login-error")!;

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.textContent = "";
    const username = (document.querySelector<HTMLInputElement>("#username")!).value;
    const password = (document.querySelector<HTMLInputElement>("#password")!).value;
    try {
      currentUser = await api.login(username, password);
      await renderApp();
    } catch (err) {
      errorEl.textContent = err instanceof api.ApiError ? err.message : "Login failed";
    }
  });
}

function teardownSync(): void {
  currentCursorListener?.dispose();
  currentCursorListener = null;
  currentContentListener?.dispose();
  currentContentListener = null;
  if (typingIdleTimer !== null) {
    window.clearTimeout(typingIdleTimer);
    typingIdleTimer = null;
  }
  detachRemoteCursorStyles?.();
  detachRemoteCursorStyles = null;
  detachPresenceSounds?.();
  detachPresenceSounds = null;
  docCollaboratorsList?.detach();
  docCollaboratorsList = null;
  lastCursorMoveWasVertical = false;
  collaboratorCycler = null;
  chatPanel?.clear();
  currentBinding?.destroy();
  currentBinding = null;
  currentSync?.destroy();
  currentSync = null;
}

function setEditorModel(content: string): void {
  if (!monacoEditor) return;
  // Monaco models are heap objects the editor doesn't own outright; swapping
  // in a new one without disposing the old one leaks memory on every
  // document switch, since nothing else references it once detached.
  const previousModel = currentModel;
  currentModel = monaco.editor.createModel(content, "plaintext");
  monacoEditor.setModel(currentModel);
  previousModel?.dispose();
}

function clearEditor(placeholder: string): void {
  if (!monacoEditor) return;
  teardownSync();
  openGeneration += 1;
  const previousModel = currentModel;
  currentModel = monaco.editor.createModel(placeholder, "plaintext");
  monacoEditor.setModel(currentModel);
  previousModel?.dispose();
  monacoEditor.updateOptions({ readOnly: true });
}

async function openDocument(node: NodeOut): Promise<void> {
  const titleEl = document.querySelector<HTMLElement>("#editor-title");
  const statusEl = document.querySelector<HTMLElement>("#save-status");
  if (!monacoEditor || !titleEl || !statusEl) return;

  teardownSync();
  const generation = ++openGeneration;

  currentDocument = node;
  titleEl.textContent = node.name;
  monacoEditor.updateOptions({ readOnly: true });
  setEditorModel("Loading...");
  statusEl.textContent = "";

  void chatPanel?.loadForDocument(node.id);

  const sync = new DocSyncConnection(
    node.id,
    () => {
      if (generation !== openGeneration || !monacoEditor) return;
      setEditorModel("");
      currentBinding = new MonacoBinding(
        sync.ytext,
        currentModel!,
        new Set([monacoEditor]),
        sync.awareness,
      );
      detachRemoteCursorStyles = attachRemoteCursorStyles(sync.awareness);
      detachPresenceSounds = attachPresenceSounds(sync.awareness);
      const collaboratorsEl = document.querySelector<HTMLElement>("#doc-collaborators");
      if (collaboratorsEl) {
        docCollaboratorsList = attachDocCollaboratorsList(sync.awareness, collaboratorsEl);
      }
      collaboratorCycler = new CollaboratorCycler();
      setLocalAwarenessUser(sync);
      currentCursorListener = monacoEditor.onDidChangeCursorSelection((e) => {
        const position = e.selection.getPosition();
        setLocalAwarenessCursor(sync, position, isTyping());
        const wasVertical = lastCursorMoveWasVertical;
        lastCursorMoveWasVertical = false;
        docCollaboratorsList?.notifyCursorMoved(position.lineNumber, wasVertical);
      });
      currentContentListener = monacoEditor.onDidChangeModelContent(() => {
        markTyping(sync);
      });
      const initialPosition = monacoEditor.getPosition();
      if (initialPosition) setLocalAwarenessCursor(sync, initialPosition, false);
      monacoEditor.updateOptions({ readOnly: currentUser?.guest_read_only ?? false });
      statusEl.textContent = "";
      monacoEditor.focus();
    },
    (closeCode) => {
      if (generation !== openGeneration) return;
      teardownSync();
      currentDocument = null;
      titleEl.textContent = "No document open";
      setEditorModel("");
      statusEl.textContent =
        closeCode === CLOSE_REPLACED_BY_NEWER_SESSION
          ? "This document was closed because you opened another document in a different tab or window."
          : closeCode === CLOSE_FORBIDDEN
            ? "Access to this shared document was revoked."
            : "Failed to load document";
    },
    (message: ChatMessage) => {
      if (generation !== openGeneration) return;
      chatPanel?.receiveMessage(message, currentUser?.id ?? null);
      if (message.userId !== currentUser?.id) playChatNotifySound();
    },
  );
  currentSync = sync;
}

interface AwarenessUser {
  id: number;
  name: string;
}

interface AwarenessCursor {
  lineNumber: number;
  column: number;
  isTyping: boolean;
}

function setLocalAwarenessUser(sync: DocSyncConnection): void {
  if (!currentUser) return;
  const user: AwarenessUser = { id: currentUser.id, name: currentUser.display_name };
  sync.awareness.setLocalStateField("user", user);
}

function setLocalAwarenessCursor(
  sync: DocSyncConnection,
  position: monaco.Position,
  typing: boolean,
): void {
  const cursor: AwarenessCursor = {
    lineNumber: position.lineNumber,
    column: position.column,
    isTyping: typing,
  };
  sync.awareness.setLocalStateField("cursor", cursor);
}

function isTyping(): boolean {
  return typingIdleTimer !== null;
}

// Flips the local isTyping awareness field true on keystroke, then debounces
// it back to false after TYPING_IDLE_MS of no further edits, so peers
// receive a clean boolean edge rather than a raw timestamp to interpret.
function markTyping(sync: DocSyncConnection): void {
  const wasTyping = typingIdleTimer !== null;
  if (typingIdleTimer !== null) window.clearTimeout(typingIdleTimer);
  typingIdleTimer = window.setTimeout(() => {
    typingIdleTimer = null;
    const position = monacoEditor?.getPosition();
    if (position) setLocalAwarenessCursor(sync, position, false);
  }, TYPING_IDLE_MS);

  if (!wasTyping) {
    const position = monacoEditor?.getPosition();
    if (position) setLocalAwarenessCursor(sync, position, true);
  }
}

function announce(message: string): void {
  const el = document.querySelector<HTMLElement>("#tree-announcer");
  if (!el) return;
  // Clear first so identical consecutive messages still get announced by
  // screen readers (a live region only fires on a text change).
  el.textContent = "";
  window.setTimeout(() => {
    el.textContent = message;
  }, 30);
}

async function moveNode(nodeId: string, newParentId: string | null): Promise<void> {
  try {
    const updated = await api.updateNode(nodeId, {
      parent_id: newParentId ?? undefined,
      clear_parent: newParentId === null,
    });
    await refreshTree(updated.id);
  } catch (err) {
    const message = err instanceof api.ApiError ? err.message : "Move failed";
    announce(`Could not move item: ${message}`);
  }
}

async function renameNode(nodeId: string, newName: string): Promise<void> {
  try {
    const updated = await api.updateNode(nodeId, { name: newName });
    await refreshTree(updated.id);
    if (currentDocument?.id === updated.id) {
      currentDocument = updated;
      const titleEl = document.querySelector<HTMLElement>("#editor-title");
      if (titleEl) titleEl.textContent = updated.name;
    }
  } catch (err) {
    const message = err instanceof api.ApiError ? err.message : "Rename failed";
    announce(`Could not rename item: ${message}`);
  }
}

async function deleteToTrash(node: NodeOut): Promise<void> {
  if (!fileTree) return;

  const trash = fileTree.findRootFolderByName(trashFolderName);
  const inTrash = !!trash && fileTree.isDescendantOfNode(node.id, trash.id);

  if (inTrash) {
    await deletePermanently(node);
  } else {
    await moveToTrash(node);
  }
}

async function moveToTrash(node: NodeOut): Promise<void> {
  if (!fileTree) return;

  try {
    const trash = fileTree.findRootFolderByName(trashFolderName);
    const trashId = trash ? trash.id : (await api.createFolder(trashFolderName, null)).id;

    const pathPrefix = fileTree.getAncestorPath(node.id).join("-");
    const trashedName = pathPrefix ? `${pathPrefix}-${node.name}` : node.name;

    // Two separate calls (rename, then move) since the PATCH endpoint can do
    // both at once but we want the trashed name to reflect the *original*
    // location, which we only know before the move happens.
    const renamed = await api.updateNode(node.id, { name: trashedName });
    await api.updateNode(renamed.id, { parent_id: trashId });

    if (currentDocument && fileTree.isDescendantOfNode(currentDocument.id, node.id)) {
      currentDocument = null;
      const titleEl = document.querySelector<HTMLElement>("#editor-title");
      if (titleEl) titleEl.textContent = "No document open";
      clearEditor("");
    }

    await refreshTree(trashId);
    announce(`Moved ${node.name} to Trash.`);
  } catch (err) {
    const message = err instanceof api.ApiError ? err.message : "Delete failed";
    announce(`Could not delete ${node.name}: ${message}`);
  }
}

async function deletePermanently(node: NodeOut): Promise<void> {
  if (!fileTree) return;

  if (node.kind === "folder" && !fileTree.isEmptyFolder(node.id)) {
    announce(`Cannot permanently delete ${node.name}: only empty folders can be permanently deleted.`);
    return;
  }
  // The server is the authority on whether a document is empty; this only
  // saves closing the editor for nothing when the open document has text.
  if (node.kind === "document" && currentDocument?.id === node.id && (currentModel?.getValueLength() ?? 0) > 0) {
    announce(`Cannot permanently delete ${node.name}: only completely empty documents can be permanently deleted.`);
    return;
  }

  try {
    if (currentDocument && fileTree.isDescendantOfNode(currentDocument.id, node.id)) {
      currentDocument = null;
      const titleEl = document.querySelector<HTMLElement>("#editor-title");
      if (titleEl) titleEl.textContent = "No document open";
      clearEditor("");
    }

    await api.deleteNode(node.id);
    await refreshTree();
    announce(`Permanently deleted ${node.name}.`);
  } catch (err) {
    const message = err instanceof api.ApiError ? err.message : "Delete failed";
    announce(`Could not permanently delete ${node.name}: ${message}`);
  }
}

async function downloadZipExport(nodeId: string | null): Promise<void> {
  try {
    const { blob, filename } = await api.exportZip(nodeId);
    // Browsers only let a click on an <a download> element trigger a save;
    // the element is never inserted into visible layout, just attached long
    // enough for the synthetic click to fire.
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    announce(`Exported ${filename}.`);
  } catch (err) {
    const message = err instanceof api.ApiError ? err.message : "Export failed";
    announce(`Could not export: ${message}`);
  }
}

function updateTreeToolbar(active: NodeOut | null, markedForMove: NodeOut | null): void {
  const renameBtn = document.querySelector<HTMLButtonElement>("#rename-btn");
  const moveBtn = document.querySelector<HTMLButtonElement>("#move-btn");
  const pasteBtn = document.querySelector<HTMLButtonElement>("#paste-btn");
  const cancelBtn = document.querySelector<HTMLButtonElement>("#cancel-move-btn");
  const deleteBtn = document.querySelector<HTMLButtonElement>("#delete-btn");
  const exportSelectedBtn = document.querySelector<HTMLButtonElement>("#export-selected-zip-btn");
  const statusEl = document.querySelector<HTMLElement>("#move-status");
  if (!renameBtn || !moveBtn || !pasteBtn || !cancelBtn || !deleteBtn || !exportSelectedBtn || !statusEl) return;

  const moving = markedForMove !== null;
  const trash = fileTree?.findRootFolderByName(trashFolderName) ?? null;
  const activeInTrash = !!active && !!trash && fileTree!.isDescendantOfNode(active.id, trash.id);

  renameBtn.disabled = !active || moving;
  moveBtn.hidden = moving;
  moveBtn.disabled = !active;
  pasteBtn.hidden = !moving;
  pasteBtn.disabled = !moving || !active;
  cancelBtn.hidden = !moving;
  deleteBtn.hidden = moving;
  deleteBtn.disabled = !active;
  deleteBtn.textContent = activeInTrash ? "Delete permanently" : "Delete";
  exportSelectedBtn.disabled = !active || moving;

  // Only touch the live region's text on an actual moving-state transition
  // (marked for move / cancelled / completed) - reassigning it on every
  // arrow-key selection change while already moving would re-announce the
  // identical text on each keypress.
  if (moving !== lastAnnouncedMoving) {
    lastAnnouncedMoving = moving;
    statusEl.textContent = moving ? `Moving "${markedForMove.name}" — select a destination and click "Paste here".` : "";
  }
}

async function refreshTree(focusId?: string): Promise<void> {
  const treeContainer = document.querySelector<HTMLElement>("#tree-container");
  if (!treeContainer) return;
  const flat = await api.getTree();
  if (!fileTree) {
    fileTree = new FileTree(treeContainer, {
      onSelectDocument: (node) => void openDocument(node),
      onMoveNode: (nodeId, newParentId) => void moveNode(nodeId, newParentId),
      onRenameNode: (nodeId, newName) => void renameNode(nodeId, newName),
      onDeleteNode: (node) => void deleteToTrash(node),
      onSelectionChange: updateTreeToolbar,
      announce,
    });
  }
  fileTree.render(flat, focusId);
}

function setUpTreePolling(): void {
  // Guarded singleton like setUpChat/setUpSettings/etc. above - renderApp()
  // re-runs on every login, and stacking a second setInterval would double
  // (then triple, ...) the refresh rate on repeated logins in the same page
  // session. FileTree.render() already preserves expanded/active/focus state
  // across re-renders (see tree.ts), so polling never disrupts an
  // in-progress rename/move or steals focus.
  if (treeRefreshTimer !== null) return;
  treeRefreshTimer = window.setInterval(() => void refreshTree(), TREE_POLL_INTERVAL_MS);
}

async function renderApp(): Promise<void> {
  const isGuest = currentUser?.is_guest ?? false;
  app.innerHTML = `
    <div class="app-shell${isGuest ? " guest-mode" : ""}">
      <header class="app-header">
        <h1>DualPen</h1>
        <div class="header-right">
          <span id="user-info"></span>
          <div id="global-toolbar" class="global-toolbar" role="toolbar" aria-label="Global">
            ${isGuest ? "" : '<button id="presence-btn" type="button">Who\'s online</button>'}
            ${isGuest ? "" : '<button id="recent-btn" type="button">Recently modified</button>'}
            <button id="settings-btn" type="button">Settings</button>
            ${currentUser?.is_admin ? '<button id="admin-btn" type="button">Admin</button>' : ""}
            <button id="logout-btn" type="button">Log out</button>
          </div>
        </div>
      </header>
      <div class="panes">
        <section id="tree-pane" aria-label="File tree">
          <div id="folder-toolbar" class="folder-toolbar" role="toolbar" aria-label="Folder">
            <div class="tree-toolbar">
              <button id="new-folder-btn" type="button">New folder</button>
              <button id="new-doc-btn" type="button">New document</button>
              <button id="import-zip-btn" type="button">Import zip</button>
              <button id="export-zip-btn" type="button">Export zip</button>
            </div>
            <div class="tree-toolbar tree-toolbar-secondary">
              <button id="rename-btn" type="button" disabled>Rename</button>
              <button id="move-btn" type="button" disabled>Move</button>
              <button id="paste-btn" type="button" disabled hidden>Paste here</button>
              <button id="cancel-move-btn" type="button" hidden>Cancel move</button>
              <button id="delete-btn" type="button" disabled>Delete</button>
              <button id="export-selected-zip-btn" type="button" disabled>Export selected as zip</button>
            </div>
          </div>
          <input type="file" id="import-zip-input" accept=".zip" class="visually-hidden" tabindex="-1" />
          <p id="move-status" class="tree-move-status" role="status"></p>
          <div id="tree-container"></div>
        </section>
        <section id="editor-pane" aria-label="Document editor">
          <div class="editor-toolbar">
            <span id="editor-title">No document open</span>
            <span id="tab-focus-indicator" role="status">Tab moves focus: OFF</span>
            <span id="doc-collaborators" role="status"></span>
            ${isGuest ? "" : '<button id="share-btn" type="button">Share</button>'}
            <button id="outline-btn" type="button">Outline</button>
            <span id="save-status" role="status"></span>
          </div>
          <div id="editor-container" role="none"></div>
        </section>
      </div>
      <div id="tree-announcer" role="status" class="visually-hidden"></div>
    </div>
  `;

  const userInfo = document.querySelector<HTMLElement>("#user-info")!;
  userInfo.textContent = currentUser
    ? `Signed in as ${currentUser.display_name}${isGuest ? (currentUser.guest_read_only ? " (guest, view only)" : " (guest)") : ""}`
    : "";

  document.querySelector<HTMLButtonElement>("#logout-btn")!.addEventListener("click", async () => {
    await api.logout();
    currentUser = null;
    currentDocument = null;
    fileTree = null;
    teardownSync();
    openGeneration += 1;
    currentModel?.dispose();
    currentModel = null;
    monacoEditor?.dispose();
    monacoEditor = null;
    if (treeRefreshTimer !== null) {
      window.clearInterval(treeRefreshTimer);
      treeRefreshTimer = null;
    }
    renderLogin();
  });

  document.querySelector<HTMLButtonElement>("#new-folder-btn")!.addEventListener("click", async () => {
    const name = window.prompt("Folder name:");
    if (!name) return;
    const parentId = fileTree?.getSelectedFolderId() ?? null;
    await api.createFolder(name, parentId);
    await refreshTree();
  });

  document.querySelector<HTMLButtonElement>("#new-doc-btn")!.addEventListener("click", async () => {
    const name = window.prompt("Document name:");
    if (!name) return;
    const parentId = fileTree?.getSelectedFolderId() ?? null;
    const node = await api.createDocument(name, parentId);
    await refreshTree();
    await openDocument(node);
  });

  const importZipInput = document.querySelector<HTMLInputElement>("#import-zip-input")!;
  document.querySelector<HTMLButtonElement>("#import-zip-btn")!.addEventListener("click", () => {
    importZipInput.click();
  });
  importZipInput.addEventListener("change", async () => {
    const file = importZipInput.files?.[0];
    importZipInput.value = "";
    if (!file) return;
    const parentId = fileTree?.getSelectedFolderId() ?? null;
    try {
      const result = await api.importZip(file, parentId);
      await refreshTree(result.root.id);
      const skippedNote =
        result.skipped.length > 0
          ? ` ${result.skipped.length} file(s) could not be imported (not readable text): ${result.skipped.join(", ")}.`
          : "";
      announce(`Imported "${result.root.name}".${skippedNote}`);
    } catch (err) {
      const message = err instanceof api.ApiError ? err.message : "Import failed";
      announce(`Could not import zip: ${message}`);
    }
  });

  document.querySelector<HTMLButtonElement>("#export-zip-btn")!.addEventListener("click", async () => {
    await downloadZipExport(null);
  });

  document.querySelector<HTMLButtonElement>("#export-selected-zip-btn")!.addEventListener("click", async () => {
    const active = fileTree?.getActiveNode();
    if (active) await downloadZipExport(active.id);
  });

  document.querySelector<HTMLButtonElement>("#rename-btn")!.addEventListener("click", () => {
    fileTree?.renameActiveItem();
  });

  document.querySelector<HTMLButtonElement>("#move-btn")!.addEventListener("click", () => {
    const active = fileTree?.getActiveNode();
    if (active) fileTree?.markForMove(active.id);
  });

  document.querySelector<HTMLButtonElement>("#paste-btn")!.addEventListener("click", () => {
    fileTree?.pasteIntoSelection();
  });

  document.querySelector<HTMLButtonElement>("#cancel-move-btn")!.addEventListener("click", () => {
    fileTree?.cancelMove();
  });

  document.querySelector<HTMLButtonElement>("#delete-btn")!.addEventListener("click", () => {
    const active = fileTree?.getActiveNode();
    if (active) void deleteToTrash(active);
  });

  setUpMonaco();
  for (const toolbar of document.querySelectorAll<HTMLElement>('[role="toolbar"]')) setUpToolbar(toolbar);
  setUpChat();
  setUpSettings();
  setUpMarkdownPreview();
  setUpShortcutsHelp();
  setUpOutlineView();

  if (isGuest) {
    // Guests only get their one document: no tree, roster or admin (the server refuses them anyway).
    const docId = currentUser!.guest_doc_id!;
    void openDocument({
      id: docId,
      parent_id: null,
      name: currentUser!.guest_doc_name ?? "Shared document",
      kind: "document",
      created_at: "",
      updated_at: "",
    });
    return;
  }

  try {
    trashFolderName = (await api.getConfig()).trash_folder_name;
  } catch {
    // keep the default; the server still enforces its own name
  }
  setUpPresenceRoster();
  setUpRecentModifications();
  setUpAdmin();
  setUpShare();
  setUpTreePolling();

  await refreshTree();
}

function setUpShare(): void {
  if (!shareDialog) shareDialog = new ShareDialog({ announce });
  document.querySelector<HTMLButtonElement>("#share-btn")!.addEventListener("click", () => {
    if (currentDocument) void shareDialog?.open(currentDocument.id);
    else announce("Open a document first to share it");
  });
}

function hasOtherPeersInCurrentDoc(): boolean {
  if (!currentSync) return false;
  const localClientId = currentSync.awareness.clientID;
  for (const clientId of currentSync.awareness.getStates().keys()) {
    if (clientId !== localClientId) return true;
  }
  return false;
}

function setUpChat(): void {
  // Dialogs attach themselves to document.body, outside the #app subtree
  // that renderApp() replaces on every call - build them once (guarded,
  // since renderApp() re-runs on every login) so re-logging-in doesn't
  // stack duplicate dialogs in the DOM.
  if (!chatPanel) {
    chatPanel = new ChatPanel({
      hasOtherPeers: hasOtherPeersInCurrentDoc,
      hasDocumentOpen: () => currentDocument !== null,
      onSend: (body) => currentSync?.sendChatMessage(body),
      announce,
    });
  }
  if (!quickComposer) {
    quickComposer = new QuickComposer({
      hasOtherPeers: hasOtherPeersInCurrentDoc,
      hasDocumentOpen: () => currentDocument !== null,
      onSend: (body) => currentSync?.sendChatMessage(body),
      announce,
    });
  }
}

// Monaco exposes text to screen readers in pages of this many lines (default
// 500). VoiceOver reads the whole page rather than the cursor's line, so a page
// of 1 makes "read the whole field" and "read the current line" coincide. The
// cost is that a selection spanning lines rewrites the exposed text on every
// move, and drops the middle lines, so other screen readers can't tell what was
// selected. Hence a setting, with a per-OS default (see settings.ts).
//
// With more than one line, Monaco's EditContext input (Chrome and Edge only) has
// to be off: it ignores the accessibilitySupport option and trims the exposed
// text to 500 characters either side of the selection, so the text would still
// change on every move. The textarea input, which Firefox and Safari always use,
// doesn't trim when accessibilitySupport is "on".
function screenReaderOptions(): monaco.editor.IEditorOptions {
  const on = loadAccessibilitySupportPref();
  const lines = on ? loadScreenReaderLines() : 500;
  return {
    accessibilitySupport: on ? "on" : "auto",
    accessibilityPageSize: lines,
    editContext: !on || lines === 1,
  };
}

function setUpMonaco(): void {
  const container = document.querySelector<HTMLElement>("#editor-container");
  if (!container) return;

  currentModel = monaco.editor.createModel("", "plaintext");
  // The "off" side of the accessibility toggle is "auto", not "off". Monaco
  // documents "off" as "Assume a screen reader is not attached", and maps it
  // to AccessibilitySupport.Disabled - which makes it replace the
  // screen-reader content's aria-label with "The editor is not accessible at
  // this time." (see monaco-editor's screenReaderUtils.js). That turns the
  // toggle's off position into a dead end for anyone using a screen reader
  // who hasn't found the setting yet. "auto" is Monaco's own default and
  // leaves the real aria-label in place. It won't enable the screen-reader
  // optimized path on its own - no browser API reports screen-reader
  // presence, so "auto" stays Unknown on the web and the toggle still has to
  // be on for that - but off now means "not optimized" rather than "actively
  // announced as broken".
  monacoEditor = monaco.editor.create(container, {
    model: currentModel,
    automaticLayout: true,
    readOnly: true,
    ...screenReaderOptions(),
    wordWrap: loadWordWrapPref() ? "on" : "off",
    fontFamily: loadFontFamily(),
    fontSize: loadFontSize(),
  });

  updateTabFocusIndicator(monacoEditor.getOption(monaco.editor.EditorOption.tabFocusMode));
  monacoEditor.onDidChangeConfiguration((e: monaco.editor.ConfigurationChangedEvent) => {
    if (!monacoEditor) return;
    if (e.hasChanged(monaco.editor.EditorOption.tabFocusMode)) {
      updateTabFocusIndicator(monacoEditor.getOption(monaco.editor.EditorOption.tabFocusMode));
    }
  });

  // Monaco's own Ctrl+M binding for toggleTabFocusMode already works while
  // the editor has focus; nothing extra needed there. F6 is intercepted
  // separately below since it must work regardless of focus location.
  monacoEditor.addCommand(monaco.KeyCode.F6, () => {
    focusTreePane();
  });

  restrictFindToggleKeybindings();
  bindCtrlArrowWordNavigation(monacoEditor);
  bindVerticalArrowTracking(monacoEditor);
}

// Monaco's find feature binds Alt+C/W/R/L/P (Cmd+Alt+... on macOS) to toggle
// its search options whenever the editor has focus, which swallows our
// window-level Alt+W/Alt+R shortcuts and silently flips find settings while
// typing. Re-scope them to only fire while focus is inside the find widget.
// Keybinding rules are global to Monaco, so this only needs to run once.
let findTogglesRestricted = false;
function restrictFindToggleKeybindings(): void {
  if (findTogglesRestricted) return;
  findTogglesRestricted = true;

  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
  const modifiers = isMac ? monaco.KeyMod.CtrlCmd | monaco.KeyMod.Alt : monaco.KeyMod.Alt;
  const toggles: [string, monaco.KeyCode][] = [
    ["toggleFindCaseSensitive", monaco.KeyCode.KeyC],
    ["toggleFindWholeWord", monaco.KeyCode.KeyW],
    ["toggleFindRegex", monaco.KeyCode.KeyR],
    ["toggleFindInSelection", monaco.KeyCode.KeyL],
    ["togglePreserveCase", monaco.KeyCode.KeyP],
  ];
  monaco.editor.addKeybindingRules(
    toggles.flatMap(([command, keyCode]) => [
      // keybinding 0 removes every default binding for the command.
      { keybinding: 0, command: `-${command}` },
      { keybinding: modifiers | keyCode, command, when: "findWidgetFocused" },
    ]),
  );
}

// Monaco's default Ctrl+Left/Right keybinding for cursorWordEndLeft/Right
// carries a kbExpr of `textInputFocus && !(accessibilityModeEnabled &&
// isWindows)` (see monaco-editor's wordOperations.js), deferring instead to
// cursorWordAccessibilityLeft/Right - a variant tuned to match what NVDA
// expects - whenever accessibility support is on and the OS is Windows. But
// that replacement command has no keybinding registered anywhere in
// monaco-editor at all (confirmed: triggering it directly works fine, but
// no Ctrl+Arrow keypress ever reaches it), so on Windows with accessibility
// support on, Ctrl+Left/Right's keydown reaches the browser but never
// resolves to any command - nothing moves. Once Control is released, a
// queued unmodified arrow keypress finally moves the cursor by one
// character, which reads as a "snap back". This binds Ctrl+Left/Right (and
// Ctrl+Shift+Left/Right for extending the selection) directly to the plain
// word commands, bypassing Monaco's self-disabling default.
//
// Windows only, for two reasons. The `isWindows` half of that kbExpr means
// the default never disables itself anywhere else, so there is nothing to
// work around on macOS or Linux - Monaco's own binding is live and correct.
// And monaco.KeyMod.CtrlCmd is Command, not Control, on macOS (see
// keybindings.js: `metaKey = OS === Macintosh ? ctrlCmd : winCtrl`), so
// binding it unconditionally stole Cmd+Left/Right - line start/end on a Mac -
// and made it move by word instead, while Option+Left/Right kept working via
// the untouched default. Monaco spells the platform split with a `mac:`
// override on its own registration; here the whole workaround simply doesn't
// apply off Windows.
function bindCtrlArrowWordNavigation(editor: monaco.editor.IStandaloneCodeEditor): void {
  if (!isWindows()) return;

  const bind = (keybinding: number, commandId: string) => {
    editor.addCommand(keybinding, () => {
      editor.trigger("wordNavigation", commandId, null);
    });
  };

  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.LeftArrow, "cursorWordStartLeft");
  bind(monaco.KeyMod.CtrlCmd | monaco.KeyCode.RightArrow, "cursorWordStartRight");
  bind(
    monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.LeftArrow,
    "cursorWordStartLeftSelect",
  );
  bind(
    monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.RightArrow,
    "cursorWordStartRightSelect",
  );
}

// navigator.userAgentData is Chromium-only, so fall back to userAgent, which
// reports "Windows NT" on every Windows browser including Firefox and the
// Windows builds Monaco's own IsWindowsContext keys off.
function isWindows(): boolean {
  const platform = (navigator as Navigator & { userAgentData?: { platform?: string } })
    .userAgentData?.platform;
  if (platform) return platform === "Windows";
  return navigator.userAgent.includes("Windows");
}

// Monaco's onDidChangeCursorSelection event doesn't say which key caused the
// move, so the "Editing with:" announcement (which should only fire for
// Up/Down navigation, not every cursor move - see doc-collaborators.ts)
// can't tell vertical moves apart from any other kind from the event alone.
// This binds Up/Down (plain and Shift-extended) directly, setting a flag
// immediately before triggering Monaco's own vertical-move command, which
// the very next onDidChangeCursorSelection firing reads then clears.
function bindVerticalArrowTracking(editor: monaco.editor.IStandaloneCodeEditor): void {
  const bind = (keybinding: number, commandId: string) => {
    editor.addCommand(keybinding, () => {
      lastCursorMoveWasVertical = true;
      editor.trigger("verticalNavigation", commandId, null);
    });
  };

  bind(monaco.KeyCode.UpArrow, "cursorUp");
  bind(monaco.KeyCode.DownArrow, "cursorDown");
  bind(monaco.KeyMod.Shift | monaco.KeyCode.UpArrow, "cursorUpSelect");
  bind(monaco.KeyMod.Shift | monaco.KeyCode.DownArrow, "cursorDownSelect");
}

function updateTabFocusIndicator(on: boolean): void {
  const el = document.querySelector<HTMLElement>("#tab-focus-indicator");
  if (el) el.textContent = `Tab moves focus: ${on ? "ON" : "OFF"}`;
}

function setUpSettings(): void {
  // Dialog attaches itself to document.body, outside the #app subtree that
  // renderApp() replaces on every call - build it once (guarded, since
  // renderApp() re-runs on every login) so re-logging-in doesn't stack
  // duplicate dialogs in the DOM (mirrors setUpChat()).
  if (!settingsPanel) {
    settingsPanel = new SettingsPanel({
      onAccessibilitySupportChange: () => {
        monacoEditor?.updateOptions(screenReaderOptions());
      },
      onScreenReaderLinesChange: () => {
        monacoEditor?.updateOptions(screenReaderOptions());
      },
      onWordWrapChange: (on) => {
        monacoEditor?.updateOptions({ wordWrap: on ? "on" : "off" });
      },
      onFontChange: (family, size) => {
        monacoEditor?.updateOptions({ fontFamily: family, fontSize: size });
      },
      onPresenceMutedChange: setPresenceSoundMuted,
      onPresenceVolumeChange: setPresenceSoundVolume,
      getPresenceMuted: getPresenceSoundMuted,
      getPresenceVolume: getPresenceSoundVolume,
    });
  }

  document.querySelector<HTMLButtonElement>("#settings-btn")!.addEventListener("click", () => {
    settingsPanel?.openFocused();
  });
}

function setUpAdmin(): void {
  const btn = document.querySelector<HTMLButtonElement>("#admin-btn");
  if (!btn) return;
  // Guarded singleton like setUpSettings(); dialog lives outside #app.
  if (!adminPanel) adminPanel = new AdminPanel(() => currentUser?.id ?? null);
  btn.addEventListener("click", () => void adminPanel?.open());
}

function setUpMarkdownPreview(): void {
  // Same guarded-singleton reasoning as setUpSettings()/setUpChat() above:
  // holds a stable window name for its preview tab, so build once.
  if (!markdownPreviewPanel) {
    markdownPreviewPanel = new MarkdownPreviewPanel({ announce });
  }
}

function setUpPresenceRoster(): void {
  // Same guarded-singleton reasoning as the other panels above.
  if (!presenceRosterPanel) {
    presenceRosterPanel = new PresenceRosterPanel({
      getCurrentUserId: () => currentUser?.id ?? null,
      getCurrentDocId: () => currentDocument?.id ?? null,
      getNodeById: (id) => fileTree?.getNode(id) ?? null,
      onOpenDocument: (node) => void openDocument(node),
      announce,
    });
  }

  document.querySelector<HTMLButtonElement>("#presence-btn")!.addEventListener("click", () => {
    presenceRosterPanel?.open();
  });
}

function setUpRecentModifications(): void {
  // Same guarded-singleton reasoning as the other panels above.
  if (!recentModificationsPanel) {
    recentModificationsPanel = new RecentModificationsPanel({
      getNodeById: (id) => fileTree?.getNode(id) ?? null,
      onOpenDocument: (node) => void openDocument(node),
      announce,
    });
  }

  document.querySelector<HTMLButtonElement>("#recent-btn")!.addEventListener("click", () => {
    void recentModificationsPanel?.open();
  });
}

function setUpShortcutsHelp(): void {
  // Same guarded-singleton reasoning as the other panels above.
  if (!shortcutsHelpPanel) {
    shortcutsHelpPanel = new ShortcutsHelpPanel();
  }
}

function setUpOutlineView(): void {
  // Same guarded-singleton reasoning as the other panels above.
  if (!outlineViewPanel) {
    outlineViewPanel = new OutlineViewPanel({
      getModel: () => currentModel,
      onJump: (lineNumber) => {
        if (!monacoEditor) return;
        monacoEditor.setPosition({ lineNumber, column: 1 });
        monacoEditor.revealLineInCenter(lineNumber);
        monacoEditor.focus();
        announce(`Line ${lineNumber}`);
      },
      announce,
    });
  }

  document.querySelector<HTMLButtonElement>("#outline-btn")!.addEventListener("click", () => {
    outlineViewPanel?.open();
  });
}

function focusEditorPane(): void {
  monacoEditor?.focus();
}

function focusTreePane(): void {
  fileTree?.focusTree();
}

// Registered once at module scope (not per renderApp() call) since renderApp
// re-runs on every login and would otherwise stack duplicate listeners.
window.addEventListener("keydown", (e) => {
  if (e.key !== "F6") return;
  const treeEl = document.querySelector<HTMLElement>("#tree-container");
  const editorEl = document.querySelector<HTMLElement>("#editor-container");
  const active = document.activeElement;
  const treeHasFocus = !!treeEl && !!active && treeEl.contains(active);
  const editorHasFocus = !!editorEl && !!active && editorEl.contains(active);

  // Monaco's own F6 command (registered in setUpMonaco) handles the case
  // where the editor already has focus, so this window-level listener only
  // needs to cover the tree-focused (and neither-focused) cases — but
  // Monaco's internal textarea can still let this bubble up in some
  // browsers, so guard against double-handling explicitly.
  if (editorHasFocus) return;

  e.preventDefault();
  if (treeHasFocus) {
    focusEditorPane();
  } else {
    focusTreePane();
  }
});

// On macOS, Option+letter composes a character (Option+W -> "∑"), so e.key
// no longer names the letter. Fall back to the physical key code, but only
// then: on AZERTY, Alt+W is physically KeyZ and must not match Alt+Z too.
function isAltLetter(e: KeyboardEvent, letter: string): boolean {
  if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return false;
  const key = e.key.toLowerCase();
  if (/^[a-z]$/.test(key)) return key === letter;
  return e.code === `Key${letter.toUpperCase()}`;
}

// Registered once at module scope, like the F6 handler above, so it works
// regardless of which pane currently has focus (though it's only meaningful
// while a document with an active sync connection is open).
window.addEventListener("keydown", (e) => {
  if (!isAltLetter(e, "j")) return;
  if (!monacoEditor || !currentSync || !collaboratorCycler) return;

  // Before the no-peer early return, so Option+J on macOS doesn't type "∆".
  e.preventDefault();
  const peer = collaboratorCycler.next(currentSync.awareness);
  if (!peer) {
    announce("No one else is editing this document.");
    return;
  }

  const position = { lineNumber: peer.lineNumber, column: peer.column };
  monacoEditor.setPosition(position);
  monacoEditor.revealPositionInCenter(position);
  monacoEditor.focus();
  announce(`Jumped to ${peer.name}, line ${peer.lineNumber}`);
});

// F2: quick-send composer. Shift+F2: full chat panel. Both registered once
// at module scope like F6/Alt+J above. The chat panel gets its own
// Escape-to-close behavior (native <dialog> "cancel" event) instead of
// joining the F6 pane cycle, per the plan's two-pane mental model.
window.addEventListener("keydown", (e) => {
  if (e.key !== "F2") return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (!currentSync || !currentDocument) return;

  // The file tree has its own F2 handler (rename) scoped to its treeitems;
  // when focus is there, this global handler must stand down instead of
  // also popping the chat composer/panel on the same keypress.
  const treeContainer = document.querySelector<HTMLElement>("#tree-container");
  if (treeContainer?.contains(document.activeElement)) return;

  e.preventDefault();
  if (e.shiftKey) {
    chatPanel?.openFocused();
  } else {
    quickComposer?.openIfPeersPresent();
  }
});

// Alt+R: markdown preview of the current document. Registered once at
// module scope like the other global shortcuts above.
window.addEventListener("keydown", (e) => {
  if (!isAltLetter(e, "r")) return;
  if (!currentModel || !currentDocument) return;

  e.preventDefault();
  markdownPreviewPanel?.open(currentModel.getValue(), currentDocument.name);
});

// Alt+W: who's online. Announces "No one else is online." to the live
// region when solo (so screen-reader users get a quick spoken answer without
// a dialog popping up for nothing); otherwise opens the navigable roster
// panel instead of just reading a summary aloud. Registered once at module
// scope like the others.
window.addEventListener("keydown", (e) => {
  if (!isAltLetter(e, "w")) return;

  e.preventDefault();
  void presenceRosterPanel?.openOrAnnounceIfEmpty();
});

// Alt+O: outline of the current document's headings. preventDefault comes
// first so Option+O on macOS doesn't type "ø" into the editor.
window.addEventListener("keydown", (e) => {
  if (!isAltLetter(e, "o")) return;

  e.preventDefault();
  outlineViewPanel?.open();
});

// Alt+M: recently modified files. Members only: guests have access to just
// one document, and the panel is never created for them.
window.addEventListener("keydown", (e) => {
  if (!isAltLetter(e, "m")) return;

  e.preventDefault();
  if (currentUser?.is_guest) return;
  void recentModificationsPanel?.open();
});

// Alt+Z: toggle word wrap. Ignored while a dialog is open, since the Settings
// dialog shows the same option and the live region is inert behind a modal.
window.addEventListener("keydown", (e) => {
  if (!isAltLetter(e, "z")) return;
  if (!monacoEditor || document.querySelector("dialog[open]")) return;

  e.preventDefault();
  if (e.repeat) return;
  const on = !loadWordWrapPref();
  saveWordWrapPref(on);
  monacoEditor.updateOptions({ wordWrap: on ? "on" : "off" });
  announce(`Word wrap ${on ? "on" : "off"}`);
});

// F1 (or Alt+F1 as a fallback, since some browsers/OSes intercept bare F1
// for their own help before JS ever sees it): keyboard shortcuts help.
// Registered once at module scope like the other global shortcuts above,
// so it works regardless of focus location (including when a tree item
// has focus, since tree.ts's own keydown handler only handles keys on
// treeitem elements and doesn't claim F1).
window.addEventListener("keydown", (e) => {
  if (e.key !== "F1") return;
  if (e.ctrlKey || e.metaKey || e.shiftKey) return; // altKey optionally set, both bare and Alt+F1 accepted
  e.preventDefault();
  shortcutsHelpPanel?.open();
});

async function openSharedLink(token: string): Promise<void> {
  // A signed-in member just opens the document; their own session is never replaced by a guest one.
  try {
    const member = await api.me();
    if (!member.is_guest) {
      const link = await api.getShareLink(token);
      clearJoinHash();
      currentUser = member;
      await renderApp();
      const node = fileTree?.getNode(link.doc_id);
      if (node) void openDocument(node);
      return;
    }
  } catch {
    // not signed in, or link unknown to members: fall through to the guest join form
  }
  renderJoinForm(app, token, async (user) => {
    currentUser = user;
    await renderApp();
  });
}

async function init(): Promise<void> {
  const joinToken = joinTokenFromHash();
  if (joinToken) {
    await openSharedLink(joinToken);
    return;
  }
  try {
    currentUser = await api.me();
    await renderApp();
  } catch {
    renderLogin();
  }
}

applyAccessibilitySupportBodyClass(loadAccessibilitySupportPref());
void init();
