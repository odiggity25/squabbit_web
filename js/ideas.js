import { auth, currentUser, requireUser, onUserChange, signOutUser } from './ideasAuth.js';
import {
    fetchIdeas, fetchIdeaStats, fetchOwnVotes, getUserProfile, getCallerIsSysAdmin,
    statusBadge, categoryChip, escapeHtml, relativeTime,
    callable, uploadAttachment, showToast,
    avatarHtml,
    STATUS_LABELS,
} from './ideasShared.js';
import { createIdeaDetail } from './ideaDetail.js';

const PAGE_SIZE = 30;

const STATUS_GROUPS = {
    open: ['open', 'planned', 'in_progress'],
    planned: ['planned'],
    in_progress: ['in_progress'],
    shipped: ['shipped'],
    closed: ['declined', 'already_exists', 'duplicate'],
};

const state = {
    statusKey: 'open',
    category: 'all',
    sort: 'top',
    search: '',
    ideas: [],
    voted: new Set(),
    userDocId: null,
    user: null,
    isSysAdmin: false,
    openIdeaId: null,
    pendingAttachments: [],
    // Infinite-scroll pagination state.
    cursor: null,
    hasMore: true,
    loadingMore: false,
    loadingAll: false,
    gen: 0, // bumped on every load() so in-flight pages from an old filter are discarded
};

const els = {
    list: document.getElementById('ideas-list'),
    submitBtn: document.getElementById('submit-btn'),
    badgeSlot: document.getElementById('user-badge-slot'),
    statsWrap: document.getElementById('ideas-stats'),
    statTotal: document.getElementById('stat-total'),
    statShipped: document.getElementById('stat-shipped'),
    loader: document.getElementById('ideas-loader'),
    sentinel: document.getElementById('ideas-sentinel'),
    backdrop: document.getElementById('submit-backdrop'),
    submitClose: document.getElementById('submit-close'),
    submitCancel: document.getElementById('submit-cancel'),
    submitConfirm: document.getElementById('submit-confirm'),
    submitError: document.getElementById('submit-error'),
    fTitle: document.getElementById('f-title'),
    fDescription: document.getElementById('f-description'),
    fCategory: document.getElementById('f-category'),
    fAttachments: document.getElementById('f-attachments'),
    attachUploader: document.getElementById('attach-uploader'),
    attachList: document.getElementById('attach-list'),
    panel: document.getElementById('idea-panel'),
    pane: document.querySelector('.idea-pane'),
    panelClose: document.getElementById('idea-panel-close'),
    detailRoot: document.getElementById('detail-root'),
    lightbox: document.getElementById('lightbox'),
    lightboxImg: document.getElementById('lightbox-img'),
};

const callables = {
    submit: callable('submitFeatureRequest'),
    check: callable('checkFeatureRequest'),
    vote: callable('voteFeatureRequest'),
};

// ----------------- Idea detail panel -----------------
// Tapping an idea opens it in the right-side panel (a full-screen slide-over on
// phones) instead of navigating to idea.html. The detail controller is shared
// with the standalone page; here it also reports field changes back so the
// matching list card stays in sync (status, vote count, etc.).
const detail = createIdeaDetail({
    root: els.detailRoot,
    lightbox: els.lightbox,
    lightboxImg: els.lightboxImg,
    onCardSync: syncCard,
    onMerged: (targetId) => openIdea(targetId, { push: false }),
    onDeleted: (ideaId) => { removeCard(ideaId); closePanel({ replace: true }); },
});

function cssEscape(s) {
    return (window.CSS && CSS.escape) ? CSS.escape(String(s)) : String(s);
}

function ideaUrl(id) {
    return `${location.pathname}?id=${encodeURIComponent(id)}`;
}

