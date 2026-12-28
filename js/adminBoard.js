// sysAdmin-only kanban board over the ideas collection (featureRequests).
//
// Columns are the public idea statuses, so dragging a card to another column
// changes that idea's status on the public ideas page. Private cards
// (isPrivate == true) live in the same collection; the Firestore rules let only
// sysAdmins read them and the public page filters them out.
//
// Board-only fields on each doc: boardTitle (Orrie's short title, falls back to the
// idea's own title), boardPosition (order within a column, lowest first; ideas without one
// yet go on top) and
// boardArchived (hidden from the board; set by the 2026-12 Trello backfill, no longer
// set from the board, which resolves cards with a public status instead).
//
// Resolving a card (Shipped / Declined / Duplicate / Already exists) sets the public
// status. Already exists and Duplicate leave the board; Duplicate also merges the idea
// into another one, moving its votes, like the public page's "Merge into".
import {
    collection,
    query,
    where,
    getDocs,
    onSnapshot,
    doc,
    updateDoc,
    addDoc,
    orderBy,
    serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.0.1/firebase-firestore.js';
import { db, authReady, onUserChange, requireUser } from './ideasAuth.js';
import { escapeHtml, linkify, relativeTime, getUserDocId, getCallerIsSysAdmin, showToast, callable } from './ideasShared.js';

const COLUMNS = [
    { status: 'open', label: 'Open' },
    { status: 'planned', label: 'Planned' },
    { status: 'in_progress', label: 'In progress' },
    { status: 'blocked', label: 'Blocked' },
    { status: 'shipped', label: 'Shipped' },
    { status: 'declined', label: 'Declined' },
];
// Blocked is a board-only column: a blocked card keeps its public status (shown as before
// on the ideas page) and carries boardBlocked: true. Every other column is a public status.
const BLOCKED = 'blocked';
const BOARD_STATUSES = new Set(COLUMNS.map((column) => column.status).filter((status) => status !== BLOCKED));

function columnOf(card) {
    return card.boardBlocked ? BLOCKED : card.status;
}
// Columns with an "Add a private card" box at the top.
// Ways to close out a card. Private cards only get Shipped and Declined.
const RESOLUTIONS = [
    { status: 'shipped', label: 'Shipped', icon: 'bi-check2-circle' },
    { status: 'declined', label: 'Declined', icon: 'bi-x-circle' },
    { status: 'duplicate', label: 'Duplicate', icon: 'bi-files' },
    { status: 'already_exists', label: 'Exists', icon: 'bi-box-seam' },
];
const PRIVATE_RESOLUTIONS = new Set(['shipped', 'declined']);
const mergeRequests = callable('adminMergeRequests');

const boardEl = document.getElementById('board');
const gateEl = document.getElementById('board-gate');
const gateTextEl = document.getElementById('board-gate-text');
const signInButton = document.getElementById('board-signin');
const subEl = document.getElementById('board-sub');
const dialogEl = document.getElementById('card-dialog');

let cards = [];
let myUserDocId = null;
let editingCardId = null;

function cardTitle(card) {
    return card.boardTitle || card.title || 'Untitled';
}

// A new idea has no boardPosition until it's placed. It counts as minus its post time, far
// below any saved position, so new ideas sit at the top of the order, newest first, and
// cards can still be dropped above, between or below them.
function positionOf(card) {
    if (typeof card.boardPosition === 'number') return card.boardPosition;
    return -createdMillis(card);
}

// The Open column can show the board order or newest first. Remembered per browser.
// Newest and Votes are views only: they never rewrite boardPosition.
const OPEN_SORT_KEY = 'adminBoard.openSort';
const OPEN_SORTS = ['order', 'newest', 'votes'];
let openSort = OPEN_SORTS.includes(localStorage.getItem(OPEN_SORT_KEY)) ? localStorage.getItem(OPEN_SORT_KEY) : 'order';

function createdMillis(card) {
    return card.createdAt?.toMillis?.() || 0;
}

function cardsInOrder(status) {
    return cards
        .filter((card) => columnOf(card) === status)
        .sort((a, b) => positionOf(a) - positionOf(b) || (b.voteCount || 0) - (a.voteCount || 0));
}

// True when Open shows a computed order (Newest or Votes) instead of the saved one.
function usesViewSort(status) {
    return status === 'open' && openSort !== 'order';
}

function cardsIn(status) {
    const ordered = cardsInOrder(status);
    if (!usesViewSort(status)) return ordered;
    if (openSort === 'votes') return ordered.sort((a, b) => (b.voteCount || 0) - (a.voteCount || 0) || createdMillis(b) - createdMillis(a));
    return ordered.sort((a, b) => createdMillis(b) - createdMillis(a));
}

// ---------------- Live updates ----------------
// The board listens to Firestore, so a status changed anywhere else (a /idea session, a
// script, the public page) moves the card here too. Each doc keeps ONE object for the life
// of the page (cardsById), so undo closures and optimistic edits still point at the card
// the listener updates. Our own writes come back through here with the same values.

const cardsById = new Map();
let unsubscribeCards = null;
let dragging = false;
let renderPending = false;

function belongsOnBoard(card) {
    return !card.mergedIntoId && BOARD_STATUSES.has(card.status);
}

function applySnapshot(snapshot) {
    snapshot.docChanges().forEach((change) => {
        const id = change.doc.id;
        let card = cardsById.get(id);
        if (change.type === 'removed') {
            // Left the query (boardArchived set) or deleted.
            if (card) cards = cards.filter((candidate) => candidate !== card);
            return;
        }
        const data = change.doc.data({ serverTimestamps: 'estimate' });
        if (card) {
            Object.assign(card, data);
        } else {
            card = { id, ...data };
            cardsById.set(id, card);
        }
        const onBoard = cards.includes(card);
        if (belongsOnBoard(card) && !onBoard) cards.push(card);
        if (!belongsOnBoard(card) && onBoard) cards = cards.filter((candidate) => candidate !== card);
    });
}

// Redrawing mid-drag, with a card's dialog open, or while typing a new card would undo what
// Orrie is doing, so hold the redraw until he's done (drop, dialog close, or the add box's
// own redraw).
function scheduleRender() {
    const typingNewCard = !!boardEl.querySelector('.add-card-input')?.value.trim();
    if (dragging || dialogEl.open || typingNewCard) {
        renderPending = true;
        return;
    }
    render();
}

document.getElementById('card-claude').addEventListener('click', (event) => {
    event.preventDefault();
    const cardId = editingCardId;
    dialogEl.close();
    startInClaude(cardId);
});

dialogEl.addEventListener('close', () => {
    if (renderPending) render();
});

function listenToCards() {
    if (unsubscribeCards) unsubscribeCards();
    let firstLoad = true;
    return new Promise((resolve, reject) => {
        unsubscribeCards = onSnapshot(
            query(collection(db, 'featureRequests'), where('boardArchived', '==', false)),
            (snapshot) => {
                applySnapshot(snapshot);
                if (firstLoad) {
                    firstLoad = false;
                    resolve();
                } else {
                    scheduleRender();
                }
            },
            (error) => {
                if (firstLoad) reject(error);
                else showToast(`Live updates stopped: ${error.message}. Reload the page.`, { error: true });
            });
    });
}

function resolutionsFor(card) {
    return RESOLUTIONS.filter((resolution) => resolution.status !== card.status
        && (!card.isPrivate || PRIVATE_RESOLUTIONS.has(resolution.status)));
}

function resolveButtonsHtml(card, extraClass) {
    return resolutionsFor(card).map((resolution) =>
        `<button type="button" class="resolve-btn ${extraClass} r-${resolution.status}" data-resolve="${resolution.status}" data-id="${escapeHtml(card.id)}"><i class="bi ${resolution.icon}"></i> ${resolution.label}</button>`).join('');
}

// Opens a new Claude Code session (desktop app, Orrie's Mac) in the squabbit repo with a
// draft prompt that works this card through the /idea command. The draft isn't sent until he
// presses send. The prompt can't start with "/" (the app refuses those from links).
const CLAUDE_FOLDER = '/Users/orrie/code/squabbit';

function claudeSessionUrl(card) {
    const prompt = `Work on ideas-board idea ${card.id} ("${cardTitle(card)}") using the /idea command, in a worktree.`;
    return `claude://code/new?${new URLSearchParams({ folder: CLAUDE_FOLDER, q: prompt }).toString()}`;
}

// "3w ago" with the full date on hover. Private cards count from when Orrie added them.
function postedHtml(card) {
    const when = relativeTime(card.createdAt);
    if (!when) return '';
    const date = card.createdAt.toDate ? card.createdAt.toDate() : new Date(card.createdAt);
    return `<span class="card-tag card-age" title="${date.toLocaleDateString(undefined, { dateStyle: 'medium' })}"><i class="bi bi-clock"></i> ${when}</span>`;
}

function cardHtml(card) {
    const marker = card.isPrivate
        ? '<span class="card-tag card-tag-private" title="Only you can see this card"><i class="bi bi-lock-fill"></i> Private</span>'
        : `<a class="card-tag card-tag-idea" href="/idea.html?id=${encodeURIComponent(card.id)}" target="_blank" rel="noopener" title="Open the public idea"><i class="bi bi-hand-thumbs-up"></i> ${card.voteCount || 0}</a>`;
    return `<li class="card" data-id="${escapeHtml(card.id)}" tabindex="0">
        <span class="card-title">${escapeHtml(cardTitle(card))}</span>
        ${card.description ? `<span class="card-desc">${escapeHtml(card.description)}</span>` : ''}
        <span class="card-meta">${marker}${postedHtml(card)}${card.boardBlocked && !card.isPrivate ? `<span class="card-tag" title="What the public ideas page shows">Public: ${COLUMNS.find((column) => column.status === card.status)?.label || card.status}</span>` : ''}<span class="card-move"><a class="card-move-btn card-claude-btn" href="${claudeSessionUrl(card)}" title="Open in Claude" aria-label="Open in Claude"><i class="bi bi-stars"></i></a><button type="button" class="card-move-btn" data-send="top" title="Send to the top of the list" aria-label="Send to the top of the list"><i class="bi bi-arrow-up"></i></button><button type="button" class="card-move-btn" data-send="bottom" title="Send to the bottom of the list" aria-label="Send to the bottom of the list"><i class="bi bi-arrow-down"></i></button></span></span>
        <span class="card-resolve">${resolveButtonsHtml(card, 'resolve-btn-small')}</span>
    </li>`;
}

// Columns can be hidden from the header chips. Remembered per browser.
const HIDDEN_COLUMNS_KEY = 'adminBoard.hiddenColumns';
const hiddenColumns = new Set(JSON.parse(localStorage.getItem(HIDDEN_COLUMNS_KEY) || '[]'));
const chipsEl = document.getElementById('column-chips');

function renderColumnChips() {
    chipsEl.innerHTML = COLUMNS.map((column) => {
        const shown = !hiddenColumns.has(column.status);
        const count = cards.filter((card) => columnOf(card) === column.status).length;
        return `<button type="button" class="column-chip chip-${column.status}${shown ? ' is-on' : ''}" data-status="${column.status}" aria-pressed="${shown}">
            ${column.label} <span class="column-chip-count">${count}</span>
        </button>`;
    }).join('');
}

chipsEl.addEventListener('click', (event) => {
    const chip = event.target.closest('[data-status]');
    if (!chip) return;
    const status = chip.dataset.status;
    if (hiddenColumns.has(status)) hiddenColumns.delete(status);
    else if (hiddenColumns.size < COLUMNS.length - 1) hiddenColumns.add(status);
    localStorage.setItem(HIDDEN_COLUMNS_KEY, JSON.stringify([...hiddenColumns]));
    render();
});

function render() {
    renderPending = false;
    const visibleColumns = COLUMNS.filter((column) => !hiddenColumns.has(column.status));
    boardEl.style.gridTemplateColumns = `repeat(${visibleColumns.length}, minmax(190px, 1fr))`;
    renderColumnChips();
    boardEl.innerHTML = visibleColumns.map((column) => {
        const columnCards = cardsIn(column.status);
        const addForm = addingIn === column.status
            ? `<form class="add-card" data-status="${column.status}">
                    <input class="add-card-input" placeholder="Add a private card" maxlength="200" aria-label="New private card title" />
               </form>`
            : '';
        return `<section class="column col-${column.status}${usesViewSort(column.status) ? ' is-view-sorted' : ''}">
            <h2 class="column-head"><span>${column.label} <span class="column-count">${columnCards.length}</span></span><span class="column-head-end">${column.status === 'open' ? openSortHtml() : ''}${`<button type="button" class="column-add-btn${addingIn === column.status ? ' is-on' : ''}" data-add-card="${column.status}" title="Add a private card" aria-label="Add a private card to ${column.label}"><i class="bi bi-plus-lg"></i></button>`}</span></h2>
            ${addForm}
            <ul class="column-cards" data-status="${column.status}">${columnCards.map(cardHtml).join('')}</ul>
        </section>`;
    }).join('');
    subEl.textContent = `${cards.length} cards`;
    wireColumns();
    if (addingIn) boardEl.querySelector('.add-card-input')?.focus();
}

// The add box only shows after tapping + in a column header, and stays open for adding several.
let addingIn = null;

function setAddingIn(status) {
    addingIn = status;
    render();
}

function openSortHtml() {
    const option = (value, label) =>
        `<button type="button" class="sort-option${openSort === value ? ' is-on' : ''}" data-open-sort="${value}" aria-pressed="${openSort === value}">${label}</button>`;
    return `<span class="sort-switch" role="group" aria-label="Sort Open">${option('order', 'Order')}${option('newest', 'Newest')}${option('votes', 'Votes')}</span>`;
}

boardEl.addEventListener('click', (event) => {
    const addButton = event.target.closest('[data-add-card]');
    if (addButton) {
        setAddingIn(addingIn === addButton.dataset.addCard ? null : addButton.dataset.addCard);
        return;
    }
    const option = event.target.closest('[data-open-sort]');
    if (!option || option.dataset.openSort === openSort) return;
    openSort = option.dataset.openSort;
    localStorage.setItem(OPEN_SORT_KEY, openSort);
    render();
});

function wireColumns() {
    boardEl.querySelectorAll('.column-cards').forEach((listEl) => {
        // eslint-disable-next-line no-undef
        Sortable.create(listEl, {
            group: 'board',
            // A computed order is fixed, so cards can leave or join the column but not be reordered in it.
            sort: !usesViewSort(listEl.dataset.status),
            animation: 150,
            delay: 150,
            delayOnTouchOnly: true,
            ghostClass: 'card-ghost',
            dragClass: 'card-drag',
            filter: '.card-tag-idea, .card-resolve, .card-move',
            preventOnFilter: false,
            onStart: () => { dragging = true; },
            onEnd: (event) => {
                dragging = false;
                onCardDropped(event);
            },
        });
    });
    boardEl.querySelectorAll('.add-card').forEach((formEl) => {
        formEl.addEventListener('submit', (event) => {
            event.preventDefault();
            const inputEl = formEl.querySelector('input');
            const title = inputEl.value.trim();
            if (!title) return;
            inputEl.value = '';
            createPrivateCard(title, formEl.dataset.status);
        });
        const inputEl = formEl.querySelector('input');
        inputEl.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') setAddingIn(null);
        });
        // Leaving an empty box closes it. Wait a tick so a click on + toggles it instead of reopening it.
        inputEl.addEventListener('blur', () => setTimeout(() => {
            if (inputEl.isConnected && !inputEl.value.trim() && document.activeElement !== inputEl
                && addingIn === formEl.dataset.status) setAddingIn(null);
        }, 150));
    });
    boardEl.querySelectorAll('.card').forEach((cardEl) => {
        cardEl.addEventListener('click', (event) => {
            if (event.target.closest('.card-tag-idea')) return;
            if (event.target.closest('.card-claude-btn')) {
                event.preventDefault();
                startInClaude(cardEl.dataset.id);
                return;
            }
            const moveButton = event.target.closest('[data-send]');
            if (moveButton) {
                sendToEnd(cardEl.dataset.id, moveButton.dataset.send);
                return;
            }
            const resolveButton = event.target.closest('[data-resolve]');
            if (resolveButton) {
                resolveCard(cardEl.dataset.id, resolveButton.dataset.resolve);
                return;
            }
            openCard(cardEl.dataset.id);
        });
        cardEl.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') openCard(cardEl.dataset.id);
        });
    });
}

