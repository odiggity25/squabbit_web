import {
    auth,
    db,
    storage,
    requireSignedIn,
    signOutUser,
    escapeHtml,
    formatDate,
} from '/advertise/shared.js';
import { functions } from '/advertise/shared.js';
import { renderPreview } from '/advertise/ad-preview.js';
import { renderAdChart } from '/advertise/ad-chart.js';
import { COUNTRIES, countryName } from '/advertise/countries.js';
import { REGIONS, regionName, regionCountryName } from '/advertise/regions.js';
import { LANGUAGES, languageName } from '/advertise/languages.js';
import { estimateAudience, roundEstimate, seasonNote } from '/advertise/audience-estimate.js';
import { httpsCallable } from 'https://www.gstatic.com/firebasejs/11.0.1/firebase-functions.js';

// Pricing mirrors squabbit_cloud functions/src/adMoney.js. Launch offer: each
// advertiser's first PROMO_IMPRESSION_ALLOWANCE impressions, across all their ads,
// bill at $10 per 1,000; everything after is $15. The server counts them on the
// advertiser doc (promoImpressionsUsed), which watchBalance() streams into
// state.promoImpressionsUsed. Older ads stamped with a fixed cpmCents (or funded
// with no pricing at all, meaning standard) keep that fixed price.
const CPM_CENTS = 1500; // $15 per 1,000 impressions (standard/list price)
const PROMO_CPM_CENTS = 1000; // $10 per 1,000, the launch price
const PROMO_IMPRESSION_ALLOWANCE = 50000;
const PRICING_PROMO_ALLOWANCE = 'promoAllowance';
const formatMoney = (cents) => `$${((Number(cents) || 0) / 100).toFixed(2)}`;
const floorImpressions = (cents, cpmCents) => Math.max(0, Math.floor(((Number(cents) || 0) * 1000) / cpmCents));
// The fixed CPM this ad bills at, or null when it bills against the launch
// allowance (an allowance-priced ad, or a draft that hasn't been funded yet).
function fixedCpmCents() {
    const ad = state.adDoc || {};
    if (Number(ad.cpmCents) > 0) return Number(ad.cpmCents);
    if (ad.pricing === PRICING_PROMO_ALLOWANCE) return null;
    return Number(ad.budgetCents) > 0 ? CPM_CENTS : null;
}
const promoImpressionsLeft = () => Math.max(0, PROMO_IMPRESSION_ALLOWANCE - (Number(state.promoImpressionsUsed) || 0));
// Launch-price impressions a spend of `cents` would use (0 for a fixed-price ad).
function promoImpressionsForCents(cents) {
    if (fixedCpmCents() !== null) return 0;
    return Math.min(promoImpressionsLeft(), floorImpressions(cents, PROMO_CPM_CENTS));
}
// Impressions `cents` buys for this ad: launch price first while the allowance
// lasts, then standard. An estimate (another ad may use some allowance first).
function impressionsForCents(cents) {
    const fixed = fixedCpmCents();
    if (fixed !== null) return floorImpressions(cents, fixed);
    const promo = promoImpressionsForCents(cents);
    const rest = (Number(cents) || 0) - Math.round((promo * PROMO_CPM_CENTS) / 1000);
    return promo + floorImpressions(rest, CPM_CENTS);
}
// Impressions `cents` more buys on top of `aheadCents` already budgeted but not
// yet spent (which uses any launch-price views first).
const addedImpressionsForCents = (cents, aheadCents = 0) => impressionsForCents(aheadCents + cents) - impressionsForCents(aheadCents);
// One line describing the price a spend of `cents` gets (after `aheadCents`), e.g.
// "at the $10 launch price (normally $15)" or "the first 20,000 at the $10 launch
// price, then $15".
function priceNote(cents, aheadCents = 0) {
    const fixed = fixedCpmCents();
    if (fixed !== null) return `at $${Math.round(fixed / 100)} per 1,000`;
    const total = addedImpressionsForCents(cents, aheadCents);
    const promo = promoImpressionsForCents(aheadCents + cents) - promoImpressionsForCents(aheadCents);
    if (promo <= 0) return `at $${CPM_CENTS / 100} per 1,000`;
    if (promo >= total) return `at the $${PROMO_CPM_CENTS / 100} launch price per 1,000 (normally $${CPM_CENTS / 100})`;
    return `: the first ${promo.toLocaleString()} at the $${PROMO_CPM_CENTS / 100} launch price, then $${CPM_CENTS / 100} per 1,000`;
}
import {
    doc,
    getDoc,
    setDoc,
    updateDoc,
    deleteDoc,
    serverTimestamp,
    collection,
    getDocs,
    query,
    where,
    orderBy,
    onSnapshot,
} from 'https://www.gstatic.com/firebasejs/11.0.1/firebase-firestore.js';
import { ref, uploadBytes, getDownloadURL, deleteObject } from 'https://www.gstatic.com/firebasejs/11.0.1/firebase-storage.js';

const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const MAX_VIDEO_SECONDS = 30;

// Feed cards render between 4:5 portrait (tallest) and 16:9 landscape (widest).
// We measure the video's ratio at upload and clamp it into this range; the app
// sizes the ad card to it (older ads without a ratio fall back to 16:9).
const AD_MIN_ASPECT = 4 / 5;
const AD_MAX_ASPECT = 16 / 9;
const clampAspect = (r) => Math.min(AD_MAX_ASPECT, Math.max(AD_MIN_ASPECT, r));

let audienceStats = null; // configs/adAudienceStats, loaded by loadAudienceStats()

const state = {
    user: null,
    advertiser: null,
    adId: null,
    adDoc: null, // last loaded server doc, or null for new
    selectedImageFile: null,
    selectedVideoFile: null,
    selectedAspect: null,
    draftId: null, // storage id used before a new ad's doc exists (video processes on select)
    processedVideo: null, // { videoUrl, posterUrl, aspectRatio } from the server transcode
    videoProcessing: false, // true while the selected video is transcoding
    videoGeneration: 0, // bumped each video pick/remove; only the latest may mutate state
    removeVideo: false,
    removeMedia: false,
    viewAsUid: null,
    isAdminPreview: false,
    editable: true, // false for admin preview and non-draft statuses
    mode: 'wizard', // 'wizard' (create/edit draft) | 'detail' (funded ad)
    step: 1, // wizard step 1-3
    balanceCents: 0,
    promoImpressionsUsed: 0, // advertiser's launch-price impressions used so far (server-written)
    targetCountries: [], // ISO alpha-2 codes; empty = worldwide
    targetStates: [], // country-region keys like 'US-CA'; empty = none
    targetLocations: [], // [{ label, lat, lng, radiusKm }] point-radius areas; empty = none
    targetLanguages: [], // app locale codes (en, es, ...); empty = all languages
    targetAudience: 'all', // 'all' | 'organizers' | 'players'
    fieldHidden: { companyName: false, title: false, body: false }, // preview/save toggles
};

// Eye / eye-off icons for the per-field show/hide toggles (feather style).
const EYE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>';
const EYE_OFF_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>';

const loadingEl = document.getElementById('loading');
const signedOutEl = document.getElementById('signed-out-view');
const notAuthorizedEl = document.getElementById('not-authorized-view');
const editorEl = document.getElementById('editor-view');
const resultEl = document.getElementById('ad-result');

const companyEl = document.getElementById('ad-company');
const titleEl = document.getElementById('ad-title');
const bodyEl = document.getElementById('ad-body');
const urlEl = document.getElementById('ad-url');
const mediaEl = document.getElementById('ad-media');
const internalPreviewCheck = document.getElementById('ad-internal-preview-check');
const imagePreviewEl = document.getElementById('ad-image-preview');

// The internal-preview checkbox only exists for sysadmins (its row is unhidden
// after verifySysAdmin resolves). For everyone else the row stays hidden and the
// ad must save with internalPreview=false, exactly as before. So the checkbox's
// value only counts when its row is actually visible.
function internalPreviewRowVisible() {
    const row = internalPreviewCheck?.closest('.js-internal-preview-row');
    return !!row && !row.classList.contains('d-none');
}
function internalPreviewValue() {
    return internalPreviewRowVisible() ? !!internalPreviewCheck.checked : false;
}
const videoPreviewEl = document.getElementById('ad-video-preview');
const videoStatusEl = document.getElementById('ad-video-status');
const videoRemoveBtn = document.getElementById('ad-video-remove');
const posterEl = document.getElementById('ad-poster');
const mediaEmptyEl = document.getElementById('media-empty');
const mediaFilledEl = document.getElementById('media-filled');
const mediaPrevEl = document.getElementById('media-prev');
const mediaProcessingEl = document.getElementById('media-processing');
const mediaChipEl = document.getElementById('media-chip');
const mediaTypeEl = document.getElementById('media-type');
const mediaNameEl = document.getElementById('media-name');
const mediaPosterRowEl = document.getElementById('media-poster-row');
const posterThumbEl = document.getElementById('ad-poster-thumb');
const countrySearchEl = document.getElementById('ad-country-search');
const countryChipsEl = document.getElementById('country-chips');
const countryOptionsEl = document.getElementById('country-options');
const regionSearchEl = document.getElementById('ad-region-search');
const regionChipsEl = document.getElementById('region-chips');
const regionOptionsEl = document.getElementById('region-options');
const placeAutocompleteWrapEl = document.getElementById('place-autocomplete-wrap');
const areaListEl = document.getElementById('area-list');
const areaRadiusEl = document.getElementById('ad-area-radius');
const areaRadiusUnitEl = document.getElementById('ad-area-radius-unit');
const areaAddBtn = document.getElementById('area-add-btn');
const langGridEl = document.getElementById('lang-grid');
const previewTarget = document.getElementById('ad-preview-card');

let resultTimer = null;
function showResult(msg, kind) {
    resultEl.className = `alert alert-${kind}`;
    resultEl.textContent = msg;
    resultEl.classList.remove('d-none');
    // Ensure the message is on screen — it sits at the top of the form, so a tap
    // on a button lower down would otherwise leave it out of view.
    resultEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    if (resultTimer) { clearTimeout(resultTimer); resultTimer = null; }
    // Errors stay put so they can actually be read; they clear on the next action.
    // Other messages fade on their own.
    if (kind !== 'danger') resultTimer = setTimeout(() => resultEl.classList.add('d-none'), 4000);
}

function hideResult() {
    if (resultTimer) { clearTimeout(resultTimer); resultTimer = null; }
    resultEl.classList.add('d-none');
}

function getQueryAdId() {
    return new URLSearchParams(window.location.search).get('id');
}

function getViewAsUid() {
    return new URLSearchParams(window.location.search).get('viewAs');
}

document.getElementById('sign-out-btn').addEventListener('click', () => signOutUser());

const DEMO_ID = new URLSearchParams(window.location.search).get('demo');

if (DEMO_ID) {
    runDemo(DEMO_ID);
} else {
requireSignedIn(async (user, advertiser) => {
    loadingEl.style.display = 'none';
    if (!user) {
        signedOutEl.style.display = 'block';
        return;
    }
    state.viewAsUid = getViewAsUid();
    state.adId = getQueryAdId();

    // Admin preview path: load the target advertiser's profile and the ad doc
    // without enforcing ownership. Read access is gated by isMeAdmin() so a
    // non-admin user hitting this URL gets permission-denied on the profile
    // fetch and we fall back to the standard path.
    if (state.viewAsUid && state.adId) {
        try {
            const { getAdvertiser } = await import('/advertise/shared.js');
            const targetAdvertiser = await getAdvertiser(state.viewAsUid);
            if (targetAdvertiser) {
                const snap = await getDoc(doc(db, 'ads', state.adId));
                if (!snap.exists() || snap.data().ownerId !== state.viewAsUid) {
                    notAuthorizedEl.style.display = 'block';
                    return;
                }
                state.user = { uid: state.viewAsUid };
                state.advertiser = targetAdvertiser;
                state.promoImpressionsUsed = Number(targetAdvertiser.promoImpressionsUsed) || 0;
                state.adDoc = snap.data();
                state.isAdminPreview = true;
                editorEl.style.display = 'block';
                renderAdminPreviewChrome(targetAdvertiser);
                populateForm();
                resolveAdCpm();
                updatePreview();
                lockFormForAdminPreview();
                renderActivityLog();
                renderAdGraph();
                renderCountryBreakdown();
                return;
            }
        } catch (e) {
            console.warn('admin preview lookup failed:', e);
        }
        // Fall through to normal mode if the lookup failed.
    }

    if (!advertiser) {
        window.location.href = '/advertise/portal.html';
        return;
    }
    state.user = user;
    state.advertiser = advertiser;
    watchBalance(user.uid);
    if (state.adId) {
        try {
            const snap = await getDoc(doc(db, 'ads', state.adId));
            if (!snap.exists()) {
                notAuthorizedEl.style.display = 'block';
                return;
            }
            const data = snap.data();
            if (data.ownerId !== user.uid) {
                notAuthorizedEl.style.display = 'block';
                return;
            }
            state.adDoc = data;
        } catch (e) {
            showResult(`Could not load ad: ${e.message}`, 'danger');
            return;
        }
    }
    editorEl.style.display = 'block';
    // Capture the last step before populateForm resets it, so we can resume there.
    const savedStep = state.adId ? parseInt(localStorage.getItem(`sqAdStep:${state.adId}`), 10) : 1;
    populateForm();
    resolveAdCpm();
    updatePreview();
    renderActivityLog();
    renderAdGraph();
    renderCountryBreakdown();
    resumeWizardStep(savedStep);
    handleFundedReturn();
});
}

// Public, logged-out, read-only showcase of one fixed demo ad, embedded in the
// marketing page. Reuses the admin-preview read-only path (isAdminPreview) so every
// edit / fund / submit / admin control stays hidden, and never touches auth. The
// demo ad and its country/day analytics are the only docs whitelisted for public
// read in firestore.rules; writes remain impossible (rules require auth + owner).
async function runDemo(demoId) {
    loadingEl.style.display = 'none';
    try {
        const snap = await getDoc(doc(db, 'ads', demoId));
        if (!snap.exists()) { notAuthorizedEl.style.display = 'block'; return; }
        state.adId = demoId;
        state.adDoc = snap.data();
        state.user = { uid: state.adDoc.ownerId || 'demo' };
        state.isAdminPreview = true; // read-only + hides every mutation control
        state.isDemo = true;
        // Optional deep-link to a tab (e.g. #performance); defaults to Creative.
        const TABS = ['performance', 'creative', 'audience', 'budget', 'schedule'];
        const hashTab = (window.location.hash || '').slice(1);
        state.activeTab = TABS.includes(hashTab) ? hashTab : 'creative';
        document.querySelector('.editor-header').style.display = 'none';
        editorEl.style.display = 'block';
        populateForm(); // renders the tabs read-only; the active tab renders its own panels
        // Belt-and-suspenders: hide the few action buttons not gated by isAdminPreview
        // (the admin-preview path hides these via lockFormForAdminPreview).
        ['ad-video-remove', 'stop-edit-btn', 'topup-btn', 'delete-btn'].forEach((id) => {
            const el = document.getElementById(id); if (el) el.style.display = 'none';
        });
        updatePreview();
        postDemoHeight();
        setTimeout(postDemoHeight, 500); // after fonts/images settle
        window.addEventListener('resize', postDemoHeight);
    } catch (e) {
        notAuthorizedEl.style.display = 'block';
    }
}

// When embedded (marketing page), report our height so the iframe grows/shrinks to
// the open tab, no inner scrollbar. The parent listens for { pdHeight }.
function postDemoHeight() {
    if (!state.isDemo) return;
    requestAnimationFrame(() => {
        try { window.parent.postMessage({ pdHeight: document.body.scrollHeight }, '*'); } catch (_) { /* not framed */ }
    });
}