function openIdea(id, { push = true } = {}) {
    if (!id) return;
    state.openIdeaId = id;
    highlightActiveCard(id);
    detail.open(id);
    document.body.classList.add('idea-panel-open');
    els.panel.setAttribute('aria-hidden', 'false');
    if (els.pane) els.pane.scrollTop = 0;
    els.panel.scrollTop = 0;
    if (els.detailRoot) els.detailRoot.scrollTop = 0;
    if (push) history.pushState({ ideaId: id, viaList: true }, '', ideaUrl(id));
    // On the phone full-screen view, move focus to the back control.
    if (window.matchMedia('(max-width: 991px)').matches && els.panelClose) {
        els.panelClose.focus();
    }
}

function closePanel({ replace = false } = {}) {
    state.openIdeaId = null;
    detail.close();
    document.body.classList.remove('idea-panel-open');
    els.panel.setAttribute('aria-hidden', 'true');
    highlightActiveCard(null);
    if (replace) history.replaceState(null, '', location.pathname);
}

// The back control mirrors the browser Back button: if the idea was opened from
// the list, step back so the list and scroll position are restored instantly;
// if it was reached by a deep link, just clear the panel and tidy the URL.
function closeFromControl() {
    if (history.state && history.state.viaList) history.back();
    else closePanel({ replace: true });
}

function highlightActiveCard(id) {
    els.list.querySelectorAll('.idea-card.is-active').forEach((c) => c.classList.remove('is-active'));
    if (id) {
        const card = els.list.querySelector(`.idea-card[data-id="${cssEscape(id)}"]`);
        if (card) card.classList.add('is-active');
    }
}

// Apply a partial update from the detail controller to the matching list card.
function syncCard(id, patch) {
    const idea = state.ideas.find((i) => i.id === id);
    if (idea) {
        if ('voteCount' in patch) idea.voteCount = patch.voteCount;
        if ('status' in patch) idea.status = patch.status;
        if ('commentCount' in patch) idea.commentCount = patch.commentCount;
        if ('title' in patch) idea.title = patch.title;
        if ('category' in patch) idea.category = patch.category;
    }
    if ('voted' in patch) {
        if (patch.voted) state.voted.add(id);
        else state.voted.delete(id);
    }
    replaceCard(id);
}

function replaceCard(id) {
    const card = els.list.querySelector(`.idea-card[data-id="${cssEscape(id)}"]`);
    const idea = state.ideas.find((i) => i.id === id);
    if (!card || !idea) return;
    const temp = document.createElement('div');
    temp.innerHTML = renderCard(idea);
    const fresh = temp.firstElementChild;
    card.replaceWith(fresh);
    wireCard(fresh);
    if (state.openIdeaId === id) fresh.classList.add('is-active');
}

function removeCard(id) {
    const card = els.list.querySelector(`.idea-card[data-id="${cssEscape(id)}"]`);
    if (card) card.remove();
    state.ideas = state.ideas.filter((i) => i.id !== id);
    state.voted.delete(id);
}

function wireCard(card) {
    const voteBtn = card.querySelector('[data-vote]');
    if (voteBtn) voteBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        handleVote(voteBtn.dataset.vote, voteBtn);
    });
    // Keep the title a real link (middle-click / cmd-click opens idea.html in a
    // new tab), but a plain left-click opens the in-page panel.
    const titleLink = card.querySelector('.idea-title');
    if (titleLink) titleLink.addEventListener('click', (e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
        e.preventDefault();
        openIdea(card.dataset.id, { push: true });
    });
    card.addEventListener('click', (e) => {
        if (e.target.closest('a, button')) return;
        if (window.getSelection && window.getSelection().toString()) return;
        openIdea(card.dataset.id, { push: true });
    });
}

els.panelClose.addEventListener('click', closeFromControl);
window.addEventListener('popstate', (e) => {
    const id = e.state && e.state.ideaId;
    if (id) openIdea(id, { push: false });
    else if (state.openIdeaId) closePanel();
});
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.openIdeaId) closeFromControl();
});