// A card's new position is midway between its new neighbours, so a move writes
// only the moved card.
function positionBetween(before, after) {
    const beforePosition = before ? positionOf(before) : null;
    const afterPosition = after ? positionOf(after) : null;
    const hasBefore = beforePosition !== null;
    const hasAfter = afterPosition !== null;
    if (hasBefore && hasAfter) return (beforePosition + afterPosition) / 2;
    if (hasBefore) return beforePosition + 1000;
    if (hasAfter) return afterPosition - 1000;
    return Date.now();
}

// Moves a card to the top or bottom ('top' | 'bottom') of its column's saved order.
async function sendToEnd(cardId, end) {
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    const column = cardsInOrder(columnOf(card));
    const edge = end === 'top' ? column[0] : column[column.length - 1];
    // A list sorted by date or votes can't show the move, so switch Open back to the saved order.
    if (usesViewSort(columnOf(card))) {
        openSort = 'order';
        localStorage.setItem(OPEN_SORT_KEY, openSort);
        render();
    }
    if (!edge || edge === card) return;
    const previousPosition = card.boardPosition;
    card.boardPosition = end === 'top' ? positionBetween(null, edge) : positionBetween(edge, null);
    render();
    try {
        await updateDoc(doc(db, 'featureRequests', cardId), { boardPosition: card.boardPosition, updatedAt: serverTimestamp() });
    } catch (error) {
        card.boardPosition = previousPosition;
        render();
        showToast(`Couldn't move the card: ${error.message}`, { error: true });
    }
}