function renderAdminPreviewChrome(targetAdvertiser) {
    // Swap the editor header back link to point at the admin-preview portal URL,
    // and replace sign-out with "Back to admin".
    const headerLink = document.querySelector('.editor-header a.text-muted');
    if (headerLink) {
        headerLink.textContent = '← Back to portal preview';
        headerLink.setAttribute('href', `/advertise/portal.html?viewAs=${encodeURIComponent(state.viewAsUid)}`);
    }
    // Clone-replace the sign-out button so the existing signOutUser listener
    // doesn't also fire — that would sign the admin out of Firebase before the
    // navigation completes, dumping them on the login screen when they return.
    const oldBtn = document.getElementById('sign-out-btn');
    if (oldBtn) {
        const newBtn = oldBtn.cloneNode(true);
        newBtn.textContent = '← Back to admin';
        oldBtn.replaceWith(newBtn);
        newBtn.addEventListener('click', () => { window.location.href = '/admin.html'; });
    }
    // Banner.
    const editor = document.getElementById('editor-view');
    const banner = document.createElement('div');
    banner.className = 'admin-preview-banner';
    banner.innerHTML = `<strong>Admin preview</strong> &middot; Inspecting ${escapeHtml(targetAdvertiser.brandName)}'s ad. Form is read-only.`;
    editor.insertBefore(banner, editor.firstChild);
}

function lockFormForAdminPreview() {
    state.editable = false;
    const inputs = document.querySelectorAll('#editor-view input, #editor-view textarea, #editor-view select, #editor-view .field-toggle');
    inputs.forEach((el) => { el.disabled = true; });
    const hide = ['stop-edit-btn', 'topup-btn', 'delete-btn', 'ad-video-remove'];
    hide.forEach((id) => {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
    });
    // Drop the dashed form-text helper lines since they're meaningless in preview.
    document.querySelectorAll('#editor-view .form-text').forEach((el) => { el.style.display = 'none'; });
}

// Enables/disables the creative inputs. A live/pending/completed ad is read-only
// until the advertiser stops it (which sends the edit back through review).
function setEditorReadOnly(readOnly) {
    state.editable = !readOnly;
    const inputs = document.querySelectorAll('#editor-view input, #editor-view textarea, #editor-view select, #editor-view .field-toggle');
    inputs.forEach((el) => { el.disabled = readOnly; });
}

function populateForm() {
    if (state.adDoc) {
        document.getElementById('editor-title').textContent = 'Edit ad';
        companyEl.value = state.adDoc.companyName || '';
        titleEl.value = state.adDoc.title || '';
        bodyEl.value = state.adDoc.body || '';
        urlEl.value = state.adDoc.url || '';
        updateVideoStatus();
        state.targetCountries = Array.isArray(state.adDoc.targetCountries) ? [...state.adDoc.targetCountries] : [];
        state.targetStates = Array.isArray(state.adDoc.targetStates) ? [...state.adDoc.targetStates] : [];
        state.targetLocations = Array.isArray(state.adDoc.targetLocations) ? state.adDoc.targetLocations.map((a) => ({ ...a })) : [];
        state.targetLanguages = Array.isArray(state.adDoc.targetLanguages) ? [...state.adDoc.targetLanguages] : [];
        state.targetAudience = ['all', 'organizers', 'players'].includes(state.adDoc.targetAudience) ? state.adDoc.targetAudience : 'all';
        // Reflect the saved value (treat a missing flag as internal, matching the
        // admin editor). Only a sysadmin ever sees this checkbox.
        if (internalPreviewCheck) internalPreviewCheck.checked = state.adDoc.internalPreview !== false;
        updateVideoStatus();
    } else {
        document.getElementById('editor-title').textContent = 'New ad';
        // Prefill the company name with the advertiser's brand so it matches the
        // preview. It's editable and can be cleared or hidden.
        companyEl.value = state.advertiser?.brandName || '';
        // New sysadmin test ads default to internal preview so they never reach
        // the public feed by accident.
        if (internalPreviewCheck) internalPreviewCheck.checked = true;
    }
    state.fieldHidden = { companyName: false, title: false, body: false };
    const savedHidden = Array.isArray(state.adDoc?.hiddenFields) ? state.adDoc.hiddenFields : [];
    savedHidden.forEach((k) => { if (k in state.fieldHidden) state.fieldHidden[k] = true; });
    ['companyName', 'title', 'body'].forEach(applyFieldToggle);
    renderCountryChips();
    renderRegionChips();
    renderAreaRows();
    syncAudienceScope();
    renderLangGrid();
    syncLanguageScope();
    syncAudienceType();
    // Restore the spend limit saved on the ad doc so the budget step comes back
    // filled in (and Continue enabled) after a reload or an add-funds redirect.
    const draftBudgetCents = Number(state.adDoc?.draftBudgetCents) || 0;
    if (draftBudgetCents >= 1000) {
        document.getElementById('fund-budget').value = String(Math.floor(draftBudgetCents / 100));
    }
    state.step = 1;
    updateStatusBanner();
    renderEditor();
}

function status() {
    return state.adDoc?.status || 'draft';
}

function updateStatusBanner() {
    const banner = document.getElementById('status-banner');
    if (state.isDemo) { banner.style.display = 'none'; return; }
    const s = status();
    let cls = 'status-draft';
    let text = 'Draft — save changes, then submit when ready.';
    if (!state.adDoc) {
        banner.style.display = 'none';
        return;
    }
    if (s === 'pending') {
        cls = 'status-pending';
        const when = formatDate(state.adDoc.submittedAt);
        text = `In review${when ? ` — submitted ${when}` : ''}. We'll email you when it's approved.`;
    } else if (s === 'approved' && state.adDoc.active === false) {
        cls = 'status-pending';
        text = 'Paused — not currently showing. Resume it from the Schedule tab.';
    } else if (s === 'approved') {
        cls = 'status-approved';
        const start = formatDate(state.adDoc.startDate);
        const end = formatDate(state.adDoc.endDate);
        text = `Approved — live${start && end ? ` from ${start} to ${end}` : ''}.`;
    } else if (s === 'completed') {
        cls = 'status-approved';
        text = 'Completed — this campaign has delivered its budget.';
    } else if (s === 'rejected') {
        cls = 'status-rejected';
        const note = state.adDoc.reviewNote ? ` Reviewer note: ${state.adDoc.reviewNote}` : '';
        text = `Needs changes.${note} Edit and resubmit.`;
    }
    banner.className = `status-banner ${cls}`;
    banner.textContent = text;
    banner.style.display = 'block';
}

// True once an ad has a paid budget (set at funding, before approval).
function everFunded() {
    return !!(state.adDoc && Number(state.adDoc.budgetCents) > 0);
}

// Chooses the creation wizard vs the tabbed editor and renders it. The wizard is
// only for a brand-new ad still being built (a fresh draft that hasn't been
// submitted or funded). A submitted/approved/completed/rejected ad — or a funded
// draft stopped for editing — opens the tabbed editor.
function renderEditor() {
    const s = state.adDoc ? status() : 'new';
    const wizard = (s === 'new' || s === 'draft') && !everFunded();
    state.mode = wizard ? 'wizard' : 'tabs';

    document.getElementById('wizard-header').style.display = wizard ? 'block' : 'none';
    document.getElementById('wizard-nav').style.display = wizard ? 'flex' : 'none';
    document.getElementById('editor-tabs').style.display = wizard ? 'none' : 'flex';
    document.getElementById('editor-title').style.display = 'none';

    // The wizard header carries its own copy, so hide the status banner there
    // except to surface a rejection reason. Tabs always show the banner.
    const banner = document.getElementById('status-banner');
    if (wizard && s !== 'rejected') banner.style.display = 'none';

    if (wizard) {
        ['perf-budget', 'stats-panel', 'graph-panel', 'activity-log'].forEach((id) => { document.getElementById(id).style.display = 'none'; });
        goToStep(state.step || 1);
    } else {
        renderTabs();
    }
    updateStatsPanel();
}

// ── Tabbed editor (funded ad) ─────────────────────────────────

const TAB_STEP = { creative: '1', audience: '2', schedule: '4' };

function renderTabs() {
    document.getElementById('evaluating').style.display = 'none';
    document.getElementById('editor-grid').style.display = '';
    updateStatusBanner();
    fillBudgetFigures();
    if (!state.tabsWired) {
        document.querySelectorAll('#editor-tabs .etab').forEach((btn) =>
            btn.addEventListener('click', () => setActiveTab(btn.dataset.tab)));
        state.tabsWired = true;
    }
    // Admin preview is read-only; otherwise the creative/audience/budget/schedule
    // fields are editable (a creative save routes through stop + re-review).
    setEditorReadOnly(!!state.isAdminPreview);
    prefillScheduleFromDoc();
    const s = status();
    // Land on Performance for a running/finished ad; on Creative when the ad needs
    // attention (rejected) or was stopped to be edited (draft).
    const initial = state.activeTab || (s === 'rejected' || s === 'draft' ? 'creative' : 'performance');
    setActiveTab(initial);
}

function setActiveTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('#editor-tabs .etab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    const grid = document.getElementById('editor-grid');
    grid.classList.remove('only-form', 'only-preview', 'single');
    document.querySelectorAll('.wizard-step').forEach((el) => { el.style.display = 'none'; });
    ['creative-actions', 'audience-actions', 'schedule-actions'].forEach((id) => { document.getElementById(id).style.display = 'none'; });
    ['ad-preview-card', 'perf-budget', 'stats-panel', 'graph-panel', 'activity-log'].forEach((id) => { document.getElementById(id).style.display = 'none'; });
    document.querySelector('.editor-preview').style.display = '';
    hideResult();

    if (tab === 'performance') {
        grid.classList.add('only-preview');
        document.getElementById('perf-budget').style.display = everFunded() ? 'block' : 'none';
        document.getElementById('stats-panel').style.display = 'block';
        updateStatsPanel();
        // These manage their own visibility from the data they load.
        renderAdGraph();
        renderActivityLog();
        renderCountryBreakdown();
    } else if (tab === 'creative') {
        document.querySelector('.wizard-step[data-step="1"]').style.display = 'block';
        document.getElementById('ad-preview-card').style.display = '';
        document.getElementById('creative-actions').style.display = 'block';
        renderCreativeActions();
    } else if (tab === 'audience') {
        grid.classList.add('only-form');
        document.querySelector('.wizard-step[data-step="2"]').style.display = 'block';
        document.getElementById('audience-actions').style.display = state.isAdminPreview ? 'none' : 'flex';
    } else if (tab === 'budget') {
        grid.classList.add('only-form');
        document.getElementById('budget-tab').style.display = 'block';
        renderBudgetTab();
    } else if (tab === 'schedule') {
        grid.classList.add('only-form');
        document.querySelector('.wizard-step[data-step="4"]').style.display = 'block';
        document.getElementById('schedule-actions').style.display = state.isAdminPreview ? 'none' : 'flex';
        // Pause/resume/end only apply to an approved (running or paused) ad.
        const canControl = !state.isAdminPreview && status() === 'approved';
        document.getElementById('ad-controls-row').style.display = canControl ? 'block' : 'none';
        if (canControl) {
            const paused = state.adDoc?.active === false;
            document.getElementById('pause-ad-btn').style.display = paused ? 'none' : '';
            document.getElementById('resume-ad-btn').style.display = paused ? '' : 'none';
        }
    }
    if (state.isDemo) { postDemoHeight(); setTimeout(postDemoHeight, 600); return; } // re-measure after async panels (graph/country) load
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function renderCreativeActions() {
    const warn = document.getElementById('creative-warning');
    if (state.isDemo) { warn.style.display = 'none'; document.getElementById('creative-actions').style.display = 'none'; return; }
    const s = status();
    const live = s === 'approved' || s === 'pending' || s === 'completed';
    warn.style.display = live ? 'block' : 'none';
    if (live) {
        warn.textContent = "Saving creative changes stops this ad and sends it back for review. It won't run again until it's re-approved.";
    }
    document.getElementById('creative-actions').style.display = state.isAdminPreview ? 'none' : 'block';
}

// Whether a wizard step is genuinely filled in (not just navigated past). Used to
// decide which chips earn a checkmark now that steps can be visited in any order.
function stepComplete(n) {
    if (n === 1) {
        const hasImage = !!(state.adDoc && state.adDoc.imageUrl) || !!state.selectedImageFile;
        const hasUrl = !!(urlEl.value.trim() || (state.adDoc && state.adDoc.url));
        return hasImage && hasUrl;
    }
    if (n === 2) {
        const scope = document.querySelector('input[name="audience-scope"]:checked');
        // Every choice is valid except "specific locations" with no rule picked.
        return !(scope && scope.value === 'specific' && locationRuleCount() === 0);
    }
    if (n === 3) {
        if (state.adDoc && Number(state.adDoc.budgetCents) > 0) return true; // already funded
        return (Math.floor(Number(document.getElementById('fund-budget').value)) || 0) >= 10;
    }
    return true; // step 4 (schedule) defaults are always valid
}

function setStepper(step) {
    // Checkmarks fill contiguously from step 1, only as far as steps are actually
    // complete — so an unfinished creative leaves the earlier chips unchecked even
    // when you've jumped ahead to a later step.
    let completedThrough = 0;
    for (let n = 1; n <= 4; n += 1) { if (stepComplete(n)) completedThrough = n; else break; }
    document.querySelectorAll('.wstep').forEach((el) => {
        const n = Number(el.dataset.s);
        el.classList.toggle('active', n === step);
        el.classList.toggle('done', n < step && n <= completedThrough);
    });
}

function goToStep(step) {
    state.step = step;
    if (state.adId) localStorage.setItem(`sqAdStep:${state.adId}`, String(step));
    setEditorReadOnly(false);
    document.getElementById('evaluating').style.display = 'none';
    document.getElementById('editor-grid').style.display = '';
    setStepper(step);
    document.querySelectorAll('.wizard-step').forEach((el) => {
        el.style.display = (Number(el.dataset.step) === step) ? 'block' : 'none';
    });
    // Preview lives on step 1 only; later steps go full width.
    const grid = document.getElementById('editor-grid');
    document.querySelector('.editor-preview').style.display = step === 1 ? '' : 'none';
    grid.classList.toggle('single', step !== 1);

    const secondary = document.getElementById('wiz-secondary');
    const next = document.getElementById('wiz-next');
    hideResult();
    next.disabled = false;
    next.dataset.act = 'pay';
    const alreadyFunded = !!(state.adDoc && Number(state.adDoc.budgetCents) > 0);
    if (step === 1) {
        secondary.textContent = 'Save draft'; secondary.dataset.act = 'save';
        next.textContent = 'Check & continue';
    } else if (step === 2) {
        secondary.textContent = '← Back'; secondary.dataset.act = 'back';
        next.textContent = 'Continue';
    } else if (step === 3) {
        // Budget: set the spend limit and (if short) load funds. The button text
        // and action are decided by updatePaySummary from the available credit.
        secondary.textContent = '← Back'; secondary.dataset.act = 'back';
        next.textContent = 'Continue';
        next.disabled = true;
        // The spend limit is restored from the ad doc in populateForm, so it's
        // already in the field here (survives reloads and the add-funds trip).
        updateFundImpressions();
        updatePaySummary();
        refreshCommitted(); // accurate available credit, then re-renders the CTA
    } else {
        // Step 4: schedule, then the final submit (funds already come from the balance).
        secondary.textContent = '← Back'; secondary.dataset.act = 'back';
        next.dataset.act = 'pay';
        next.textContent = alreadyFunded ? 'Resubmit for review' : 'Submit for review';
        updateSchedulePaynote();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

// Same fingerprint the server (adModerationContentHash) computes, so we can tell
// whether the AI's approval still applies to the current creative.
async function adCreativeHash(ad) {
    const payload = JSON.stringify({
        title: ad.title || '',
        body: ad.body || '',
        url: ad.url || '',
        companyName: ad.companyName || '',
        imageUrl: ad.imageUrl || '',
    });
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

// On refresh, resume the step the advertiser left off on. Navigation is free now, so
// there's no AI gate here — the creative is required and re-checked at submit instead.
function resumeWizardStep(savedStep) {
    if (state.mode !== 'wizard' || !state.adId || !state.adDoc) return;
    if (savedStep >= 2 && savedStep <= 4) goToStep(savedStep);
}

function readPending() {
    const raw = state.adId ? localStorage.getItem(`sqAdPending:${state.adId}`) : null;
    try { return raw ? JSON.parse(raw) : null; } catch (_) { return null; }
}

// Called on every load. After a Stripe shortfall payment the webhook credits the
// wallet AND applies the fund/top-up server-side, so we just watch the payment
// record until it's done — which works whether we're coming straight back from
// Stripe (?funded=1) or refreshed later while it was still processing.
async function handleFundedReturn() {
    const params = new URLSearchParams(window.location.search);
    const wasFundedReturn = params.get('funded') === '1';
    if (wasFundedReturn) {
        params.delete('funded');
        const qs = params.toString();
        window.history.replaceState(null, '', `/advertise/ad.html${qs ? `?${qs}` : ''}`);
    }
    const pending = readPending();
    if (!pending) { if (wasFundedReturn) showResult('Payment received.', 'success'); return; }
    if (pending.paymentId) {
        watchPaymentApplied(pending);
    } else if (wasFundedReturn) {
        // Legacy pending from before server-side apply existed: finish it client-side.
        legacyResumePendingPayment(pending);
    }
}

// Watches the wallet transaction until the webhook marks it paid (which happens
// only after the credit + fund/top-up are committed together). No client re-apply,
// so there's no race and no double-charge.
function watchPaymentApplied(pending) {
    showResult('Finishing up your payment…', 'info');
    let done = false;
    const finish = (fn) => { if (done) return; done = true; try { unsub(); } catch (_) { /* already off */ } fn(); };
    const unsub = onSnapshot(doc(db, 'advertisers', state.user.uid, 'walletTx', pending.paymentId), (snap) => {
        if (!snap.exists()) return;
        const d = snap.data();
        if (d.status !== 'paid') return;
        finish(() => {
            localStorage.removeItem(`sqAdPending:${state.adId}`);
            localStorage.removeItem(`sqAdStep:${state.adId}`);
            if (d.intentApplied === false) {
                showResult("Your payment landed as wallet credit, but we couldn't finish setting up the ad. Open the Budget tab and try again — it'll use your credit.", 'danger');
                return;
            }
            if (pending.type === 'topup') {
                showResult('Budget increased. Your ad keeps running.', 'success');
                setTimeout(() => window.location.reload(), 1000);
            } else {
                showResult("Submitted for review. We'll email you when it's approved.", 'success');
                setTimeout(() => { window.location.href = '/advertise/portal.html'; }, 1000);
            }
        });
    }, () => { /* permission/offline: the timeout below covers it */ });
    // If the webhook is unusually slow, stop waiting. We leave the pending in place
    // so a refresh re-attaches this watcher and finishes the job.
    setTimeout(() => finish(() => {
        showResult('Your payment is taking a moment to finish. Refresh in a few seconds.', 'info');
    }), 60000);
}

// Fallback for a pending stashed before the checkout carried a server-side intent
// (no paymentId): apply it from the client, retrying while the credit lands.
async function legacyResumePendingPayment(pending) {
    showResult('Finishing up your payment…', 'info');
    const run = () => (pending.type === 'topup'
        ? httpsCallable(functions, 'topUpAd')({ adId: state.adId, addCents: pending.addCents, newEndDateMillis: pending.newEndDateMillis || 0 })
        : httpsCallable(functions, 'fundAd')({ adId: state.adId, budgetCents: pending.budgetCents, startDateMillis: pending.startDateMillis || 0, endDateMillis: pending.endDateMillis || 0 }));
    for (let attempt = 0; attempt < 8; attempt += 1) {
        try {
            await run();
            localStorage.removeItem(`sqAdPending:${state.adId}`);
            localStorage.removeItem(`sqAdStep:${state.adId}`);
            if (pending.type === 'topup') {
                showResult('Budget increased. Your ad keeps running.', 'success');
                setTimeout(() => window.location.reload(), 1000);
            } else {
                showResult("Submitted for review. We'll email you when it's approved.", 'success');
                setTimeout(() => { window.location.href = '/advertise/portal.html'; }, 1000);
            }
            return;
        } catch (e) {
            if (e.message === 'INSUFFICIENT_BALANCE' && attempt < 7) {
                await new Promise((r) => setTimeout(r, 2000));
                continue;
            }
            localStorage.removeItem(`sqAdPending:${state.adId}`);
            showResult(e.message === 'INSUFFICIENT_BALANCE'
                ? 'Your payment is still clearing. Refresh in a few seconds to finish.'
                : (e.message || 'Could not finish applying your payment.'), 'danger');
            return;
        }
    }
}

// Sends the advertiser to Stripe to pay a shortfall, rounded up to the whole
// dollar (leaves at most a few cents of credit, above Stripe's $0.50 floor). The
// intent rides along so the webhook applies the money to the ad server-side; the
// returned paymentId is stashed so the return can watch it complete.
async function redirectToShortfallCheckout(shortfallCents, intent) {
    const amountCents = Math.max(50, Math.ceil(shortfallCents / 100) * 100);
    const res = await httpsCallable(functions, 'createAdFundsCheckout')({
        amountCents,
        adId: state.adId,
        intent,
        testMode: localStorage.getItem('sqAdTestMode') === '1',
    });
    const url = res.data && res.data.url;
    if (!url) throw new Error('No checkout URL returned.');
    const paymentId = res.data && res.data.paymentId;
    if (paymentId) {
        const pending = readPending() || {};
        pending.paymentId = paymentId;
        localStorage.setItem(`sqAdPending:${state.adId}`, JSON.stringify(pending));
    }
    window.location.href = url;
}

// Live wallet balance via a Firestore stream: the moment the webhook writes the
// new balanceCents, the budget/schedule step re-renders (no polling).
let balanceUnsub = null;
function watchBalance(uid) {
    if (balanceUnsub) return;
    balanceUnsub = onSnapshot(doc(db, 'advertisers', uid), (snap) => {
        state.balanceCents = snap.exists() ? (Number(snap.data().balanceCents) || 0) : 0;
        state.promoImpressionsUsed = snap.exists() ? (Number(snap.data().promoImpressionsUsed) || 0) : 0;
        if (state.mode === 'tabs') {
            fillBudgetFigures();
            if (state.activeTab === 'budget') { updateBudgetIncreaseSub(); updateBudgetIncrease(); }
            return;
        }
        if (document.getElementById('fund-budget')) updateFundImpressions();
        if (state.mode !== 'wizard') return;
        if (state.step === 3) updatePaySummary();
        else if (state.step === 4) updateSchedulePaynote();
    }, () => { /* permission/offline: leave last-known balance */ });
}

// Fills the performance numbers. Visibility is owned by the tab engine in tabs
// mode; in the wizard the panel stays hidden (there's nothing to show yet).
function updateStatsPanel() {
    const panel = document.getElementById('stats-panel');
    if (everFunded()) {
        const impressions = state.adDoc.impressions ?? 0;
        const uniqueViews = state.adDoc.uniqueViews ?? 0;
        const clicks = state.adDoc.clicks ?? 0;
        const dismissals = state.adDoc.dismissals ?? 0;
        document.getElementById('stat-impressions').textContent = impressions.toLocaleString();
        document.getElementById('stat-unique').textContent = uniqueViews.toLocaleString();
        document.getElementById('stat-clicks').textContent = clicks.toLocaleString();
        document.getElementById('stat-dismissals').textContent = dismissals.toLocaleString();
        document.getElementById('stat-ctr').textContent = impressions > 0
            ? `${((clicks / impressions) * 100).toFixed(1)}%`
            : '—';
    }
    if (state.mode !== 'tabs') panel.style.display = 'none';
}

// Fills the Spent/Budget pair, the spend progress bar, and the "views delivered /
// views the budget buys" line on both the Budget tab and the Performance summary.
function fillBudgetFigures() {
    if (!everFunded()) return;
    const budget = Number(state.adDoc.budgetCents) || 0;
    const spent = Math.min(budget, Number(state.adDoc.spentCents) || 0);
    const views = Number(state.adDoc.impressions) || 0;
    // Views so far plus what the unspent budget still buys at today's prices.
    const cap = views + impressionsForCents(budget - spent);
    const pct = budget > 0 ? Math.min(100, Math.round((spent / budget) * 100)) : 0;
    const viewsNote = `${views.toLocaleString()} / ${cap.toLocaleString()} views`;
    const set = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
    for (const prefix of ['budget', 'perf-budget']) {
        set(`${prefix}-spent`, formatMoney(spent));
        set(`${prefix}-total`, formatMoney(budget));
        set(`${prefix}-views-note`, viewsNote);
        const fill = document.getElementById(`${prefix}-bar-fill`);
        if (fill) fill.style.width = `${pct}%`;
    }
}

const ACTIVITY_LABELS = {
    created: 'Ad created',
    creativeUpdated: 'Creative updated',
    submitted: 'Submitted for review',
    approved: 'Approved',
    rejected: 'Changes requested',
    paused: 'Paused',
    resumed: 'Resumed',
    scheduleChanged: 'Schedule updated',
    budgetIncreased: 'Budget increased',
    audienceChanged: 'Audience updated',
    nowPublic: 'Went public',
    wentLive: 'Went live',
    ended: 'Campaign ended',
};

const FIELD_LABELS = {
    title: 'headline',
    body: 'body',
    url: 'click-through URL',
    imageUrl: 'image',
    videoUrl: 'video',
    companyName: 'company name',
};

function tsToDate(v) {
    if (!v) return null;
    return v.toDate ? v.toDate() : new Date(v);
}

function activityDetail(ev) {
    if (ev.type === 'creativeUpdated' && Array.isArray(ev.details?.fields)) {
        return `Updated ${ev.details.fields.map((f) => FIELD_LABELS[f] || f).join(', ')}.`;
    }
    if (ev.type === 'rejected' && ev.details?.note) {
        return `Note: ${ev.details.note}`;
    }
    if (ev.type === 'budgetIncreased' && ev.details) {
        return `Added ${formatMoney(Number(ev.details.addedCents) || 0)} — now ${formatMoney(Number(ev.details.to) || 0)}.`;
    }
    if (ev.type === 'audienceChanged') {
        const c = Array.isArray(ev.details?.countries) ? ev.details.countries : [];
        return c.length ? `Now targeting ${c.join(', ')}.` : 'Now targeting everywhere.';
    }
    return '';
}

// Renders the advertiser-visible activity timeline. Stored events come from
// ads/{id}/events (audience == 'advertiser'); "went live"/"ended" are derived
// from the ad's own dates rather than stored. Sorted newest-first client-side so
// no composite index is needed. Non-critical: any failure just hides the panel.
// Renders a date+time in the viewer's own locale and timezone (seconds included so
// a precise go-live reads exactly, e.g. "Jun 5, 2026, 3:35:21 PM").
function formatWhen(d) {
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

function formatDuration(ms) {
    if (ms == null || ms < 0) return '';
    const totalMin = Math.floor(ms / 60000);
    const d = Math.floor(totalMin / 1440);
    const h = Math.floor((totalMin % 1440) / 60);
    const m = totalMin % 60;
    if (d > 0) return `${d} day${d === 1 ? '' : 's'}${h ? `, ${h} hr${h === 1 ? '' : 's'}` : ''}`;
    if (h > 0) return `${h} hr${h === 1 ? '' : 's'}${m ? `, ${m} min` : ''}`;
    return `${m} min`;
}

// Cumulative time the ad has actually been live, summing live spans and excluding
// paused gaps. A span starts at go-live or a "resumed" event and ends at a "paused"
// event, the end date, or now (whichever comes first).
function computeLiveDuration(loggedEvents, goLive, now, endDate, status) {
    if (!goLive || status !== 'approved') return null;
    const points = [{ t: goLive, type: 'start' }];
    for (const e of loggedEvents) {
        if (!e.when) continue;
        if (e.type === 'resumed') points.push({ t: e.when, type: 'start' });
        if (e.type === 'paused') points.push({ t: e.when, type: 'stop' });
    }
    points.sort((a, b) => a.t - b.t);
    let total = 0;
    let liveSince = null;
    for (const p of points) {
        if (p.type === 'start' && liveSince === null) liveSince = p.t;
        else if (p.type === 'stop' && liveSince !== null) { total += p.t - liveSince; liveSince = null; }
    }
    if (liveSince !== null) {
        const endpoint = endDate && now > endDate ? endDate : now;
        total += Math.max(0, endpoint - liveSince);
    }
    return total;
}

async function renderActivityLog() {
    const panel = document.getElementById('activity-log');
    // The public demo doesn't expose the event log (its events are not readable).
    if (state.isDemo) { panel.style.display = 'none'; return; }
    if (state.mode === 'wizard') { panel.style.display = 'none'; return; }
    const list = document.getElementById('activity-list');
    const summaryEl = document.getElementById('live-summary');
    if (!state.adId) { panel.style.display = 'none'; return; }
    let loggedEvents = [];
    try {
        const snap = await getDocs(query(
            collection(db, 'ads', state.adId, 'events'),
            where('audience', '==', 'advertiser'),
        ));
        loggedEvents = snap.docs.map((d) => {
            const data = d.data();
            return { type: data.type, details: data.details || {}, when: tsToDate(data.at) };
        });
    } catch (e) {
        console.warn('activity log unavailable:', e.message);
        panel.style.display = 'none';
        return;
    }

    const now = new Date();
    // Prefer the recorded go-live instant; fall back to the scheduled start date.
    const goLive = tsToDate(state.adDoc?.wentLiveAt) || tsToDate(state.adDoc?.startDate);
    const end = tsToDate(state.adDoc?.endDate);

    const entries = [...loggedEvents];
    if (goLive && now >= goLive && state.adDoc?.status === 'approved') {
        entries.push({ type: 'wentLive', details: {}, when: goLive });
    }
    if (end && now > end) {
        entries.push({ type: 'ended', details: {}, when: end });
    }

    const ordered = entries.filter((e) => e.when).sort((a, b) => b.when - a.when);
    if (ordered.length === 0) { panel.style.display = 'none'; return; }

    if (summaryEl) {
        const liveMs = computeLiveDuration(loggedEvents, goLive, now, end, state.adDoc?.status);
        if (liveMs != null) {
            const stillLive = !(end && now > end) && state.adDoc?.active !== false;
            summaryEl.textContent = `Live for ${formatDuration(liveMs)}${stillLive ? ' and counting' : ''} · since ${formatWhen(goLive)}`;
            summaryEl.style.display = 'block';
        } else {
            summaryEl.style.display = 'none';
        }
    }

    list.innerHTML = ordered.map((e) => {
        const detail = activityDetail(e);
        return `
            <li class="activity-item">
                <div class="activity-item-label">${escapeHtml(ACTIVITY_LABELS[e.type] || e.type)}</div>
                ${detail ? `<div class="activity-item-detail">${escapeHtml(detail)}</div>` : ''}
                <div class="activity-item-date">${escapeHtml(formatWhen(e.when))}</div>
            </li>`;
    }).join('');
    panel.style.display = 'block';
}

// Fills missing calendar days (from the first day with data through today) with
// zeros so the line is continuous rather than jumping across gaps.
function buildDailySeries(days, boundaryKey) {
    const map = new Map(days.map((d) => [d.date, d]));
    const sorted = [...map.keys()].sort();
    if (sorted.length === 0) return [];
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    // Zero-fill up to the boundary (ad end for finished ads, today for running), but
    // never earlier than the last day that actually has data.
    const lastKey = boundaryKey && boundaryKey > last ? boundaryKey : last;
    const out = [];
    const cur = new Date(`${first}T00:00:00Z`);
    const end = new Date(`${lastKey}T00:00:00Z`);
    while (cur <= end) {
        const key = cur.toISOString().slice(0, 10);
        const d = map.get(key) || {};
        out.push({ date: key, impressions: d.impressions || 0, uniqueViews: d.uniqueViews || 0, clicks: d.clicks || 0 });
        cur.setUTCDate(cur.getUTCDate() + 1);
    }
    return out;
}

// Pairs paused -> resumed events into spans; an unclosed pause runs to now.
function pausedSpansFromEvents(events, now) {
    const sorted = events
        .filter((e) => (e.type === 'paused' || e.type === 'resumed') && e.when)
        .sort((a, b) => a.when - b.when);
    const spans = [];
    let pauseStart = null;
    for (const e of sorted) {
        if (e.type === 'paused' && pauseStart === null) pauseStart = e.when;
        else if (e.type === 'resumed' && pauseStart !== null) { spans.push({ from: pauseStart, to: e.when }); pauseStart = null; }
    }
    if (pauseStart !== null) spans.push({ from: pauseStart, to: now });
    return spans;
}

// Per-location views/clicks for the Performance tab, from ads/{id}/countries,
// /regions, and /areas. The country function orchestrates all three (and the CSV
// export); each manages its own visibility (hidden in the wizard / when empty).
// The last-rendered rows are kept so Export CSV can serialize them.
const lastGeoReport = { countries: [], regions: [], areas: [] };

async function renderCountryBreakdown() {
    const panel = document.getElementById('location-panel');
    if (state.mode === 'wizard' || !state.adId) { panel.style.display = 'none'; return; }
    let rows = [];
    try {
        const snap = await getDocs(collection(db, 'ads', state.adId, 'countries'));
        rows = snap.docs.map((d) => ({ code: d.id, impressions: d.data().impressions || 0, clicks: d.data().clicks || 0 }));
    } catch (e) {
        console.warn('country data unavailable:', e.message);
        panel.style.display = 'none';
        return;
    }
    panel.style.display = 'block';
    const note = document.getElementById('country-note');
    const table = document.getElementById('country-table');
    if (rows.length === 0) {
        note.textContent = 'Location views appear here as people see this ad.';
        note.style.display = 'block';
        table.style.display = 'none';
        lastGeoReport.countries = [];
    } else {
        note.style.display = 'none';
        table.style.display = 'table';
        rows.sort((a, b) => (b.impressions - a.impressions) || (b.clicks - a.clicks));
        document.getElementById('country-rows').innerHTML = rows.map((r) => `
            <tr><td>${escapeHtml(countryName(r.code))}</td><td>${r.impressions.toLocaleString()}</td><td>${r.clicks.toLocaleString()}</td></tr>
        `).join('');
        lastGeoReport.countries = rows.map((r) => ({ name: countryName(r.code), impressions: r.impressions, clicks: r.clicks }));
    }
    renderRegionBreakdown();
    renderAreaBreakdown();
}

// Per-state/region breakdown, from ads/{id}/regions (keyed by country-region, e.g.
// 'US-CA'). Shows a short note in its view when there's no regional data yet.
async function renderRegionBreakdown() {
    const note = document.getElementById('region-note');
    const table = document.getElementById('region-table');
    let rows = [];
    try {
        const snap = await getDocs(collection(db, 'ads', state.adId, 'regions'));
        rows = snap.docs.map((d) => ({ key: d.id, impressions: d.data().impressions || 0, clicks: d.data().clicks || 0 }));
    } catch (e) { rows = []; }
    if (rows.length === 0) {
        note.textContent = 'State and region views appear here as people see this ad.';
        note.style.display = 'block';
        table.style.display = 'none';
        lastGeoReport.regions = [];
        return;
    }
    note.style.display = 'none';
    table.style.display = 'table';
    rows.sort((a, b) => (b.impressions - a.impressions) || (b.clicks - a.clicks));
    const label = (key) => { const cc = regionCountryName(key); return cc ? `${regionName(key)}, ${cc}` : regionName(key); };
    document.getElementById('region-rows').innerHTML = rows.map((r) => `
        <tr><td>${escapeHtml(label(r.key))}</td><td>${r.impressions.toLocaleString()}</td><td>${r.clicks.toLocaleString()}</td></tr>
    `).join('');
    lastGeoReport.regions = rows.map((r) => ({ name: label(r.key), impressions: r.impressions, clicks: r.clicks }));
}

// Per-area breakdown, from ads/{id}/areas (one doc per targeted circle; the doc id
// encodes lat_lng_radiusKm and the doc carries a human label). Shows a note when empty.
async function renderAreaBreakdown() {
    const note = document.getElementById('area-note');
    const table = document.getElementById('area-table');
    let rows = [];
    try {
        const snap = await getDocs(collection(db, 'ads', state.adId, 'areas'));
        rows = snap.docs.map((d) => {
            const data = d.data();
            return { label: data.label || d.id, radius: d.id.split('_')[2] || '', impressions: data.impressions || 0, clicks: data.clicks || 0 };
        });
    } catch (e) { rows = []; }
    if (rows.length === 0) {
        note.textContent = 'Area views appear here when someone near one of your targeted areas sees this ad.';
        note.style.display = 'block';
        table.style.display = 'none';
        lastGeoReport.areas = [];
        return;
    }
    note.style.display = 'none';
    table.style.display = 'table';
    rows.sort((a, b) => (b.impressions - a.impressions) || (b.clicks - a.clicks));
    const name = (r) => r.radius ? `${(r.label || 'Area').split(',')[0]} (${r.radius} km)` : (r.label || 'Area');
    document.getElementById('area-rows').innerHTML = rows.map((r) => `
        <tr><td>${escapeHtml(name(r))}</td><td>${r.impressions.toLocaleString()}</td><td>${r.clicks.toLocaleString()}</td></tr>
    `).join('');
    lastGeoReport.areas = rows.map((r) => ({ name: name(r), impressions: r.impressions, clicks: r.clicks }));
}

// Export the three location breakdowns as one CSV (what Reach hands to buyers).
function exportGeoCsv() {
    const lines = [['Scope', 'Location', 'Views', 'Clicks']];
    lastGeoReport.countries.forEach((r) => lines.push(['Country', r.name, r.impressions, r.clicks]));
    lastGeoReport.regions.forEach((r) => lines.push(['State/region', r.name, r.impressions, r.clicks]));
    lastGeoReport.areas.forEach((r) => lines.push(['Area', r.name, r.impressions, r.clicks]));
    const csv = lines.map((row) => row.map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'squabbit-ad-locations.csv';
    a.click();
    URL.revokeObjectURL(url);
}
document.getElementById('export-geo-btn').addEventListener('click', exportGeoCsv);

// Segmented toggle: show one location view (country / region / area) at a time.
document.querySelectorAll('#geo-toggle .geo-seg').forEach((seg) => {
    seg.addEventListener('click', () => {
        document.querySelectorAll('#geo-toggle .geo-seg').forEach((s) => s.classList.toggle('is-active', s === seg));
        document.querySelectorAll('.geo-view').forEach((v) => { v.style.display = v.dataset.view === seg.dataset.view ? 'block' : 'none'; });
    });
});

async function renderAdGraph() {
    const panel = document.getElementById('graph-panel');
    if (state.mode === 'wizard') { panel.style.display = 'none'; return; }
    const note = document.getElementById('graph-note');
    const canvas = document.getElementById('ad-graph');
    if (!state.adId) { panel.style.display = 'none'; return; }
    let days = [];
    try {
        const snap = await getDocs(collection(db, 'ads', state.adId, 'days'));
        days = snap.docs.map((d) => ({ date: d.id, ...d.data() }));
    } catch (e) {
        console.warn('graph data unavailable:', e.message);
        panel.style.display = 'none';
        return;
    }
    panel.style.display = 'block';
    if (days.length === 0) {
        note.textContent = 'Daily breakdown appears here once viewers on the latest app version start seeing this ad. Your totals above are already accurate.';
        note.style.display = 'block';
        canvas.style.display = 'none';
        return;
    }
    note.style.display = 'none';
    canvas.style.display = 'block';

    const now = new Date();
    // How far to extend the daily axis: a finished ad stops on the day it ended
    // (completed, or a past scheduled end); a running ad runs to today. Either way
    // there's no empty tail past where the ad actually delivered.
    const completedAt = status() === 'completed' ? tsToDate(state.adDoc?.completedAt) : null;
    const schedEnd = tsToDate(state.adDoc?.endDate);
    const endedAt = completedAt || (schedEnd && schedEnd < now ? schedEnd : null);
    const boundaryKey = (endedAt || now).toISOString().slice(0, 10);
    const series = buildDailySeries(days, boundaryKey);
    const goLive = tsToDate(state.adDoc?.wentLiveAt) || tsToDate(state.adDoc?.startDate);
    const end = tsToDate(state.adDoc?.endDate);

    let events = [];
    // The public demo can't read the events subcollection (not whitelisted), so skip
    // the pause-marker query entirely rather than fire a guaranteed permission-denied.
    if (!state.isDemo) {
        try {
            const esnap = await getDocs(query(
                collection(db, 'ads', state.adId, 'events'),
                where('audience', '==', 'advertiser'),
            ));
            events = esnap.docs.map((d) => { const x = d.data(); return { type: x.type, when: tsToDate(x.at) }; });
        } catch (_) { /* markers are optional */ }
    }
    const pausedSpans = pausedSpansFromEvents(events, now);

    try {
        await renderAdChart(canvas, { series, goLive, endDate: end, pausedSpans, now });
    } catch (e) {
        console.warn('chart render failed:', e.message);
        note.textContent = 'Chart could not be loaded.';
        note.style.display = 'block';
        canvas.style.display = 'none';
    }
}

document.getElementById('refresh-stats-btn').addEventListener('click', async () => {
    if (!state.adId) return;
    const snap = await getDoc(doc(db, 'ads', state.adId));
    if (snap.exists()) {
        state.adDoc = snap.data();
        updateStatsPanel();
        fillBudgetFigures();
        renderCountryBreakdown();
    }
});

// ── Wizard navigation ─────────────────────────────────────────
function wizNext() {
    hideResult(); // clear any lingering error from the previous attempt
    if (state.step === 1) return creativeContinue();
    if (state.step === 2) return audienceContinue();
    // Step 3 (budget): load the shortfall if the wallet doesn't cover it, else continue.
    if (state.step === 3) {
        return document.getElementById('wiz-next').dataset.act === 'addfunds' ? wizAddFunds() : budgetContinue();
    }
    // Step 4 (schedule): the final submit (funds were added on the budget step).
    return payAndSubmit();
}

// Loads the budget shortfall onto the wallet (a plain top-up, no ad intent — the
// ad is funded from the wallet at the final submit once the schedule is set). On
// return the live balance flips the budget step's button to "Continue".
async function wizAddFunds() {
    const btn = document.getElementById('wiz-next');
    const amountCents = Number(btn.dataset.amount) || 100;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Opening secure checkout…';
    try {
        await saveDraftBudget();
        const res = await httpsCallable(functions, 'createAdFundsCheckout')({
            amountCents,
            adId: state.adId,
            testMode: localStorage.getItem('sqAdTestMode') === '1',
        });
        const url = res.data && res.data.url;
        if (!url) throw new Error('No checkout URL returned.');
        window.location.href = url;
    } catch (e) {
        fundingError(e.message || 'Could not start checkout.');
        btn.disabled = false;
        btn.textContent = label;
    }
}

function wizSecondary() {
    if (document.getElementById('wiz-secondary').dataset.act === 'back') {
        goToStep(state.step - 1);
        return;
    }
    saveDraftFromWizard();
}

async function saveDraftFromWizard() {
    if (!state.adId && !state.selectedImageFile && !state.selectedVideoFile) {
        showResult('Add an image or video before saving.', 'danger');
        return;
    }
    const ok = await saveDraft();
    if (ok) showResult('Saved. You can finish this later from your portal.', 'success');
}

function showEvaluating() {
    document.getElementById('editor-grid').style.display = 'none';
    document.getElementById('wizard-nav').style.display = 'none';
    document.getElementById('evaluating').style.display = 'flex';
}

function hideEvaluating() {
    document.getElementById('evaluating').style.display = 'none';
    document.getElementById('editor-grid').style.display = '';
    document.getElementById('wizard-nav').style.display = 'flex';
}

// Step 1 CTA → save the creative, surface the AI check, then advance. This is the
// deliberate "I'm done with my creative" path, so it still validates and shows why
// if the ad isn't approved. The stepper chips are the no-check way to roam the wizard
// and preview later steps before a creative exists; the same check is re-run as a
// backstop at submit for anyone who only used the chips (see payAndSubmit).
async function creativeContinue() {
    if (!urlEl.value.trim()) { showResult('Add a click-through URL before continuing.', 'danger'); return; }
    if (!state.adId && !state.selectedImageFile && !state.selectedVideoFile) { showResult('Add an image or video before continuing.', 'danger'); return; }
    const saved = await saveDraft();
    if (!saved) return;
    if (!state.adDoc.imageUrl) { showResult('Add an image before continuing.', 'danger'); return; }
    if (!(await ensureModerated())) return;
    goToStep(2);
}

// Runs the AI moderation for the current creative unless it's already cleared it (the
// server refuses to fund an unmoderated or rejected ad). Returns true when the ad is
// clear to submit; on a hard rejection it routes back to the Creative step and shows
// why. Skips the network call when the current creative already holds a passing verdict.
async function ensureModerated() {
    const ad = state.adDoc;
    const currentHash = await adCreativeHash(ad);
    const m = ad && ad.aiModeration;
    if (m && m.verdict !== 'reject' && ad.aiModeratedHash === currentHash) return true;
    showEvaluating();
    try {
        const res = await httpsCallable(functions, 'moderateAdSubmission')({ adId: state.adId });
        hideEvaluating();
        if (res.data && res.data.verdict === 'reject') {
            const reasons = (res.data.reasons || []).join(' ') || "It doesn't meet our advertising guidelines.";
            goToStep(1);
            showResult(`Not approved: ${reasons}`, 'danger');
            return false;
        }
        // Refresh so the hash/verdict the fund call checks are current.
        const snap = await getDoc(doc(db, 'ads', state.adId));
        state.adDoc = snap.data();
        return true;
    } catch (e) {
        hideEvaluating();
        goToStep(1);
        showResult(`Could not check your ad: ${e.message}`, 'danger');
        return false;
    }
}

// Step 2 → save the audience, advance to budget.
async function audienceContinue() {
    const scope = document.querySelector('input[name="audience-scope"]:checked');
    if (scope && scope.value === 'specific' && locationRuleCount() === 0) {
        showResult('Add at least one country, region, or area, or choose Everywhere.', 'danger');
        return;
    }
    const langScope = document.querySelector('input[name="language-scope"]:checked');
    if (langScope && langScope.value === 'specific' && state.targetLanguages.length === 0) {
        showResult('Pick at least one language, or choose Any language.', 'danger');
        return;
    }
    try {
        await updateDoc(doc(db, 'ads', state.adId), {
            targetCountries: state.targetCountries,
            targetStates: state.targetStates,
            targetLocations: state.targetLocations,
            targetLanguages: state.targetLanguages,
            targetAudience: state.targetAudience,
            lastUpdatedAt: serverTimestamp(),
        });
        const snap = await getDoc(doc(db, 'ads', state.adId));
        state.adDoc = snap.data();
    } catch (e) {
        showResult(`Could not save: ${e.message}`, 'danger');
        return;
    }
    goToStep(3);
}

// Step 4 → fund from balance (or re-commit an already-funded ad) and submit.
async function payAndSubmit() {
    hideResult();
    // Free navigation means someone can reach this step without a finished creative.
    // A creative (an image + a click-through URL) is required to submit — send them
    // back to the Creative step if it's missing.
    const hasImage = !!(state.adDoc && state.adDoc.imageUrl) || !!state.selectedImageFile;
    const hasUrl = !!urlEl.value.trim();
    if (!hasImage || !hasUrl) {
        goToStep(1);
        showResult('Add an image and a click-through URL on the Creative step before submitting.', 'danger');
        return;
    }
    // Persist any last creative edits, then make sure this exact creative has cleared
    // the AI check (the server requires it before funding).
    if (!(await saveDraft())) { goToStep(1); return; }
    if (!(await ensureModerated())) return;
    const next = document.getElementById('wiz-next');
    const alreadyFunded = !!(state.adDoc && Number(state.adDoc.budgetCents) > 0);
    let budgetCents = 0; let startDateMillis = 0; let endDateMillis = 0;
    if (!alreadyFunded) {
        const dollars = Math.floor(Number(document.getElementById('fund-budget').value));
        // The spend-limit field lives on the Budget step, so route them there to fix it
        // (they may have jumped straight to Schedule without setting one).
        if (!Number.isFinite(dollars) || dollars < 10) { goToStep(3); fundingError('Enter a spend limit of at least $10.'); return; }
        budgetCents = dollars * 100;
        const startCustom = document.querySelector('input[name="start-mode"]:checked')?.value === 'custom';
        const endCustom = document.querySelector('input[name="end-mode"]:checked')?.value === 'custom';
        const startVal = document.getElementById('fund-start').value;
        const endVal = document.getElementById('fund-end').value;
        if (startCustom && !startVal) { fundingError('Pick a start date, or choose "As soon as approved".'); return; }
        if (endCustom && !endVal) { fundingError('Pick an end date, or choose "When the budget is spent".'); return; }
        startDateMillis = startVal ? Date.parse(`${startVal}T00:00:00`) : 0;
        endDateMillis = endVal ? Date.parse(`${endVal}T23:59:59`) : 0;
        if (startDateMillis && endDateMillis && endDateMillis < startDateMillis) { fundingError('End date must be after the start date.'); return; }
    }
    // Re-entry guard: a second submit while the first is in flight would hit the
    // already-funded ad and error, so drop it.
    if (state.submitting) return;
    state.submitting = true;
    const label = next.textContent;
    next.disabled = true;
    next.textContent = 'Submitting…';
    try {
        if (alreadyFunded) {
            await httpsCallable(functions, 'resubmitAd')({ adId: state.adId });
        } else {
            await httpsCallable(functions, 'fundAd')({ adId: state.adId, budgetCents, startDateMillis, endDateMillis });
        }
        localStorage.removeItem(`sqAdStep:${state.adId}`);
        localStorage.removeItem(`sqAdPending:${state.adId}`);
        showResult("Submitted for review. We'll email you when it's approved.", 'success');
        setTimeout(() => { window.location.href = '/advertise/portal.html'; }, 900);
    } catch (e) {
        state.submitting = false;
        next.disabled = false;
        next.textContent = label;
        if (e.message === 'INSUFFICIENT_BALANCE') {
            // The wallet no longer covers it (rare — funds are added on the budget
            // step). Send them back there to top up the difference.
            goToStep(3);
            showResult('Your balance no longer covers this. Add funds on the budget step, then continue.', 'danger');
        } else if (e.message === 'This ad has already been submitted.' || e.message === 'This ad is not editable.') {
            // Stale view (e.g. re-submitted after a back-button) — the ad is already
            // in review. Refresh to show its real state instead of a dead-end error.
            localStorage.removeItem(`sqAdStep:${state.adId}`);
            showResult('This ad is already in review — refreshing to show its status.', 'success');
            setTimeout(() => window.location.reload(), 1200);
        } else {
            fundingError(e.message || 'Could not submit.');
        }
    }
}

document.getElementById('wiz-next').addEventListener('click', wizNext);
document.getElementById('wiz-secondary').addEventListener('click', wizSecondary);

// The stepper chips are jump-to-step controls: tap any step to preview what it
// collects, in any order, before you've finished (or even started) a creative.
document.querySelectorAll('#wizard-header .wstep').forEach((chip) => {
    const target = Number(chip.dataset.s);
    chip.setAttribute('role', 'button');
    chip.setAttribute('tabindex', '0');
    const jump = () => { if (state.mode === 'wizard' && target !== state.step) goToStep(target); };
    chip.addEventListener('click', jump);
    chip.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); jump(); }
    });
});

// Restored from the back-forward cache (e.g. Back after submitting, or Back from
// Stripe). The in-memory ad doc is stale — an ad submitted just before could now
// be pending — so reload to fetch fresh state rather than risk acting on stale
// data (which would surface a confusing "already submitted"). A reload resumes the
// saved wizard step / active tab, so nothing is lost.
window.addEventListener('pageshow', (e) => {
    if (!e.persisted || editorEl.style.display === 'none') return;
    window.location.reload();
});

// Sysadmin-only Stripe test-mode toggles, wherever a funding/increase flow can
// hit Stripe (the create wizard's budget step and the Budget tab). All share the
// one sqAdTestMode localStorage flag and stay in sync with each other.
(function initAdTestMode() {
    if (new URLSearchParams(window.location.search).get('demo')) return; // no sysadmin probe in the public demo
    const checks = Array.from(document.querySelectorAll('.js-test-mode-check'));
    if (checks.length === 0) return;
    const on = () => localStorage.getItem('sqAdTestMode') === '1';
    checks.forEach((c) => { c.checked = on(); });
    checks.forEach((c) => c.addEventListener('change', () => {
        localStorage.setItem('sqAdTestMode', c.checked ? '1' : '0');
        checks.forEach((o) => { if (o !== c) o.checked = c.checked; });
    }));
    httpsCallable(functions, 'verifySysAdmin')().then((r) => {
        if (r.data && r.data.isSysAdmin) {
            document.querySelectorAll('.js-test-mode-row, .js-internal-preview-row').forEach((row) => row.classList.remove('d-none'));
        }
    }).catch(() => { /* not a sysadmin / offline: leave hidden */ });
})();

// ── Tab saves (Creative / Audience / Schedule) ────────────────

// Sets the Schedule tab's toggles + date inputs from the saved ad so an existing
// custom start/end shows as "On a date", not the default "as soon as approved".
function prefillScheduleFromDoc() {
    const start = state.adDoc?.startDate?.toDate ? state.adDoc.startDate.toDate() : null;
    const end = state.adDoc?.endDate?.toDate ? state.adDoc.endDate.toDate() : null;
    const toInput = (d) => (d ? d.toISOString().slice(0, 10) : '');
    const setMode = (which, custom, val) => {
        document.querySelector(`input[name="${which}-mode"][value="${custom ? 'custom' : 'auto'}"]`).checked = true;
        document.getElementById(`${which}-date-wrap`).style.display = custom ? 'block' : 'none';
        document.getElementById(which === 'start' ? 'fund-start' : 'fund-end').value = custom ? val : '';
    };
    setMode('start', !!start, toInput(start));
    setMode('end', !!end, toInput(end));
}

// Creative changes are the only edit that needs re-review. On a live/pending/
// completed ad we stop it first (which the rules require before creative can be
// written), save, re-run the automated check, then resubmit for approval.
async function saveCreativeTab() {
    if (!urlEl.value.trim()) { showResult('Add a click-through URL before saving.', 'danger'); return; }
    const s = status();
    const mustStop = s === 'approved' || s === 'pending' || s === 'completed';
    if (mustStop && !confirm("Save creative changes? This stops the ad and sends it back for review — it won't run again until it's re-approved.")) return;
    const btn = document.getElementById('save-creative-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
        if (mustStop) {
            await httpsCallable(functions, 'stopAd')({ adId: state.adId });
            state.adDoc.status = 'draft';
        }
        const ok = await saveDraft();
        if (!ok) { btn.disabled = false; btn.textContent = 'Save creative changes'; return; }
        const res = await httpsCallable(functions, 'moderateAdSubmission')({ adId: state.adId });
        if (res.data && res.data.verdict === 'reject') {
            const reasons = (res.data.reasons || []).join(' ') || "It doesn't meet our advertising guidelines.";
            showResult(`Not approved: ${reasons}`, 'danger');
            renderCreativeActions();
            btn.disabled = false;
            btn.textContent = 'Save creative changes';
            return;
        }
        await httpsCallable(functions, 'resubmitAd')({ adId: state.adId });
        showResult("Saved. Your changes are back in review — we'll email you when they're approved.", 'success');
        setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
        showResult(e.message || 'Could not save your changes.', 'danger');
        btn.disabled = false;
        btn.textContent = 'Save creative changes';
    }
}

// Audience applies live — targeting isn't part of the moderated creative.
async function saveAudienceTab() {
    const scope = document.querySelector('input[name="audience-scope"]:checked');
    if (scope && scope.value === 'specific' && locationRuleCount() === 0) {
        showResult('Add at least one country, region, or area, or choose Everywhere.', 'danger');
        return;
    }
    const langScope = document.querySelector('input[name="language-scope"]:checked');
    if (langScope && langScope.value === 'specific' && state.targetLanguages.length === 0) {
        showResult('Pick at least one language, or choose Any language.', 'danger');
        return;
    }
    const btn = document.getElementById('save-audience-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
        await httpsCallable(functions, 'updateAdSettings')({ adId: state.adId, targetCountries: state.targetCountries, targetStates: state.targetStates, targetLocations: state.targetLocations, targetLanguages: state.targetLanguages, targetAudience: state.targetAudience });
        state.adDoc.targetCountries = [...state.targetCountries];
        state.adDoc.targetStates = [...state.targetStates];
        state.adDoc.targetLocations = state.targetLocations.map((a) => ({ ...a }));
        state.adDoc.targetLanguages = [...state.targetLanguages];
        state.adDoc.targetAudience = state.targetAudience;
        showResult('Audience updated.', 'success');
    } catch (e) {
        showResult(e.message || 'Could not save the audience.', 'danger');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Save audience';
    }
}

// Schedule applies live too.
async function saveScheduleTab() {
    const startCustom = document.querySelector('input[name="start-mode"]:checked')?.value === 'custom';
    const endCustom = document.querySelector('input[name="end-mode"]:checked')?.value === 'custom';
    const startVal = document.getElementById('fund-start').value;
    const endVal = document.getElementById('fund-end').value;
    if (startCustom && !startVal) { showResult('Pick a start date, or choose "As soon as approved".', 'danger'); return; }
    if (endCustom && !endVal) { showResult('Pick an end date, or choose "When the budget is spent".', 'danger'); return; }
    const startDateMillis = startCustom && startVal ? Date.parse(`${startVal}T00:00:00`) : 0;
    const endDateMillis = endCustom && endVal ? Date.parse(`${endVal}T23:59:59`) : 0;
    if (startDateMillis && endDateMillis && endDateMillis < startDateMillis) { showResult('End date must be after the start date.', 'danger'); return; }
    const btn = document.getElementById('save-schedule-btn');
    btn.disabled = true;
    btn.textContent = 'Saving…';
    try {
        await httpsCallable(functions, 'updateAdSettings')({ adId: state.adId, startDateMillis, endDateMillis });
        showResult('Schedule updated.', 'success');
    } catch (e) {
        showResult(e.message || 'Could not save the schedule.', 'danger');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Save schedule';
    }
}

document.getElementById('save-creative-btn').addEventListener('click', saveCreativeTab);
document.getElementById('creative-discard-btn').addEventListener('click', () => window.location.reload());
document.getElementById('save-audience-btn').addEventListener('click', saveAudienceTab);
document.getElementById('audience-discard-btn').addEventListener('click', () => window.location.reload());
document.getElementById('save-schedule-btn').addEventListener('click', saveScheduleTab);
document.getElementById('schedule-discard-btn').addEventListener('click', () => window.location.reload());

// Ends a running ad now: it stops serving and any unspent budget returns to the
// advertiser's available credit (they can restart later from the Budget tab).
async function endAdTab() {
    if (!confirm('End this ad now? It stops showing immediately, and any unspent budget returns to your available credit. You can start it again later from the Budget tab.')) return;
    const btn = document.getElementById('end-ad-btn');
    btn.disabled = true;
    btn.textContent = 'Ending…';
    try {
        await httpsCallable(functions, 'endAd')({ adId: state.adId });
        showResult('Ad ended. Any unspent budget is back in your available credit.', 'success');
        setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
        showResult(e.message || 'Could not end the ad.', 'danger');
        btn.disabled = false;
        btn.textContent = 'End this ad';
    }
}
document.getElementById('end-ad-btn').addEventListener('click', endAdTab);

// Pause stops delivery but keeps the budget; resume flips it back on. Neither
// re-reviews.
async function callAdControl(fn, btnId, workingText, okText) {
    const btn = document.getElementById(btnId);
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = workingText;
    try {
        await httpsCallable(functions, fn)({ adId: state.adId });
        showResult(okText, 'success');
        setTimeout(() => window.location.reload(), 1000);
    } catch (e) {
        showResult(e.message || 'Could not update the ad.', 'danger');
        btn.disabled = false;
        btn.textContent = label;
    }
}
document.getElementById('pause-ad-btn').addEventListener('click', () => callAdControl('pauseAd', 'pause-ad-btn', 'Pausing…', 'Ad paused. Resume it whenever you like.'));
document.getElementById('resume-ad-btn').addEventListener('click', () => callAdControl('resumeAd', 'resume-ad-btn', 'Resuming…', 'Ad resumed.'));

// ── Budget tab (increase an existing ad's total) ──────────────

// What the entered "amount to add" costs: draw from any unallocated wallet credit
// first, then charge the remainder rounded up to a whole dollar (matching
// redirectToShortfallCheckout). available = balance − committed, where committed
// mirrors the server's sum of unspent budget across the owner's live ads.
function budgetIncreaseQuote() {
    const budget = Number(state.adDoc?.budgetCents) || 0;
    const addCents = (Math.floor(Number(document.getElementById('budget-add-amount').value)) || 0) * 100;
    const newTotalCents = budget + addCents;
    const available = Math.max(0, (Number(state.balanceCents) || 0) - (Number(state.committedCents) || 0));
    const rawCost = Math.max(0, addCents - available);
    const chargeCents = rawCost > 0 ? Math.max(50, Math.ceil(rawCost / 100) * 100) : 0;
    return { budget, addCents, newTotalCents, available, chargeCents };
}

// Shows the unallocated wallet credit that will be applied first, visible before
// any amount is entered.
function updateBudgetAvailable() {
    const el = document.getElementById('budget-available');
    if (!el) return;
    const available = Math.max(0, (Number(state.balanceCents) || 0) - (Number(state.committedCents) || 0));
    el.innerHTML = available > 0
        ? `<span class="text-muted">You have</span> <strong>${formatMoney(available)}</strong> <span class="text-muted">in available credit — it's applied first.</span>`
        : '';
}

function updateBudgetIncrease() {
    updateBudgetAvailable();
    const q = budgetIncreaseQuote();
    const imprEl = document.getElementById('budget-increase-impressions');
    const btn = document.getElementById('budget-increase-btn');
    if (q.addCents <= 0) {
        imprEl.textContent = '';
        btn.textContent = 'Increase budget';
        return;
    }
    const unspent = Math.max(0, (Number(state.adDoc?.budgetCents) || 0) - (Number(state.adDoc?.spentCents) || 0));
    const views = `Buys ≈ ${addedImpressionsForCents(q.addCents, unspent).toLocaleString()} additional views ${priceNote(q.addCents, unspent)}`;
    const creditUsed = Math.min(Number(q.available) || 0, q.addCents);
    // When available credit covers all or part of it, say so — otherwise a $0.00
    // charge reads like something's broken.
    let note = '';
    if (q.chargeCents === 0) note = ` · ${formatMoney(creditUsed)} from your available credit — no charge`;
    else if (creditUsed > 0) note = ` · ${formatMoney(creditUsed)} from your available credit`;
    imprEl.textContent = views + note;
    // The charge lives on the button when there is one; when it's fully covered,
    // drop the "· $0.00" so it doesn't look empty.
    btn.textContent = q.chargeCents === 0 ? 'Increase budget' : `Increase budget · ${formatMoney(q.chargeCents)}`;
}

// Loads the owner's committed budget so the charge quote is accurate; re-renders
// the quote once known.
async function refreshCommitted() {
    if (!state.user) return;
    try {
        const snap = await getDocs(query(collection(db, 'ads'), where('ownerId', '==', state.user.uid)));
        let c = 0;
        snap.forEach((d) => {
            const a = d.data();
            if (a.status === 'pending' || a.status === 'approved') {
                c += Math.max(0, (Number(a.budgetCents) || 0) - (Number(a.spentCents) || 0));
            }
        });
        state.committedCents = c;
    } catch (_) { /* keep last known */ }
    if (state.activeTab === 'budget') updateBudgetIncrease();
    if (state.mode === 'wizard' && state.step === 3) updatePaySummary();
}

// The line under "Increase budget": the price it delivers at, or (when the end
// date has passed) a pointer to the Schedule tab, since budget alone can't
// restart an ad whose end date already passed.
function updateBudgetIncreaseSub() {
    const end = state.adDoc?.endDate?.toDate ? state.adDoc.endDate.toDate() : null;
    const endedByDate = end && new Date() > end;
    let price;
    if (fixedCpmCents() !== null) price = `It delivers at $${Math.round(fixedCpmCents() / 100)} per 1,000 views.`;
    else if (promoImpressionsLeft() > 0) price = `You have ${promoImpressionsLeft().toLocaleString()} views left at the $${PROMO_CPM_CENTS / 100} launch price, then it's $${CPM_CENTS / 100} per 1,000.`;
    else price = `It delivers at $${CPM_CENTS / 100} per 1,000 views.`;
    document.getElementById('budget-increase-sub').textContent = endedByDate
        ? "This ad's end date has passed — update it in the Schedule tab so it can run again, then add budget here."
        : `Add to the budget to keep this ad running longer. ${price}`;
}

function renderBudgetTab() {
    fillBudgetFigures();
    // The budget can only be increased on a running or finished ad (the server's
    // topUpAd guard); for other states, explain when it becomes available.
    const s = status();
    const canIncrease = !state.isAdminPreview && (s === 'approved' || s === 'completed');
    document.getElementById('budget-increase').style.display = canIncrease ? 'block' : 'none';
    const note = document.getElementById('budget-note');
    if (canIncrease) {
        note.style.display = 'none';
        updateBudgetIncreaseSub();
        updateBudgetIncrease();
        refreshCommitted();
    } else if (!state.isAdminPreview) {
        note.style.display = 'block';
        note.textContent = s === 'pending'
            ? 'You can increase the budget once this ad is approved.'
            : 'You can increase the budget once this ad is running.';
    } else {
        note.style.display = 'none';
    }
}

// Raises the total budget by the difference, drawing from available credit first
// and charging only the shortfall (via the pending-payment resume on return).
async function increaseBudget() {
    const err = document.getElementById('budget-error');
    err.classList.add('d-none');
    const addDollars = Math.floor(Number(document.getElementById('budget-add-amount').value));
    if (!Number.isFinite(addDollars) || addDollars < 10) {
        err.textContent = 'Enter at least $10 to add.';
        err.classList.remove('d-none');
        return;
    }
    const addCents = addDollars * 100;
    const btn = document.getElementById('budget-increase-btn');
    btn.disabled = true;
    btn.textContent = 'Applying…';
    try {
        await httpsCallable(functions, 'topUpAd')({ adId: state.adId, addCents, newEndDateMillis: 0 });
        showResult('Budget increased. Your ad keeps running.', 'success');
        setTimeout(() => window.location.reload(), 1000);
    } catch (e) {
        if (e.message === 'INSUFFICIENT_BALANCE') {
            const shortfall = (e.details && e.details.shortfallCents) || addCents;
            localStorage.setItem(`sqAdPending:${state.adId}`, JSON.stringify({ type: 'topup', addCents }));
            btn.textContent = 'Opening secure checkout…';
            try {
                await redirectToShortfallCheckout(shortfall, { kind: 'topup', adId: state.adId, addCents });
            } catch (e2) {
                err.textContent = e2.message || 'Could not start checkout.';
                err.classList.remove('d-none');
                btn.disabled = false;
                updateBudgetIncrease();
            }
        } else {
            err.textContent = e.message || 'Could not increase the budget.';
            err.classList.remove('d-none');
            btn.disabled = false;
            updateBudgetIncrease();
        }
    }
}

document.getElementById('budget-add-amount').addEventListener('input', updateBudgetIncrease);
document.getElementById('budget-increase-btn').addEventListener('click', increaseBudget);

// ── Budget step helpers ───────────────────────────────────────
function fundingError(msg) {
    showResult(msg, 'danger');
}

function updateFundImpressions() {
    const dollars = Math.floor(Number(document.getElementById('fund-budget').value)) || 0;
    if (dollars < 10) {
        document.getElementById('fund-impressions').textContent = '$10 minimum';
        return;
    }
    const impressions = impressionsForCents(dollars * 100);
    let text = `≈ ${impressions.toLocaleString()} impressions ${priceNote(dollars * 100)}.`;
    // How long that takes to deliver to the chosen audience, from the audience
    // estimate's monthly views for one ad. Omitted when the audience can't be sized.
    const estimate = currentAudienceEstimate();
    if (estimate && !estimate.onlyAreas && estimate.monthlyViews > 0) {
        const days = Math.max(1, Math.ceil(impressions / (estimate.monthlyViews / 30)));
        text += days > 90
            ? ' Your audience is too small to deliver that within 3 months, so consider widening it.'
            : ` That takes roughly ${days} day${days === 1 ? '' : 's'} to deliver to your audience.`;
    }
    document.getElementById('fund-impressions').textContent = text;
}

// Budget step CTA. If the wallet doesn't cover the budget, the button loads the
// shortfall ("Add $X" → Stripe); once covered by available credit it's "Continue".
// Paying is contained to this step — the schedule step just submits.
function updatePaySummary() {
    const box = document.getElementById('pay-summary');
    const budgetInput = document.getElementById('fund-budget');
    const next = document.getElementById('wiz-next');
    budgetInput.disabled = false;
    const dollars = Math.floor(Number(budgetInput.value)) || 0;
    const valid = dollars >= 10;
    next.disabled = !valid;
    if (!valid) { box.style.display = 'none'; next.dataset.act = 'continue'; next.textContent = 'Continue'; return; }
    const budgetCents = dollars * 100;
    const available = Math.max(0, (Number(state.balanceCents) || 0) - (Number(state.committedCents) || 0));
    const shortRaw = Math.max(0, budgetCents - available);
    const need = shortRaw > 0 ? Math.max(50, Math.ceil(shortRaw / 100) * 100) : 0;
    box.style.display = 'block';
    if (need > 0) {
        next.dataset.act = 'addfunds';
        next.dataset.amount = String(need);
        next.textContent = `Add ${formatMoney(need)}`;
        box.innerHTML = `<div class="payrow"><span>Budget</span><span>${formatMoney(budgetCents)}</span></div>
            ${available > 0 ? `<div class="payrow"><span>Available credit</span><span>− ${formatMoney(available)}</span></div>` : ''}
            <div class="payrow total"><span>To pay now</span><span>${formatMoney(need)}</span></div>
            <div class="paynote">Paid securely via Stripe. It's spent only as views deliver.</div>`;
    } else {
        next.dataset.act = 'continue';
        next.textContent = 'Continue';
        box.innerHTML = `<div class="payrow"><span>Budget</span><span>${formatMoney(budgetCents)}</span></div>
            <div class="payrow total"><span>Covered by your credit</span><span>${formatMoney(budgetCents)}</span></div>
            <div class="paynote">No charge — covered by your available credit.</div>`;
    }
}

document.getElementById('fund-budget').addEventListener('input', () => {
    updateFundImpressions();
    updatePaySummary();
});
// Persist the spend limit onto the ad doc (on blur/Enter) so it survives a reload
// or the add-funds trip through Stripe. Firestore is the source of truth here —
// populateForm reads it back from state.adDoc.draftBudgetCents.
document.getElementById('fund-budget').addEventListener('change', () => { saveDraftBudget(); });

// Write the current spend limit to the ad doc. No-ops for a not-yet-created ad or
// an already-funded one (its budget is locked). Best-effort: a failed write just
// means the amount isn't restored on the next load, which the user can re-enter.
async function saveDraftBudget() {
    if (!state.adId) return;
    if (state.adDoc && Number(state.adDoc.budgetCents) > 0) return;
    const dollars = Math.floor(Number(document.getElementById('fund-budget').value)) || 0;
    const cents = dollars >= 10 ? dollars * 100 : 0;
    if (Number(state.adDoc?.draftBudgetCents || 0) === cents) return;
    try {
        await updateDoc(doc(db, 'ads', state.adId), { draftBudgetCents: cents, lastUpdatedAt: serverTimestamp() });
        if (state.adDoc) state.adDoc.draftBudgetCents = cents;
    } catch (_) { /* non-fatal: amount just won't be restored next load */ }
}

// Step 3 (budget) → require a valid spend limit, then move to the schedule step.
function budgetContinue() {
    const dollars = Math.floor(Number(document.getElementById('fund-budget').value));
    if (!Number.isFinite(dollars) || dollars < 10) {
        showResult('Enter a spend limit of at least $10.', 'danger');
        return;
    }
    saveDraftBudget();
    goToStep(4);
}

// The schedule step is budget-free: payment is contained to the budget step, so
// there's nothing to show here.
function updateSchedulePaynote() {
    const note = document.getElementById('schedule-paynote');
    if (note) note.style.display = 'none';
}

async function deleteAd() {
    if (!state.adId || !state.adDoc) return;
    const s = status();
    if (s !== 'draft' && s !== 'rejected') {
        showResult('Only drafts and rejected ads can be deleted.', 'danger');
        return;
    }
    if (!confirm('Delete this ad? This cannot be undone.')) return;
    try {
        if (state.adDoc.imageUrl) {
            try {
                const oldPath = decodeURIComponent(new URL(state.adDoc.imageUrl).pathname.split('/o/')[1].split('?')[0]);
                await deleteObject(ref(storage, oldPath));
            } catch (_) { /* may not exist */ }
        }
        if (state.adDoc.videoUrl) {
            try {
                const oldPath = decodeURIComponent(new URL(state.adDoc.videoUrl).pathname.split('/o/')[1].split('?')[0]);
                await deleteObject(ref(storage, oldPath));
            } catch (_) { /* may not exist */ }
        }
        await deleteDoc(doc(db, 'ads', state.adId));
        window.location.href = '/advertise/portal.html';
    } catch (e) {
        showResult(`Could not delete: ${e.message}`, 'danger');
    }
}


let mediaImgObjUrl = null;
let mediaVidObjUrl = null;

// Renders the single Media control from state: empty dropzone, an image preview,
// or a video preview (with its auto/custom poster and a Change row). One video or
// one image at a time; choosing one clears the other.
function updateVideoStatus() {
    if (mediaImgObjUrl) { URL.revokeObjectURL(mediaImgObjUrl); mediaImgObjUrl = null; }
    if (mediaVidObjUrl) { URL.revokeObjectURL(mediaVidObjUrl); mediaVidObjUrl = null; }

    const hasNewImage = !!state.selectedImageFile;
    const hasNewVideo = !!state.selectedVideoFile;
    const existingImage = state.adDoc?.imageUrl && !state.removeMedia;
    const existingVideo = state.adDoc?.videoUrl && !state.removeVideo && !state.removeMedia;
    const isVideo = hasNewVideo || existingVideo;
    const hasAny = isVideo || hasNewImage || existingImage;

    if (!hasAny) {
        mediaEmptyEl.style.display = '';
        mediaFilledEl.style.display = 'none';
        return;
    }
    mediaEmptyEl.style.display = 'none';
    mediaFilledEl.style.display = '';
    // Shape the preview box to the ad's real (clamped) ratio and cover-crop the
    // media into it, so this preview matches exactly what shows in the feed.
    mediaPrevEl.style.aspectRatio = String(clampAspect(state.selectedAspect || state.adDoc?.aspectRatio || 16 / 9));

    if (isVideo) {
        // While a newly-selected video is transcoding, show the "processing"
        // placeholder; once it's done (or for an existing video) preview the real
        // normalized MP4 and its poster, exactly what viewers will see.
        const processing = state.videoProcessing;
        mediaProcessingEl.style.display = processing ? 'flex' : 'none';
        if (processing) {
            videoPreviewEl.style.display = 'none';
            videoPreviewEl.removeAttribute('src');
            imagePreviewEl.style.display = 'none';
            posterThumbEl.removeAttribute('src'); posterThumbEl.style.display = 'none';
            mediaPosterRowEl.style.display = 'none';
        } else {
            videoPreviewEl.src = state.processedVideo?.videoUrl || (existingVideo ? state.adDoc.videoUrl : '');
            videoPreviewEl.style.display = 'block';
            imagePreviewEl.style.display = 'none';
            const posterSrc = hasNewImage
                ? (mediaImgObjUrl = URL.createObjectURL(state.selectedImageFile))
                : (state.processedVideo?.posterUrl || (existingImage ? state.adDoc.imageUrl : ''));
            if (posterSrc) videoPreviewEl.poster = posterSrc; else videoPreviewEl.removeAttribute('poster');
            if (posterSrc) { posterThumbEl.src = posterSrc; posterThumbEl.style.display = ''; } else { posterThumbEl.removeAttribute('src'); posterThumbEl.style.display = 'none'; }
            videoPreviewEl.play?.().catch(() => {});
            mediaPosterRowEl.style.display = '';
        }
        mediaTypeEl.textContent = 'Video';
        mediaChipEl.textContent = 'Video';
        mediaChipEl.style.display = '';
        mediaNameEl.textContent = hasNewVideo ? state.selectedVideoFile.name : 'Current video';
    } else {
        mediaProcessingEl.style.display = 'none';
        mediaImgObjUrl = hasNewImage ? URL.createObjectURL(state.selectedImageFile) : null;
        imagePreviewEl.src = mediaImgObjUrl || state.adDoc.imageUrl;
        imagePreviewEl.style.display = 'block';
        videoPreviewEl.style.display = 'none';
        videoPreviewEl.removeAttribute('src');
        mediaTypeEl.textContent = 'Image';
        mediaChipEl.style.display = 'none';
        mediaNameEl.textContent = hasNewImage ? state.selectedImageFile.name : 'Current image';
        mediaPosterRowEl.style.display = 'none';
    }
}

// ── Country targeting picker ─────────────────────────────────
// state.targetCountries holds ISO alpha-2 codes; an empty list means worldwide.

function renderCountryChips() {
    countryChipsEl.innerHTML = state.targetCountries.map((code) => `
        <span class="country-chip">${escapeHtml(countryName(code))}
            <button type="button" data-code="${escapeHtml(code)}" aria-label="Remove ${escapeHtml(countryName(code))}">&times;</button>
        </span>`).join('');
    countryChipsEl.querySelectorAll('button[data-code]').forEach((btn) =>
        btn.addEventListener('click', () => toggleCountry(btn.dataset.code)));
    renderLocationSummary();
}

function renderCountryOptions() {
    const term = countrySearchEl.value.trim().toLowerCase();
    const matches = COUNTRIES.filter((c) =>
        c.name.toLowerCase().includes(term) || c.code.toLowerCase().includes(term));
    if (matches.length === 0) {
        countryOptionsEl.innerHTML = '<div class="country-option-empty">No countries match.</div>';
        return;
    }
    countryOptionsEl.innerHTML = matches.map((c) => {
        const selected = state.targetCountries.includes(c.code);
        return `<div class="country-option${selected ? ' is-selected' : ''}" data-code="${escapeHtml(c.code)}">
            <span class="country-check">${selected ? '&check;' : ''}</span>${escapeHtml(c.name)}
        </div>`;
    }).join('');
    countryOptionsEl.querySelectorAll('.country-option[data-code]').forEach((el) =>
        el.addEventListener('mousedown', (e) => { e.preventDefault(); toggleCountry(el.dataset.code); }));
}

function toggleCountry(code) {
    if (!state.editable) return;
    const i = state.targetCountries.indexOf(code);
    if (i >= 0) state.targetCountries.splice(i, 1);
    else state.targetCountries.push(code);
    renderCountryChips();
    if (countryOptionsEl.style.display !== 'none') renderCountryOptions();
}

function showCountryOptions() {
    if (!state.editable) return;
    renderCountryOptions();
    countryOptionsEl.style.display = 'block';
}

function hideCountryOptions() {
    countryOptionsEl.style.display = 'none';
}

countrySearchEl.addEventListener('focus', showCountryOptions);
countrySearchEl.addEventListener('input', renderCountryOptions);
countrySearchEl.addEventListener('blur', () => setTimeout(hideCountryOptions, 120));

// ── State / region targeting picker (mirrors the country picker over REGIONS) ──
// state.targetStates holds country-region keys like 'US-CA'; empty = none.
function renderRegionChips() {
    regionChipsEl.innerHTML = state.targetStates.map((key) => `
        <span class="country-chip">${escapeHtml(regionName(key))}
            <button type="button" data-key="${escapeHtml(key)}" aria-label="Remove ${escapeHtml(regionName(key))}">&times;</button>
        </span>`).join('');
    regionChipsEl.querySelectorAll('button[data-key]').forEach((btn) =>
        btn.addEventListener('click', () => toggleRegion(btn.dataset.key)));
    renderLocationSummary();
}

function renderRegionOptions() {
    const term = regionSearchEl.value.trim().toLowerCase();
    const matches = REGIONS.filter((r) =>
        r.name.toLowerCase().includes(term) || r.countryName.toLowerCase().includes(term)).slice(0, 80);
    if (matches.length === 0) {
        regionOptionsEl.innerHTML = '<div class="country-option-empty">No states or regions match.</div>';
        return;
    }
    regionOptionsEl.innerHTML = matches.map((r) => {
        const selected = state.targetStates.includes(r.key);
        return `<div class="country-option${selected ? ' is-selected' : ''}" data-key="${escapeHtml(r.key)}">
            <span class="country-check">${selected ? '&check;' : ''}</span>${escapeHtml(r.name)}
            <span class="opt-sub">${escapeHtml(r.countryName)}</span>
        </div>`;
    }).join('');
    regionOptionsEl.querySelectorAll('.country-option[data-key]').forEach((el) =>
        el.addEventListener('mousedown', (e) => { e.preventDefault(); toggleRegion(el.dataset.key); }));
}

function toggleRegion(key) {
    if (!state.editable) return;
    const i = state.targetStates.indexOf(key);
    if (i >= 0) state.targetStates.splice(i, 1);
    else state.targetStates.push(key);
    renderRegionChips();
    if (regionOptionsEl.style.display !== 'none') renderRegionOptions();
}

regionSearchEl.addEventListener('focus', () => { if (!state.editable) return; renderRegionOptions(); regionOptionsEl.style.display = 'block'; });
regionSearchEl.addEventListener('input', renderRegionOptions);
regionSearchEl.addEventListener('blur', () => setTimeout(() => { regionOptionsEl.style.display = 'none'; }, 120));

// ── Area targeting (type a place via Google Places + a radius) ──────────────
// state.targetLocations holds { label, lat, lng, radiusKm }; empty = none.
const MIN_AREA_RADIUS_KM = 25;
let pendingPlace = null; // a place the advertiser picked but hasn't added yet

function renderAreaRows() {
    areaListEl.innerHTML = state.targetLocations.map((a, i) => {
        const name = (a.label || 'Area').split(',')[0] || a.label || 'Area';
        const km = Math.round(Number(a.radiusKm) || MIN_AREA_RADIUS_KM);
        return `<span class="country-chip">${escapeHtml(name)} &middot; ${km} km
            <button type="button" data-i="${i}" aria-label="Remove ${escapeHtml(name)}">&times;</button></span>`;
    }).join('');
    areaListEl.querySelectorAll('button[data-i]').forEach((btn) =>
        btn.addEventListener('click', () => {
            if (!state.editable) return;
            state.targetLocations.splice(Number(btn.dataset.i), 1);
            renderAreaRows();
        }));
    renderLocationSummary();
}

function addPendingArea() {
    if (!state.editable || !pendingPlace) return;
    const unit = areaRadiusUnitEl.value;
    let radiusKm = unit === 'mi' ? Number(areaRadiusEl.value) * 1.60934 : Number(areaRadiusEl.value);
    if (!(radiusKm >= MIN_AREA_RADIUS_KM)) radiusKm = MIN_AREA_RADIUS_KM;
    state.targetLocations.push({ label: pendingPlace.label, lat: pendingPlace.lat, lng: pendingPlace.lng, radiusKm: Math.round(radiusKm) });
    pendingPlace = null;
    areaAddBtn.disabled = true;
    renderAreaRows();
    mountPlaceAutocomplete(); // reset the search field for the next area
}

areaAddBtn.addEventListener('click', addPendingArea);

// Google Places (New) autocomplete. The classic Autocomplete widget is closed to new
// API keys (since March 2025), so this uses PlaceAutocompleteElement from Places API
// (New). Degrades gracefully (the area search just doesn't appear) if it can't load.
let PlaceAutocompleteCtor = null;

function mountPlaceAutocomplete() {
    if (!PlaceAutocompleteCtor || !placeAutocompleteWrapEl) return;
    placeAutocompleteWrapEl.innerHTML = '';
    pendingPlace = null;
    areaAddBtn.disabled = true;
    const el = new PlaceAutocompleteCtor();
    placeAutocompleteWrapEl.appendChild(el);
    el.addEventListener('gmp-select', async (event) => {
        try {
            const place = event.placePrediction.toPlace();
            await place.fetchFields({ fields: ['location', 'displayName', 'formattedAddress'] });
            const loc = place.location;
            const lat = typeof loc.lat === 'function' ? loc.lat() : loc.lat;
            const lng = typeof loc.lng === 'function' ? loc.lng() : loc.lng;
            if (typeof lat !== 'number' || typeof lng !== 'number') return;
            pendingPlace = { label: place.displayName || place.formattedAddress || 'Area', lat, lng };
            areaAddBtn.disabled = !state.editable;
        } catch (e) {
            console.warn('place lookup failed:', e && e.message);
        }
    });
}

async function initPlaceAutocomplete() {
    try {
        await window.gmapsReady;
        const places = await google.maps.importLibrary('places');
        PlaceAutocompleteCtor = places.PlaceAutocompleteElement;
        mountPlaceAutocomplete();
    } catch (e) {
        console.warn('Places autocomplete unavailable:', e && e.message);
    }
}
initPlaceAutocomplete();

// How many location rules are set across all three types (0 = worldwide).
function locationRuleCount() {
    return state.targetCountries.length + state.targetStates.length + state.targetLocations.length;
}

function renderLocationSummary() {
    renderAudienceEstimate();
    const el = document.getElementById('location-summary');
    if (!el) return;
    const scope = document.querySelector('input[name="audience-scope"]:checked');
    if (!scope || scope.value !== 'specific') { el.textContent = ''; return; }
    const n = locationRuleCount();
    el.textContent = n === 0
        ? 'Add at least one country, region, or area, or switch back to Everywhere.'
        : `Your ad reaches viewers who match any of your ${n} location rule${n === 1 ? '' : 's'}.`;
}

// Everywhere vs Specific-locations choice. Toggling to Everywhere clears all three
// rule lists (no rules = worldwide); Specific reveals the picker.
function setAudienceScope(scope) {
    document.getElementById('location-picker-wrap').style.display = scope === 'specific' ? 'block' : 'none';
    if (scope === 'all') {
        state.targetCountries = [];
        state.targetStates = [];
        state.targetLocations = [];
        renderCountryChips();
        renderRegionChips();
        renderAreaRows();
    }
    renderLocationSummary();
}

// Sets the radio + picker visibility from current state, without clearing.
function syncAudienceScope() {
    const scope = locationRuleCount() > 0 ? 'specific' : 'all';
    const radio = document.querySelector(`input[name="audience-scope"][value="${scope}"]`);
    if (radio) radio.checked = true;
    document.getElementById('location-picker-wrap').style.display = scope === 'specific' ? 'block' : 'none';
    renderLocationSummary();
}

document.querySelectorAll('input[name="audience-scope"]').forEach((r) =>
    r.addEventListener('change', () => { if (r.checked && state.editable) setAudienceScope(r.value); }));

// ── Language targeting ────────────────────────────────────────
// A small fixed set (the app's supported languages), so a toggle grid rather than
// a search box. state.targetLanguages holds locale codes; empty = all languages.

function renderLangGrid() {
    langGridEl.innerHTML = LANGUAGES.map((l) => {
        const selected = state.targetLanguages.includes(l.code);
        return `<button type="button" class="lang-pill${selected ? ' is-selected' : ''}" data-code="${escapeHtml(l.code)}" aria-pressed="${selected}">${escapeHtml(l.name)}</button>`;
    }).join('');
    langGridEl.querySelectorAll('.lang-pill[data-code]').forEach((btn) =>
        btn.addEventListener('click', () => toggleLanguage(btn.dataset.code)));
    renderAudienceEstimate();
}

function toggleLanguage(code) {
    if (!state.editable) return;
    const i = state.targetLanguages.indexOf(code);
    if (i >= 0) state.targetLanguages.splice(i, 1);
    else state.targetLanguages.push(code);
    renderLangGrid();
}

// Any language vs Specific-languages choice. Toggling to Any clears the list
// (empty list = all languages); Specific reveals the picker.
function setLanguageScope(scope) {
    document.getElementById('language-picker-wrap').style.display = scope === 'specific' ? 'block' : 'none';
    if (scope === 'all') {
        state.targetLanguages = [];
        renderLangGrid();
    }
}

// Sets the radio + picker visibility from current state, without clearing.
function syncLanguageScope() {
    const scope = state.targetLanguages.length > 0 ? 'specific' : 'all';
    const radio = document.querySelector(`input[name="language-scope"][value="${scope}"]`);
    if (radio) radio.checked = true;
    document.getElementById('language-picker-wrap').style.display = scope === 'specific' ? 'block' : 'none';
}

document.querySelectorAll('input[name="language-scope"]').forEach((r) =>
    r.addEventListener('change', () => { if (r.checked && state.editable) setLanguageScope(r.value); }));

// Refresh the budget/views displays that depend on this ad's pricing once the ad
// doc has loaded. The launch allowance itself streams in via watchBalance().
function resolveAdCpm() {
    try { fillBudgetFigures(); } catch (_) { /* not on a funded tab */ }
    if (document.getElementById('fund-budget')) updateFundImpressions();
}

// Show the real per-user daily frequency cap (configs/squabbitConfig.maxAdViewsPerDay,
// default 2 — mirrors getMaxAdViewsPerDay on the server). Best-effort; leaves the
// default in the markup if the read fails.
async function loadFrequencyCap() {
    try {
        const snap = await getDoc(doc(db, 'configs', 'squabbitConfig'));
        const v = snap.exists() ? snap.data().maxAdViewsPerDay : undefined;
        const cap = typeof v === 'number' && v > 0 ? v : 2;
        const el = document.getElementById('freq-cap-count');
        if (el) el.textContent = String(cap);
    } catch (_) { /* keep the default shown in the markup */ }
}
loadFrequencyCap();

// Everyone / Organizers only / Players only. Organizer = has ever run an event.
function syncAudienceType() {
    const value = ['all', 'organizers', 'players'].includes(state.targetAudience) ? state.targetAudience : 'all';
    const radio = document.querySelector(`input[name="audience-type"][value="${value}"]`);
    if (radio) radio.checked = true;
    renderAudienceEstimate();
}

document.querySelectorAll('input[name="audience-type"]').forEach((r) =>
    r.addEventListener('change', () => {
        if (r.checked && state.editable) state.targetAudience = r.value;
        renderAudienceEstimate();
    }));

// ── Audience estimate ─────────────────────────────────────────
// Weekly golfer counts by country/region/language (configs/adAudienceStats),
// summed against the current targeting. Loaded once; the panel stays hidden if
// the stats aren't there. (audienceStats is declared up top beside `state`.)
async function loadAudienceStats() {
    try {
        const snap = await getDoc(doc(db, 'configs', 'adAudienceStats'));
        audienceStats = snap.exists() ? snap.data() : null;
    } catch (_) { audienceStats = null; }
    renderAudienceEstimate();
    if (document.getElementById('fund-budget')) updateFundImpressions();
}
loadAudienceStats();

function currentAudienceEstimate() {
    return estimateAudience(audienceStats, {
        countries: state.targetCountries,
        states: state.targetStates,
        areas: state.targetLocations,
        languages: state.targetLanguages,
        audience: state.targetAudience,
    });
}

function renderAudienceEstimate() {
    const panel = document.getElementById('audience-estimate');
    if (!panel) return;
    const estimate = currentAudienceEstimate();
    if (!estimate) { panel.hidden = true; return; }
    panel.hidden = false;

    const notes = [];
    const sized = document.getElementById('ae-sized');
    if (estimate.onlyAreas) {
        sized.hidden = true;
        document.getElementById('ae-share').textContent = '';
        notes.push("We can't size areas yet. Add a country or state to see an estimate.");
    } else {
        sized.hidden = false;
        const share = estimate.totalUsers > 0 ? estimate.users / estimate.totalUsers : 0;
        const percent = Math.round(share * 100);
        document.getElementById('ae-users').textContent = estimate.users < 10 ? 'Fewer than 10' : roundEstimate(estimate.users);
        document.getElementById('ae-share').textContent = share >= 0.995 ? 'All Squabbit golfers'
            : percent < 1 ? 'Under 1% of Squabbit golfers' : `${percent}% of Squabbit golfers`;
        // Keep a sliver visible for tiny audiences so the bar never reads as empty.
        document.getElementById('ae-fill').style.width = `${Math.max(share > 0 ? 1.5 : 0, Math.min(100, share * 100))}%`;
        document.getElementById('ae-views').textContent = estimate.users >= 10
            ? `About ${roundEstimate(estimate.monthlyViews)} views of your ad a month.`
            : 'Too few golfers here right now for steady delivery.';
        if (estimate.areasExcluded) notes.push("Your areas aren't counted, so your real audience is a little larger.");
    }
    if (state.targetLanguages.length > 0) {
        notes.push(state.targetStates.length > 0
            ? 'Language is based on each golfer’s phone language, and states use their country’s language mix, so this is approximate.'
            : 'Language is based on each golfer’s phone language, so this is approximate.');
    }
    if (estimate.audienceSplitApplied) {
        notes.push(`${state.targetAudience === 'organizers' ? 'Organizers' : 'Players'} are estimated from the share of golfers who've recently run an event.`);
    } else if (state.targetAudience === 'organizers' || state.targetAudience === 'players') {
        notes.push(`${state.targetAudience === 'organizers' ? 'Organizers only' : 'Players only'} shows your ad to a subset of these golfers.`);
    }
    const takenAt = audienceStats?.updatedAt?.toDate ? audienceStats.updatedAt.toDate() : null;
    const season = seasonNote(takenAt ? takenAt.getMonth() : null);
    if (season) notes.push(season);
    document.getElementById('ae-note').textContent = notes.join(' ');
}

// Schedule step: start/end each default to automatic (as-soon-as-approved /
// until-budget-spent). "On a date" reveals a date picker; switching back to the
// automatic option hides and clears it so no stray date is submitted.
function setDateMode(which, mode) {
    const inputId = which === 'start' ? 'fund-start' : 'fund-end';
    document.getElementById(`${which}-date-wrap`).style.display = mode === 'custom' ? 'block' : 'none';
    if (mode === 'auto') document.getElementById(inputId).value = '';
}
['start', 'end'].forEach((which) => {
    document.querySelectorAll(`input[name="${which}-mode"]`).forEach((r) =>
        r.addEventListener('change', () => { if (r.checked && state.editable) setDateMode(which, r.value); }));
});

// ── Per-field show/hide toggles ───────────────────────────────
// Company name / headline / body are optional. Hiding one omits it from the
// preview (no placeholder) and saves it empty, so the preview matches the
// published ad. The typed value stays in the (dimmed) input in case they toggle
// it back on before saving.

const FIELD_INPUTS = { companyName: companyEl, title: titleEl, body: bodyEl };
const FIELD_NAMES = { companyName: 'company name', title: 'headline', body: 'body' };

function applyFieldToggle(field) {
    const hidden = state.fieldHidden[field];
    const input = FIELD_INPUTS[field];
    const btn = document.querySelector(`.field-toggle[data-field="${field}"]`);
    if (btn) {
        btn.innerHTML = hidden ? EYE_OFF_ICON : EYE_ICON;
        btn.classList.toggle('is-off', hidden);
        btn.setAttribute('aria-pressed', hidden ? 'false' : 'true');
        btn.title = hidden ? 'Show in preview' : 'Hide in preview';
        btn.setAttribute('aria-label', `${hidden ? 'Show' : 'Hide'} ${FIELD_NAMES[field]} in preview`);
    }
    if (input) {
        input.classList.toggle('field-input-hidden', hidden);
        input.disabled = hidden;
    }
}

function toggleField(field) {
    if (!state.editable) return;
    state.fieldHidden[field] = !state.fieldHidden[field];
    applyFieldToggle(field);
    updatePreview();
}

// Value for a creative field, honoring its hide toggle (hidden => saved empty).
function fieldValue(field, el) {
    return state.fieldHidden[field] ? '' : el.value.trim();
}

document.querySelectorAll('.field-toggle').forEach((btn) =>
    btn.addEventListener('click', () => toggleField(btn.dataset.field)));

function updatePreview() {
    // While the selected video is transcoding, the mock shows a "processing"
    // placeholder; once done it plays the real normalized MP4.
    const videoProcessing = !!(state.selectedVideoFile && state.videoProcessing);
    const newVideoUrl = state.processedVideo?.videoUrl || '';
    // Preview at the same ratio the feed will use: the new video's ratio, else
    // the saved one, else 16:9.
    const previewAspect = state.selectedVideoFile
        ? (state.selectedAspect || 16 / 9)
        : (state.removeVideo ? 16 / 9 : (state.adDoc?.aspectRatio || 16 / 9));
    renderPreview(previewTarget, {
        companyName: companyEl.value,
        title: titleEl.value,
        body: bodyEl.value,
        url: urlEl.value,
        hiddenCompany: state.fieldHidden.companyName,
        hiddenTitle: state.fieldHidden.title,
        hiddenBody: state.fieldHidden.body,
        imageUrl: state.selectedImageFile ? URL.createObjectURL(state.selectedImageFile) : (state.processedVideo?.posterUrl || state.adDoc?.imageUrl || ''),
        videoUrl: videoProcessing ? '' : (state.selectedVideoFile ? newVideoUrl : (state.removeVideo ? '' : (state.adDoc?.videoUrl || ''))),
        aspectRatio: previewAspect,
        videoProcessing,
    });
}

companyEl.addEventListener('input', updatePreview);
titleEl.addEventListener('input', updatePreview);
bodyEl.addEventListener('input', updatePreview);
urlEl.addEventListener('input', updatePreview);

// One media control. Choosing (or Replacing) accepts an image or a video and we
// branch on the file type, so switching between the two is a single click, no need
// to remove first. An image makes it an image ad; a video makes it a video ad.
function isImageFile(file) {
    if (file.type) return file.type.startsWith('image/');
    return /\.(jpe?g|png|gif|webp|heic|heif|avif|bmp)$/i.test(file.name || '');
}

mediaEl.addEventListener('change', (e) => {
    const file = e.target.files[0] || null;
    e.target.value = ''; // reset so the same file can be re-picked
    if (!file) return;
    if (isImageFile(file)) handleImageSelected(file);
    else handleVideoSelected(file);
});

async function handleImageSelected(file) {
    state.videoGeneration += 1; // cancel any in-flight video transcode
    state.selectedImageFile = file;
    state.selectedVideoFile = null;
    state.processedVideo = null;
    state.videoProcessing = false;
    state.removeVideo = true;
    state.removeMedia = false;
    state.selectedAspect = await readImageAspect(file);
    updateVideoStatus();
    updatePreview();
}

// "Change poster" on a video ad: swaps just the still, keeps the video.
posterEl.addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    state.selectedImageFile = file;
    updateVideoStatus();
    updatePreview();
});