// Preserve scroll position when navigating into an idea and back to the list.
// The "All ideas" link is a full page navigation, so without this the list
// always reloads scrolled to the top.
const SCROLL_KEY = 'ideasScrollY';
// Persist the active filters (status, category, sort, search) so they survive the
// full page navigation into an idea and back. Without this the list always
// reloads with the defaults (Open / All categories / Top / no search).
const FILTERS_KEY = 'ideasFilters';
function saveFilters() {
    sessionStorage.setItem(FILTERS_KEY, JSON.stringify({
        statusKey: state.statusKey,
        category: state.category,
        sort: state.sort,
        search: state.search,
    }));
}
(function restoreFilters() {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(FILTERS_KEY) || 'null'); } catch { saved = null; }
    if (!saved) return;
    if (Object.keys(STATUS_GROUPS).includes(saved.statusKey)) state.statusKey = saved.statusKey;
    if (typeof saved.category === 'string') state.category = saved.category;
    if (saved.sort === 'new' || saved.sort === 'top') state.sort = saved.sort;
    if (typeof saved.search === 'string') state.search = saved.search;
})();
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
let scrollSaveTimer;
window.addEventListener('scroll', () => {
    clearTimeout(scrollSaveTimer);
    scrollSaveTimer = setTimeout(() => {
        sessionStorage.setItem(SCROLL_KEY, String(window.scrollY));
    }, 100);
}, { passive: true });
// pagehide is bfcache-safe (unlike beforeunload) and captures the final
// position even if the debounced scroll save hasn't fired yet.
window.addEventListener('pagehide', () => {
    sessionStorage.setItem(SCROLL_KEY, String(window.scrollY));
});

async function restoreScroll() {
    const saved = parseInt(sessionStorage.getItem(SCROLL_KEY) || '0', 10);
    if (!saved || saved <= 0) return;
    // With paginated loading only the first page is present initially, so a deep
    // saved position isn't reachable yet. Load more pages until the document is
    // tall enough (or we run out), then jump. Capped so it can't loop forever.
    let guard = 0;
    while (state.hasMore && document.documentElement.scrollHeight < saved + window.innerHeight && guard < 20) {
        await loadMore();
        guard += 1;
    }
    window.scrollTo(0, saved);
}

document.querySelectorAll('#status-pills .status-pill').forEach((btn) => {
    btn.addEventListener('click', () => {
        if (state.statusKey === btn.dataset.status) return;
        document.querySelectorAll('#status-pills .status-pill').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.statusKey = btn.dataset.status;
        saveFilters();
        load();
    });
});
document.querySelectorAll('.sort-tabs button').forEach((btn) => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.sort-tabs button').forEach((b) => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        state.sort = btn.dataset.sort;
        saveFilters();
        load();
    });
});
document.getElementById('category-select').addEventListener('change', (e) => {
    state.category = e.target.value;
    saveFilters();
    load();
});

let searchTimer;
document.getElementById('search-input').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
        state.search = e.target.value.trim();
        saveFilters();
        renderList();
        // Search is client-side, so make sure every page is loaded before filtering,
        // otherwise it would only match ideas the user happened to scroll past.
        if (state.search) loadAllRemaining();
    }, 200);
});

els.submitBtn.addEventListener('click', async () => {
    const user = await requireUser();
    if (!user) return;
    openSubmit();
});

[els.submitClose, els.submitCancel].forEach((btn) => btn.addEventListener('click', closeSubmit));
els.backdrop.addEventListener('click', (e) => { if (e.target === els.backdrop) closeSubmit(); });

['title', 'description'].forEach((field) => {
    const input = els[`f${field[0].toUpperCase() + field.slice(1)}`];
    const counter = document.getElementById(`f-${field}-count`);
    input.addEventListener('input', () => { counter.textContent = input.value.length; });
});