async function onCardDropped(event) {
    const cardId = event.item.dataset.id;
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    const newColumn = event.to.dataset.status;
    const siblingIds = [...event.to.querySelectorAll('.card')].map((el) => el.dataset.id);
    const index = siblingIds.indexOf(cardId);
    const byId = (id) => cards.find((candidate) => candidate.id === id);
    let before = index > 0 ? byId(siblingIds[index - 1]) : null;
    let after = index < siblingIds.length - 1 ? byId(siblingIds[index + 1]) : null;
    if (usesViewSort(newColumn)) {
        // Dropped into Open while it's sorted by date or votes: put it at the top of the real order.
        before = null;
        after = cardsInOrder(newColumn).find((candidate) => candidate !== card) || null;
    }

    const previous = { status: card.status, boardPosition: card.boardPosition, boardBlocked: card.boardBlocked || false };
    const updates = { boardPosition: positionBetween(before, after) };
    if (newColumn === BLOCKED) {
        updates.boardBlocked = true;
    } else {
        if (card.boardBlocked) updates.boardBlocked = false;
        if (newColumn !== card.status) updates.status = newColumn;
    }
    Object.assign(card, updates);
    render();
    try {
        await updateDoc(doc(db, 'featureRequests', cardId), { ...updates, updatedAt: serverTimestamp() });
        if (updates.status && !card.isPrivate) {
            const label = COLUMNS.find((column) => column.status === newColumn).label;
            showToast(`Moved to ${label}. The public idea now shows ${label}.`);
        }
    } catch (error) {
        Object.assign(card, previous);
        render();
        showToast(`Couldn't move the card: ${error.message}`, { error: true });
    }
}