// Reads a video file's duration by loading its metadata. Resolves seconds, or
// rejects if the browser can't decode it (wrong codec / not really an MP4).
function readVideoDuration(file) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(file);
        const probe = document.createElement('video');
        probe.preload = 'metadata';
        probe.onloadedmetadata = () => { URL.revokeObjectURL(url); resolve(probe.duration); };
        probe.onerror = () => { URL.revokeObjectURL(url); reject(new Error('unreadable')); };
        probe.src = url;
    });
}

// Reads an image's width/height and returns its clamped card ratio, or null.
function readImageAspect(file) {
    return new Promise((resolve) => {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            URL.revokeObjectURL(url);
            resolve(img.naturalWidth > 0 && img.naturalHeight > 0 ? clampAspect(img.naturalWidth / img.naturalHeight) : null);
        };
        img.onerror = () => { URL.revokeObjectURL(url); resolve(null); };
        img.src = url;
    });
}

// Validates size and duration. Any common video is accepted; the server
// transcodes it to a known-good MP4 on save, so we no longer require MP4 here.
// Returns an error message string, or '' when the file is acceptable.
async function validateVideoFile(file) {
    if (file.type && !file.type.startsWith('video/')) {
        return 'Please choose a video file.';
    }
    if (file.size >= MAX_VIDEO_BYTES) {
        return `Video must be under 25 MB (selected ${(file.size / 1048576).toFixed(1)} MB).`;
    }
    // Duration is a best-effort check in the browser (works for MP4/WebM). A .mov
    // the browser can't decode reads as unreadable; rather than block a valid file
    // we let the server enforce the 30s cap after upload.
    let duration = null;
    try {
        duration = await readVideoDuration(file);
    } catch (_) {
        duration = null;
    }
    if (duration && duration > MAX_VIDEO_SECONDS + 0.5) {
        return `Video must be ${MAX_VIDEO_SECONDS} seconds or less (selected ${duration.toFixed(0)}s).`;
    }
    return '';
}