els.fAttachments.addEventListener('change', (e) => handleFiles(e.target.files));
els.attachUploader.addEventListener('dragover', (e) => { e.preventDefault(); els.attachUploader.classList.add('is-drag'); });
els.attachUploader.addEventListener('dragleave', () => els.attachUploader.classList.remove('is-drag'));
els.attachUploader.addEventListener('drop', (e) => {
    e.preventDefault();
    els.attachUploader.classList.remove('is-drag');
    handleFiles(e.dataTransfer.files);
});

els.submitConfirm.addEventListener('click', () => submitIdea());
document.getElementById('check-back').addEventListener('click', () => showSubmitStep('form'));
document.getElementById('check-post-anyway').addEventListener('click', async (event) => {
    const btn = event.currentTarget;
    btn.disabled = true;
    showSubmitStep('form');
    await submitIdea({ skipCheck: true });
    btn.disabled = false;
});

onUserChange(async (user) => {
    state.user = user;
    const profile = user ? await getUserProfile(user.uid) : null;
    state.userDocId = profile?.userDocId || null;
    state.userProfile = profile;
    state.isSysAdmin = await getCallerIsSysAdmin(state.userDocId);
    detail.setUser({ user, userDocId: state.userDocId, userProfile: profile, isSysAdmin: state.isSysAdmin });
    renderUserBadge();
    if (state.ideas.length > 0) {
        state.voted = user && state.userDocId
            ? await fetchOwnVotes(state.userDocId, state.ideas.map((i) => i.id))
            : new Set();
        renderList();
    }
});

function pageQuery() {
    return {
        statuses: STATUS_GROUPS[state.statusKey] || null,
        category: state.category,
        sort: state.sort,
        pageSize: PAGE_SIZE,
    };
}

async function load() {
    const gen = ++state.gen;
    state.ideas = [];
    state.cursor = null;
    state.hasMore = true;
    state.loadingMore = true; // block the observer until the first page lands
    els.loader.hidden = true;
    els.list.innerHTML = `<div class="ideas-skeleton">
        <div class="ideas-skeleton-card"></div>
        <div class="ideas-skeleton-card"></div>
        <div class="ideas-skeleton-card"></div>
    </div>`;
    try {
        const page = await fetchIdeas({ ...pageQuery(), cursor: null });
        if (gen !== state.gen) return; // a newer load() superseded this one
        state.ideas = page.ideas;
        state.cursor = page.cursor;
        state.hasMore = page.hasMore;
        if (state.user && state.userDocId) {
            state.voted = await fetchOwnVotes(state.userDocId, state.ideas.map((i) => i.id));
        } else {
            state.voted = new Set();
        }
        if (gen !== state.gen) return;
        renderList();
        if (state.search) loadAllRemaining();
    } catch (err) {
        if (gen !== state.gen) return;
        console.error('load error', err);
        state.hasMore = false;
        els.list.innerHTML = `<div class="ideas-empty">
            <div class="icon"><i class="bi bi-exclamation-circle"></i></div>
            <h3>Could not load ideas</h3>
            <p>${escapeHtml(err.message || 'Please try again.')}</p>
        </div>`;
    } finally {
        if (gen === state.gen) state.loadingMore = false;
    }
}

// Loads and appends the next page. Guarded so only one page is in flight at a time
// and so a page from a superseded filter (different gen) is discarded. Returns true
// only if it actually made progress, so callers can stop instead of spinning.
async function loadMore() {
    if (state.loadingMore || !state.hasMore) return false;
    const gen = state.gen;
    state.loadingMore = true;
    els.loader.hidden = false;
    try {
        const page = await fetchIdeas({ ...pageQuery(), cursor: state.cursor });
        if (gen !== state.gen) return false;
        state.cursor = page.cursor;
        state.hasMore = page.hasMore;
        if (page.ideas.length) {
            if (state.user && state.userDocId) {
                const newVotes = await fetchOwnVotes(state.userDocId, page.ideas.map((i) => i.id));
                if (gen !== state.gen) return false;
                newVotes.forEach((id) => state.voted.add(id));
            }
            state.ideas.push(...page.ideas);
            renderList();
        }
        return true;
    } catch (err) {
        console.error('loadMore error', err);
        state.hasMore = false;
        return false;
    } finally {
        if (gen === state.gen) {
            state.loadingMore = false;
            els.loader.hidden = true;
        }
    }
}

