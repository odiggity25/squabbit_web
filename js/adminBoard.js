// sysAdmin-only kanban board over the ideas collection (featureRequests).
//
// Columns are the public idea statuses, so dragging a card to another column
// changes that idea's status on the public ideas page. Private cards
// (isPrivate == true) live in the same collection; the Firestore rules let only
// sysAdmins read them and the public page filters them out.
//
// Board-only fields on each doc: boardTitle (Orrie's short title, falls back to the
// idea's own title), boardPosition (order within a column, lowest first) and
// boardArchived (hidden from the board without changing the public status).
import {
    collection,
    query,
    where,
    getDocs,
    doc,
    updateDoc,
    addDoc,
    orderBy,
    serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/11.0.1/firebase-firestore.js';
import { db, authReady, onUserChange, requireUser } from './ideasAuth.js';
import { escapeHtml, linkify, relativeTime, getUserDocId, getCallerIsSysAdmin, showToast } from './ideasShared.js';

const COLUMNS = [
    { status: 'open', label: 'Open' },
    { status: 'planned', label: 'Planned' },
    { status: 'in_progress', label: 'In progress' },
    { status: 'shipped', label: 'Shipped' },
    { status: 'declined', label: 'Declined' },
];
const BOARD_STATUSES = new Set(COLUMNS.map((column) => column.status));
// Columns with an "Add a private card" box at the top.
const ADD_CARD_STATUSES = new Set(['open', 'planned']);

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

function positionOf(card) {
    if (typeof card.boardPosition === 'number') return card.boardPosition;
    return Number.MAX_SAFE_INTEGER;
}

function cardsIn(status) {
    return cards
        .filter((card) => card.status === status)
        .sort((a, b) => positionOf(a) - positionOf(b) || (b.voteCount || 0) - (a.voteCount || 0));
}

async function loadCards() {
    const snap = await getDocs(query(collection(db, 'featureRequests'), where('boardArchived', '==', false)));
    cards = snap.docs
        .map((snapDoc) => ({ id: snapDoc.id, ...snapDoc.data() }))
        .filter((card) => !card.mergedIntoId && BOARD_STATUSES.has(card.status));
}

function cardHtml(card) {
    const marker = card.isPrivate
        ? '<span class="card-tag card-tag-private" title="Only you can see this card"><i class="bi bi-lock-fill"></i> Private</span>'
        : `<a class="card-tag card-tag-idea" href="/idea.html?id=${encodeURIComponent(card.id)}" target="_blank" rel="noopener" title="Open the public idea"><i class="bi bi-hand-thumbs-up"></i> ${card.voteCount || 0}</a>`;
    return `<li class="card" data-id="${escapeHtml(card.id)}" tabindex="0">
        <span class="card-title">${escapeHtml(cardTitle(card))}</span>
        ${card.description ? `<span class="card-desc">${escapeHtml(card.description)}</span>` : ''}
        <span class="card-meta">${marker}</span>
    </li>`;
}

function render() {
    boardEl.innerHTML = COLUMNS.map((column) => {
        const columnCards = cardsIn(column.status);
        const addForm = ADD_CARD_STATUSES.has(column.status)
            ? `<form class="add-card" data-status="${column.status}">
                    <input class="add-card-input" placeholder="Add a private card" maxlength="200" aria-label="New private card title" />
               </form>`
            : '';
        return `<section class="column col-${column.status}">
            <h2 class="column-head"><span>${column.label}</span><span class="column-count">${columnCards.length}</span></h2>
            ${addForm}
            <ul class="column-cards" data-status="${column.status}">${columnCards.map(cardHtml).join('')}</ul>
        </section>`;
    }).join('');
    subEl.textContent = `${cards.length} cards`;
    wireColumns();
}

function wireColumns() {
    boardEl.querySelectorAll('.column-cards').forEach((listEl) => {
        // eslint-disable-next-line no-undef
        Sortable.create(listEl, {
            group: 'board',
            animation: 150,
            delay: 150,
            delayOnTouchOnly: true,
            ghostClass: 'card-ghost',
            dragClass: 'card-drag',
            filter: '.card-tag-idea',
            preventOnFilter: false,
            onEnd: (event) => onCardDropped(event),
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
    });
    boardEl.querySelectorAll('.card').forEach((cardEl) => {
        cardEl.addEventListener('click', (event) => {
            if (event.target.closest('.card-tag-idea')) return;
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
    const hasBefore = beforePosition !== null && beforePosition !== Number.MAX_SAFE_INTEGER;
    const hasAfter = afterPosition !== null && afterPosition !== Number.MAX_SAFE_INTEGER;
    if (hasBefore && hasAfter) return (beforePosition + afterPosition) / 2;
    if (hasBefore) return beforePosition + 1000;
    if (hasAfter) return afterPosition - 1000;
    return Date.now();
}

async function onCardDropped(event) {
    const cardId = event.item.dataset.id;
    const card = cards.find((candidate) => candidate.id === cardId);
    if (!card) return;
    const newStatus = event.to.dataset.status;
    const siblingIds = [...event.to.querySelectorAll('.card')].map((el) => el.dataset.id);
    const index = siblingIds.indexOf(cardId);
    const byId = (id) => cards.find((candidate) => candidate.id === id);
    const before = index > 0 ? byId(siblingIds[index - 1]) : null;
    const after = index < siblingIds.length - 1 ? byId(siblingIds[index + 1]) : null;

    const previous = { status: card.status, boardPosition: card.boardPosition };
    const updates = { boardPosition: positionBetween(before, after) };
    if (newStatus !== card.status) updates.status = newStatus;
    Object.assign(card, updates);
    render();
    try {
        await updateDoc(doc(db, 'featureRequests', cardId), { ...updates, updatedAt: serverTimestamp() });
        if (updates.status && !card.isPrivate) {
            const label = COLUMNS.find((column) => column.status === newStatus).label;
            showToast(`Moved to ${label}. The public idea now shows ${label}.`);
        }
    } catch (error) {
        Object.assign(card, previous);
        render();
        showToast(`Couldn't move the card: ${error.message}`, { error: true });
    }
}

// "Show descriptions" adds each card's description under its title. Remembered per browser.
const DESCRIPTIONS_KEY = 'adminBoard.showDescriptions';
const descriptionsToggle = document.getElementById('toggle-descriptions');
descriptionsToggle.checked = localStorage.getItem(DESCRIPTIONS_KEY) === '1';
document.body.classList.toggle('show-descriptions', descriptionsToggle.checked);
descriptionsToggle.addEventListener('change', () => {
    localStorage.setItem(DESCRIPTIONS_KEY, descriptionsToggle.checked ? '1' : '0');
    document.body.classList.toggle('show-descriptions', descriptionsToggle.checked);
});

async function createPrivateCard(title, status) {
    const topCard = cardsIn(status)[0];
    const data = {
        title,
        description: '',
        category: 'other',
        status,
        isPrivate: true,
        boardArchived: false,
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
        const ref = await addDoc(collection(db, 'featureRequests'), data);
        cards.push({ id: ref.id, ...data });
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
    const originalEl = document.getElementById('card-original');
    if (card.isPrivate) {
        originalEl.innerHTML = '';
    } else {
        originalEl.innerHTML = `<p class="card-original-title">${escapeHtml(card.title || '')}</p>
            <p class="card-original-desc">${escapeHtml(card.description || '')}</p>
            <a href="/idea.html?id=${encodeURIComponent(card.id)}" target="_blank" rel="noopener">Open the public idea (${card.voteCount || 0} votes)</a>
            <div class="card-comments" id="card-comments"></div>`;
        loadComments(card);
    }
    dialogEl.showModal();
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

async function archiveCard() {
    const card = cards.find((candidate) => candidate.id === editingCardId);
    if (!card) return;
    dialogEl.close();
    cards = cards.filter((candidate) => candidate.id !== card.id);
    render();
    try {
        await updateDoc(doc(db, 'featureRequests', card.id), { boardArchived: true, updatedAt: serverTimestamp() });
        showToast('Archived.');
    } catch (error) {
        cards.push(card);
        render();
        showToast(`Couldn't archive the card: ${error.message}`, { error: true });
    }
}

document.getElementById('card-form').addEventListener('submit', () => saveCard());
document.getElementById('card-cancel').addEventListener('click', () => dialogEl.close());
document.getElementById('card-archive').addEventListener('click', () => archiveCard());

function showGate(text, { showSignIn = false } = {}) {
    gateEl.hidden = false;
    boardEl.hidden = true;
    gateTextEl.textContent = text;
    signInButton.hidden = !showSignIn;
}

signInButton.addEventListener('click', () => requireUser());

async function start(user) {
    if (!user) {
        showGate('Sign in with your Squabbit admin account.', { showSignIn: true });
        return;
    }
    myUserDocId = await getUserDocId(user.uid);
    if (!(await getCallerIsSysAdmin(myUserDocId))) {
        showGate('This page is only for Squabbit admins.');
        return;
    }
    try {
        await loadCards();
    } catch (error) {
        showGate(`Couldn't load the board: ${error.message}`);
        return;
    }
    gateEl.hidden = true;
    boardEl.hidden = false;
    render();
}

authReady().then(() => onUserChange((user) => start(user)));