async function handleVideoSelected(file) {
    // Each pick gets a generation; only the latest may mutate state or clear the
    // processing flag, so a slow earlier transcode that resolves after a newer pick
    // (or a remove) can't clobber the result or leave the UI stuck "optimizing".
    const generation = ++state.videoGeneration;
    const error = await validateVideoFile(file);
    if (state.videoGeneration !== generation) return;
    if (error) {
        showResult(error, 'danger');
        state.selectedVideoFile = null;
        state.selectedAspect = null;
        state.processedVideo = null;
        state.videoProcessing = false;
        updateVideoStatus();
        return;
    }
    state.selectedVideoFile = file;
    state.selectedImageFile = null; // switching to video drops any pending image
    state.removeVideo = false;
    state.removeMedia = false;
    // Transcode immediately (not at save) so the preview shows exactly what
    // viewers will see: the normalized MP4, its generated poster, and its real
    // card ratio. The "optimizing" placeholder covers the wait.
    state.processedVideo = null;
    state.selectedAspect = null;
    state.videoProcessing = true;
    updateVideoStatus();
    updatePreview();
    try {
        const processed = await processSelectedVideo(ensureDraftId());
        if (state.videoGeneration !== generation) return; // superseded by a newer pick/remove
        state.processedVideo = processed;
        state.selectedAspect = processed.aspectRatio ?? null;
    } catch (err) {
        if (state.videoGeneration !== generation) return;
        showResult(`Couldn't process that video: ${err.message}`, 'danger');
        state.selectedVideoFile = null;
        state.selectedAspect = null;
        state.processedVideo = null;
    } finally {
        if (state.videoGeneration === generation) {
            state.videoProcessing = false;
            updateVideoStatus();
            updatePreview();
        }
    }
}