// Pulls every remaining page so a client-side search can match all ideas. Guarded
// against concurrent runs, and bails if a page can't make progress (e.g. the
// filter changed underneath it) so it can never busy-loop.
async function loadAllRemaining() {
    if (state.loadingAll) return;
    state.loadingAll = true;
    try {
        while (state.search && state.hasMore) {
            if (!await loadMore()) break;
        }
    } finally {
        state.loadingAll = false;
    }
}

function maybeLoadMore() {
    if (state.loadingMore || !state.hasMore || state.search) return;
    loadMore();
}

async function loadStats() {
    try {
        const { total, shipped } = await fetchIdeaStats();
        if (total === 0) {
            els.statsWrap.hidden = true;
            return;
        }
        els.statsWrap.hidden = false;
        els.statTotal.textContent = total;
        els.statShipped.textContent = shipped;
    } catch (err) {
        console.error('stats error', err);
    }
}

function renderList() {
    let ideas = state.ideas;
    if (state.search) {
        const n = state.search.toLowerCase();
        ideas = ideas.filter((i) =>
            (i.title || '').toLowerCase().includes(n) ||
            (i.description || '').toLowerCase().includes(n));
    }
    if (ideas.length === 0) {
        // While a search is still pulling in remaining pages, don't flash the
        // "no matches" state; the loader spinner shows results are still coming.
        els.list.innerHTML = (state.search && state.hasMore) ? '' : emptyHtml();
        return;
    }
    els.list.innerHTML = ideas.map(renderCard).join('');
    els.list.querySelectorAll('.idea-card').forEach((card) => {
        wireCard(card);
        if (card.dataset.id === state.openIdeaId) card.classList.add('is-active');
    });
}

function renderCard(idea) {
    const voted = state.voted.has(idea.id);
    const excerpt = (idea.description || '').slice(0, 220);
    const author = idea.authorName || 'Anonymous';
    return `
        <article class="idea-card" data-id="${escapeHtml(idea.id)}">
            <button class="vote-stack ${voted ? 'is-voted' : ''}" data-vote="${idea.id}" aria-label="Upvote">
                <span class="chev"><i class="bi bi-chevron-up"></i></span>
                <span class="num">${idea.voteCount ?? 0}</span>
            </button>
            <div class="idea-body">
                <div class="idea-title-row">
                    <a class="idea-title" href="/idea.html?id=${encodeURIComponent(idea.id)}">${escapeHtml(idea.title || 'Untitled')}</a>
                </div>
                ${excerpt ? `<p class="idea-excerpt">${escapeHtml(excerpt)}</p>` : ''}
                <div class="idea-meta">
                    ${statusBadge(idea.status || 'open')}
                    ${categoryChip(idea.category || 'other')}
                    <span class="idea-author">
                        ${avatarHtml(idea.authorAvatar, author, 22)}
                        ${escapeHtml(author)}
                    </span>
                    <span>${escapeHtml(relativeTime(idea.createdAt))}</span>
                    <span class="comment-count"><i class="bi bi-chat-left-text"></i>${idea.commentCount ?? 0}</span>
                </div>
            </div>
        </article>
    `;
}

function emptyHtml() {
    if (state.search) {
        return `<div class="ideas-empty">
            <div class="icon"><i class="bi bi-search"></i></div>
            <h3>No ideas match "${escapeHtml(state.search)}"</h3>
            <p>Try a different search or filter.</p>
        </div>`;
    }
    if (state.statusKey !== 'open' || state.category !== 'all') {
        return `<div class="ideas-empty">
            <div class="icon"><i class="bi bi-funnel"></i></div>
            <h3>No ideas in this view</h3>
            <p>Try a different filter, or be the first to post one.</p>
        </div>`;
    }
    return `<div class="ideas-empty">
        <div class="icon"><i class="bi bi-lightbulb"></i></div>
        <h3>No ideas yet</h3>
        <p>Be the first to share what we should build next.</p>
    </div>`;
}