// Verbose mode shows each card's description and its resolve buttons. Remembered per browser.
const VERBOSE_KEY = 'adminBoard.verbose';
const verboseToggle = document.getElementById('toggle-verbose');
verboseToggle.checked = (localStorage.getItem(VERBOSE_KEY) ?? localStorage.getItem('adminBoard.showDescriptions')) === '1';
document.body.classList.toggle('verbose', verboseToggle.checked);
verboseToggle.addEventListener('change', () => {
    localStorage.setItem(VERBOSE_KEY, verboseToggle.checked ? '1' : '0');
    document.body.classList.toggle('verbose', verboseToggle.checked);
});

// ---------------- Resolving ----------------

const toastEl = document.getElementById('board-toast');
const toastTextEl = document.getElementById('board-toast-text');
let toastUndo = null;
let toastTimer = null;

function showUndoToast(message, undo) {
    toastTextEl.textContent = message;
    toastUndo = undo;
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; toastUndo = null; }, 7000);
}

document.getElementById('board-toast-undo').addEventListener('click', () => {
    toastEl.hidden = true;
    const undo = toastUndo;
    toastUndo = null;
    if (undo) undo();
});

function resolutionLabel(status) {
    return RESOLUTIONS.find((resolution) => resolution.status === status)?.label || status;
}