// Remove clears the whole media (image and/or video) back to the empty state.
videoRemoveBtn.addEventListener('click', () => {
    state.videoGeneration += 1; // invalidate any in-flight transcode
    state.selectedImageFile = null;
    state.selectedVideoFile = null;
    state.processedVideo = null;
    state.videoProcessing = false;
    state.removeVideo = true;
    state.removeMedia = true;
    state.selectedAspect = null;
    mediaEl.value = '';
    posterEl.value = '';
    updateVideoStatus();
    updatePreview();
});

async function resizeImage(file) {
    return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
            const maxWidth = 1500;
            let { width, height } = img;
            if (width > maxWidth) {
                height = Math.round(height * maxWidth / width);
                width = maxWidth;
            }
            const canvas = document.createElement('canvas');
            canvas.width = width;
            canvas.height = height;
            canvas.getContext('2d').drawImage(img, 0, 0, width, height);
            canvas.toBlob(resolve, 'image/jpeg', 0.6);
        };
        img.src = URL.createObjectURL(file);
    });
}

async function uploadImageIfChanged(id) {
    if (!state.selectedImageFile) return state.adDoc?.imageUrl || '';
    const isGif = state.selectedImageFile.type === 'image/gif';
    const blob = isGif ? state.selectedImageFile : await resizeImage(state.selectedImageFile);
    const contentType = isGif ? 'image/gif' : 'image/jpeg';
    const path = `ads/${id}`;
    const storageRef = ref(storage, path);
    await uploadBytes(storageRef, blob, { contentType });
    return await getDownloadURL(storageRef);
}