async function handleVote(requestId, btn) {
    const user = await requireUser();
    if (!user) return;

    const idea = state.ideas.find((i) => i.id === requestId);
    if (!idea) return;
    const numEl = btn.querySelector('.num');
    const wasVoted = state.voted.has(requestId);
    const prevCount = idea.voteCount ?? 0;
    const nextVoted = !wasVoted;
    const nextCount = Math.max(0, prevCount + (nextVoted ? 1 : -1));

    if (nextVoted) state.voted.add(requestId);
    else state.voted.delete(requestId);
    idea.voteCount = nextCount;
    if (numEl) numEl.textContent = nextCount;
    btn.classList.toggle('is-voted', nextVoted);

    try {
        const res = await callables.vote({ requestId });
        const data = res.data;
        idea.voteCount = data.voteCount;
        if (data.voted) state.voted.add(requestId);
        else state.voted.delete(requestId);
        if (numEl) numEl.textContent = data.voteCount;
        btn.classList.toggle('is-voted', data.voted);
    } catch (err) {
        if (wasVoted) state.voted.add(requestId);
        else state.voted.delete(requestId);
        idea.voteCount = prevCount;
        if (numEl) numEl.textContent = prevCount;
        btn.classList.toggle('is-voted', wasVoted);
        showToast(err.message || 'Could not vote', { error: true });
    }
}

function renderUserBadge() {
    if (!state.user) {
        els.badgeSlot.innerHTML = '';
        return;
    }
    const photo = state.userProfile?.avatarUrl || state.user.photoURL || '';
    const name = state.userProfile?.name || state.user.displayName || state.user.email;
    els.badgeSlot.innerHTML = `<span class="ideas-userbadge">
        ${avatarHtml(photo, name, 24)}
        ${escapeHtml(name)}
        <button class="btn-sq-text" id="signout-btn" style="padding:0.1rem 0.4rem;">Sign out</button>
    </span>`;
    document.getElementById('signout-btn').addEventListener('click', () => signOutUser());
}

function openSubmit() {
    showSubmitStep('form');
    els.submitError.hidden = true;
    els.fTitle.value = '';
    els.fDescription.value = '';
    els.fCategory.value = 'other';
    state.pendingAttachments = [];
    renderAttachments();
    document.getElementById('f-title-count').textContent = '0';
    document.getElementById('f-description-count').textContent = '0';
    els.backdrop.classList.add('is-open');
    document.body.style.overflow = 'hidden';
    setTimeout(() => els.fTitle.focus(), 80);
}

function closeSubmit() {
    els.backdrop.classList.remove('is-open');
    document.body.style.overflow = '';
}

async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    const remaining = 5 - state.pendingAttachments.length;
    if (remaining <= 0) {
        showToast('You can attach up to 5 images.', { error: true });
        return;
    }
    const toUpload = files.slice(0, remaining);
    for (const file of toUpload) {
        const placeholder = {
            id: Math.random().toString(36).slice(2, 9),
            name: file.name,
            preview: URL.createObjectURL(file),
            progress: 0,
            uploaded: null,
            error: null,
        };
        state.pendingAttachments.push(placeholder);
        renderAttachments();
        try {
            const user = await requireUser();
            if (!user) { state.pendingAttachments = state.pendingAttachments.filter((a) => a !== placeholder); renderAttachments(); return; }
            const result = await uploadAttachment(file, user.uid, (pct) => {
                placeholder.progress = pct;
                renderAttachments();
            });
            placeholder.uploaded = result;
            placeholder.progress = 100;
            renderAttachments();
        } catch (err) {
            placeholder.error = err.message;
            renderAttachments();
            showToast(err.message || 'Upload failed', { error: true });
            state.pendingAttachments = state.pendingAttachments.filter((a) => a !== placeholder);
            renderAttachments();
        }
    }
    els.fAttachments.value = '';
}