// Sets a public status from a resolve button. Duplicate first asks which idea it duplicates.
// Opening a card in Claude means work is starting, so move it to In progress right away
// (an open or planned idea, or one sitting in Blocked). Closed ideas are left alone.
// The Claude link opens only after the save lands (or after a short wait), because handing
// the page to the claude:// link first can drop the save and leave the card where it was.
const STARTABLE_STATUSES = new Set(['open', 'planned']);
const CLAUDE_OPEN_WAIT_MS = 2500;

async function startInClaude(cardId) {
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    const sessionUrl = claudeSessionUrl(card);
    if (STARTABLE_STATUSES.has(card.status) || card.boardBlocked) {
        const previousStatus = card.status;
        const wasBlocked = card.boardBlocked || false;
        await Promise.race([
            setStatus(card, 'in_progress', false),
            new Promise((resolve) => setTimeout(resolve, CLAUDE_OPEN_WAIT_MS)),
        ]);
        showUndoToast('Moved to In progress.', () => setStatus(card, previousStatus, wasBlocked));
    }
    window.location.href = sessionUrl;
}

async function resolveCard(cardId, status) {
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    if (status === 'duplicate') {
        if (!dialogEl.open || editingCardId !== cardId) openCard(cardId);
        openDupePicker();
        return;
    }
    if (dialogEl.open) dialogEl.close();
    const previousStatus = card.status;
    const wasBlocked = card.boardBlocked || false;
    await setStatus(card, status, false);
    showUndoToast(`Marked ${resolutionLabel(status)}.`, () => setStatus(card, previousStatus, wasBlocked));
}