// A newly-selected video is handled by processSelectedVideo (server transcode).
// This only covers the no-new-video cases: clear the stored video when the media
// was removed, otherwise keep whatever's already on the ad.
async function uploadVideoIfChanged() {
    if (state.removeVideo && state.adDoc?.videoUrl) {
        try {
            const oldPath = decodeURIComponent(new URL(state.adDoc.videoUrl).pathname.split('/o/')[1].split('?')[0]);
            await deleteObject(ref(storage, oldPath));
        } catch (_) { /* may not exist */ }
        return '';
    }
    return state.adDoc?.videoUrl || '';
}

// A stable storage id for this ad, minted before a brand-new ad's doc exists so a
// video can be processed the moment it's selected. saveDraft reuses the same id
// when it creates the doc, so the stored video/poster paths line up.
function ensureDraftId() {
    if (state.adId) return state.adId;
    if (!state.draftId) state.draftId = crypto.randomUUID();
    return state.draftId;
}

// Uploads the raw selected video to the source path, then asks the server to
// transcode it to a known-good MP4, generate the poster, and report the real card
// ratio. Returns { videoUrl, posterUrl, aspectRatio } from the transcode.
async function processSelectedVideo(id) {
    // A per-run token keeps the source and the transcoded output on unique paths,
    // so processing never overwrites the ad's currently-live video/poster (only a
    // save persists the new URLs).
    const srcToken = crypto.randomUUID();
    const srcRef = ref(storage, `ads/${id}_src_${srcToken}`);
    await uploadBytes(srcRef, state.selectedVideoFile, { contentType: state.selectedVideoFile.type || 'application/octet-stream' });
    const res = await httpsCallable(functions, 'processAdVideo')({ adId: id, srcToken });
    return res.data || {};
}