function renderAttachments() {
    if (state.pendingAttachments.length === 0) {
        els.attachList.innerHTML = '';
        return;
    }
    els.attachList.innerHTML = state.pendingAttachments.map((a) => `
        <div class="attach-item" data-aid="${a.id}">
            <img src="${a.preview}" alt="" />
            ${a.uploaded ? '' : `<div class="progress">${a.progress}%</div>`}
            <button class="attach-remove" data-remove="${a.id}" aria-label="Remove">&times;</button>
        </div>
    `).join('');
    els.attachList.querySelectorAll('[data-remove]').forEach((btn) => {
        btn.addEventListener('click', () => {
            state.pendingAttachments = state.pendingAttachments.filter((a) => a.id !== btn.dataset.remove);
            renderAttachments();
        });
    });
}

// The modal has two steps: the form, and the "is this already here?" check
// shown when the AI finds a matching idea or a feature that already exists.
function showSubmitStep(step) {
    document.getElementById('submit-form-step').hidden = step !== 'form';
    document.getElementById('submit-check-step').hidden = step !== 'check';
}

// Asks the AI whether the idea is already on the board or already in Squabbit.
// Returns null when there's nothing to show (or the check failed), so posting goes ahead.
async function checkIdea(title, description) {
    try {
        const res = await callables.check({ title, description });
        const matches = res.data?.matches || [];
        const alreadyExists = res.data?.alreadyExists || null;
        return matches.length || alreadyExists ? { matches, alreadyExists } : null;
    } catch (err) {
        console.warn('Idea check failed; posting without it.', err);
        return null;
    }
}

async function renderCheck({ matches, alreadyExists }) {
    const voted = await fetchOwnVotes(state.userDocId, matches.map((m) => m.id)).catch(() => new Set());
    document.getElementById('check-heading').textContent = matches.length
        ? 'Is this already here?'
        : 'Squabbit may already do this';
    document.getElementById('check-lead').textContent = matches.length
        ? (matches.length === 1
            ? 'This idea looks like yours. Voting for it adds your support instead of splitting votes.'
            : 'These ideas look like yours. Voting for one adds your support instead of splitting votes.')
        : 'Before you post, check whether this already does what you need.';
    const existsBox = document.getElementById('check-exists');
    existsBox.hidden = !alreadyExists || !matches.length;
    document.getElementById('check-exists-answer').textContent = alreadyExists?.answer || '';
    const list = document.getElementById('check-matches');
    list.innerHTML = matches.map((match) => {
        const hasVoted = voted.has(match.id);
        const votes = `${match.voteCount} vote${match.voteCount === 1 ? '' : 's'}`;
        return `<div class="check-match" data-id="${escapeHtml(match.id)}">
            <div class="check-match-body">
                <button type="button" class="check-match-title" data-check-open="${escapeHtml(match.id)}">${escapeHtml(match.title)}</button>
                <div class="check-match-meta">${statusBadge(match.status)}<span>${votes}</span></div>
            </div>
            ${hasVoted
                ? '<button type="button" class="check-vote-btn is-voted" disabled><i class="bi bi-check2"></i> Voted</button>'
                : `<button type="button" class="check-vote-btn" data-check-vote="${escapeHtml(match.id)}"><i class="bi bi-hand-thumbs-up"></i> Vote</button>`}
        </div>`;
    }).join('');
    // With no matching ideas, the existing-feature answer is the whole step.
    if (!matches.length && alreadyExists) {
        list.innerHTML = `<div class="check-exists"><i class="bi bi-check2-circle" aria-hidden="true"></i><div><p>${escapeHtml(alreadyExists.answer)}</p></div></div>`;
    }
    list.querySelectorAll('[data-check-open]').forEach((btn) => btn.addEventListener('click', () => {
        closeSubmit();
        openIdea(btn.dataset.checkOpen, { push: true });
    }));
    list.querySelectorAll('[data-check-vote]').forEach((btn) => btn.addEventListener('click', () => voteForMatch(btn)));
    showSubmitStep('check');
}