// Resolving also clears Blocked, so the card lands in its status column.
async function setStatus(card, status, blocked) {
    const previousStatus = card.status;
    const previousBlocked = card.boardBlocked || false;
    card.status = status;
    card.boardBlocked = blocked;
    if (!cards.includes(card) && BOARD_STATUSES.has(status)) cards.push(card);
    if (!BOARD_STATUSES.has(status)) cards = cards.filter((candidate) => candidate !== card);
    render();
    try {
        await updateDoc(doc(db, 'featureRequests', card.id), { status, boardBlocked: blocked, updatedAt: serverTimestamp() });
    } catch (error) {
        card.status = previousStatus;
        card.boardBlocked = previousBlocked;
        if (!cards.includes(card)) cards.push(card);
        render();
        showToast(`Couldn't update the card: ${error.message}`, { error: true });
    }
}

const dupePickerEl = document.getElementById('dupe-picker');
const dupeSearchEl = document.getElementById('dupe-search');
const dupeResultsEl = document.getElementById('dupe-results');

function openDupePicker() {
    dupePickerEl.hidden = false;
    dupeSearchEl.value = '';
    renderDupeResults();
    dupeSearchEl.focus();
}

// Candidates are the other public cards on the board, best word match first.
function renderDupeResults() {
    const words = dupeSearchEl.value.toLowerCase().split(/\s+/).filter(Boolean);
    const scored = cards
        .filter((card) => card.id !== editingCardId && !card.isPrivate)
        .map((card) => {
            const text = `${cardTitle(card)} ${card.title || ''}`.toLowerCase();
            return { card, score: words.filter((word) => text.includes(word)).length };
        })
        .filter((entry) => words.length === 0 || entry.score > 0)
        .sort((a, b) => b.score - a.score || (b.card.voteCount || 0) - (a.card.voteCount || 0))
        .slice(0, 8);
    dupeResultsEl.innerHTML = scored.map(({ card }) => `<li><button type="button" data-target="${escapeHtml(card.id)}">
            <span>${escapeHtml(cardTitle(card))}</span><span class="dupe-votes">${card.voteCount || 0} votes</span>
        </button></li>`).join('') || '<li class="dupe-empty">No matching cards</li>';
}