async function saveDraft() {
    const companyName = fieldValue('companyName', companyEl);
    const title = fieldValue('title', titleEl);
    const body = fieldValue('body', bodyEl);
    const url = urlEl.value.trim();
    const hiddenFields = Object.keys(state.fieldHidden).filter((k) => state.fieldHidden[k]);
    if (!state.adId && !state.selectedImageFile && !state.selectedVideoFile) {
        showResult('Add an image or video before saving.', 'danger');
        return false;
    }
    const btn = document.getElementById('wiz-next');
    btn.disabled = true;
    try {
        const id = state.adId || state.draftId || crypto.randomUUID();
        // Media. A newly-selected video was already transcoded when it was picked,
        // so here we just persist that result. Image-only or unchanged media stays
        // on the client path.
        let imageUrl;
        let videoUrl;
        let aspectRatio;
        if (state.selectedVideoFile) {
            if (state.videoProcessing || !state.processedVideo) {
                showResult('Your video is still optimizing, give it a second.', 'danger');
                return false;
            }
            videoUrl = state.processedVideo.videoUrl || '';
            // A custom poster (chosen via Change) overrides the auto-generated one.
            imageUrl = state.selectedImageFile ? await uploadImageIfChanged(id) : (state.processedVideo.posterUrl || '');
            aspectRatio = state.processedVideo.aspectRatio ?? null;
        } else {
            // Removing all media clears the stored image; otherwise upload/keep it.
            imageUrl = (state.removeMedia && !state.selectedImageFile) ? '' : await uploadImageIfChanged(id);
            videoUrl = await uploadVideoIfChanged();
            // Card ratio follows the image, or resets to default when media is cleared.
            if (state.selectedImageFile) aspectRatio = state.selectedAspect ?? null;
            else if (state.removeMedia) aspectRatio = null;
            else aspectRatio = state.adDoc?.aspectRatio ?? null;
        }

        if (!state.adId) {
            // New draft: write the full doc skeleton matching the Firestore create rule.
            // internalPreview must be explicitly false — the Flutter feed query uses
            // .where(internalPreview, isEqualTo: false), which misses docs where the
            // field is absent.
            // previewUserIds includes the owner's uid so they can be added to an
            // internal-preview run by the admin (paired with internalPreview=true)
            // and see their own ad in-app before it's fully public.
            await setDoc(doc(db, 'ads', id), {
                id,
                ownerId: state.user.uid,
                status: 'draft',
                active: false,
                // Normally false; a sysadmin can start the ad as internal-preview
                // (its Flutter feed query needs the field present, not absent).
                internalPreview: internalPreviewValue(),
                previewUserIds: [state.user.uid],
                companyName,
                title,
                body,
                url,
                imageUrl,
                videoUrl,
                aspectRatio,
                targetCountries: state.targetCountries,
                targetStates: state.targetStates,
                targetLocations: state.targetLocations,
                targetLanguages: state.targetLanguages,
                targetAudience: state.targetAudience,
                hiddenFields,
                impressions: 0,
                uniqueViews: 0,
                clicks: 0,
                dismissals: 0,
                priority: 0,
                createdAt: serverTimestamp(),
                lastUpdatedAt: serverTimestamp(),
            });
            state.adId = id;
            // Mirror the new doc into local state so subsequent saves take the update path.
            window.history.replaceState(null, '', `/advertise/ad.html?id=${encodeURIComponent(id)}`);
            const snap = await getDoc(doc(db, 'ads', id));
            state.adDoc = snap.data();
        } else {
            // Update path: rules allow only creative + lastUpdatedAt to change.
            const updates = {
                companyName,
                title,
                body,
                url,
                imageUrl,
                videoUrl,
                aspectRatio,
                targetCountries: state.targetCountries,
                targetStates: state.targetStates,
                targetLocations: state.targetLocations,
                targetLanguages: state.targetLanguages,
                targetAudience: state.targetAudience,
                hiddenFields,
                lastUpdatedAt: serverTimestamp(),
            };
            // Only a sysadmin can change internal preview; their writes bypass the
            // creative-only update rule. Sending it as a normal advertiser would
            // violate the rules, so include it only when the row is showing.
            if (internalPreviewRowVisible()) updates.internalPreview = !!internalPreviewCheck.checked;
            await updateDoc(doc(db, 'ads', state.adId), updates);
            const snap = await getDoc(doc(db, 'ads', state.adId));
            state.adDoc = snap.data();
        }
        // Clear pending file selections; they've been uploaded.
        state.selectedImageFile = null;
        state.selectedVideoFile = null;
        state.processedVideo = null;
        state.videoProcessing = false;
        state.removeVideo = false;
        state.removeMedia = false;
        mediaEl.value = '';
        posterEl.value = '';
        updateVideoStatus();
        updatePreview();
        updateStatsPanel();
        return true;
    } catch (e) {
        showResult(`Error saving: ${e.message}`, 'danger');
        return false;
    } finally {
        btn.disabled = false;
    }
}