async function voteForMatch(btn) {
    const id = btn.dataset.checkVote;
    btn.disabled = true;
    try {
        const res = await callables.vote({ requestId: id });
        syncCard(id, { voted: res.data.voted, voteCount: res.data.voteCount });
        closeSubmit();
        showToast('Vote added.');
        openIdea(id, { push: true });
    } catch (err) {
        btn.disabled = false;
        showToast(err.message || 'Vote failed.', { error: true });
    }
}

async function submitIdea({ skipCheck = false } = {}) {
    const title = els.fTitle.value.trim();
    const description = els.fDescription.value.trim();
    const category = els.fCategory.value;
    if (!title || !description) {
        els.submitError.textContent = 'Title and description are required.';
        els.submitError.hidden = false;
        return;
    }
    const incomplete = state.pendingAttachments.find((a) => !a.uploaded);
    if (incomplete) {
        els.submitError.textContent = 'Wait for attachments to finish uploading.';
        els.submitError.hidden = false;
        return;
    }
    const attachments = state.pendingAttachments.map((a) => a.uploaded);
    els.submitConfirm.disabled = true;
    els.submitError.hidden = true;
    if (!skipCheck) {
        els.submitConfirm.textContent = 'Checking for similar ideas...';
        const found = await checkIdea(title, description);
        if (found) {
            els.submitConfirm.disabled = false;
            els.submitConfirm.textContent = 'Post idea';
            await renderCheck(found);
            return;
        }
    }
    els.submitConfirm.textContent = 'Posting...';
    try {
        const res = await callables.submit({ title, description, category, attachments });
        closeSubmit();
        showToast('Idea posted.');
        openIdea(res.data.id, { push: true });
    } catch (err) {
        els.submitError.textContent = err.message || 'Submit failed.';
        els.submitError.hidden = false;
    } finally {
        els.submitConfirm.disabled = false;
        els.submitConfirm.textContent = 'Post idea';
    }
}

// Auto-load the next page as the sentinel below the list nears the viewport.
// rootMargin pre-loads before the user actually hits the bottom.
if (els.sentinel) {
    const observer = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) maybeLoadMore();
    }, { rootMargin: '600px 0px' });
    observer.observe(els.sentinel);
}

(async function init() {
    state.user = await currentUser();
    const profile = state.user ? await getUserProfile(state.user.uid) : null;
    state.userDocId = profile?.userDocId || null;
    state.userProfile = profile;
    state.isSysAdmin = await getCallerIsSysAdmin(state.userDocId);
    detail.setUser({ user: state.user, userDocId: state.userDocId, userProfile: profile, isSysAdmin: state.isSysAdmin });
    renderUserBadge();
    // Reflect the restored filters in the controls (markup defaults to
    // Open / All categories / Top / empty search).
    document.querySelectorAll('#status-pills .status-pill').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.status === state.statusKey);
    });
    document.querySelectorAll('.sort-tabs button').forEach((b) => {
        b.classList.toggle('is-active', b.dataset.sort === state.sort);
    });
    document.getElementById('category-select').value = state.category;
    document.getElementById('search-input').value = state.search;
    await Promise.all([load(), loadStats()]);
    await restoreScroll();

    // Deep link: ideas.html?id=<id> opens straight into that idea's panel.
    const initialId = new URLSearchParams(location.search).get('id');
    if (initialId) {
        history.replaceState({ ideaId: initialId, viaList: false }, '', ideaUrl(initialId));
        openIdea(initialId, { push: false });
    }
})();