dupeSearchEl.addEventListener('input', renderDupeResults);
dupeSearchEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') event.preventDefault();
});
dupeResultsEl.addEventListener('click', (event) => {
    const button = event.target.closest('[data-target]');
    if (button) mergeInto(button.dataset.target);
});

async function mergeInto(targetId) {
    const source = cards.find((candidate) => candidate.id === editingCardId);
    const target = cards.find((candidate) => candidate.id === targetId);
    if (!source || !target) return;
    if (!confirm(`Merge "${cardTitle(source)}" into "${cardTitle(target)}"? Its votes move over and it's marked Duplicate. This can't be undone.`)) return;
    dialogEl.close();
    cards = cards.filter((candidate) => candidate !== source);
    render();
    try {
        await mergeRequests({ sourceId: source.id, targetId });
        await updateDoc(doc(db, 'featureRequests', source.id), { status: 'duplicate', updatedAt: serverTimestamp() });
        // The listener brings in the target's new vote count.
        showToast(`Merged into "${cardTitle(target)}".`);
    } catch (error) {
        cards.push(source);
        render();
        showToast(`Couldn't merge: ${error.message}`, { error: true });
    }
}

// A card added in Blocked is an Open card with boardBlocked set (Blocked isn't a status).
async function createPrivateCard(title, column) {
    const topCard = cardsInOrder(column)[0];
    const blocked = column === BLOCKED;
    const status = blocked ? 'open' : column;
    const data = {
        title,
        description: '',
        category: 'other',
        status,
        isPrivate: true,
        boardArchived: false,
        boardBlocked: blocked,
        boardPosition: topCard ? positionBetween(null, topCard) : Date.now(),
        authorUserId: myUserDocId,
        authorName: '',
        authorAvatar: '',
        voteCount: 0,
        commentCount: 0,
        attachments: [],
        mergedIntoId: null,
        mergedFromIds: [],
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
    };
    try {
        // The listener adds the card (it fires as soon as the write is made locally).
        await addDoc(collection(db, 'featureRequests'), data);
        render();
    } catch (error) {
        showToast(`Couldn't add the card: ${error.message}`, { error: true });
    }
}

function openCard(cardId) {
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    editingCardId = cardId;
    document.getElementById('card-title').value = cardTitle(card);
    document.getElementById('card-desc-wrap').hidden = !card.isPrivate;
    document.getElementById('card-desc').value = card.isPrivate ? card.description || '' : '';
    dupePickerEl.hidden = true;
    document.getElementById('card-resolve').innerHTML = resolveButtonsHtml(card, '');
    document.getElementById('card-claude').href = claudeSessionUrl(card);
    const originalEl = document.getElementById('card-original');
    if (card.isPrivate) {
        const added = relativeTime(card.createdAt);
        originalEl.innerHTML = added ? `<p class="card-posted">Added ${added}</p>` : '';
    } else {
        const author = card.authorName ? ` by ${escapeHtml(card.authorName)}` : '';
        const posted = relativeTime(card.createdAt);
        originalEl.innerHTML = `${posted ? `<p class="card-posted">Posted ${posted}${author}</p>` : ''}<p class="card-original-title">${escapeHtml(card.title || '')}</p>
            <p class="card-original-desc">${escapeHtml(card.description || '')}</p>
            <div class="card-original-links">
                <a href="/idea.html?id=${encodeURIComponent(card.id)}" target="_blank" rel="noopener">Open the public idea (${card.voteCount || 0} votes)</a>
                <button type="button" class="card-copy-link" data-copy-link="${escapeHtml(card.id)}"><i class="bi bi-link-45deg"></i> Copy link</button>
            </div>
            <div class="card-comments" id="card-comments"></div>`;
        loadComments(card);
    }
    dialogEl.showModal();
}

document.getElementById('card-original').addEventListener('click', async (event) => {
    const copyButton = event.target.closest('[data-copy-link]');
    if (!copyButton) return;
    const url = `${location.origin}/idea.html?id=${encodeURIComponent(copyButton.dataset.copyLink)}`;
    if (await copyText(url, copyButton)) showToast('Link copied.');
    else showToast("Couldn't copy the link. Use Open the public idea and copy it from the address bar.", { error: true });
});

// The clipboard API can be refused (no permission, embedded frames), so fall back to a
// selected textarea + the older copy command. Kept inside the dialog so the modal allows focus.
async function copyText(text, nearEl) {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        const area = document.createElement('textarea');
        area.value = text;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        nearEl.parentElement.appendChild(area);
        area.select();
        let copied = false;
        try { copied = document.execCommand('copy'); } catch { copied = false; }
        area.remove();
        return copied;
    }
}

// Read-only, oldest first, so the thread reads top to bottom. Reply on the public idea page.
async function loadComments(card) {
    const listEl = document.getElementById('card-comments');
    if (!listEl || !card.commentCount) return;
    listEl.innerHTML = '<p class="card-comments-head">Loading comments…</p>';
    try {
        const snap = await getDocs(query(collection(db, `featureRequests/${card.id}/comments`), orderBy('createdAt', 'asc')));
        if (editingCardId !== card.id) return;
        const comments = snap.docs.map((snapDoc) => snapDoc.data());
        listEl.innerHTML = `<p class="card-comments-head">${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}</p>
            ${comments.map((comment) => `<div class="card-comment${comment.isAdminReply ? ' is-admin' : ''}">
                <span class="card-comment-who">${escapeHtml(comment.authorName || 'Anonymous')}${comment.isAdminReply ? ' (you)' : ''}</span>
                <span class="card-comment-when">${relativeTime(comment.createdAt)}</span>
                <div class="card-comment-body">${linkify(comment.body || '')}</div>
            </div>`).join('')}`;
    } catch (error) {
        listEl.innerHTML = `<p class="card-comments-head">Couldn't load comments: ${escapeHtml(error.message)}</p>`;
    }
}

async function saveCard() {
    const card = cards.find((candidate) => candidate.id === editingCardId);
    if (!card) return;
    const title = document.getElementById('card-title').value.trim();
    if (!title) return;
    // Public ideas keep their author's title; the board title is a private label on top.
    const updates = card.isPrivate
        ? { title, description: document.getElementById('card-desc').value.trim() }
        : { boardTitle: title === card.title ? null : title };
    const previous = { title: card.title, description: card.description, boardTitle: card.boardTitle };
    Object.assign(card, updates);
    render();
    try {
        await updateDoc(doc(db, 'featureRequests', card.id), { ...updates, updatedAt: serverTimestamp() });
    } catch (error) {
        Object.assign(card, previous);
        render();
        showToast(`Couldn't save the card: ${error.message}`, { error: true });
    }
}

document.getElementById('card-form').addEventListener('submit', () => saveCard());
document.getElementById('card-cancel').addEventListener('click', () => dialogEl.close());
document.getElementById('card-resolve').addEventListener('click', (event) => {
    const button = event.target.closest('[data-resolve]');
    if (button) resolveCard(editingCardId, button.dataset.resolve);
});

function showGate(text, { showSignIn = false } = {}) {
    gateEl.hidden = false;
    boardEl.hidden = true;
    gateTextEl.textContent = text;
    signInButton.hidden = !showSignIn;
}

signInButton.addEventListener('click', () => requireUser());

async function start(user) {
    if (!user) {
        if (unsubscribeCards) unsubscribeCards();
        unsubscribeCards = null;
        showGate('Sign in with your Squabbit admin account.', { showSignIn: true });
        return;
    }
    myUserDocId = await getUserDocId(user.uid);
    if (!(await getCallerIsSysAdmin(myUserDocId))) {
        showGate('This page is only for Squabbit admins.');
        return;
    }
    try {
        await listenToCards();
    } catch (error) {
        showGate(`Couldn't load the board: ${error.message}`);
        return;
    }
    gateEl.hidden = true;
    boardEl.hidden = false;
    render();
}

authReady().then(() => onUserChange((user) => start(user)));
