/* =====================================================================
   KARL D-SHOP — app.js  (Part 1 of 8)
   Header, Supabase init, globals, constants, ERROR_MAP, utilities, auth.
   ===================================================================== */

const SUPABASE_URL = 'https://mhuexfddmdsmrnwjymqh.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1odWV4ZmRkbWRzbXJud2p5bXFoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTI1NzcwODQsImV4cCI6MjEwODE1MzA4NH0.NT7Jx9d2X6zfxKkJNUV7hNuHzZiS_Pan4XOPoQbSip8';

async function cacheSet(key, data) {
    if (window.Capacitor && window.Capacitor.Plugins.Preferences) {
        try { await window.Capacitor.Plugins.Preferences.set({ key, value: JSON.stringify(data) }); } catch {}
    }
}
async function cacheGet(key) {
    if (window.Capacitor && window.Capacitor.Plugins.Preferences) {
        try {
            const { value } = await window.Capacitor.Plugins.Preferences.get({ key });
            return value ? JSON.parse(value) : null;
        } catch { return null; }
    }
    return null;
}
async function cacheRemove(key) {
    if (window.Capacitor && window.Capacitor.Plugins.Preferences) {
        try { await window.Capacitor.Plugins.Preferences.remove({ key }); } catch {}
    }
}

let db;
try {
    if (!window.supabase || typeof window.supabase.createClient !== 'function') {
        throw new Error('Supabase library not loaded');
    }
    db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
            persistSession: true,
            autoRefreshToken: true,
            detectSessionInUrl: false
        },
        global: {
            headers: { 'x-client-info': 'karl-dshop-web/1.0' },
            fetch: (url, options) => {
                const controller = new AbortController();
                const timeoutId = setTimeout(() => controller.abort(), 25000);
                const hardReject = new Promise((_, rej) => setTimeout(() => rej(new Error('Request timed out')), 26000));
                return Promise.race([
                    fetch(url, { ...options, signal: controller.signal }),
                    hardReject
                ]).finally(() => clearTimeout(timeoutId));
            }
        }
    });
} catch (e) {
    console.error('[boot] Supabase init failed:', e);
    const sl = document.getElementById('splashLoader');
    const se = document.getElementById('splashError');
    const rb = document.getElementById('btnSplashRetry');
    if (sl) sl.classList.remove('hidden');
    if (se) se.classList.remove('hidden');
    if (rb) rb.onclick = () => location.reload();
    throw e;
}

if (window.Capacitor) {
    const { StatusBar } = window.Capacitor.Plugins;
    if (StatusBar) {
        StatusBar.setOverlaysWebView({ overlay: true });
        StatusBar.setStyle({ style: 'DARK' });
    }
}

if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) {
    location.replace('https://' + location.host + location.pathname + location.search + location.hash);
}

let currentUser = null;
let currentProfile = null;
let appSettings = { app_name: 'GMH Rx', system_locked: false };
let currentViewRole = null;
let prescriberDrugs = [];
let prescriberDrugsCacheTime = 0;
const DRUGS_CACHE_TTL = 30000;
let ownerDrugsCacheTime = 0;
let inventoryCacheTime = 0;
let staffCacheTime = 0;
const TABLE_CACHE_TTL = 60000;
let isProcessing = false;
let _isProcessingSetAt = 0;

function markProcessing(v) {
    isProcessing = !!v;
    _isProcessingSetAt = v ? Date.now() : 0;
}

setInterval(() => {
    if (isProcessing) {
        if (!_isProcessingSetAt) {
            _isProcessingSetAt = Date.now();
        } else if (Date.now() - _isProcessingSetAt > 30000) {
            console.warn('[watchdog] clearing stuck isProcessing after 30s');
            isProcessing = false;
            _isProcessingSetAt = 0;
            document.querySelectorAll('#btnSaveDrug, #btnConfirmRestock, #btnConfirmAdjust, #btnConfirmSetExpiry, #btnConfirmDispense, #btnConfirmReject, #btnSubmitRX, #drawerExportBtn, #btnSubmitTransferRequest, #btnDirectTransfer, #btnConfirmCalcBulkSale').forEach(btn => {
                if (btn.disabled && btn._textChanged) {
                    resetButton(btn);
                }
            });
        }
    } else {
        _isProcessingSetAt = 0;
    }
}, 5000);

let mutationChannel = null;
let mutationLock = {};

function initMutationChannel() {
    if (typeof BroadcastChannel === 'undefined') return;
    if (mutationChannel) return;
    mutationChannel = new BroadcastChannel('gmh-mutations');
    mutationChannel.onmessage = (e) => {
        const msg = e.data;
        if (!msg || !msg.type) return;
        if (msg.type === 'start') {
            mutationLock[msg.key] = msg.tabId;
            applyMutationLockUI(msg.key, true);
        } else if (msg.type === 'end') {
            delete mutationLock[msg.key];
            applyMutationLockUI(msg.key, false);
        }
    };
}
function acquireMutationLock(key) {
    const tabId = Math.random().toString(36).slice(2);
    mutationLock[key] = tabId;
    if (mutationChannel) mutationChannel.postMessage({ type: 'start', key: key, tabId: tabId });
    applyMutationLockUI(key, true);
    return tabId;
}
function releaseMutationLock(key) {
    delete mutationLock[key];
    if (mutationChannel) mutationChannel.postMessage({ type: 'end', key: key });
    applyMutationLockUI(key, false);
}
function applyMutationLockUI(key, locked) {
    const buttons = document.querySelectorAll(`[data-mutation-key="${key}"]`);
    buttons.forEach(btn => {
        btn.disabled = locked;
        btn.style.opacity = locked ? '0.5' : '1';
    });
}
function isMutationLocked(key) { return !!mutationLock[key]; }

let sessionCheckInterval = null;
let idleTimer = null;
let searchTimer = null;
let pharmChannel = null;
let prescriberChannel = null;
let ownerChannel = null;
let deferredPrompt = null;
let prescriberUnackPollTimer = null;
let pendingSubmissions = [];
let retryInFlight = false;
let prescriberAckRxIds = [];
let queueShown = 50;
let _processedRxIds = new Set();
let _pharmRefreshInFlight = false;

let currentPrescriptionItems = [];
let selectedDrug = null;
let favList = [];
let prescriberHistoryAll = [];
let prescriberHistoryShown = 10;
let historyModalAll = [];

let allPendingQueue = [];
let filteredQueue = [];
let allRecentlyDispensed = [];
let recentlyDispensedShown = 10;
let recentlyDispensedExpanded = true;
let currentRejectRxId = null;
let currentDispenseRxId = null;

let ownerInventoryAll = [];
let ownerInventoryShown = 25;
let currentInvTab = null;
let inventorySearchQuery = '';
let ownerStaffAll = [];
let currentAdminData = [];
let currentAuditData = { revenue: 0, cost: 0, profit: 0, count: 0, perDrug: {} };
let currentDispenseItems = [];
let queueRefreshDebounce = null;
let ownerRefreshDebounce = null;
let storageWarnLastRun = 0;
let roleSwitchSeq = 0;
let prescriberRetryTimer = null;
let _isSigningOut = false;
let authActionInProgress = false;

let _suppressPopState = false;

/* New: 4-tab shell + transfer + calculator state */
let currentOwnerTab = 'store';
let currentStoreSubtab = 'transfer';
let currentDispSubtab = 'request';
let pendingTransfersAll = [];
let selectedTransferIds = new Set();
let calcRows = [];
let calcPickerSelected = new Set();
let calcPickerResults = [];
let _calcRowSeq = 1;
let currentOwnerStats = null;

const ERROR_MAP = {
    'NOT_AUTHORIZED': 'You do not have permission for this action.',
    'SYSTEM_LOCKED': 'The pharmacy is currently closed.',
    'PATIENT_NAME_REQUIRED': 'Patient name is required.',
    'PATIENT_NAME_TOO_LONG': 'Patient name must be 20 characters or fewer.',
    'MRN_INVALID': 'MRN must be 3-10 digits.',
    'AGE_INVALID': 'Age must be between 0 and 130.',
    'SEX_INVALID': 'Select a valid sex.',
    'DIAGNOSIS_TOO_LONG': 'Diagnosis must be 50 characters or fewer.',
    'NO_ITEMS': 'Add at least one drug.',
    'TOO_MANY_ITEMS': 'Maximum 15 items per prescription.',
    'DUPLICATE_MRN': 'A pending prescription for this MRN already exists (within 5 minutes).',
    'DRUG_NOT_FOUND': 'Drug not found in catalog.',
    'DRUG_EXPIRED': 'This drug is expired and cannot be prescribed.',
    'INVALID_ROUTE': 'Invalid route.',
    'INVALID_FREQUENCY': 'Invalid frequency.',
    'INVALID_DOSE': 'Dose must be greater than 0.',
    'INVALID_DOSE_UNIT': 'Invalid dose unit.',
    'INVALID_DURATION': 'Duration must be between 1 and 365 days.',
    'INVALID_QTY': 'Quantity must be a positive whole number.',
    'QTY_TOO_LARGE': 'Quantity is too large (max 1000).',
    'QTY_MISMATCH': 'The quantity does not match the computed dose. Please check.',
    'INSUFFICIENT_STOCK': 'Not enough stock for one of the drugs.',
    'RX_NOT_FOUND': 'Prescription not found.',
    'RX_ALREADY_PROCESSED': 'This prescription was already processed by another station.',
    'ZERO_DISPENSE': 'Cannot dispense zero. Use Reject instead.',
    'REASON_REQUIRED': 'Reason is required (minimum 3 characters).',
    'INVALID_BUY_PRICE': 'Buy price must be 0 or more.',
    'INVALID_SELL_PRICE': 'Sell price must be greater than 0.',
    'NAME_CHANGE_COOLDOWN': 'You can change your name only once per week.',
    'CANNOT_DELETE_SELF': 'You cannot delete your own account.',
    'CANNOT_DELETE_LAST_OWNER': 'Cannot delete the last owner.',
    'CANNOT_PROMOTE_SELF': 'You cannot promote yourself.',
    'CANNOT_BLOCK_SELF': 'You cannot block yourself.',
    'CANNOT_DEMOTE_SELF': 'You cannot demote yourself.',
    'CANNOT_DEMOTE_LAST_OWNER': 'Cannot demote the last owner.',
    'ALREADY_OWNER': 'This user is already an owner.',
    'TARGET_NOT_ACTIVE': 'Target user must be approved and not blocked.',
    'EXPORT_NOT_FOUND': 'Export record not found. Export first.',
    'EXPORT_NOT_YOURS': 'You can only delete after your own export.',
    'EXPORT_TOO_OLD': 'Export is more than 1 hour old. Re-export first.',
    'INVALID_FORMAT': 'Invalid export format.',
    'INVALID_ROW_COUNT': 'Invalid row count.',
    'PROFILE_NOT_FOUND': 'Profile not found.',
    'INVALID_ROLE': 'Role must be prescriber or pharmacist.',
    'INVALID_NAME': 'Name must be 1-20 characters, no control characters.',
    'ITEM_MISSING_DRUG_ID': 'An item is missing its drug ID.',
    'ITEM_MISSING_QTY': 'An item is missing its quantity.',
    'INVALID_LIMIT': 'Invalid request limit.',
    'TARGET_BLOCKED': 'This user is blocked. Unblock them before approving.',
    'ALREADY_APPROVED': 'This user is already approved.',
    'CANNOT_BLOCK_OWNER': 'Owners cannot be blocked.',
    'CANNOT_REJECT_APPROVED_STAFF': 'Approved staff cannot be rejected — archive them instead.',
    'INVALID_EXPIRY': 'Invalid expiry date (must be within 2000-2100).',
    'INVALID_QTY_COMPUTE': 'Could not compute quantity from dose. Check dose and drug strength.',
    'NOT_AUTHORIZED_ROLE_CHANGE': 'Only the Owner can change roles or admin flags.',
    /* new codes from transfer / bulk sale / dispensary sale RPCs */
    'TRANSFER_NOT_FOUND': 'Transfer request not found.',
    'TRANSFER_ALREADY_PROCESSED': 'This transfer was already processed.',
    'INSUFFICIENT_STORE': 'Not enough stock in Store.',
    'INSUFFICIENT_DISPENSARY': 'Not enough stock in Dispensary.',
    'PRICE_ABOVE_BULK': 'Sell price cannot exceed the bulk price.',
    'INVALID_LOCATION': 'Invalid stock location.'
};

const RULE_A_FORMS = ['Tablet', 'Capsule', 'Pessary', 'Lozenge', 'Suppository'];
const RULE_B_FORMS = ['Bottle', 'Vial', 'Ampoule', 'Infusion Bag', 'Tube', 'Jar', 'Lotion', 'Gel', 'Inhaler', 'Nebule', 'Eye/Ear Drops', 'Sachet', 'Oral Drops', 'Powder for Suspension'];
const SCHEDULED_FREQUENCIES = ['OD', 'BID', 'TID', 'QID', 'Q4H'];
const NON_SCHEDULED_FREQUENCIES = ['PRN', 'STAT'];
const TIMES_PER_DAY = { OD: 1, BID: 2, TID: 3, QID: 4, Q4H: 6 };
const MAX_ITEMS = 15;
const MIN_PRN_STAT_QTY = 5;

function esc(s) {
    if (s === null || s === undefined) return '';
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtPrice(n) {
    return Number(Math.ceil(Number(n) || 0)).toLocaleString('en-US');
}
function fmtPriceDec(n) {
    const v = Number(n);
    if (!Number.isFinite(v)) return '0';
    return Number(v.toFixed(2)).toLocaleString('en-US');
}
function localDateStr(d = new Date()) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
}
function applyAutoShrink() {
    document.querySelectorAll('.stat-value').forEach(el => {
        el.classList.remove('shrink-md', 'shrink-sm');
        const numEl = el.querySelector('.val-num');
        const len = numEl ? numEl.innerText.length : el.innerText.length;
        if (len > 15) {
            el.classList.add('shrink-sm');
        } else if (len > 11) {
            el.classList.add('shrink-md');
        }
    });
}
function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}
function csvEscape(v) {
    if (v === null || v === undefined) return '""';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
}
async function downloadCSV(filename, csvString) {
    const isNative = window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform();
    if (isNative && window.Capacitor.Plugins.Filesystem) {
        try {
            const { Filesystem, Directory, Encoding } = window.Capacitor.Plugins.Filesystem;
            const result = await Filesystem.writeFile({
                path: filename,
                data: csvString,
                directory: Directory.Documents,
                encoding: Encoding.UTF8
            });
            if (window.Capacitor.Plugins.Share) {
                try {
                    await window.Capacitor.Plugins.Share.share({
                        title: filename,
                        url: result.uri,
                        dialogTitle: 'Save or share export'
                    });
                } catch (shareErr) {
                    console.warn('[downloadCSV] share cancelled/failed:', shareErr);
                }
            }
            return;
        } catch (fsErr) {
            console.warn('[downloadCSV] Filesystem failed, falling back to browser download:', fsErr);
        }
    }
    const blob = new Blob([csvString], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function isOwner() { return currentProfile && currentProfile.role === 'owner'; }
function isFullAdmin() { return currentProfile && currentProfile.is_admin === true && currentProfile.can_edit_inventory === true; }
function isHalfAdmin() { return currentProfile && currentProfile.is_admin === true && currentProfile.can_edit_inventory === false; }
function isPharmacist() { return currentProfile && currentProfile.role === 'pharmacist'; }
function isPrescriber() { return currentProfile && currentProfile.role === 'prescriber'; }
function canManageInventory() { return isOwner() || isFullAdmin(); }
function canApproveStaff() { return isOwner(); }
function canPromoteAdmins() { return isOwner(); }
function canSeeAudit() { return isOwner() || isFullAdmin() || isHalfAdmin(); }
function canHideRecent() { return isOwner() || isFullAdmin() || isPharmacist(); }
function canDispense() { return isOwner() || isFullAdmin() || isPharmacist(); }
/* New permission helpers for the 4-tab shell */
function canUseOwnerTabs() { return isOwner() || isFullAdmin(); }
function canUseAuditTab() { return canSeeAudit(); }
function canRequestTransfer() { return isPharmacist() || isOwner() || isFullAdmin(); }

const SORTED_ERROR_CODES = Object.keys(ERROR_MAP).sort((a, b) => b.length - a.length);

function friendlyError(error) {
    if (!error) return 'Something went wrong. Please try again.';
    const raw = String(error.message || error);
    for (const code of SORTED_ERROR_CODES) {
        if (raw.includes(code)) return ERROR_MAP[code];
    }
    const m = raw.toLowerCase();
    if (m.includes('invalid login')) return 'Wrong email or password.';
    if (m.includes('jwt') || m.includes('token') || m.includes('session')) return 'Your session expired. Please log in again.';
    if (m.includes('email not confirmed')) return 'Confirm your email first.';
    if (m.includes('already registered')) return 'This email is already registered.';
    if (m.includes('password') && m.includes('short')) return 'Password must be at least 8 characters.';
    if (m.includes('network') || m.includes('fetch')) return 'Connection problem. Check internet and try again.';
    if (m.includes('timeout') || m.includes('timed out') || m.includes('aborted')) return 'The request timed out. The action may or may not have completed — refresh to check before retrying.';
    if (m.includes('permission') || m.includes('forbidden') || m.includes('denied')) return 'You do not have permission for this action.';
    if (m.includes('duplicate') || m.includes('already exists')) return 'This entry already exists.';
    if (m.includes('too large') || m.includes('max ')) return 'The value is too large.';
    return 'Something went wrong. Please check your internet and try again.';
}

function setButtonLoading(btn, loadingText) {
    if (!btn) return;
    if (!btn.dataset.originalText) btn.dataset.originalText = btn.innerText;
    btn.disabled = true;

    if (btn._textTimer) clearTimeout(btn._textTimer);
    btn._textTimer = setTimeout(() => {
        btn.innerText = loadingText;
        btn._textChanged = true;
    }, 300);
}
function resetButton(btn) {
    if (!btn) return;

    if (btn._textTimer) {
        clearTimeout(btn._textTimer);
        btn._textTimer = null;
    }

    btn.disabled = false;

    if (btn._textChanged && btn.dataset.originalText) {
        btn.innerText = btn.dataset.originalText;
        btn._textChanged = false;
    }
}

function showSkeleton(container, type, count) {
    if (!container) return;
    const n = count || 3;
    let html = '<div class="skeleton-loader">';

    if (type === 'cards') {
        for (let i = 0; i < n; i++) {
            html += '<div class="skeleton-card"><div class="skeleton-title skeleton-bg"></div><div class="skeleton-text skeleton-bg"></div><div class="skeleton-text short skeleton-bg"></div><div class="skeleton-box skeleton-bg"></div></div>';
        }
    } else if (type === 'rows') {
        for (let i = 0; i < n; i++) {
            html += '<div class="skeleton-modal-block skeleton-bg"></div>';
        }
    } else if (type === 'table') {
        for (let i = 0; i < n; i++) {
            html += '<div class="skeleton-table-row"><div class="skeleton-cell wide skeleton-bg"></div><div class="skeleton-cell narrow skeleton-bg"></div><div class="skeleton-cell tiny skeleton-bg"></div><div class="skeleton-cell narrow skeleton-bg"></div></div>';
        }
    }

    html += '</div>';

    if (container.tagName === 'TBODY') {
        const colspan = container.closest('table')?.querySelector('thead tr')?.children.length || 5;
        container.innerHTML = `<tr class="skeleton-row"><td colspan="${colspan}" style="padding:0; border:none;">${html}</td></tr>`;
    } else {
        container.innerHTML = html;
    }
    container._hasLoader = true;
}
function hideSkeleton(container) {
    if (!container) return;

    if (container._hasLoader) {
        if (container.tagName === 'TBODY') {
            const loaderRow = container.querySelector('tr.skeleton-row');
            if (loaderRow) loaderRow.remove();
        } else {
            const loader = container.querySelector('.skeleton-loader');
            if (loader) loader.remove();
        }
        container._hasLoader = false;
    }
}

function showToast(message, type = 'success') {
    const t = document.getElementById('toast');
    if (!t) return;
    t.className = 'toast';
    t.textContent = message;

    t.style.background = (type === 'error') ? '#dc2626' : '#059669';
    void t.offsetWidth;
    t.classList.add('show');
    clearTimeout(t._hideTimer);
    t._hideTimer = setTimeout(() => {
        t.classList.remove('show');
    }, 3500);
}

let _splashSafetyTimer = null;
function startSplashSafetyTimer() {
    clearTimeout(_splashSafetyTimer);
    _splashSafetyTimer = setTimeout(() => {
        const err = document.getElementById('splashError');
        const loader = document.getElementById('splashLoader');
        const caption = loader?.querySelector('.splash-caption');
        const retry = document.getElementById('btnSplashRetry');

        if (err && loader && !loader.classList.contains('hidden')) {
            if (caption) caption.classList.add('hidden');
            err.classList.remove('hidden');
            if (retry) retry.onclick = () => { setSplashCaption('Loading KARL D-SHOP'); location.reload(); };
        }

        if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SplashScreen) {
            window.Capacitor.Plugins.SplashScreen.hide().catch(() => {});
        }
    }, 15000);
}
function clearSplashSafetyTimer() {
    clearTimeout(_splashSafetyTimer);
    _splashSafetyTimer = null;
}
function showSplashLoader() {
    const el = document.getElementById('splashLoader');
    if (!el) return;
    el.classList.remove('hidden', 'splash-fading');
}
function setSplashCaption(text) {
    const cap = document.querySelector('#splashLoader .splash-caption');
    if (cap) cap.innerText = text;
}
function hideSplashLoader() {
    clearSplashSafetyTimer();
    const el = document.getElementById('splashLoader');
    if (el) {
        el.classList.add('splash-fading');
        setTimeout(() => {
            el.classList.add('hidden');
        }, 250);
    }
    if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SplashScreen) {
        window.Capacitor.Plugins.SplashScreen.hide({ fadeOutDuration: 200 }).catch(() => {});
    }
}
function showLoading() { showSplashLoader(); }
function hideLoading() { hideSplashLoader(); }

function updateHeaderDate() {
    const el = document.getElementById('headerDate');
    if (el) {
        const now = new Date();
        el.innerText = `📅 ${now.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}`;
    }
}
function updateLiveDot(status) {
    const dot = document.getElementById('liveDot');
    if (!dot) return;
    if (currentProfile) {
        dot.style.display = 'inline-block';
        const isConnected = status === 'connected';
        dot.classList.toggle('offline', !isConnected);
        dot.setAttribute('aria-label', isConnected ? 'Connected' : 'Offline');
        dot.setAttribute('title', isConnected ? 'Connected' : 'Offline');
    } else {
        dot.style.display = 'none';
    }
}

function setThemeUI(theme) {
    document.body.className = '';
    document.documentElement.classList.remove('preload-dark', 'preload-ocean');
    document.querySelectorAll('.toggle-switch[id^="toggle-"]').forEach(el => {
        if (el.id !== 'toggle-lock') el.classList.remove('active');
    });
    if (theme === 'dark') {
        document.body.classList.add('dark-mode');
        document.getElementById('toggle-dark')?.classList.add('active');
    } else if (theme === 'ocean') {
        document.body.classList.add('ocean-mode');
        document.getElementById('toggle-ocean')?.classList.add('active');
    } else {
        document.getElementById('toggle-light')?.classList.add('active');
    }
}
function setTheme(t) {
    try { localStorage.setItem('appTheme', t); } catch {}
    setThemeUI(t);
}

function showAuthSubview(name) {
    ['loginForm', 'signupForm'].forEach(id => {
        document.getElementById(id)?.classList.toggle('hidden', id !== name);
    });
}

function resetAllModuleState() {
    currentPrescriptionItems = [];
    selectedDrug = null;
    favList = [];
    prescriberHistoryAll = [];
    prescriberHistoryShown = 10;
    historyModalAll = [];
    allPendingQueue = [];
    filteredQueue = [];
    allRecentlyDispensed = [];
    recentlyDispensedShown = 10;
    currentRejectRxId = null;
    currentDispenseRxId = null;
    ownerInventoryAll = [];
    ownerInventoryShown = 25;
    currentInvTab = null;
    inventorySearchQuery = '';
    ownerStaffAll = [];
    currentAdminData = [];
    currentAuditData = { revenue: 0, cost: 0, profit: 0, count: 0, perDrug: {} };
    auditCache = {};
    currentDispenseItems = [];
    _staffCache = null;
    _staffCacheTime = 0;
    _processedRxIds = new Set();
    _ackLoadToken++;
    pendingTransfersAll = [];
    selectedTransferIds = new Set();
    calcRows = [];
    calcPickerSelected = new Set();
    calcPickerResults = [];
    currentOwnerTab = 'store';
    currentStoreSubtab = 'transfer';
    currentDispSubtab = 'request';
    currentOwnerStats = null;
}

function showAuthScreen() {
    hideLoading();
    clearSplashSafetyTimer();
    resetAllModuleState();
    document.querySelectorAll('.modal.active').forEach(m => m.classList.remove('active'));
    const splash = document.getElementById('splashLoader');
    if (splash) {
        splash.classList.add('hidden');
        splash.classList.remove('splash-fading');
    }
    document.getElementById('authScreen')?.classList.remove('hidden');
    document.getElementById('mainApp')?.classList.add('hidden');

    const clearEl = (id) => { const el = document.getElementById(id); if (el) el.innerHTML = ''; };
    clearEl('pharmacyQueue');
    clearEl('recentlyDispensedList');
    clearEl('inventoryTableBody');
    clearEl('dispensaryTableBody');
    clearEl('staffTableBody');
    clearEl('auditTableBody');
    clearEl('adjustmentsTableBody');
    clearEl('currentRxList');
    clearEl('prescriberHistory');
    clearEl('favoritesContainer');
    clearEl('pendingRxList');
    clearEl('prescriberAckList');
    clearEl('pendingTransfersList');
    clearEl('calcPickerList');
    clearEl('calcRows');
    clearEl('auditTransfers');
    clearEl('auditAdjustments');
    clearEl('auditRestocks');
    clearEl('auditExports');
    clearEl('requestTransferRows');

    showAuthSubview('loginForm');
}

function togglePasswordVisibility(inputId, iconEl) {
    const input = document.getElementById(inputId);
    if (!input) return;
    if (input.type === 'password') {
        input.type = 'text';
        if (iconEl) {
            iconEl.textContent = '🙈';
            iconEl.setAttribute('aria-label', 'Hide password');
        }
    } else {
        input.type = 'password';
        if (iconEl) {
            iconEl.textContent = '👁️';
            iconEl.setAttribute('aria-label', 'Show password');
        }
    }
}
function filterMRNInput(e) {
    e.target.value = e.target.value.replace(/\D/g, '').slice(0, 10);
}

let _html2canvasPromise = null;
let _qrcodePromise = null;

function ensureHtml2Canvas() {
    if (window.html2canvas) return Promise.resolve();
    if (_html2canvasPromise) return _html2canvasPromise;
    _html2canvasPromise = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = 'https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js';
        s.crossOrigin = 'anonymous';
        const t = setTimeout(() => {
            if (!window.html2canvas) { _html2canvasPromise = null; rej(new Error('html2canvas load timeout')); }
        }, 15000);
        s.onload = () => { clearTimeout(t); res(); };
        s.onerror = () => { clearTimeout(t); _html2canvasPromise = null; rej(new Error('html2canvas failed to load')); };
        document.head.appendChild(s);
    });
    return _html2canvasPromise;
}
function ensureQRCode() {
    if (window.QRCode) return Promise.resolve();
    if (_qrcodePromise) return _qrcodePromise;
    _qrcodePromise = new Promise((res, rej) => {
        const s = document.createElement('script');
        s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
        s.crossOrigin = 'anonymous';
        const t = setTimeout(() => {
            if (!window.QRCode) { _qrcodePromise = null; rej(new Error('qrcodejs load timeout')); }
        }, 15000);
        s.onload = () => { clearTimeout(t); res(); };
        s.onerror = () => { clearTimeout(t); _qrcodePromise = null; rej(new Error('qrcodejs failed to load')); };
        document.head.appendChild(s);
    });
    return _qrcodePromise;
}

function preloadImages(urls) {
    return Promise.all(urls.map(u => new Promise(res => {
        const img = new Image();
        let done = false;
        let t;
        const finish = (ok) => {
            if (done) return;
            done = true;
            clearTimeout(t);
            res(ok);
        };
        t = setTimeout(() => finish(false), 10000);
        img.onload = () => finish(true);
        img.onerror = () => finish(false);
        if (/^https?:/i.test(u) && !u.startsWith(location.origin)) img.crossOrigin = 'anonymous';
        img.src = u;
    })));
}

function isFiniteNum(v) { return typeof v === 'number' && Number.isFinite(v); }
function isPositiveInt(v) { return Number.isInteger(v) && v > 0; }
function isNonNegInt(v) { return Number.isInteger(v) && v >= 0; }
function isPositiveNum(v) { return isFiniteNum(v) && v > 0; }
function isNonNegNum(v) { return isFiniteNum(v) && v >= 0; }

function roundUpToInt(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return NaN;
    return Math.ceil(n);
}

let _confirmModalCancelFn = null;
function showConfirmModal(message, onConfirm, onCancel) {
    const modal = document.getElementById('confirmModal');
    if (!modal) { if (onConfirm) onConfirm(); return; }
    const msgEl = document.getElementById('confirmModalMessage');
    const okBtn = document.getElementById('btnConfirmModalOk');
    const cancelBtn = document.getElementById('btnConfirmModalCancel');

    msgEl.textContent = message || 'Are you sure?';

    const cleanup = () => {
        okBtn.onclick = null;
        cancelBtn.onclick = null;
        _confirmModalCancelFn = null;
        modal.classList.remove('active');
    };

    _confirmModalCancelFn = () => {
        cleanup();
        if (onCancel) { try { onCancel(); } catch (e) { console.error(e); } }
    };

    okBtn.onclick = async () => {
        cleanup();
        if (onConfirm) {
            try { await onConfirm(); }
            catch (e) { console.error('[confirmModal] onConfirm error:', e); showToast(friendlyError(e), 'error'); }
        }
    };
    cancelBtn.onclick = () => _confirmModalCancelFn();

    modal.classList.add('active');
}

async function handleLogin() {
    const email = document.getElementById('loginEmail').value.trim();
    const password = document.getElementById('loginPassword').value;
    const btn = document.getElementById('btnLogin');

    if (!email || !password) return showToast('Enter email and password.', 'error');
    if (!isValidEmail(email)) return showToast('Invalid email format.', 'error');

    showLoading();
    setSplashCaption('Signing in...');
    btn.disabled = true;

    try {
        currentProfile = null;
        currentViewRole = null;
        authActionInProgress = true;
        const { data, error } = await db.auth.signInWithPassword({ email, password });

        if (error) {
            authActionInProgress = false;
            hideLoading();
            btn.disabled = false;
            showToast(friendlyError(error), 'error');
            return;
        }

        document.getElementById('loginPassword').value = '';
        currentUser = data.user;
        await fetchProfile();
        authActionInProgress = false;
        btn.disabled = false;
    } catch (e) {
        authActionInProgress = false;
        hideLoading();
        btn.disabled = false;
        showToast(friendlyError(e), 'error');
    }
}

async function handleSignup() {
    const btn = document.getElementById('btnSignup');
    if (btn.disabled) return;
    const name = document.getElementById('signupName').value.trim();
    const email = document.getElementById('signupEmail').value.trim();
    const password = document.getElementById('signupPassword').value;

    if (!name || !email || !password) return showToast('Fill all fields.', 'error');
    if (name.length > 20) return showToast('Name must be 20 characters or fewer.', 'error');
    if (!isValidEmail(email)) return showToast('Invalid email format.', 'error');
    if (password.length < 8) return showToast('Password must be at least 8 characters.', 'error');

    setButtonLoading(btn, 'Signing up...');

    try {
        const { error } = await db.auth.signUp({
            email,
            password,
            options: { data: { full_name: name } }
        });

        if (error) {
            showToast(friendlyError(error), 'error');
        } else {
            showToast('Account created. Wait for owner approval.', 'success');
            document.getElementById('signupName').value = '';
            document.getElementById('signupEmail').value = '';
            document.getElementById('signupPassword').value = '';
            showAuthSubview('loginForm');
        }
    } catch (e) {
        showToast(friendlyError(e), 'error');
    } finally {
        resetButton(btn);
    }
}

async function fetchProfile(retryOnce = true) {
    if (!currentUser) return showAuthScreen();
    setSplashCaption('Loading your profile');

    if (currentProfile && currentProfile.id === currentUser.id && !retryOnce) {
        db.from('profiles').select('*').eq('id', currentUser.id).maybeSingle().then(({ data }) => {
            if (data) {
                currentProfile = data;
                cacheSet('cached_profile', data);
                document.getElementById('userNameDisplay').innerText = data.full_name;
                buildDrawerMenu();
            }
        }).catch(() => {});
        return;
    }

    try {
        const { data, error } = await db
            .from('profiles')
            .select('*')
            .eq('id', currentUser.id)
            .maybeSingle();

        if (!data && retryOnce) {
            showLoading();
            await new Promise(r => setTimeout(r, 1500));
            return fetchProfile(false);
        }
        if (error || !data) {
            if (!_isSigningOut) {
                _isSigningOut = true;
                showToast('Profile not found. Contact the owner.', 'error');
                try { await db.auth.signOut(); } finally { _isSigningOut = false; }
            }
            return;
        }
        if (data.is_blocked) {
            if (!_isSigningOut) {
                _isSigningOut = true;
                showToast('Your account has been blocked. Contact the owner.', 'error');
                try { await db.auth.signOut(); } finally { _isSigningOut = false; }
            }
            return;
        }
        if (!data.is_approved) {
            if (!_isSigningOut) {
                _isSigningOut = true;
                showToast('Account pending approval. Contact the owner.', 'error');
                try { await db.auth.signOut(); } finally { _isSigningOut = false; }
            }
            return;
        }

        currentProfile = data;
        cacheSet('cached_profile', data);
        document.getElementById('userNameDisplay').innerText = data.full_name;
        document.getElementById('authScreen').classList.add('hidden');
        document.getElementById('mainApp').classList.remove('hidden');
        if (data.role !== 'prescriber') {
            document.getElementById('btnAlerts')?.classList.remove('hidden');
        }
        document.getElementById('drawerToggleBtn')?.classList.remove('hidden');
        document.getElementById('btnRefresh')?.classList.remove('hidden');
        if (data.role === 'prescriber') {
            document.getElementById('btnPrescriberAck')?.classList.remove('hidden');
        }
        await loadAppSettings();
        buildDrawerMenu();
        updateHeaderDate();
        startSessionPolling();
        resetIdleTimer();

        setSplashCaption('Preparing dashboard');
        if (appSettings.system_locked && !isOwner()) {
            hideAllDashboards();
            document.getElementById('systemLockedScreen').classList.remove('hidden');
            document.getElementById('drawerToggleBtn')?.classList.add('hidden');
            document.getElementById('btnRefresh')?.classList.remove('hidden');
            hideLoading();
        } else {
            if (isOwner() || isFullAdmin()) {
                await switchRole('owner');
                await waitForRoleDashboard('owner');
            } else if (isHalfAdmin()) {
                await switchRole('admin_view');
                await waitForRoleDashboard('admin_view');
            } else if (isPharmacist()) {
                await switchRole('pharmacist');
                await waitForRoleDashboard('pharmacist');
            } else if (isPrescriber()) {
                await switchRole('prescriber');
                await waitForRoleDashboard('prescriber');
            }
            hideLoading();
        }
    } catch (e) {
        console.error('[fetchProfile] error:', e);
        hideLoading();
        showToast('Could not load your profile. Please log in again.', 'error');
        try { await db.auth.signOut(); } catch {}
    }
}

async function loadAppSettings() {
    try {
        const cachedRaw = sessionStorage.getItem('gmh_settings_cache');
        if (cachedRaw) {
            try {
                const cached = JSON.parse(cachedRaw);
                if (cached && cached.data && (Date.now() - cached.time < 60000)) {
                    appSettings = cached.data;
                    applySettingsToUI();
                }
            } catch {}
        }

        const { data, error } = await db.rpc('view_settings_public');
        if (!error && data) {
            appSettings = Array.isArray(data) ? (data[0] || appSettings) : data;
            try {
                sessionStorage.setItem('gmh_settings_cache', JSON.stringify({ data: appSettings, time: Date.now() }));
            } catch {}
        } else if (isOwner()) {
            const { data: raw } = await db.from('settings').select('app_name, system_locked').eq('id', 1).single();
            if (raw) {
                appSettings = raw;
                try {
                    sessionStorage.setItem('gmh_settings_cache', JSON.stringify({ data: appSettings, time: Date.now() }));
                } catch {}
            }
        }
    } catch (e) {
        console.warn('[loadAppSettings] using defaults:', e);
    }
    applySettingsToUI();
}

function applySettingsToUI() {
    const appName = appSettings.app_name || 'GMH Rx';
    document.title = appName;
    const headerEl = document.getElementById('headerAppName');
    const loginEl = document.getElementById('loginAppName');
    const setNameEl = document.getElementById('setAppName');
    const lockEl = document.getElementById('toggle-lock');
    if (headerEl) headerEl.innerText = appName;
    if (loginEl) loginEl.innerText = appName;
    if (setNameEl) setNameEl.value = appName;
    if (lockEl) lockEl.classList.toggle('active', !!appSettings.system_locked);
}

async function handleLogout(force = false) {
    if (!force) {
        showConfirmModal('Log out?', () => handleLogout(true));
        return;
    }

    stopSessionPolling();
    clearTimeout(idleTimer);
    if (prescriberUnackPollTimer) { clearInterval(prescriberUnackPollTimer); prescriberUnackPollTimer = null; }
    if (prescriberRetryTimer) { clearInterval(prescriberRetryTimer); prescriberRetryTimer = null; }

    document.getElementById('masterDrawer').classList.remove('active');
    document.getElementById('drawerOverlay').classList.remove('active');
    document.getElementById('btnPrescriberAck')?.classList.add('hidden');
    document.getElementById('btnAlerts')?.classList.add('hidden');

    pendingSubmissions = [];
    currentProfile = null;
    currentViewRole = null;
    ownerInventoryAll = [];
    ownerStaffAll = [];
    allPendingQueue = [];
    allRecentlyDispensed = [];
    prescriberDrugs = [];
    _suppressPopState = false;
    window._roleDataLoaded = false;
    isProcessing = false;
    _isProcessingSetAt = 0;
    mutationLock = {};
    document.querySelectorAll('.modal.active').forEach(m => m.classList.remove('active'));
    showAuthScreen();
    localStorage.removeItem('gmh_pending_submissions');
    localStorage.removeItem('gmh_favs');
    localStorage.removeItem('gmh_last_export_id');
    localStorage.removeItem('gmh_last_export_time');
    sessionStorage.clear();

    try {
        await Promise.all([
            cacheRemove('cached_profile'),
            cacheRemove('cached_history'),
            cacheRemove('cached_favorites'),
            cacheRemove('cached_inventory'),
            cacheRemove('cached_staff')
        ]);
    } catch (e) {
        console.warn('[handleLogout] cache clear failed:', e);
    }

    try { await cleanupChannels(); } catch (e) { console.warn('[handleLogout] channel cleanup failed:', e); }

    try {
        if ('serviceWorker' in navigator) {
            const reg = await navigator.serviceWorker.getRegistration();
            if (reg && reg.active) reg.active.postMessage({ type: 'CLEAR_CACHE' });
        }
    } catch (e) {
        console.warn('[handleLogout] SW clear failed:', e);
    }

    try { await db.auth.signOut(); } catch (e) { console.warn('[handleLogout] signOut failed:', e); }

    try {
        Object.keys(localStorage)
            .filter(k => k.startsWith('sb-') || k.includes('supabase'))
            .forEach(k => localStorage.removeItem(k));
    } catch (e) {
        console.warn('[handleLogout] token clear failed:', e);
    }
}

function startSessionPolling() {
    stopSessionPolling();
    sessionCheckInterval = setInterval(async () => {
        if (!currentUser) return;
        if (document.hidden) return;
        try {
            const { data, error } = await db.from('profiles').select('is_blocked, is_approved, role').eq('id', currentUser.id).maybeSingle();
            if (error) {
                console.warn('[sessionPoll] transient error, skipping:', error);
                return;
            }
            if (!data || data.is_blocked || !data.is_approved) {
                showToast('Your session was ended by the owner.', 'error');
                await handleLogout(true);
            }
        } catch (e) {
            console.warn('[sessionPoll] error:', e);
        }
    }, 60000);
}
function stopSessionPolling() {
    if (sessionCheckInterval) {
        clearInterval(sessionCheckInterval);
        sessionCheckInterval = null;
    }
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 2 of 8)
   Idle timer, submitPrescription, downloadReceipt, rxAge/isProblemDrug/staleAge,
   getStaffNames, fetchQueue, loadRecentlyDispensed, renderRXList,
   storePendingSubmission, retryPendingSubmissions, rejectStaff,
   openConfirmPhraseModal/executeConfirmPhrase, handleClearHistory,
   cleanupChannels, popstate, switchRole, waitForRoleDashboard,
   hideAllDashboards, buildDrawerMenu, toggleSystemLock, _doToggleSystemLock,
   saveAppName, openAlertsModal, openAlertsModalForce, updateBadge,
   saveProfile, savePassword.
   ===================================================================== */

function resetIdleTimer() {
    clearTimeout(idleTimer);
    if (!currentUser) return;
    idleTimer = setTimeout(async () => {
        if (isProcessing) { resetIdleTimer(); return; }
        showToast('Session expired. Please log in again.', 'error');
        await handleLogout(true);
    }, 30 * 60 * 1000);
}

['click', 'keydown', 'touchstart'].forEach(evt => {
    document.addEventListener(evt, resetIdleTimer, { passive: true });
});

async function submitPrescription() {
    if (appSettings.system_locked) return showToast('System is locked by Owner.', 'error');
    if (isProcessing) return showToast('Please wait...', 'error');

    const pName = document.getElementById('docPatientName').value.trim().replace(/[\r\n\t]/g, ' ');
    const pMRN = document.getElementById('docPatientMRN').value.trim();

    const mutationKey = `submit-rx-${pMRN}`;
    if (isMutationLocked(mutationKey)) {
        return showToast('A submission for this patient is already in progress.', 'error');
    }

    markProcessing(true);
    acquireMutationLock(mutationKey);

    try {
        const pSex = document.getElementById('docPatientSex').value;
        const pAgeRaw = document.getElementById('docPatientAge').value;
        const pDiag = document.getElementById('docPatientDiagnosis').value.trim();

        if (!pName) return showToast('Patient name required.', 'error');
        if (pName.length > 20) return showToast('Patient name too long.', 'error');
        if (!/^[0-9]{3,10}$/.test(pMRN)) return showToast('MRN must be 3-10 digits.', 'error');
        if (!pAgeRaw) return showToast('Age is required.', 'error');
        const pAge = parseInt(pAgeRaw);
        if (isNaN(pAge) || pAge < 0 || pAge > 130) return showToast('Age must be 0-130.', 'error');
        if (!pSex) return showToast('Sex is required.', 'error');
        if (!pDiag) return showToast('Diagnosis is required.', 'error');
        if (pDiag.length > 50) return showToast('Diagnosis too long.', 'error');
        if (currentPrescriptionItems.length === 0) return showToast('Add at least one drug.', 'error');

        /* Stock pre-check against DISPENSARY stock (the location prescribers reserve from) */
        const drugIds = currentPrescriptionItems.map(i => i.drug_id);
        const { data: fresh, error: freshErr } = await db.from('drugs').select('id, dispensary_qty, name').in('id', drugIds);
        if (!freshErr && fresh) {
            const short = currentPrescriptionItems.find(i => {
                const f = fresh.find(d => d.id === i.drug_id);
                return f && (f.dispensary_qty || 0) < i.total_qty;
            });
            if (short) {
                const f = fresh.find(d => d.id === short.drug_id);
                return showToast(`Only ${f.dispensary_qty || 0} of ${f.name} in dispensary.`, 'error');
            }
        }

        const idemKey = (typeof crypto !== 'undefined' && crypto.randomUUID)
            ? crypto.randomUUID()
            : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
                var r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
                return v.toString(16);
            });

        const itemsPayload = currentPrescriptionItems.map(i => ({
            drug_id: i.drug_id, total_qty: i.total_qty, route: i.route, frequency: i.frequency, dose: i.dose, dose_unit: i.dose_unit, duration_days: i.duration_days
        }));

        const payload = {
            p_idempotency_key: idemKey, p_patient_name: pName, p_mrn: pMRN, p_age: pAge, p_sex: pSex, p_diagnosis: pDiag || null, p_items: itemsPayload
        };

        const btn = document.getElementById('btnSubmitRX');
        setButtonLoading(btn, 'Submitting...');

        const { data, error } = await db.rpc('submit_prescription', payload);

        if (error) {
            const msg = String(error.message || '');
            console.error('[submitPrescription] DB error:', error);
            const isNetworkErr = !navigator.onLine || msg.toLowerCase().includes('fetch') || msg.toLowerCase().includes('network');
            if (isNetworkErr) {
                storePendingSubmission(payload);
                showToast('Network error. Your submission is saved and will retry when online.', 'error');
            } else {
                showToast('Could not submit prescription. ' + friendlyError(error), 'error');
            }
            return;
        }

        showToast('✅ Sent to Pharmacy!', 'success');

        ['docPatientName', 'docPatientMRN', 'docPatientSex', 'docPatientAge', 'docPatientDiagnosis'].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.value = '';
        });

        document.getElementById('docDrugSearch').value = '';
        document.getElementById('doseFields').classList.add('hidden');
        document.getElementById('docFrequency').value = 'TID';
        document.getElementById('docDuration').value = '';
        document.getElementById('docQuantity').value = '';
        document.getElementById('docDose').value = '';

        currentPrescriptionItems = [];
        selectedDrug = null;
        renderRXList();

        loadRealFavorites();
        loadPrescriberHistory();
    } catch (e) {
        console.error('[submitPrescription] JS error:', e);
        showToast('Could not submit prescription. ' + friendlyError(e), 'error');
    } finally {
        resetButton(document.getElementById('btnSubmitRX'));
        isProcessing = false;
        _isProcessingSetAt = 0;
        releaseMutationLock(mutationKey);
    }
}

async function downloadReceipt() {
    const btn = document.getElementById('btnDownloadReceipt');
    setButtonLoading(btn, 'Preparing...');

    try {
        await ensureHtml2Canvas();
    } catch {
        showToast('Could not load download tool. Check your connection.', 'error');
        resetButton(btn);
        return;
    }
    await preloadImages(['logo.png', 'stamp.png']);
    const r = document.getElementById('receiptContainer');
    const buttons = document.getElementById('receiptButtons');

    if (buttons) buttons.style.display = 'none';

    html2canvas(r, { scale: 2, useCORS: true, allowTaint: false, logging: false, backgroundColor: null })
        .then(canvas => {
            if (buttons) buttons.style.display = 'flex';

            const link = document.createElement('a');
            link.download = `Receipt_${document.getElementById('rcptRxNo').innerText}.png`;
            link.href = canvas.toDataURL('image/png');
            link.click();
            showToast('📥 Downloaded!', 'success');
        })
        .catch(e => {
            if (buttons) buttons.style.display = 'flex';
            console.error('[downloadReceipt] html2canvas error:', e);
            showToast('Download failed - opening Print instead.', 'error');
            setTimeout(() => window.print(), 500);
        })
        .finally(() => {
            resetButton(btn);
        });
}

function rxAge(createdAt) {
    const h = (Date.now() - new Date(createdAt).getTime()) / 3600000;
    return { hours: h, bucket: h >= 24 ? 'stale' : h >= 12 ? 'aging' : 'fresh' };
}
/* isProblemDrug now combines both stock locations (no stock_qty exists any more) */
function isProblemDrug(d) {
    const totalQty = (d.store_qty || 0) + (d.dispensary_qty || 0);
    const maxLevel = Number(d.max_stock_level || 100);
    const isLow = totalQty <= 0 || totalQty <= (maxLevel * 0.25);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const isExpired = d.expiry_date && new Date(d.expiry_date) < today;
    return isLow || isExpired;
}
function staleAge(createdAt) {
    return rxAge(createdAt).bucket;
}

let _staffCache = null;
let _staffCacheTime = 0;
const STAFF_CACHE_TTL = 300000;

async function getStaffNames() {
    const now = Date.now();
    if (_staffCache && (now - _staffCacheTime) < STAFF_CACHE_TTL) {
        return _staffCache;
    }
    try {
        const { data } = await db.rpc('view_profiles_public');
        _staffCache = (data || []).slice(0, 1000);
        _staffCacheTime = now;
        return _staffCache;
    } catch (e) {
        console.warn('[getStaffNames] error:', e);
        return _staffCache || [];
    }
}

async function fetchQueue(options) {
    const showLoader = options && options.showLoader === true;
    const queueEl = document.getElementById('pharmacyQueue');

    try {
        if (showLoader && queueEl && allPendingQueue.length === 0) {
            showSkeleton(queueEl, 'cards', 3);
        }

        const { data, error } = await db
            .from('prescriptions')
            .select('id, patient_name, mrn, age, sex, diagnosis, created_at, total_price, prescriber_id, prescription_items(id, saved_drug_name, dose, dose_unit, saved_route, frequency, duration_days, prescribed_quantity, saved_unit, drugs(strength_amount, strength_unit, unit))')
            .eq('status', 'pending')
            .order('created_at')
            .limit(500);

        if (error) {
            console.error('[fetchQueue] DB error:', error);
            showToast('Could not load prescription queue. Please refresh.', 'error');
            return;
        }

        const order = { stale: 0, aging: 1, fresh: 2 };
        allPendingQueue = (data || [])
            .map(rx => ({ ...rx, _age: staleAge(rx.created_at) }))
            .sort((a, b) => {
                const oa = order[a._age], ob = order[b._age];
                if (oa !== ob) return oa - ob;
                return new Date(a.created_at) - new Date(b.created_at);
            });

        try {
            const staffNames = await getStaffNames();
            if (staffNames && staffNames.length) {
                const staffMap = new Map(staffNames.map(s => [s.id, s.full_name]));
                allPendingQueue.forEach(rx => {
                    rx.profiles = { full_name: staffMap.get(rx.prescriber_id) || 'Unknown' };
                });
            }
        } catch (e) {
            console.warn('[fetchQueue] staff names error:', e);
        }

        if (queueShown < 50) queueShown = 50;
        filterQueue(document.getElementById('queueSearch')?.value || '');
    } catch (e) {
        console.error('[fetchQueue] JS error:', e);
        const queueEl2 = document.getElementById('pharmacyQueue');
        if (queueEl2) {
            queueEl2.innerHTML = `
                <div class="alert-item danger" style="text-align:center; padding:20px;">
                    ⚠️ Failed to load queue. Check internet connection.
                    <button class="btn btn-danger btn-sm mt-2" onclick="fetchQueue({showLoader:true})">Try Again</button>
                </div>`;
        }
    } finally {
        if (showLoader && queueEl) hideSkeleton(queueEl);
    }
}

async function loadRecentlyDispensed(options) {
    const showLoader = options && options.showLoader === true;
    const listEl = document.getElementById('recentlyDispensedList');

    try {
        if (showLoader && listEl && allRecentlyDispensed.length === 0) {
            showSkeleton(listEl, 'rows', 4);
        }

        const { data, error } = await db
            .from('recent_history')
            .select('id, rx_id, created_at, prescriptions!recent_history_rx_id_fkey(id, patient_name, rx_number, prescription_items(saved_drug_name, frequency, saved_route, duration_days, saved_unit, drugs(strength_amount, strength_unit, unit)))')
            .eq('hidden', false)
            .order('created_at', { ascending: false })
            .limit(300);

        if (error) {
            console.error('[loadRecentlyDispensed] DB error:', error);
            showToast('Could not load recently dispensed list.', 'error');
            return;
        }

        allRecentlyDispensed = data || [];
        recentlyDispensedShown = 10;
        renderRecentlyDispensed();
    } catch (e) {
        console.error('[loadRecentlyDispensed] JS error:', e);
        showToast('Connection problem loading recent list.', 'error');
    } finally {
        if (showLoader && listEl) hideSkeleton(listEl);
    }
}

function renderRXList() {
    const list = document.getElementById('currentRxList');
    const count = document.getElementById('rxItemCount');
    if (!list || !count) return;
    count.innerText = `(${currentPrescriptionItems.length})`;

    if (currentPrescriptionItems.length === 0) {
        list.innerHTML = '<li class="text-sm text-slate-400 p-2">No items yet.</li>';
        return;
    }

    list.innerHTML = currentPrescriptionItems.map((item, i) => {
        const price = Number(item.price_per_unit) || 0;
        const line = item.total_qty * price;
        return `<li class="p-2 rounded mb-2 flex justify-between items-center" style="background: var(--input-bg); border: 1px solid var(--border-color);">
<div style="flex: 1;">
<div class="font-bold">${esc(item.name)} <span style="color: #0d9488;">×${item.total_qty}</span></div>
<div class="text-xs" style="color: var(--text-muted);">${item.unit === 'Supply' ? 'Supply' : `${esc(item.dose ?? '')}${esc(item.dose_unit ?? '')} ${esc(item.route ?? '')} · ${esc(item.frequency ?? '')} · ${item.duration_days ?? ''}d`} · ${fmtPrice(line)} ETB</div>
</div>
<button class="btn btn-danger btn-sm" data-remove-idx="${i}">✕</button>
</li>`;
    }).join('');

    list.querySelectorAll('[data-remove-idx]').forEach(btn => {
        btn.addEventListener('click', () => {
            currentPrescriptionItems.splice(parseInt(btn.dataset.removeIdx), 1);
            renderRXList();
        });
    });
}

function storePendingSubmission(payload) {
    pendingSubmissions.push(payload);
    try {
        localStorage.setItem('gmh_pending_submissions', JSON.stringify(pendingSubmissions));
    } catch (e) { console.warn('Could not persist pending submission', e); }
}

async function retryPendingSubmissions() {
    if (pendingSubmissions.length === 0) return;
    if (retryInFlight) return;
    if (!navigator.onLine) return;
    retryInFlight = true;

    const remaining = [];
    try {
        for (const p of pendingSubmissions) {
            try {
                const { error } = await db.rpc('submit_prescription', p);
                if (error) {
                    const msg = String(error.message || '');
                    const permanent = msg.includes('DUPLICATE_MRN')
                        || msg.includes('NOT_AUTHORIZED')
                        || msg.includes('SYSTEM_LOCKED')
                        || msg.includes('INVALID')
                        || msg.includes('QTY_TOO_LARGE')
                        || msg.includes('PATIENT_NAME')
                        || msg.includes('MRN_INVALID')
                        || msg.includes('AGE_INVALID')
                        || msg.includes('SEX_INVALID')
                        || msg.includes('DRUG_')
                        || msg.includes('DURATION')
                        || msg.includes('INSUFFICIENT_STOCK')
                        || msg.includes('duplicate key')
                        || msg.includes('unique constraint')
                        || msg.includes('idempotency_key');
                    if (!permanent) remaining.push(p);
                }
            } catch {
                remaining.push(p);
            }
        }
    } finally {
        const hadPending = pendingSubmissions.length > 0;
        pendingSubmissions = remaining;
        try {
            localStorage.setItem('gmh_pending_submissions', JSON.stringify(pendingSubmissions));
        } catch {}
        retryInFlight = false;
        if (hadPending && remaining.length === 0) {
            showToast('✅ Queued prescriptions submitted.', 'success');
        }
    }
}

async function rejectStaff(targetId) {
    if (!canApproveStaff()) return showToast('Not authorized.', 'error');
    showConfirmModal('Reject this staff member? Their profile will be removed. Their login email will remain registered and cannot be reused for a new account.', async () => {
        try {
            const { error } = await db.rpc('reject_staff', { p_target_id: targetId });
            if (error) {
                console.error('[rejectStaff] DB error:', error);
                showToast(friendlyError(error), 'error');
            } else {
                showToast('Staff rejected and removed.', 'success');
                fetchOwnerData();
            }
        } catch (e) {
            console.error('[rejectStaff] JS error:', e);
            showToast('Could not reject staff. ' + friendlyError(e), 'error');
        }
    });
}

let pendingConfirmAction = null;
function openConfirmPhraseModal(action, phrase, onConfirm) {
    pendingConfirmAction = onConfirm;
    document.getElementById('confirmPhraseExpected').innerText = phrase;
    document.getElementById('confirmPhraseInput').value = '';
    const btn = document.getElementById('btnConfirmPhrase');
    btn.disabled = true;

    const inp = document.getElementById('confirmPhraseInput');
    inp.oninput = () => {
        btn.disabled = inp.value !== phrase;
    };
    document.getElementById('confirmPhraseModal').classList.add('active');
}

async function executeConfirmPhrase() {
    if (typeof pendingConfirmAction === 'function') {
        const fn = pendingConfirmAction;
        pendingConfirmAction = null;
        document.getElementById('confirmPhraseModal').classList.remove('active');
        await fn();
    }
}

async function handleClearHistory() {
    document.getElementById('masterDrawer').classList.remove('active');
    document.getElementById('drawerOverlay').classList.remove('active');

    if (!isOwner()) return showToast('Only the Owner can clear history.', 'error');

    const exportId = localStorage.getItem('gmh_last_export_id');
    const exportTime = Number(localStorage.getItem('gmh_last_export_time') || 0);
    if (!exportId || !exportTime || Date.now() - exportTime > 60 * 60 * 1000) {
        return showToast('Export all data first. Deletion requires an export within the last hour.', 'error');
    }

    openConfirmPhraseModal(
        'clear-history',
        'DELETE',
        async () => {
            if (isProcessing) return showToast('Please wait, previous action still running...', 'error');
            markProcessing(true);

            try {
                const { data, error } = await db.rpc('reset_financials', { p_export_id: exportId });

                if (error) {
                    console.error('[handleClearHistory] DB error:', error);
                    showToast(friendlyError(error), 'error');
                    return;
                }

                auditCache = {};
                localStorage.removeItem('gmh_last_export_id');
                localStorage.removeItem('gmh_last_export_time');
                showToast(`Database wiped. Deleted ${data.prescriptions_deleted} RXs, ${data.audit_deleted} audit rows, ${data.stock_deleted} stock adjustments, ${data.stock_receipts_deleted ?? 0} stock receipts, ${data.name_deleted} name changes.`, 'success');
                fetchOwnerData();
            } catch (e) {
                console.error('[handleClearHistory] JS error:', e);
                showToast('Could not clear history. ' + friendlyError(e), 'error');
            } finally {
                isProcessing = false;
                _isProcessingSetAt = 0;
            }
        }
    );
}

async function cleanupChannels() {
    if (pharmChannel) { try { await db.removeChannel(pharmChannel); } catch {} pharmChannel = null; }
    if (prescriberChannel) { try { await db.removeChannel(prescriberChannel); } catch {} prescriberChannel = null; }
    if (ownerChannel) { try { await db.removeChannel(ownerChannel); } catch {} ownerChannel = null; }
    if (prescriberUnackPollTimer) { clearInterval(prescriberUnackPollTimer); prescriberUnackPollTimer = null; }
}

window.addEventListener('popstate', async (event) => {
    if (_suppressPopState) return;
    if (!currentProfile) return;

    const targetRole = event.state?.role;
    if (!targetRole || targetRole === currentViewRole) return;

    _suppressPopState = true;
    try {
        await switchRole(targetRole, true);
    } finally {
        setTimeout(() => { _suppressPopState = false; }, 150);
    }
});

async function switchRole(role, fromBackButton = false) {
    window._roleDataLoaded = false;
    const mySeq = ++roleSwitchSeq;
    document.getElementById('masterDrawer').classList.remove('active');
    document.getElementById('drawerOverlay').classList.remove('active');
    document.querySelectorAll('.modal.active').forEach(m => m.classList.remove('active'));

    await cleanupChannels().catch(() => {});
    queueShown = 50;
    hideAllDashboards();

    if (isHalfAdmin()) {
        if (isPharmacist() && (role === 'owner' || role === 'prescriber')) return showToast('Access denied. You are a Pharmacist Admin.', 'error');
        if (isPrescriber() && (role === 'owner' || role === 'pharmacist')) return showToast('Access denied. You are a Prescriber Admin.', 'error');
        if (!['admin_view', 'pharmacist', 'prescriber'].includes(role)) return showToast('Access denied.', 'error');
    }

    if (!fromBackButton && role !== currentViewRole) {
        history.pushState({ role: role }, '', '');
    }

    const isViewingAsPrescriber = (role === 'prescriber');
    document.getElementById('btnAlerts')?.classList.toggle('hidden', isViewingAsPrescriber);
    document.getElementById('btnPrescriberAck')?.classList.toggle('hidden', !isViewingAsPrescriber);
    window._roleDataLoaded = false;

    if (role === 'owner' || role === 'admin_view') {
        if (mySeq !== roleSwitchSeq) return;
        currentViewRole = role;
        document.getElementById('ownerDashboard').classList.remove('hidden');
        applyOwnerTabGating();
        if (isHalfAdmin()) {
            currentOwnerTab = 'audit';
            activateOwnerTab('audit');
        } else {
            activateOwnerTab(currentOwnerTab || 'store');
        }
        fetchOwnerData().then(() => {
            window._roleDataLoaded = true;
            if (mySeq === roleSwitchSeq) startOwnerRealtime();
        }).catch(() => { window._roleDataLoaded = true; });
    } else if (role === 'pharmacist') {
        if (mySeq !== roleSwitchSeq) return;
        currentViewRole = role;
        document.getElementById('pharmacistDashboard').classList.remove('hidden');
        if (allPendingQueue.length) renderQueue();
        if (allRecentlyDispensed.length) renderRecentlyDispensed();
        initPharmacist();
    } else if (role === 'prescriber') {
        if (mySeq !== roleSwitchSeq) return;
        currentViewRole = role;
        document.getElementById('prescriberDashboard').classList.remove('hidden');
        renderFavorites();
        renderPrescriberHistory();
        renderRXList();
        initPrescriber();
        recomputeBadge();
    }
    if (mySeq === roleSwitchSeq) updateLiveDot(navigator.onLine ? 'connected' : 'offline');
}

async function waitForRoleDashboard(role) {
    const started = Date.now();
    while (Date.now() - started < 20000) {
        if (window._roleDataLoaded) return;
        await new Promise(r => setTimeout(r, 150));
    }
}

function hideAllDashboards() {
    document.getElementById('prescriberDashboard')?.classList.add('hidden');
    document.getElementById('pharmacistDashboard')?.classList.add('hidden');
    document.getElementById('ownerDashboard')?.classList.add('hidden');
    document.getElementById('systemLockedScreen')?.classList.add('hidden');
}

function buildDrawerMenu() {
    const rc = document.getElementById('drawerRoleContainer');
    if (!rc) return;
    rc.innerHTML = '';
    const owner = isOwner();
    const fa = isFullAdmin();
    const ha = isHalfAdmin();
    const mgr = owner || fa;

    document.getElementById('drawerAppNameContainer').classList.toggle('hidden', !owner);
    document.getElementById('drawerLockContainer').classList.toggle('hidden', !owner);
    document.getElementById('drawerClearHistoryBtn').classList.toggle('hidden', !owner);
    document.getElementById('drawerExportBtn').classList.toggle('hidden', !owner);
    document.getElementById('drawerAuditContainer').classList.toggle('hidden', !canSeeAudit());

    const roleButtons = [];
    if (mgr) {
        roleButtons.push({ label: '👑 Owner View', role: 'owner' });
        if (owner) roleButtons.push({ label: '🛡️ Admin Management', action: 'openAdminModal' });
        roleButtons.push({ label: '💊 Pharmacist', role: 'pharmacist' });
        roleButtons.push({ label: '🩺 Prescriber', role: 'prescriber' });
    } else if (ha) {
        if (isPharmacist()) {
            roleButtons.push({ label: '💊 Pharmacist', role: 'pharmacist' });
            roleButtons.push({ label: '🛡️ Admin (View)', role: 'admin_view' });
        } else if (isPrescriber()) {
            roleButtons.push({ label: '🩺 Prescriber', role: 'prescriber' });
            roleButtons.push({ label: '🛡️ Admin (View)', role: 'admin_view' });
        }
    } else {
        if (isPharmacist()) roleButtons.push({ label: '💊 Pharmacist', role: 'pharmacist' });
        else if (isPrescriber()) roleButtons.push({ label: '🩺 Prescriber', role: 'prescriber' });
    }

    rc.innerHTML = roleButtons.map(b => {
        if (b.action) return `<button class="role-btn" data-role-action="${b.action}">${b.label}</button>`;
        return `<button class="role-btn" data-role-switch="${b.role}">${b.label}</button>`;
    }).join('');
}

async function toggleSystemLock() {
    if (!isOwner()) return showToast('Only the Owner can lock or unlock the system.', 'error');
    const ns = !appSettings.system_locked;
    if (ns) {
        showConfirmModal('Lock the system? This will block all prescriptions until unlocked.', () => _doToggleSystemLock(ns));
        return;
    }
    _doToggleSystemLock(ns);
}

async function _doToggleSystemLock(ns) {
    try {
        const { error } = await db.from('settings').update({ system_locked: ns }).eq('id', 1);
        if (error) {
            console.error('[toggleSystemLock] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        appSettings.system_locked = ns;
        document.getElementById('toggle-lock').classList.toggle('active', ns);
        try { sessionStorage.removeItem('gmh_settings_cache'); } catch {}
        showToast(`System ${ns ? 'locked' : 'unlocked'}.`, 'success');
    } catch (e) {
        console.error('[toggleSystemLock] JS error:', e);
        showToast('Could not toggle system lock. ' + friendlyError(e), 'error');
    }
}

async function saveAppName() {
    if (!isOwner()) return showToast('Only the owner can change the app name.', 'error');

    const n = document.getElementById('setAppName').value.trim();
    if (!n) return showToast('App name cannot be empty.', 'error');

    try {
        const { error } = await db.from('settings').update({ app_name: n }).eq('id', 1);
        if (error) {
            console.error('[saveAppName] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }

        appSettings.app_name = n;
        document.title = n;
        document.getElementById('headerAppName').innerText = n;
        document.getElementById('loginAppName').innerText = n;
        try { sessionStorage.removeItem('gmh_settings_cache'); } catch {}

        document.getElementById('masterDrawer').classList.remove('active');
        document.getElementById('drawerOverlay').classList.remove('active');

        showToast('App name updated.', 'success');
    } catch (e) {
        console.error('[saveAppName] JS error:', e);
        showToast('Could not save app name. ' + friendlyError(e), 'error');
    }
}

async function openAlertsModal() {
    const modal = document.getElementById('alertsModal');
    const list = document.getElementById('alertsList');
    const bellBtn = document.getElementById('btnAlerts');

    if (modal.classList.contains('active') || bellBtn?.disabled) return;
    if (bellBtn) { bellBtn.disabled = true; bellBtn.style.opacity = '0.5'; }

    showSkeleton(list, 'rows', 4);

    try {
        let html = '';
        let hasAlerts = false;

        if (isHalfAdmin()) {
            html += '<div class="alert-item info">🛡️ You have Half Admin access.</div>';
        }

        if (currentViewRole === 'pharmacist') {
            if (allPendingQueue.length === 0) {
                html += '<div class="alert-item info">Queue is empty.</div>';
            } else {
                allPendingQueue.forEach(rx => {
                    html += `<div class="alert-item warning">📝 New RX for ${esc(rx.patient_name)}</div>`;
                });
                hasAlerts = true;
            }
        } else if (currentViewRole === 'owner' || currentViewRole === 'admin_view') {
            const { data: staffData, error: staffErr } = await db
                .from('profiles')
                .select('full_name')
                .eq('is_approved', false);

            if (!staffErr && staffData && staffData.length > 0) {
                staffData.forEach(s => {
                    html += `<div class="alert-item warning">👤 Staff pending approval: ${esc(s.full_name)}</div>`;
                    hasAlerts = true;
                });
            }

            const today = new Date();
            today.setHours(0, 0, 0, 0);

            const drugIssues = [];
            (ownerInventoryAll || []).forEach(d => {
                const issues = [];
                let severity = null;
                const totalQty = (d.store_qty || 0) + (d.dispensary_qty || 0);
                const maxLevel = Number(d.max_stock_level || 100);

                if (totalQty <= 0) {
                    issues.push('OUT OF STOCK');
                    severity = 'danger';
                } else if (totalQty <= (maxLevel * 0.25)) {
                    issues.push(`LOW STOCK (${totalQty} left)`);
                    if (!severity) severity = 'warning';
                }

                if (d.expiry_date && new Date(d.expiry_date) < today) {
                    issues.push('EXPIRED');
                    severity = 'danger';
                }

                if (issues.length > 0) {
                    drugIssues.push({ name: d.name, issues, severity });
                }
            });

            drugIssues.sort((a, b) => {
                const order = { danger: 0, warning: 1 };
                return order[a.severity] - order[b.severity];
            });

            drugIssues.forEach(d => {
                const icon = d.severity === 'danger' ? '🔴' : '⚠️';
                html += `<div class="alert-item ${d.severity}">${icon} ${esc(d.name)} — ${d.issues.join(' · ')}</div>`;
                hasAlerts = true;
            });
        }

        if (!hasAlerts && !html) {
            if (ownerInventoryAll.length === 0 && (currentViewRole === 'owner' || currentViewRole === 'admin_view')) {
                list.innerHTML = '<div class="alert-item info">Loading inventory alerts…</div>';
                modal.classList.add('active');
                await fetchOwnerData();
                await openAlertsModalForce();
                return;
            } else {
                html = '<div class="alert-item info">Everything is okay.</div>';
            }
        }

        list.innerHTML = html;
        modal.classList.add('active');
    } catch (e) {
        console.error('[openAlertsModal] error:', e);
        list.innerHTML = '<div class="alert-item danger">Could not load alerts. Check your connection.</div>';
        modal.classList.add('active');
    } finally {
        hideSkeleton(list);
        if (bellBtn) { bellBtn.disabled = false; bellBtn.style.opacity = '1'; }
    }
}

async function openAlertsModalForce() {
    const modal = document.getElementById('alertsModal');
    if (modal) modal.classList.remove('active');
    await openAlertsModal();
}

function updateBadge(count) {
    const b = document.getElementById('alertBadge');
    if (!b) return;
    if (count > 0) {
        b.innerText = count > 9 ? '9+' : String(count);
        b.classList.remove('hidden');
    } else {
        b.classList.add('hidden');
    }
}

async function saveProfile() {
    const nn = document.getElementById('editProfileName').value.trim();
    if (!nn) return showToast('Name cannot be empty.', 'error');
    if (nn.length > 20) return showToast('Name must be 20 characters or fewer.', 'error');

    const btn = document.getElementById('btnSaveProfile');
    setButtonLoading(btn, 'Saving...');

    try {
        const { error } = await db.rpc('update_my_name', { new_name: nn });
        if (error) {
            if (String(error.message).includes('NAME_CHANGE_COOLDOWN')) {
                document.getElementById('nameCooldownHint').classList.remove('hidden');
                document.getElementById('nameCooldownHint').innerText = 'You can change your name only once per week.';
            }
            console.error('[saveProfile] DB error:', error);
            showToast(friendlyError(error), 'error');
            return;
        }
        currentProfile.full_name = nn;
        cacheSet('cached_profile', currentProfile);
        document.getElementById('userNameDisplay').innerText = nn;
        document.getElementById('profileModal').classList.remove('active');
        showToast('Name updated.', 'success');
    } catch (e) {
        console.error('[saveProfile] JS error:', e);
        showToast('Could not save name. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
    }
}

async function savePassword() {
    const oldPassword = document.getElementById('editProfileOldPassword').value;
    const newPassword = document.getElementById('editProfilePassword').value;

    if (!oldPassword) {
        return showToast('Enter your current password first.', 'error');
    }
    if (!newPassword || newPassword.length < 8) {
        return showToast('New password must be at least 8 characters.', 'error');
    }
    if (oldPassword === newPassword) {
        return showToast('New password must be different from current password.', 'error');
    }

    const email = currentUser?.email;
    if (!email) {
        return showToast('Could not determine your email. Please log in again.', 'error');
    }

    const btn = document.getElementById('btnSavePassword');
    setButtonLoading(btn, 'Verifying...');

    try {
        const { error: reauthErr } = await db.auth.signInWithPassword({
            email: email,
            password: oldPassword
        });

        if (reauthErr) {
            console.error('[savePassword] reauth error:', reauthErr);
            showToast('Current password is incorrect.', 'error');
            return;
        }

        btn.innerText = 'Updating...';
        const { error } = await db.auth.updateUser({ password: newPassword });

        if (error) {
            console.error('[savePassword] DB error:', error);
            showToast(friendlyError(error), 'error');
        } else {
            showToast('✅ Password updated successfully!', 'success');
            document.getElementById('editProfileOldPassword').value = '';
            document.getElementById('editProfilePassword').value = '';
            document.getElementById('profileModal').classList.remove('active');
        }
    } catch (e) {
        console.error('[savePassword] JS error:', e);
        showToast('Could not update password. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
    }
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 3 of 8)
   Prescriber: renderFavorites, quickAddFav, loadFavoritesCache, loadRealFavorites,
   updateDrugDropdownHighlight, handleDrugSearchKeydown, debouncedSearchDrug,
   searchDrugs, applySupplyModeUI, selectDrug, updateQuantityContainer, addDrugToRX,
   loadPrescriberHistory, rxHistoryRowHtml, renderPrescriberHistory, openHistoryModal,
   renderHistoryModalList, handleDrugSearchInput, toggleHistory, handleHistoryMore,
   handleHistorySearchInput, initPrescriber, resolveUnitForItem, renderQueue.
   ===================================================================== */

function renderFavorites() {
    const c = document.getElementById('favoritesContainer');
    if (!c) return;
    const d = favList.slice(0, 5);
    if (d.length === 0) {
        c.innerHTML = '<div class="text-xs text-slate-400">No favorites yet.</div>';
        return;
    }
    c.innerHTML = d.map(f => `<button class="fav-btn" data-fav="${esc(f)}">${esc(f)}</button>`).join('');
    c.querySelectorAll('[data-fav]').forEach(btn => {
        btn.addEventListener('click', () => quickAddFav(btn.dataset.fav));
    });
}

function quickAddFav(name) {
    const d = prescriberDrugs.find(x => x.name.toLowerCase().includes(String(name).toLowerCase()));
    if (d) selectDrug(d);
    else showToast('Not in stock', 'error');
}

function loadFavoritesCache() {
    const cached = localStorage.getItem('gmh_favs');
    if (!cached) return [];
    try {
        const arr = JSON.parse(cached);
        if (!Array.isArray(arr)) return [];
        return arr.filter(x => typeof x === 'string').slice(0, 50);
    } catch {
        localStorage.removeItem('gmh_favs');
        return [];
    }
}

async function loadRealFavorites(options) {
    const showLoader = options && options.showLoader === true;
    const container = document.getElementById('favoritesContainer');

    try {
        favList = loadFavoritesCache();
        if (favList.length) renderFavorites();
        else if (showLoader && container) showSkeleton(container, 'rows', 1);

        const { data: topDrugs, error } = await db.rpc('get_my_top_drugs', { p_limit: 20 });

        if (error) {
            console.warn('[loadRealFavorites] RPC error:', error);
            if (!favList.length) {
                favList = ['Paracetamol', 'Amoxicillin', 'Ibuprofen'];
            }
            renderFavorites();
            return;
        }

        if (topDrugs && topDrugs.length) {
            favList = topDrugs.map(d => d.drug_name);
            cacheSet('cached_favorites', favList);
            localStorage.setItem('gmh_favs', JSON.stringify(favList.slice(0, 20)));
        } else if (!favList.length) {
            favList = ['Paracetamol', 'Amoxicillin', 'Ibuprofen'];
        }
        renderFavorites();
    } catch (e) {
        console.error('[loadRealFavorites] error:', e);
        if (!favList.length) {
            favList = ['Paracetamol', 'Amoxicillin', 'Ibuprofen'];
            renderFavorites();
        }
    }
}

let _drugDropdownIdx = -1;

function updateDrugDropdownHighlight() {
    const dd = document.getElementById('drugDropdown');
    if (!dd) return;
    dd.querySelectorAll('.dropdown-item').forEach((el, i) => {
        el.style.background = (i === _drugDropdownIdx) ? 'var(--input-bg)' : '';
    });
}

function handleDrugSearchKeydown(e) {
    const dd = document.getElementById('drugDropdown');
    if (!dd || dd.classList.contains('hidden')) return;
    const items = dd.querySelectorAll('[data-drug-id]');
    if (items.length === 0) return;

    if (e.key === 'ArrowDown') {
        e.preventDefault();
        _drugDropdownIdx = Math.min(_drugDropdownIdx + 1, items.length - 1);
        updateDrugDropdownHighlight();
    } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        _drugDropdownIdx = Math.max(_drugDropdownIdx - 1, 0);
        updateDrugDropdownHighlight();
    } else if (e.key === 'Enter' && _drugDropdownIdx >= 0) {
        e.preventDefault();
        items[_drugDropdownIdx]?.click();
        _drugDropdownIdx = -1;
    } else if (e.key === 'Escape') {
        dd.classList.add('hidden');
        _drugDropdownIdx = -1;
    }
}

function debouncedSearchDrug(val) {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => searchDrugs(val), 200);
}

function searchDrugs(query) {
    const dd = document.getElementById('drugDropdown');
    if (!dd) return;

    _drugDropdownIdx = -1;
    if (!query || query.length < 1) {
        dd.classList.add('hidden');
        document.getElementById('doseFields').classList.add('hidden');
        return;
    }

    /* Prescriber search uses DISPENSARY stock only (drugs available for prescription) */
    const f = prescriberDrugs.filter(d => d.name.toLowerCase().includes(query.toLowerCase()) && (d.dispensary_qty || 0) > 0);

    if (f.length === 0) {
        dd.innerHTML = '<div class="dropdown-item">No drugs found</div>';
        dd.classList.remove('hidden');
        return;
    }

    dd.innerHTML = f.slice(0, 20).map(d =>
        `<div class="dropdown-item" data-drug-id="${d.id}">
            <span>${esc(d.name)}${d.strength_amount ? ' ' + esc(d.strength_amount) + esc(d.strength_unit || '') : ''}</span>
            <span>${d.dispensary_qty || 0} in dispensary</span>
        </div>`
    ).join('');

    dd.querySelectorAll('[data-drug-id]').forEach(el => {
        el.addEventListener('click', () => {
            const drug = prescriberDrugs.find(x => x.id === el.dataset.drugId);
            if (drug) selectDrug(drug);
        });
    });

    dd.classList.remove('hidden');
}

function applySupplyModeUI() {
    const isSupply = selectedDrug && selectedDrug.unit === 'Supply';
    const doseRow1 = document.querySelector('#doseFields > .flex.gap-2.mb-4');
    const doseRow2 = doseRow1 ? doseRow1.nextElementSibling : null;
    const doseInput = document.getElementById('docDose');
    const doseUnit = document.getElementById('docDoseUnit');
    const route = document.getElementById('docRoute');
    const freq = document.getElementById('docFrequency');
    const durWrap = document.getElementById('durationWrapper');
    const durInput = document.getElementById('docDuration');

    if (isSupply) {
        if (doseRow1) doseRow1.classList.add('hidden');
        if (doseRow2) doseRow2.classList.add('hidden');
        if (doseInput) { doseInput.value = '1'; }
        if (doseUnit) { doseUnit.value = 'mg'; }
        if (route) { route.value = 'PO'; }
        if (freq) { freq.value = 'OD'; }
        if (durWrap) durWrap.classList.add('hidden');
        if (durInput) durInput.value = '';
    } else {
        if (doseRow1) doseRow1.classList.remove('hidden');
        if (doseRow2) doseRow2.classList.remove('hidden');
    }
}

function selectDrug(drug) {
    selectedDrug = drug;
    document.getElementById('drugDropdown').classList.add('hidden');
    document.getElementById('docDrugSearch').value = drug.name;
    document.getElementById('doseFields').classList.remove('hidden');
    document.getElementById('selectedDrugDisplay').innerText = `Selected: ${drug.name} — ${drug.dispensary_qty || 0} in dispensary`;

    const doseInput = document.getElementById('docDose');
    const doseUnit = document.getElementById('docDoseUnit');
    const ruleB = RULE_B_FORMS.includes(drug.unit);

    if (ruleB) {
        doseInput.value = '';
        doseUnit.value = 'ml';
    } else {
        doseInput.value = drug.strength_amount || '';
        if (drug.strength_unit) doseUnit.value = drug.strength_unit;
    }
    document.getElementById('docDuration').value = '';

    applySupplyModeUI();
    updateQuantityContainer();
}

function updateQuantityContainer() {
    const container = document.getElementById('quantityContainer');
    const label = document.getElementById('quantityLabel');
    const hint = document.getElementById('quantityHint');
    const qtyInput = document.getElementById('docQuantity');
    const durationInput = document.getElementById('docDuration');
    const durationWrapper = document.getElementById('durationWrapper');

    if (!selectedDrug) {
        container.classList.add('hidden');
        return;
    }

    if (selectedDrug.unit === 'Supply') {
        durationWrapper.classList.add('hidden');
        durationInput.value = '';
        container.classList.remove('hidden');
        label.innerText = 'Quantity';
        hint.innerText = 'Enter the number of supply units to dispense.';
        qtyInput.setAttribute('min', '1');
        qtyInput.setAttribute('placeholder', 'e.g. 1');
        return;
    }

    const isRuleA = RULE_A_FORMS.includes(selectedDrug.unit);
    const freq = document.getElementById('docFrequency').value;
    const isScheduled = SCHEDULED_FREQUENCIES.includes(freq);

    if (NON_SCHEDULED_FREQUENCIES.includes(freq)) {
        durationWrapper.classList.add('hidden');
        durationInput.value = '';
    } else {
        durationWrapper.classList.remove('hidden');
    }

    if (isRuleA && isScheduled) {
        container.classList.add('hidden');
        qtyInput.value = '';
        qtyInput.removeAttribute('min');
        qtyInput.removeAttribute('placeholder');
        return;
    }

    if (isRuleA && NON_SCHEDULED_FREQUENCIES.includes(freq)) {
        container.classList.remove('hidden');
        label.innerText = `Quantity (min ${MIN_PRN_STAT_QTY} pills)`;
        hint.innerText = `PRN/STAT prescriptions require a manual pill count (minimum ${MIN_PRN_STAT_QTY}).`;
        qtyInput.setAttribute('min', String(MIN_PRN_STAT_QTY));
        qtyInput.setAttribute('placeholder', `≥ ${MIN_PRN_STAT_QTY}`);
        return;
    }

    container.classList.remove('hidden');
    label.innerText = `Quantity (in ${selectedDrug.unit} units)`;
    hint.innerText = `Enter the number of ${selectedDrug.unit} units to dispense.`;
    qtyInput.setAttribute('min', '1');
    qtyInput.setAttribute('placeholder', 'e.g. 1');
}

function addDrugToRX() {
    if (!selectedDrug) return showToast('Select a drug first.', 'error');
    const avail = selectedDrug.dispensary_qty || 0;

    if (selectedDrug.unit === 'Supply') {
        const qtyRaw = document.getElementById('docQuantity').value.trim();
        const qtyParsed = parseFloat(qtyRaw);
        if (!isFiniteNum(qtyParsed) || qtyParsed < 1) {
            return showToast('Quantity must be a positive whole number.', 'error');
        }
        let rounded = roundUpToInt(qtyRaw);
        if (!isPositiveInt(rounded)) {
            return showToast('Quantity must be a positive whole number.', 'error');
        }
        if (String(rounded) !== qtyRaw) {
            document.getElementById('docQuantity').value = String(rounded);
        }
        if (rounded > avail) {
            return showToast(`Only ${avail} in dispensary.`, 'error');
        }
        if (currentPrescriptionItems.length >= MAX_ITEMS) {
            return showToast(`Maximum ${MAX_ITEMS} items per prescription.`, 'error');
        }
        currentPrescriptionItems.push({
            drug_id: selectedDrug.id,
            name: selectedDrug.name,
            unit: selectedDrug.unit,
            dose: null,
            dose_unit: null,
            route: null,
            frequency: null,
            duration_days: null,
            total_qty: rounded,
            price_per_unit: selectedDrug.price_per_unit
        });
        renderRXList();
        selectedDrug = null;
        document.getElementById('doseFields').classList.add('hidden');
        document.getElementById('docDrugSearch').value = '';
        document.getElementById('docQuantity').value = '';
        document.getElementById('docDose').value = '';
        document.getElementById('docFrequency').value = 'TID';
        document.getElementById('docDuration').value = '';
        document.getElementById('docRoute').value = 'PO';
        document.getElementById('docDoseUnit').value = 'mg';
        updateQuantityContainer();
        return;
    }

    const freq = document.getElementById('docFrequency').value;
    const isRuleA = RULE_A_FORMS.includes(selectedDrug.unit);
    const isScheduled = SCHEDULED_FREQUENCIES.includes(freq);

    const doseRaw = document.getElementById('docDose').value.trim();
    const dose = parseFloat(doseRaw);
    if (!isPositiveNum(dose)) {
        return showToast('Dose must be a positive number.', 'error');
    }

    const doseUnit = document.getElementById('docDoseUnit').value;
    const route = document.getElementById('docRoute').value;

    let duration = null;

    if (!NON_SCHEDULED_FREQUENCIES.includes(freq)) {
        const durRaw = document.getElementById('docDuration').value.trim();
        duration = parseInt(durRaw);
        if (!isFiniteNum(duration) || duration < 1 || duration > 365) {
            return showToast('Duration must be a whole number between 1 and 365 days.', 'error');
        }
        const durRounded = roundUpToInt(durRaw);
        if (Number.isFinite(durRounded) && durRounded !== parseInt(durRaw)) {
            duration = durRounded;
            document.getElementById('docDuration').value = String(duration);
        }
        if (duration < 1 || duration > 365) {
            return showToast('Duration must be between 1 and 365 days.', 'error');
        }
    }

    let totalQty = null;

    if (isRuleA && isScheduled) {
        const times = TIMES_PER_DAY[freq];
        const strengthAmount = parseFloat(selectedDrug.strength_amount) || 1;
        const strengthUnit = (selectedDrug.strength_unit || '').toLowerCase();
        const doseUnitLower = (doseUnit || '').toLowerCase();
        let adjustedDose = dose;
        if (strengthUnit === 'g' && doseUnitLower === 'mg') adjustedDose = dose / 1000;
        else if (strengthUnit === 'mg' && doseUnitLower === 'g') adjustedDose = dose * 1000;
        const computed = Math.ceil((adjustedDose / strengthAmount) * times * duration);
        if (!isPositiveInt(computed)) {
            return showToast('Could not compute quantity. Check dose and drug strength.', 'error');
        }
        totalQty = computed;
    } else {
        const qtyRaw = document.getElementById('docQuantity').value.trim();
        const qtyParsed = parseFloat(qtyRaw);
        if (!isFiniteNum(qtyParsed) || qtyParsed < 1) {
            return showToast('Quantity must be a positive whole number.', 'error');
        }
        let rounded = roundUpToInt(qtyRaw);
        if (!isPositiveInt(rounded)) {
            return showToast('Quantity must be a positive whole number.', 'error');
        }
        if (String(rounded) !== qtyRaw) {
            document.getElementById('docQuantity').value = String(rounded);
            showToast(`Rounded up to ${rounded}`, 'success');
        }
        if (isRuleA && rounded < MIN_PRN_STAT_QTY) {
            return showToast(`PRN/STAT prescriptions require at least ${MIN_PRN_STAT_QTY} pills.`, 'error');
        }
        totalQty = rounded;
    }

    if (totalQty > avail) {
        return showToast(`Only ${avail} in dispensary.`, 'error');
    }

    if (currentPrescriptionItems.length >= MAX_ITEMS) {
        return showToast(`Maximum ${MAX_ITEMS} items per prescription.`, 'error');
    }

    currentPrescriptionItems.push({
        drug_id: selectedDrug.id,
        name: selectedDrug.name,
        unit: selectedDrug.unit,
        dose: dose,
        dose_unit: doseUnit,
        route: route,
        frequency: freq,
        duration_days: duration,
        total_qty: totalQty,
        price_per_unit: selectedDrug.price_per_unit
    });

    renderRXList();
    selectedDrug = null;
    document.getElementById('doseFields').classList.add('hidden');
    document.getElementById('docDrugSearch').value = '';
    document.getElementById('docQuantity').value = '';
    document.getElementById('docDose').value = '';
    document.getElementById('docFrequency').value = 'TID';
    document.getElementById('docDuration').value = '';
    document.getElementById('docRoute').value = 'PO';
    document.getElementById('docDoseUnit').value = 'mg';
    updateQuantityContainer();
}

async function loadPrescriberHistory(options) {
    const showLoader = options && options.showLoader === true;
    const div = document.getElementById('prescriberHistory');

    try {
        if (showLoader && div && prescriberHistoryAll.length === 0) {
            showSkeleton(div, 'rows', 3);
        }

        const { data } = await db
            .from('prescriptions')
            .select('id, patient_name, mrn, rx_number, status, created_at, total_price, prescription_items(saved_drug_name, saved_unit, frequency, saved_route, duration_days)')
            .eq('prescriber_id', currentUser.id)
            .order('created_at', { ascending: false })
            .limit(200);
        prescriberHistoryAll = data || [];
        cacheSet('cached_history', prescriberHistoryAll);
        prescriberHistoryShown = 10;
        renderPrescriberHistory();
    } catch (e) {
        console.error('[loadPrescriberHistory] error:', e);
        prescriberHistoryAll = [];
        renderPrescriberHistory();
    } finally {
        if (showLoader && div) hideSkeleton(div);
    }
}

function rxHistoryRowHtml(rx) {
    const cls = rx.status === 'dispensed' ? 'status-ok' : (rx.status === 'rejected' ? 'status-rej' : 'status-low');
    const itemsHtml = (rx.prescription_items || []).map(i =>
        i.saved_unit === 'Supply'
            ? `${esc(i.saved_drug_name)} (Supply)`
            : `${esc(i.saved_drug_name)} (${esc(i.frequency)} ${esc(i.saved_route)}${i.duration_days ? ' ' + i.duration_days + 'd' : ''})`
    ).join(', ');
    return `<div class="history-row" style="flex-direction:column; align-items:stretch; gap:4px;">
<div class="flex justify-between items-center">
<div class="font-bold">${esc(rx.patient_name)}</div>
<span class="${cls}">${esc(rx.status)}</span>
</div>
<div class="text-xs" style="color: var(--text-muted);">${esc(rx.rx_number)} · ${esc(rx.mrn)} · ${new Date(rx.created_at).toLocaleDateString()}</div>
<div class="text-xs font-bold" style="color:#0d9488;">💊 ${itemsHtml}</div>
</div>`;
}

function renderPrescriberHistory() {
    const div = document.getElementById('prescriberHistory');
    const btn = document.getElementById('btnHistoryMore');
    if (!div) return;

    const isOpen = sessionStorage.getItem('gmh_history_open') === 'true';
    const icon = document.getElementById('historyToggleIcon');
    if (icon) icon.innerText = isOpen ? '▲' : '▼';
    div.style.display = isOpen ? 'block' : 'none';

    if (!isOpen) return;

    if (prescriberHistoryAll.length === 0) {
        div.innerHTML = '<p class="text-sm text-slate-400">No history yet.</p>';
        btn?.classList.add('hidden');
        return;
    }

    const shown = prescriberHistoryAll.slice(0, prescriberHistoryShown);
    div.innerHTML = shown.map(rxHistoryRowHtml).join('');

    if (prescriberHistoryShown < prescriberHistoryAll.length) btn?.classList.remove('hidden');
    else btn?.classList.add('hidden');
}

function openHistoryModal() {
    historyModalAll = prescriberHistoryAll;
    document.getElementById('historySearch').value = '';
    renderHistoryModalList('');
    document.getElementById('historyModal').classList.add('active');
}

function renderHistoryModalList(q) {
    const qq = (q || '').toLowerCase();
    const filtered = historyModalAll.filter(rx =>
        !qq || (rx.patient_name || '').toLowerCase().includes(qq) || (rx.mrn || '').toLowerCase().includes(qq)
    );
    const list = document.getElementById('historyModalList');
    if (!list) return;
    if (filtered.length === 0) {
        list.innerHTML = '<p class="text-sm text-slate-400 p-4">No prescriptions found.</p>';
        return;
    }
    list.innerHTML = filtered.map(rxHistoryRowHtml).join('');
}

function handleDrugSearchInput(e) {
    debouncedSearchDrug(e.target.value);
}

function toggleHistory() {
    const current = sessionStorage.getItem('gmh_history_open') === 'true';
    sessionStorage.setItem('gmh_history_open', (!current).toString());
    renderPrescriberHistory();
}

function handleHistoryMore() {
    prescriberHistoryShown += 10;
    renderPrescriberHistory();
}

function handleHistorySearchInput(e) {
    renderHistoryModalList(e.target.value);
}

async function initPrescriber() {
    const mySeq = roleSwitchSeq;

    const historyContainer = document.getElementById('prescriberHistory');
    if (prescriberHistoryAll.length === 0) showSkeleton(historyContainer, 'rows', 3);

    try {
        const stale = !prescriberDrugs.length || (Date.now() - prescriberDrugsCacheTime > DRUGS_CACHE_TTL);
        if (stale) {
            /* Prescriber fetch: only drugs with DISPENSARY stock */
            const { data } = await db.from('drugs').select('id, name, unit, strength_amount, strength_unit, dispensary_qty, price_per_unit, expiry_date').gt('dispensary_qty', 0).order('name');
            if (mySeq !== roleSwitchSeq) return;
            if (data) {
                const today = new Date();
                today.setHours(0, 0, 0, 0);
                prescriberDrugs = data.filter(d => new Date(d.expiry_date) >= today);
                prescriberDrugsCacheTime = Date.now();
                try { sessionStorage.setItem('gmh_prescriber_drugs_cache', JSON.stringify({ data: prescriberDrugs, time: prescriberDrugsCacheTime })); } catch {}
            }
        }

        await Promise.all([
            loadRealFavorites({ showLoader: false }),
            loadPrescriberHistory({ showLoader: false })
        ]);

        if (mySeq !== roleSwitchSeq) return;
        hideSkeleton(historyContainer);
        renderRXList();
        window._roleDataLoaded = true;
    } catch (e) {
        if (mySeq !== roleSwitchSeq) return;
        hideSkeleton(historyContainer);
        console.error('[initPrescriber] load error:', e);
        showToast('Could not load prescription data. Please refresh.', 'error');
        window._roleDataLoaded = true;
    }

    const searchInput = document.getElementById('docDrugSearch');
    if (searchInput) {
        searchInput.removeEventListener('input', handleDrugSearchInput);
        searchInput.addEventListener('input', handleDrugSearchInput);
        searchInput.removeEventListener('keydown', handleDrugSearchKeydown);
        searchInput.addEventListener('keydown', handleDrugSearchKeydown);
    }

    const mrnInput = document.getElementById('docPatientMRN');
    if (mrnInput) {
        mrnInput.removeEventListener('input', filterMRNInput);
        mrnInput.addEventListener('input', filterMRNInput);
    }

    document.getElementById('docFrequency')?.removeEventListener('change', updateQuantityContainer);
    document.getElementById('docFrequency')?.addEventListener('change', updateQuantityContainer);
    document.getElementById('btnAddDrug')?.removeEventListener('click', addDrugToRX);
    document.getElementById('btnAddDrug')?.addEventListener('click', addDrugToRX);
    document.getElementById('btnSubmitRX')?.removeEventListener('click', submitPrescription);
    document.getElementById('btnSubmitRX')?.addEventListener('click', submitPrescription);
    document.getElementById('btnHistoryMore')?.removeEventListener('click', handleHistoryMore);
    document.getElementById('btnHistoryMore')?.addEventListener('click', handleHistoryMore);
    document.getElementById('historyToggle')?.removeEventListener('click', toggleHistory);
    document.getElementById('historyToggle')?.addEventListener('click', toggleHistory);
    document.getElementById('btnOpenHistoryModal')?.removeEventListener('click', openHistoryModal);
    document.getElementById('btnOpenHistoryModal')?.addEventListener('click', openHistoryModal);
    document.getElementById('historySearch')?.removeEventListener('input', handleHistorySearchInput);
    document.getElementById('historySearch')?.addEventListener('input', handleHistorySearchInput);

    if (navigator.onLine) retryPendingSubmissions();

    await recomputeBadge();

    try {
        if (prescriberChannel) {
            try { db.removeChannel(prescriberChannel); } catch (e) {}
            prescriberChannel = null;
        }

        prescriberChannel = db.channel('prescriber-live-updates')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'drugs' }, (payload) => {
                if (document.hidden) return;
                const row = payload.new;
                if (!row || (row.dispensary_qty || 0) <= 0) return;
                if (row.expiry_date && new Date(row.expiry_date) < new Date()) return;
                const idx = prescriberDrugs.findIndex(d => d.id === row.id);
                if (idx === -1) prescriberDrugs.push(row);
                else prescriberDrugs[idx] = { ...prescriberDrugs[idx], ...row };
                prescriberDrugs.sort((a, b) => a.name.localeCompare(b.name));
                prescriberDrugsCacheTime = Date.now();
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'drugs' }, (payload) => {
                if (document.hidden) return;
                const row = payload.new;
                if (!row) return;
                const idx = prescriberDrugs.findIndex(d => d.id === row.id);
                const expired = row.expiry_date && new Date(row.expiry_date) < new Date();
                if ((row.dispensary_qty || 0) <= 0 || expired) {
                    if (idx !== -1) prescriberDrugs.splice(idx, 1);
                    return;
                }
                if (idx === -1) {
                    prescriberDrugs.push(row);
                    prescriberDrugs.sort((a, b) => a.name.localeCompare(b.name));
                } else {
                    prescriberDrugs[idx] = { ...prescriberDrugs[idx], ...row };
                }
                prescriberDrugsCacheTime = Date.now();
            })
            .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'drugs' }, (payload) => {
                if (document.hidden) return;
                const oldRow = payload.old;
                if (!oldRow) return;
                prescriberDrugs = prescriberDrugs.filter(d => d.id !== oldRow.id);
                prescriberDrugsCacheTime = Date.now();
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'prescriptions' }, (payload) => {
                const row = payload.new || {};
                if (row.prescriber_id === currentUser?.id && (row.status === 'dispensed' || row.status === 'rejected')) {
                    recomputeBadge();
                    if (typeof loadPrescriberHistory === 'function') loadPrescriberHistory();
                }
            })
            .subscribe((status) => updateLiveDot(status === 'SUBSCRIBED' ? 'connected' : 'offline'));
    } catch (e) {
        console.warn('[initPrescriber] realtime error:', e);
    }

    if (prescriberUnackPollTimer) { clearInterval(prescriberUnackPollTimer); }
    prescriberUnackPollTimer = setInterval(() => {
        if (currentProfile && currentViewRole === 'prescriber' && !document.hidden) {
            recomputeBadge();
        }
    }, 60000);
}

function resolveUnitForItem(item) {
    if (item && item.saved_unit) return item.saved_unit;
    const live = prescriberDrugs.find(d => d.id === (item && item.drug_id));
    if (live && live.unit) return live.unit;
    if (item?.saved_route && ['IV','IM','SC'].includes(item.saved_route)) return 'Vial';
    if (item?.saved_route === 'Inhalation') return 'Inhaler';
    return 'Unit';
}

function renderQueue() {
    const div = document.getElementById('pharmacyQueue');
    if (!div) return;

    if (filteredQueue.length === 0) {
        div.innerHTML = '<p class="text-center text-gray-500 p-4">Queue is empty.</p>';
        return;
    }

    const total = filteredQueue.length;
    const shown = Math.min(queueShown, total);
    const visible = filteredQueue.slice(0, shown);

    const cardsHtml = visible.map(rx => {
        const age = rx._age || staleAge(rx.created_at);
        let cls = 'queue-card', tag = '';

        if (age === 'aging') {
            cls += ' aging';
            tag = '<span class="stale-tag">🕐 aging</span>';
        } else if (age === 'stale') {
            cls += ' stale';
            tag = '<span class="stale-tag red">🕐 stale</span>';
        }

        const itemsHtml = (rx.prescription_items || []).map(it => {
            const unit = resolveUnitForItem(it);
            const isRuleB = RULE_B_FORMS.includes(it.drugs?.unit || '');
            const rxStrength = (isRuleB && it.drugs?.strength_amount)
                ? ` ${it.drugs.strength_amount}`
                : '';
            return `
            <div class="queue-item-row">
                <div class="queue-item-left">
			${it.saved_unit === 'Supply'
				? `<div class="qi-drug">${esc(it.saved_drug_name)}</div><div class="qi-freq">Supply</div>`
				: `<div class="qi-drug">${esc(it.saved_drug_name)}${esc(rxStrength)}</div>
					<div class="qi-dose">${esc(it.dose)}${esc(it.dose_unit)} <span class="qi-route">[${esc(it.saved_route)}]</span></div>
					<div class="qi-freq">${esc(it.frequency)}${it.duration_days ? ' × ' + it.duration_days + ' days' : ''}</div>`
			}
                </div>
                <div class="queue-item-right">
                    <div class="qi-dispense-label">Prescribed</div>
                    <div class="qi-dispense-value">${it.prescribed_quantity} <span style="font-size: 12px; font-weight: normal;">${esc(unit)}</span></div>
                </div>
            </div>
            `;
        }).join('');

        const prescriberName = esc(rx.profiles?.full_name || 'Unknown');

        return `<div class="${cls}">
            <div class="queue-title">${esc(rx.patient_name)} ${tag}</div>
            <div class="queue-meta">MRN: ${esc(rx.mrn)} · ${esc(rx.sex)} · ${rx.age}yrs · ${prescriberName}</div>
            <div class="queue-meta" style="margin-bottom:8px;">Dx: ${esc(rx.diagnosis || 'N/A')} · ${new Date(rx.created_at).toLocaleString()}</div>
            <div style="margin: 12px 0;">${itemsHtml}</div>
            <div class="queue-total">Total: ${fmtPrice(rx.total_price)} ETB</div>
            <div class="flex gap-2 mt-4">
                <button class="btn btn-success" data-dispense-id="${rx.id}">Dispense</button>
                <button class="btn btn-danger" data-reject-id="${rx.id}">Reject</button>
            </div>
        </div>`;
    }).join('');

    const moreBtnHtml = shown < total
        ? `<button id="btnQueueMore" class="pagination-btn">Show More (${shown} of ${total})</button>`
        : '';

    div.innerHTML = cardsHtml + moreBtnHtml;

    if (!div._delegated) {
        div._delegated = true;
        div.addEventListener('click', (e) => {
            const dispenseBtn = e.target.closest('[data-dispense-id]');
            if (dispenseBtn) { openDispenseModal(dispenseBtn.dataset.dispenseId); return; }
            const rejectBtn = e.target.closest('[data-reject-id]');
            if (rejectBtn) { openRejectModal(rejectBtn.dataset.rejectId); return; }
            const moreBtn = e.target.closest('#btnQueueMore');
            if (moreBtn) { queueShown += 50; renderQueue(); return; }
        });
    }
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 4 of 8)
   Pharmacist: openDispenseModal, updateDispenseTotalPreview, confirmDispense,
   _doConfirmDispense, openRejectModal, confirmReject, showReceiptAfterDispense,
   renderReceipt, printReceipt, renderRecentlyDispensed, toggleRecentDispensed,
   hideRecentRx, reprintReceipt, handleQueueSearchInput, handleRecentMore,
   recomputeBadge, loadPrescriberUnacknowledged, openPrescriberAckModal,
   markPrescriptionsAcknowledged, initPharmacist, refreshPharmacistData, filterQueue.
   ===================================================================== */

async function openDispenseModal(rxId) {
    if (appSettings.system_locked) return showToast('System is locked.', 'error');
    if (isProcessing) return showToast('Please wait...', 'error');

    currentDispenseRxId = rxId;
    currentDispenseItems = [];

    const infoDivClear = document.getElementById('dispensePatientInfo');
    if (infoDivClear) delete infoDivClear.dataset.rxData;

    const container = document.getElementById('dispenseItemsContainer');
    showSkeleton(container, 'rows', 2);

    try {
        const { data: rxData, error: rxErr } = await db
            .from('prescriptions')
            .select('patient_name, mrn, sex, age, diagnosis, prescription_items(id, prescription_id, drug_id, saved_drug_name, saved_price_per_unit, saved_route, dose, dose_unit, frequency, duration_days, prescribed_quantity, dispensed_quantity, saved_unit, drugs(strength_amount, strength_unit, unit))')
            .eq('id', rxId)
            .single();

        if (rxErr || !rxData) {
            console.error('[openDispenseModal] DB error:', rxErr);
            hideSkeleton(container);
            return showToast('Could not load items. Please refresh.', 'error');
        }

        const items = rxData.prescription_items || [];
        if (items.length === 0) {
            hideSkeleton(container);
            return showToast('No items found for this prescription.', 'error');
        }

        const infoDiv = document.getElementById('dispensePatientInfo');
        if (infoDiv) {
            infoDiv.innerHTML = `<strong>Patient:</strong> ${esc(rxData.patient_name)} · <strong>MRN:</strong> ${esc(rxData.mrn)}<br><strong>Age/Sex:</strong> ${rxData.age} yrs / ${esc(rxData.sex)} · <strong>Dx:</strong> ${esc(rxData.diagnosis || 'N/A')}`;
            infoDiv.dataset.rxData = JSON.stringify(rxData);
        }

        hideSkeleton(container);

        container.innerHTML = items.map(it => {
            const unit = resolveUnitForItem(it);
            const isSupply = it.saved_unit === 'Supply';
            const detailLine = isSupply
                ? `Prescribed: ${it.prescribed_quantity} ${esc(unit)}`
                : `Prescribed: ${it.prescribed_quantity} ${esc(unit)} · ${esc(it.dose)}${esc(it.dose_unit)} · ${esc(it.frequency)}${it.duration_days ? ' × ' + it.duration_days + 'd' : ''}`;
            return `
            <div class="p-2 mb-2" style="background: var(--input-bg); border-radius: 8px;">
                <div class="font-bold mb-2">${esc(it.saved_drug_name)}</div>
                <div class="text-xs mb-2" style="color: var(--text-muted);">${detailLine}</div>
                <div class="flex items-center gap-2">
                    <label class="text-xs font-bold">Give:</label>
                    <input type="number" step="1" class="dispense-qty-input" data-dispense-item="${it.id}" value="${it.prescribed_quantity}" min="0" max="${it.prescribed_quantity}">
                    <span class="text-xs" style="color: var(--text-muted);">of ${it.prescribed_quantity} ${esc(unit)}</span>
                </div>
            </div>
            `;
        }).join('');

        currentDispenseItems = items;

        container.querySelectorAll('[data-dispense-item]').forEach(inp => {
            inp.addEventListener('input', updateDispenseTotalPreview);
        });

        updateDispenseTotalPreview();
        document.getElementById('dispenseModal').classList.add('active');
    } catch (e) {
        console.error('[openDispenseModal] JS error:', e);
        showToast('Could not load dispense form. ' + friendlyError(e), 'error');
    } finally {
        hideSkeleton(container);
    }
}

function updateDispenseTotalPreview() {
    let total = 0;
    document.querySelectorAll('[data-dispense-item]').forEach(inp => {
        const itemId = inp.dataset.dispenseItem;
        const it = currentDispenseItems.find(x => x.id === itemId);
        if (!it) return;
        const raw = inp.value.trim();
        if (!/^\d+$/.test(raw)) return;
        const qty = parseInt(raw);
        const unitPrice = Number(it.saved_price_per_unit) || 0;
        total += qty * unitPrice;
    });
    document.getElementById('dispenseTotalPreview').innerText = `Preview: ${fmtPrice(total)} ETB`;
}

async function confirmDispense() {
    if (!currentDispenseRxId) return;
    if (isProcessing) return;

    const mutationKey = `dispense-${currentDispenseRxId}`;
    if (isMutationLocked(mutationKey)) {
        return showToast('Dispense already in progress in another tab.', 'error');
    }

    isProcessing = true;
    acquireMutationLock(mutationKey);

    const given = {};
    let anyNonzero = false;
    let hasPartial = false;

    for (const inp of document.querySelectorAll('[data-dispense-item]')) {
        const itemId = inp.dataset.dispenseItem;
        const it = currentDispenseItems.find(x => x.id === itemId);
        if (!it) {
            isProcessing = false;
            releaseMutationLock(mutationKey);
            return showToast('Item mismatch. Please refresh.', 'error');
        }

        const raw = inp.value.trim();
        if (!/^\d+$/.test(raw)) {
            isProcessing = false;
            releaseMutationLock(mutationKey);
            return showToast('Dispense quantity must be a whole number.', 'error');
        }
        let qty = parseInt(raw);
        if (qty < 0) {
            isProcessing = false;
            releaseMutationLock(mutationKey);
            return showToast('Dispense quantity must be zero or positive.', 'error');
        }
        if (qty > it.prescribed_quantity) {
            isProcessing = false;
            releaseMutationLock(mutationKey);
            return showToast('Cannot give more than prescribed.', 'error');
        }
        given[itemId] = qty;
        if (qty > 0) anyNonzero = true;
        if (qty > 0 && qty < it.prescribed_quantity) hasPartial = true;
    }

    if (!anyNonzero) {
        isProcessing = false;
        releaseMutationLock(mutationKey);
        return showToast('Cannot dispense zero. Use Reject instead.', 'error');
    }

    if (hasPartial) {
        showConfirmModal(
            'Some items are partially dispensed. Confirm?',
            () => _doConfirmDispense(mutationKey, given, true),
            () => { isProcessing = false; releaseMutationLock(mutationKey); }
        );
        return;
    }

    _doConfirmDispense(mutationKey, given);
}

async function _doConfirmDispense(mutationKey, given, lockAlreadyHeld = false) {
    isProcessing = true;
    if (!lockAlreadyHeld) acquireMutationLock(mutationKey);
    const btn = document.getElementById('btnConfirmDispense');
    setButtonLoading(btn, 'Dispensing...');
    const rxIdToShow = currentDispenseRxId;

    try {
        const { data, error } = await db.rpc('dispense_prescription', {
            p_rx_id: currentDispenseRxId,
            p_given_quantities: given
        });

        if (error) {
            console.error('[confirmDispense] DB error:', error);
            showToast('Could not dispense. ' + friendlyError(error), 'error');
            return;
        }

        showToast('✅ Dispensed!', 'success');
        document.getElementById('dispenseModal').classList.remove('active');
        auditCache = {};

        try {
            await showReceiptAfterDispense(rxIdToShow, data, given);
        } catch (receiptErr) {
            console.error('[confirmDispense] receipt error:', receiptErr);
            showToast('Dispense succeeded. Receipt unavailable — find it in Recently Dispensed.', 'error');
        }

        currentDispenseRxId = null;
        currentDispenseItems = [];

        fetchQueue();
        loadRecentlyDispensed();
    } catch (e) {
        console.error('[confirmDispense] JS error:', e);
        showToast('Could not dispense. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
        isProcessing = false;
        releaseMutationLock(mutationKey);
    }
}

function openRejectModal(rxId) {
    if (appSettings.system_locked) return showToast('System is locked.', 'error');
    currentRejectRxId = rxId;
    document.getElementById('rejectReason').value = 'Out of Stock';
    document.getElementById('rejectModal').classList.add('active');
}

async function confirmReject() {
    if (!currentRejectRxId) return;
    if (isProcessing) return;

    const mutationKey = `reject-${currentRejectRxId}`;
    if (isMutationLocked(mutationKey)) {
        return showToast('Rejection already in progress in another tab.', 'error');
    }

    const reason = document.getElementById('rejectReason').value;
    const btn = document.getElementById('btnConfirmReject');
    setButtonLoading(btn, 'Rejecting...');
    isProcessing = true;
    acquireMutationLock(mutationKey);

    try {
        const { error } = await db.rpc('reject_prescription', {
            p_rx_id: currentRejectRxId,
            p_reason: reason
        });

        if (error) {
            console.error('[confirmReject] DB error:', error);
            showToast('Could not reject. ' + friendlyError(error), 'error');
        } else {
            showToast('❌ Rejected.', 'success');
            document.getElementById('rejectModal').classList.remove('active');
            currentRejectRxId = null;
            auditCache = {};
            fetchQueue();
        }
    } catch (e) {
        console.error('[confirmReject] JS error:', e);
        showToast('Could not reject. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
        isProcessing = false;
        releaseMutationLock(mutationKey);
    }
}

async function showReceiptAfterDispense(rxId, rpcResult, given) {
    try {
        const patientInfo = document.getElementById('dispensePatientInfo');
        let rx = null;

        if (patientInfo && patientInfo.dataset.rxData) {
            try { rx = JSON.parse(patientInfo.dataset.rxData); } catch {}
        }

        if (!rx) {
            const { data } = await db.from('prescriptions').select('*').eq('id', rxId).single();
            rx = data;
        }

        if (!rx) {
            showToast('Dispense succeeded but receipt data unavailable. Reopen from Recently Dispensed.', 'error');
            return;
        }

        const items = (currentDispenseItems && currentDispenseItems.length)
            ? currentDispenseItems.map(it => {
                const q = (given && given[it.id] != null) ? given[it.id] : it.prescribed_quantity;
                return { ...it, dispensed_quantity: q };
            })
            : null;

        if (!items) {
            const { data } = await db.from('prescription_items').select('*, drugs(strength_amount, strength_unit, unit)').eq('prescription_id', rxId);
            if (!data || data.length === 0) {
                showToast('Dispense succeeded but receipt data unavailable. Reopen from Recently Dispensed.', 'error');
                return;
            }
            const dispensedTotal = data.reduce(
                (sum, it) => sum + ((it.dispensed_quantity ?? it.prescribed_quantity ?? 0) * (it.saved_price_per_unit || 0)),
                0
            );
            await renderReceipt(rx, data, rpcResult?.total_price ?? dispensedTotal ?? rx.total_price);
            return;
        }

        const dispensedTotal = items.reduce(
            (sum, it) => sum + ((it.dispensed_quantity ?? it.prescribed_quantity ?? 0) * (it.saved_price_per_unit || 0)),
            0
        );
        const serverTotal = rpcResult?.total_price ?? dispensedTotal ?? rx.total_price;

        rx.dispensed_at = rx.dispensed_at || new Date().toISOString();
        await renderReceipt(rx, items, serverTotal);
    } catch (e) {
        console.error('[showReceiptAfterDispense] error:', e);
        showToast('Dispense succeeded but receipt failed. Reopen from Recently Dispensed.', 'error');
    }
}

async function renderReceipt(rx, items, serverTotal) {
    document.getElementById('rcptDate').innerText = new Date(rx.dispensed_at || rx.created_at).toLocaleDateString();
    document.getElementById('rcptRxNo').innerText = rx.rx_number;
    document.getElementById('rcptPatient').innerText = rx.patient_name;
    document.getElementById('rcptAge').innerText = `${rx.age} yrs`;
    document.getElementById('rcptSex').innerText = rx.sex;
    document.getElementById('rcptDiagnosis').innerText = rx.diagnosis || 'N/A';

    const tb = document.getElementById('rcptItems');
    tb.innerHTML = items.map(i => {
        const prescribed = i.prescribed_quantity || 0;
        const dispensed = i.dispensed_quantity ?? prescribed;
        const line = dispensed * (i.saved_price_per_unit || 0);
        const form = resolveUnitForItem(i);
        const details = i.saved_unit === 'Supply'
            ? 'Supply'
            : `${i.dose}${i.dose_unit} ${i.saved_route} · ${i.frequency}${i.duration_days ? ' · ' + i.duration_days + 'd' : ''}`;
        const partial = dispensed > 0 && dispensed < prescribed;
        const zero = dispensed === 0;
        const note = zero ? ' <span style="color:#dc2626;">(not dispensed)</span>'
                   : partial ? ` <span style="color:#b45309;">(${dispensed} of ${prescribed})</span>`
                   : '';
        const isRuleB = RULE_B_FORMS.includes(i.drugs?.unit || '');
        const rxStrength = (isRuleB && i.drugs?.strength_amount)
            ? ` ${i.drugs.strength_amount}`
            : '';
        return `<tr>
<td class="drug-name">${esc(i.saved_drug_name)}${esc(rxStrength)} ${esc(form)} (x${dispensed})${note}<br><span style="font-size:11px; color:#555;">${esc(details)}</span></td>
<td style="text-align: right; vertical-align:top;">${fmtPrice(line)}</td>
</tr>`;
    }).join('');

    document.getElementById('rcptTotal').innerText = fmtPrice(serverTotal);

    const qrContainer = document.getElementById('qrcode');
    qrContainer.innerHTML = '';
    document.getElementById('receiptModal').classList.add('active');
    document.getElementById('receiptButtons').classList.remove('hidden');

    try {
        await ensureQRCode();
    } catch {
        console.warn('[renderReceipt] QRCode lib failed to load');
    }

    if (window.QRCode) {
        try {
            new QRCode(qrContainer, {
                text: `RX:${rx.rx_number}|Pt:${rx.patient_name}|Age:${rx.age}|Sex:${rx.sex}|Total:${serverTotal}`,
                width: 80,
                height: 80,
                colorDark: "#000000",
                colorLight: "#ffffff",
                correctLevel: QRCode.CorrectLevel.H
            });
        } catch (e) {
            console.warn('[renderReceipt] QRCode render failed:', e);
        }
    }
}

function printReceipt() {
    let cleaned = false;
    const cleanup = () => {
        if (cleaned) return;
        cleaned = true;
        window.removeEventListener('afterprint', onAfter);
        document.getElementById('receiptModal').classList.remove('active');
    };
    const onAfter = () => cleanup();

    setTimeout(cleanup, 5000);
    window.addEventListener('afterprint', onAfter);
    window.print();

    const started = Date.now();
    const poll = setInterval(() => {
        if (cleaned) { clearInterval(poll); return; }
        if (Date.now() - started > 15000) {
            clearInterval(poll);
            cleanup();
        }
    }, 500);
}

function renderRecentlyDispensed() {
    const list = document.getElementById('recentlyDispensedList');
    const icon = document.getElementById('recentToggleIcon');
    const moreBtn = document.getElementById('btnRecentMore');
    if (!list) return;

    const isOpen = sessionStorage.getItem('gmh_recent_open') === 'true';
    recentlyDispensedExpanded = isOpen;
    if (icon) icon.innerText = isOpen ? '▲' : '▼';
    list.style.display = isOpen ? 'block' : 'none';

    if (!isOpen) return;

    if (allRecentlyDispensed.length === 0) {
        list.innerHTML = '<p class="text-xs text-slate-400">None yet.</p>';
        moreBtn?.classList.add('hidden');
        return;
    }

    const shown = allRecentlyDispensed.filter(item => item.prescriptions).slice(0, recentlyDispensedShown);
    list.innerHTML = shown.map(item => {
        const rx = item.prescriptions;
        const itemsHtml = (rx.prescription_items || []).map(i => i.saved_unit === 'Supply'
            ? `${esc(i.saved_drug_name)} (Supply)`
            : `${esc(i.saved_drug_name)} (${esc(i.frequency)} ${esc(i.saved_route)}${i.duration_days ? ' ' + i.duration_days + 'd' : ''})`).join(', ');
        return `<div class="recent-row" style="flex-direction:column; align-items:stretch; gap:4px;">
<div class="flex justify-between items-center">
<div class="font-bold">${esc(rx.patient_name)}</div>
<div class="flex gap-2 items-center">
<button class="btn btn-primary btn-sm" data-reprint-id="${rx.id}">🖨️</button>
<button class="btn btn-danger btn-sm" data-hide-recent-id="${item.id}" title="Remove from list">✕</button>
</div>
</div>
<div class="text-xs" style="color: var(--text-muted);">${esc(rx.rx_number)} · ${new Date(item.created_at).toLocaleDateString()}</div>
<div class="text-xs font-bold" style="color:#0d9488;">💊 ${itemsHtml}</div>
</div>`;
    }).join('');

    list.querySelectorAll('[data-reprint-id]').forEach(btn => {
        btn.addEventListener('click', async () => {
            if (btn.disabled) return;
            btn.disabled = true;
            try { await reprintReceipt(btn.dataset.reprintId); }
            finally { btn.disabled = false; }
        });
    });
    list.querySelectorAll('[data-hide-recent-id]').forEach(btn => {
        btn.addEventListener('click', () => hideRecentRx(btn.dataset.hideRecentId));
    });

    const validCount = allRecentlyDispensed.filter(item => item.prescriptions).length;
    if (recentlyDispensedShown < validCount) moreBtn?.classList.remove('hidden');
    else moreBtn?.classList.add('hidden');
}

function toggleRecentDispensed() {
    const current = sessionStorage.getItem('gmh_recent_open') === 'true';
    sessionStorage.setItem('gmh_recent_open', (!current).toString());
    recentlyDispensedExpanded = !current;
    renderRecentlyDispensed();
}

async function hideRecentRx(id) {
    if (!canHideRecent()) return showToast('Not authorized.', 'error');
    showConfirmModal('Remove this prescription from the recently dispensed list?', async () => {
        try {
            const { error } = await db.rpc('hide_recent_history', { p_id: id });
            if (error) {
                console.error('[hideRecentRx] DB error:', error);
                return showToast(friendlyError(error), 'error');
            }
            loadRecentlyDispensed();
        } catch (e) {
            console.error('[hideRecentRx] JS error:', e);
            showToast('Could not hide. ' + friendlyError(e), 'error');
        }
    });
}

async function reprintReceipt(rxId) {
    try {
        const { data: rx } = await db.from('prescriptions').select('*').eq('id', rxId).single();
        const { data: items } = await db.from('prescription_items').select('*, drugs(strength_amount, strength_unit, unit)').eq('prescription_id', rxId);
        if (!rx) return showToast('Not found.', 'error');
        if (rx.status !== 'dispensed') return showToast('Receipt is only available for dispensed prescriptions.', 'error');

        const dispensedTotal = (items || []).reduce(
            (sum, it) => sum + ((it.dispensed_quantity ?? it.prescribed_quantity ?? 0) * (it.saved_price_per_unit || 0)),
            0
        );
        await renderReceipt(rx, items || [], dispensedTotal);
    } catch (e) {
        console.error('[reprintReceipt] error:', e);
        showToast('Could not load receipt. ' + friendlyError(e), 'error');
    }
}

function handleQueueSearchInput(e) {
    const val = e.target.value;
    queueShown = 50;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => filterQueue(val), 250);
}

function handleRecentMore() {
    recentlyDispensedShown += 10;
    renderRecentlyDispensed();
}

async function recomputeBadge(data) {
    if (!currentProfile) return;
    const role = currentViewRole;
    let count = 0;
    let hadError = false;

    try {
        if (role === 'pharmacist') {
            count = allPendingQueue.length;
        } else if (role === 'prescriber') {
            const { data: rpcData, error } = await db.rpc('count_prescriber_unacknowledged');
            if (!error && rpcData != null) count = Number(rpcData) || 0;
        } else if (role === 'owner' || role === 'admin_view') {
            let drugs = data && data.drugs;
            let staff = data && data.staff;

            if (!drugs || !staff) {
                const todayStr = new Date().toISOString().split('T')[0];
                const [staffRes, drugsRes] = await Promise.all([
                    db.from('profiles').select('id', { count: 'exact', head: true }).eq('is_approved', false),
                    db.from('drugs')
                        .select('store_qty, dispensary_qty, max_stock_level, expiry_date')
                        .or(`store_qty.lte.0,expiry_date.lt.${todayStr}`)
                        .limit(1000)
                ]);
                if (drugsRes.error || staffRes.error) hadError = true;
                drugs = drugsRes.data || [];
                staff = staffRes.count || 0;
            } else {
                staff = staff.filter(s => !s.is_approved).length;
            }

            const drugProblemCount = drugs.filter(isProblemDrug).length;
            count = staff + drugProblemCount;
        }
    } catch (e) {
        console.error('[recomputeBadge] error:', e);
        return;
    }

    if (hadError) return;

    updateBadge(count);

    if (currentViewRole === 'prescriber') {
        const ab = document.getElementById('ackBadge');
        if (ab) {
            if (count > 0) {
                ab.innerText = count > 9 ? '9+' : String(count);
                ab.classList.remove('hidden');
            } else {
                ab.classList.add('hidden');
            }
        }
    }
}

async function loadPrescriberUnacknowledged() {
    try {
        const { data, error } = await db
            .from('prescriptions')
            .select('id, patient_name, mrn, rx_number, status, rejection_reason, created_at, dispensed_at, prescription_items(dispensed_quantity, prescribed_quantity)')
            .eq('prescriber_id', currentUser.id)
            .is('prescriber_acknowledged_at', null)
            .in('status', ['dispensed', 'rejected'])
            .order('dispensed_at', { ascending: false });
        if (error) {
            console.error('[loadPrescriberUnacknowledged] DB error:', error);
            return null;
        }
        return data || [];
    } catch (e) {
        console.error('[loadPrescriberUnacknowledged] JS error:', e);
        return null;
    }
}

let _ackLoadToken = 0;

async function openPrescriberAckModal() {
    const modal = document.getElementById('prescriberAckModal');
    if (modal.classList.contains('active')) return;
    const list = document.getElementById('prescriberAckList');
    showSkeleton(list, 'rows', 3);
    modal.classList.add('active');

    const myToken = ++_ackLoadToken;

    const items = await loadPrescriberUnacknowledged();
    hideSkeleton(list);

    if (myToken !== _ackLoadToken) {
        return;
    }

    if (items === null) {
        list.innerHTML = '<p class="alert-item danger">Could not load updates. Check your connection.</p>';
        return;
    }
    if (items.length === 0) {
        list.innerHTML = '<p class="text-sm text-slate-400 p-4">No updates.</p>';
        return;
    }

    list.innerHTML = items.map(rx => {
        let statusText, statusCls;
        if (rx.status === 'rejected') {
            const isAuto = (rx.rejection_reason || '').toLowerCase().includes('auto');
            statusText = isAuto ? 'Rejected: stale (auto-rejected after 24h)' : `Rejected: ${rx.rejection_reason || 'no reason'}`;
            statusCls = isAuto ? 'auto-rejected' : 'rejected';
        } else {
            const itemArr = rx.prescription_items || [];
            const isPartial = itemArr.some(i => (i.dispensed_quantity ?? 0) < (i.prescribed_quantity ?? 0));
            statusText = isPartial ? 'Partially dispensed' : 'Dispensed';
            statusCls = isPartial ? 'partial' : 'dispensed';
        }
        return `<div class="ack-item">
          <div class="ack-patient" style="font-size:16px; color:#0f766e; margin-bottom:4px;">👤 ${esc(rx.patient_name)}</div>
          <div class="ack-meta" style="font-weight:700; color:#0f172a;">${esc(rx.rx_number)} · MRN ${esc(rx.mrn)}</div>
          <div class="ack-meta" style="margin-bottom:6px;">${new Date(rx.dispensed_at || rx.created_at).toLocaleString()}</div>
          <div class="ack-status ${statusCls}">${esc(statusText)}</div>
        </div>`;
    }).join('');

    prescriberAckRxIds = items.map(rx => rx.id);
}

async function markPrescriptionsAcknowledged() {
    const ids = prescriberAckRxIds;
    if (ids.length === 0) return;
    try {
        const { error } = await db.rpc('mark_prescriptions_acknowledged', { p_rx_ids: ids });
        if (error) {
            console.error('[markPrescriptionsAcknowledged] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        prescriberAckRxIds = [];
        await recomputeBadge();
    } catch (e) {
        console.error('[markPrescriptionsAcknowledged] JS error:', e);
    }
}

async function initPharmacist() {
    const mySeq = roleSwitchSeq;
    _processedRxIds.clear();

    const searchInput = document.getElementById('queueSearch');
    if (searchInput) {
        searchInput.removeEventListener('input', handleQueueSearchInput);
        searchInput.addEventListener('input', handleQueueSearchInput);
    }
    const bind = (id, fn) => {
        const el = document.getElementById(id);
        if (!el) return;
        el.removeEventListener('click', fn);
        el.addEventListener('click', fn);
    };
    bind('recentToggle', toggleRecentDispensed);
    bind('btnRecentMore', handleRecentMore);
    bind('btnConfirmDispense', confirmDispense);
    bind('btnConfirmReject', confirmReject);
    bind('btnPrintReceipt', printReceipt);
    bind('btnDownloadReceipt', downloadReceipt);

    const queueContainer = document.getElementById('pharmacyQueue');
    const recentContainer = document.getElementById('recentlyDispensedCard');

    if (recentContainer) recentContainer.style.display = 'none';
    if (allPendingQueue.length === 0) showSkeleton(queueContainer, 'cards', 3);

    try {
        if (prescriberDrugs.length === 0) {
            const cachedRaw = sessionStorage.getItem('gmh_prescriber_drugs_cache');
            let loaded = false;
            if (cachedRaw) {
                try {
                    const cached = JSON.parse(cachedRaw);
                    if (cached && cached.data && (Date.now() - cached.time < 300000)) {
                        prescriberDrugs = cached.data;
                        prescriberDrugsCacheTime = cached.time;
                        loaded = true;
                    }
                } catch {}
            }
            if (!loaded) {
                const { data } = await db.from('drugs').select('id, name, unit, dispensary_qty').order('name');
                if (mySeq !== roleSwitchSeq) return;
                if (data) {
                    prescriberDrugs = data;
                    prescriberDrugsCacheTime = Date.now();
                    try {
                        sessionStorage.setItem('gmh_prescriber_drugs_cache', JSON.stringify({ data: prescriberDrugs, time: prescriberDrugsCacheTime }));
                    } catch {}
                }
            }
        }

        await Promise.all([
            fetchQueue({ showLoader: false }),
            loadRecentlyDispensed({ showLoader: false })
        ]);

        if (mySeq !== roleSwitchSeq) return;
        renderQueue();
        hideSkeleton(queueContainer);
        if (recentContainer) recentContainer.style.display = 'block';
        window._roleDataLoaded = true;
    } catch (e) {
        if (mySeq !== roleSwitchSeq) return;
        hideSkeleton(queueContainer);
        if (recentContainer) recentContainer.style.display = 'block';
        console.error('[initPharmacist] load error:', e);
        showToast('Could not load queue. Please refresh.', 'error');
        window._roleDataLoaded = true;
    }

    try {
        if (pharmChannel) { db.removeChannel(pharmChannel); pharmChannel = null; }
        pharmChannel = db.channel('pharm-updates')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'prescriptions' }, async (payload) => {
                if (document.hidden) return;
                const newRx = payload.new;
                if (!newRx || newRx.status !== 'pending') return;
                if (_processedRxIds.has(newRx.id)) return;
                _processedRxIds.add(newRx.id);

                const { data: fresh, error } = await db
                    .from('prescriptions')
                    .select('id, patient_name, mrn, age, sex, diagnosis, created_at, total_price, prescriber_id, prescription_items(id, saved_drug_name, dose, dose_unit, saved_route, frequency, duration_days, prescribed_quantity, saved_unit, drugs(strength_amount, strength_unit, unit))')
                    .eq('id', newRx.id)
                    .single();

                if (error || !fresh) return;
                if (allPendingQueue.find(r => r.id === fresh.id)) return;

                fresh._age = staleAge(fresh.created_at);
                try {
                    const staffNames = await getStaffNames();
                    const staff = staffNames.find(s => s.id === fresh.prescriber_id);
                    fresh.profiles = { full_name: staff ? staff.full_name : 'Unknown' };
                } catch {}

                allPendingQueue.push(fresh);
                const order = { stale: 0, aging: 1, fresh: 2 };
                allPendingQueue.sort((a, b) => {
                    const oa = order[a._age], ob = order[b._age];
                    if (oa !== ob) return oa - ob;
                    return new Date(a.created_at) - new Date(b.created_at);
                });

                clearTimeout(queueRefreshDebounce);
                queueRefreshDebounce = setTimeout(() => {
                    filterQueue(document.getElementById('queueSearch')?.value || '');
                    recomputeBadge();
                }, 300);
                showToast(`📝 New RX for ${fresh.patient_name}`, 'success');
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'prescriptions' }, () => {
                if (document.hidden) return;
                clearTimeout(queueRefreshDebounce);
                queueRefreshDebounce = setTimeout(() => {
                    refreshPharmacistData();
                }, 500);
            })
            .subscribe((status) => updateLiveDot(status === 'SUBSCRIBED' ? 'connected' : 'offline'));
    } catch (e) {
        console.warn('[initPharmacist] realtime error:', e);
    }

    recomputeBadge();
}

async function refreshPharmacistData() {
    if (_pharmRefreshInFlight) return;
    _pharmRefreshInFlight = true;
    try {
        await Promise.all([
            fetchQueue({ showLoader: false }),
            loadRecentlyDispensed({ showLoader: false })
        ]);
        await recomputeBadge();
    } catch (e) {
        console.warn('[refreshPharmacistData] error:', e);
    } finally {
        _pharmRefreshInFlight = false;
    }
}

function filterQueue(q) {
    const qq = (q || '').toLowerCase();
    filteredQueue = allPendingQueue.filter(rx =>
        !qq || (rx.patient_name || '').toLowerCase().includes(qq) || (rx.mrn || '').toLowerCase().includes(qq)
    );
    renderQueue();
    if (currentViewRole === 'pharmacist') {
        updateBadge(allPendingQueue.length);
    }
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 5 of 8)
   Owner data & inventory/staff: fetchOwnerData, clearAllCardActive,
   handleDashboardAction, openPendingRxModal, goToPharmacistView,
   countAllRows, checkStorageWarning, stockTier, expiryTier, toggleInvTab,
   renderOwnerInventory, handleInventoryMore, closeActionMenu,
   openDrugActionMenu, openSetExpiryModal, openRestockModal,
   confirmSetExpiry, confirmRestock, _doConfirmRestock, openAdjustStockModal,
   confirmAdjustStock, openAddDrugModal, newDrugUnit change listener, editDrug,
   saveNewDrug, setStockToZero, _doSetStockToZero, openPurchaseList,
   downloadPurchaseListCSV, renderStaffTable, approveStaff, doApproveStaff,
   toggleBlockStaff, _doToggleBlockStaff, archiveStaff.
   ===================================================================== */

async function fetchOwnerData(options) {
    const showLoader = options && options.showLoader === true;

    const invBody = document.getElementById('inventoryTableBody');
    if (showLoader && invBody && ownerInventoryAll.length === 0) {
        showSkeleton(invBody, 'table', 5);
    }

    try {
        const nowTs = Date.now();
        const invWarm = (nowTs - inventoryCacheTime < TABLE_CACHE_TTL) && ownerInventoryAll.length > 0;
        const staffWarm = (nowTs - staffCacheTime < TABLE_CACHE_TTL) && ownerStaffAll.length > 0;

        const drugsPromise = invWarm
            ? Promise.resolve({ data: ownerInventoryAll, error: null })
            : db.from('drugs')
                .select('id, name, unit, strength_amount, strength_unit, store_qty, dispensary_qty, max_stock_level, price_per_unit, purchase_price, expiry_date')
                .order('name')
                .limit(2000);

        const staffPromise = staffWarm
            ? Promise.resolve({ data: ownerStaffAll, error: null })
            : db.from('profiles')
                .select('id, full_name, role, is_approved, is_blocked, is_admin, can_edit_inventory')
                .neq('role', 'owner')
                .order('full_name')
                .limit(500);

        const [statsRes, drugsRes, staffRes] = await Promise.all([
            db.rpc('get_owner_dashboard'),
            drugsPromise,
            staffPromise
        ]);

        if (!statsRes.error && statsRes.data) {
            currentOwnerStats = statsRes.data;
        } else if (statsRes.error) {
            console.error('[fetchOwnerData] dashboard RPC error:', statsRes.error);
            showToast('Could not load dashboard stats.', 'error');
        }

        if (drugsRes.error) {
            console.error('[fetchOwnerData] drugs error:', drugsRes.error);
            showToast('Could not load inventory. Please refresh.', 'error');
        }

        const now = Date.now();
        const needsInventoryRefresh = (now - inventoryCacheTime > TABLE_CACHE_TTL) || ownerInventoryAll.length === 0;
        const needsStaffRefresh = (now - staffCacheTime > TABLE_CACHE_TTL) || ownerStaffAll.length === 0;

        if (needsInventoryRefresh && drugsRes.data) {
            ownerInventoryAll = drugsRes.data;
            cacheSet('cached_inventory', ownerInventoryAll);
            ownerDrugsCacheTime = now;
            inventoryCacheTime = now;
            /* Re-render all inventory-dependent views */
            renderOwnerInventory();
            renderDispensaryInventory();
            populateDirectTransferSelect();
            ensureRequestRows();
            renderCalcPicker();
            updateStoreCostCards();
            updateDispCostCards();
        }

        if (needsStaffRefresh) {
            ownerStaffAll = staffRes.data || [];
            cacheSet('cached_staff', ownerStaffAll);
            staffCacheTime = now;
            renderStaffTable(ownerStaffAll);
        }

        if (ownerInventoryAll.length) {
            renderOwnerInventory();
            renderDispensaryInventory();
        }

        window._roleDataLoaded = true;
        await recomputeBadge({ drugs: drugsRes.data, staff: staffRes.data });
        await checkStorageWarning();
    } catch (e) {
        console.error('[fetchOwnerData] JS error:', e);
        showToast('Could not refresh dashboard. Check your connection.', 'error');
        window._roleDataLoaded = true;
    } finally {
        if (showLoader && invBody) hideSkeleton(invBody);
    }
}

function clearAllCardActive() {
    document.querySelectorAll('.stat-half.active').forEach(el => el.classList.remove('active'));
}

function handleDashboardAction(action, sourceEl) {
    if (action === 'audit-today') {
        clearAllCardActive();
        sourceEl?.classList.add('active');
        openAuditModal('today');
    } else if (action === 'purchase-list') {
        clearAllCardActive();
        sourceEl?.classList.add('active');
        openPurchaseList();
    } else if (action === 'pending-rx') {
        clearAllCardActive();
        sourceEl?.classList.add('active');
        openPendingRxModal();
    }
}

async function openPendingRxModal() {
    const modal = document.getElementById('pendingRxModal');
    if (modal.classList.contains('active')) return;
    const list = document.getElementById('pendingRxList');
    modal.classList.add('active');

    if (isHalfAdmin() && !isPharmacist()) {
        list.innerHTML = '<p class="text-sm p-4" style="color:var(--text-muted)">The full pending queue is only visible to Pharmacy staff or the Owner. Your role can view only its own prescriptions.</p>';
        return;
    }

    showSkeleton(list, 'rows', 4);

    try {
        const { data, error } = await db
            .from('prescriptions')
            .select('id, patient_name, mrn, rx_number, created_at')
            .eq('status', 'pending')
            .order('created_at')
            .limit(100);

        if (error) {
            console.error('[openPendingRxModal] DB error:', error);
            list.innerHTML = '<p class="alert-item danger">Could not load pending prescriptions.</p>';
            return;
        }

        if (!data || data.length === 0) {
            list.innerHTML = '<p class="text-sm text-slate-400 p-4">Queue is empty. Nothing pending.</p>';
            return;
        }

        list.innerHTML = data.map(rx => {
            const h = rxAge(rx.created_at).hours;
            const ageLabel = h < 1 ? `${Math.round(h * 60)}m ago` : h < 24 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)}d ago`;
            const ageColor = h >= 24 ? '#dc2626' : h >= 12 ? '#f59e0b' : '#059669';
            return `<div class="ack-item">
                <div class="ack-patient">${esc(rx.patient_name)}</div>
                <div class="ack-meta">${esc(rx.rx_number)} · MRN ${esc(rx.mrn)}</div>
                <div class="ack-meta" style="color:${ageColor};font-weight:800">Waiting ${ageLabel}</div>
            </div>`;
        }).join('');
    } catch (e) {
        console.error('[openPendingRxModal] JS error:', e);
        list.innerHTML = '<p class="alert-item danger">Could not load pending prescriptions.</p>';
    } finally {
        hideSkeleton(list);
    }
}

function goToPharmacistView() {
    document.getElementById('pendingRxModal').classList.remove('active');
    switchRole('pharmacist');
}

async function countAllRows(snapshotIso) {
    const cutoff = snapshotIso || null;
    const withCutoff = (q) => cutoff ? q.lte('created_at', cutoff) : q;

    const [{ count: rx }, { count: items }, { count: audits }, { count: adjustments }, { count: receipts }] = await Promise.all([
        withCutoff(db.from('prescriptions').select('*', { count: 'exact', head: true })),
        withCutoff(db.from('prescription_items').select('*', { count: 'exact', head: true })),
        withCutoff(db.from('dispense_audit').select('*', { count: 'exact', head: true })),
        withCutoff(db.from('stock_adjustments').select('*', { count: 'exact', head: true })),
        withCutoff(db.from('stock_receipts').select('*', { count: 'exact', head: true }))
    ]);
    return {
        rx: rx || 0,
        items: items || 0,
        audits: audits || 0,
        adjustments: adjustments || 0,
        receipts: receipts || 0,
        total: (rx || 0) + (items || 0) + (audits || 0) + (adjustments || 0) + (receipts || 0)
    };
}

async function checkStorageWarning() {
    if (Date.now() - storageWarnLastRun < 60000) return;
    storageWarnLastRun = Date.now();

    const warn = document.getElementById('storageWarning');
    if (!warn) return;
    if (!canManageInventory()) { warn.classList.add('hidden'); return; }

    try {
        const counts = await countAllRows();
        const ROW_BUDGET = 150000;
        const pct = Math.round((counts.total / ROW_BUDGET) * 100);

        if (pct >= 70) {
            warn.classList.remove('hidden');
            warn.classList.toggle('danger', pct >= 90);
            warn.innerHTML = `⚠️ Storage at ~${pct}%. Export all data and clear history to free space. <span style="text-decoration: underline; cursor: pointer;" id="warnGoExport">Go to Export →</span>`;
            document.getElementById('warnGoExport')?.addEventListener('click', () => {
                document.getElementById('masterDrawer').classList.add('active');
                document.getElementById('drawerOverlay').classList.add('active');
            });
        } else {
            warn.classList.add('hidden');
        }
    } catch {
        warn.classList.add('hidden');
    }
}

/* Stock tiers: location-aware (store or dispensary) */
function stockTier(d, location = 'store') {
    const qty = location === 'dispensary' ? (d.dispensary_qty || 0) : (d.store_qty || 0);
    const max = Number(d.max_stock_level || 100);
    if (qty <= 0) return 'out';
    if (qty <= max * 0.25) return 'low';
    if (qty <= max * 0.5) return 'near';
    return 'safe';
}
function expiryTier(d) {
    if (!d.expiry_date) return 'expired';
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const exp = new Date(d.expiry_date);
    if (exp < today) return 'expired';
    const days = Math.floor((exp - today) / 864e5);
    if (days < 45) return 'very-near';
    if (days <= 90) return 'near';
    return 'safe';
}

function toggleInvTab(tab) {
    currentInvTab = currentInvTab === tab ? null : tab;
    try {
        if (currentInvTab) sessionStorage.setItem('gmh_inv_tab', currentInvTab);
        else sessionStorage.removeItem('gmh_inv_tab');
    } catch {}
    ownerInventoryShown = 25;
    renderOwnerInventory();
}

function renderOwnerInventory() {
    const tbody = document.getElementById('inventoryTableBody');
    const moreBtn = document.getElementById('btnInventoryMore');
    const banner = document.getElementById('countBanner');
    if (!tbody) return;

    let sorted = [...ownerInventoryAll];

    const q = (inventorySearchQuery || '').trim().toLowerCase();
    if (q) {
        sorted = sorted.filter(d => {
            const nameMatch = (d.name || '').toLowerCase().includes(q);
            const strengthStr = `${d.strength_amount || ''}${d.strength_unit || ''}`.toLowerCase();
            const strengthMatch = strengthStr.includes(q);
            return nameMatch || strengthMatch;
        });
    }

    if (currentInvTab === 'stock') {
        const order = { out: 0, low: 1, near: 2, safe: 3 };
        sorted.sort((a, b) => {
            const oa = order[stockTier(a, 'store')], ob = order[stockTier(b, 'store')];
            if (oa !== ob) return oa - ob;
            return a.name.localeCompare(b.name);
        });
        const counts = { out: 0, low: 0, near: 0, safe: 0 };
        sorted.forEach(d => counts[stockTier(d, 'store')]++);
        if (banner) {
            banner.classList.remove('hidden');
            banner.innerHTML = `<span class="count-chip out">🔴 ${counts.out} Out</span><span class="count-chip low">🟡 ${counts.low} Low</span><span class="count-chip near">🟢 ${counts.near} Near</span><span class="count-chip safe">⚪ ${counts.safe} Safe</span>`;
        }
    } else if (currentInvTab === 'expiry') {
        const order = { expired: 0, 'very-near': 1, near: 2, safe: 3 };
        sorted.sort((a, b) => {
            const oa = order[expiryTier(a)], ob = order[expiryTier(b)];
            if (oa !== ob) return oa - ob;
            return a.name.localeCompare(b.name);
        });
        const counts = { expired: 0, 'very-near': 0, near: 0, safe: 0 };
        sorted.forEach(d => counts[expiryTier(d)]++);
        if (banner) {
            banner.classList.remove('hidden');
            banner.innerHTML = `<span class="count-chip expired">🔴 ${counts.expired} Expired</span><span class="count-chip very-near">🟠 ${counts['very-near']} &lt;45d</span><span class="count-chip exp-near">🟡 ${counts.near} 45-90d</span><span class="count-chip safe">⚪ ${counts.safe} Safe</span>`;
        }
    } else {
        banner?.classList.add('hidden');
    }

    const btnAdd = document.getElementById('btnAddInventory');
    if (btnAdd) btnAdd.style.display = canManageInventory() ? '' : 'none';

    const shown = sorted.slice(0, ownerInventoryShown);
    tbody.innerHTML = shown.map((d, idx) => {
        const st = stockTier(d, 'store');
        const et = expiryTier(d);
        let statusHtml = '<span class="status-ok">OK</span>';
        if (currentInvTab === 'expiry') {
            if (et === 'expired') statusHtml = '<span class="status-rej">Expired</span>';
            else if (et === 'very-near') statusHtml = '<span class="status-vnear">&lt;45d</span>';
            else if (et === 'near') statusHtml = '<span class="status-low">45-90d</span>';
        } else {
            if (st === 'out') statusHtml = '<span class="status-rej">Out</span>';
            else if (st === 'low') statusHtml = '<span class="status-low">Low</span>';
            else if (st === 'near') statusHtml = '<span class="status-near">Near</span>';
        }

        let rowClass = '';
        if (currentInvTab === 'expiry') {
            if (et === 'expired') rowClass = 'row-expired';
            else if (et === 'very-near') rowClass = 'row-vnear';
            else if (et === 'near') rowClass = 'row-expnear';
        } else {
            if (st === 'out') rowClass = 'row-out';
            else if (st === 'low') rowClass = 'row-low';
            else if (st === 'near') rowClass = 'row-near';
        }

        const actionHtml = canManageInventory()
            ? `<button class="action-menu-btn" data-drug-action="${d.id}" data-location="store">⋮</button>`
            : `<span style="color:var(--text-muted); font-size:12px;">—</span>`;

        return `<tr class="${rowClass}">
<td>${idx + 1}</td>
<td>${esc(d.name)}</td>
<td>${esc(d.strength_amount || '')} ${esc(d.strength_unit || '')}</td>
<td>${d.store_qty || 0}</td>
<td>${d.max_stock_level || 0}</td>
<td>${fmtPriceDec(d.purchase_price || 0)} ETB</td>
<td>${fmtPriceDec(d.price_per_unit)} ETB</td>
<td>${d.expiry_date ? esc(d.expiry_date) : '<span style="color:#dc2626; font-weight:900;">No Expiry</span>'}</td>
<td>${statusHtml}</td>
<td>${actionHtml}</td>
</tr>`;
    }).join('');

    if (!tbody._delegated) {
        tbody._delegated = true;
        tbody.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-drug-action]');
            if (btn) openDrugActionMenu(e, btn.dataset.drugAction, btn.dataset.location || 'store');
        });
    }

    if (ownerInventoryShown < sorted.length) moreBtn?.classList.remove('hidden');
    else moreBtn?.classList.add('hidden');
}

function handleInventoryMore() {
    ownerInventoryShown += 25;
    renderOwnerInventory();
}

let openActionMenuEl = null;

function closeActionMenu() {
    if (openActionMenuEl?.parentNode) openActionMenuEl.parentNode.removeChild(openActionMenuEl);
    openActionMenuEl = null;
}

document.addEventListener('click', (e) => {
    if (openActionMenuEl && !openActionMenuEl.contains(e.target) && !e.target.closest('.action-menu-btn')) closeActionMenu();
});
document.addEventListener('scroll', () => {
    if (openActionMenuEl) closeActionMenu();
}, { passive: true, capture: true });
window.addEventListener('resize', () => {
    if (openActionMenuEl) closeActionMenu();
});

function openDrugActionMenu(ev, drugId, location = 'store') {
    ev.stopPropagation();
    closeActionMenu();
    const d = ownerInventoryAll.find(x => x.id === drugId);
    if (!d) return;

    const anchor = ev.target.closest('.action-menu-btn');
    if (!anchor) return;
    const rect = anchor.getBoundingClientRect();

    const menu = document.createElement('div');
    menu.className = 'action-menu';
    const qty = location === 'dispensary' ? (d.dispensary_qty || 0) : (d.store_qty || 0);
    const isOut = qty <= 0;

    const items = [];
    if (location === 'store') items.push({ action: 'restock', label: '➕ Restock' });
    items.push({ action: 'edit', label: '✏️ Edit' });
    items.push({ action: 'adjust', label: '🔧 Adjust Stock' });
    if (location === 'store') items.push({ action: 'expiry', label: '📅 Fix Expiry' });
    items.push({ action: 'zero', label: '⛔ Set to 0', danger: true, disabled: isOut });

    menu.innerHTML = items.map(i =>
        `<div class="action-menu-item ${i.danger ? 'danger' : ''} ${i.disabled ? 'disabled' : ''}" data-action="${i.action}">${i.label}</div>`
    ).join('');
    document.body.appendChild(menu);

    const mr = menu.getBoundingClientRect();
    const mw = mr.width, mh = mr.height;
    let top = rect.bottom + 4;
    let left = rect.right - mw;
    if (left < 8) left = 8;
    if (top + mh > window.innerHeight - 8) top = rect.top - mh - 4;
    if (top < 8) top = 8;
    menu.style.top = top + 'px';
    menu.style.left = left + 'px';
    openActionMenuEl = menu;

    menu.addEventListener('click', (e) => {
        const target = e.target.closest('[data-action]');
        if (!target || target.classList.contains('disabled')) return;
        const action = target.dataset.action;
        closeActionMenu();
        if (action === 'restock') openRestockModal(drugId);
        else if (action === 'edit') editDrug(drugId);
        else if (action === 'adjust') openAdjustStockModal(drugId, location);
        else if (action === 'expiry') openSetExpiryModal(drugId);
        else if (action === 'zero') setStockToZero(drugId, location);
    });
}

function openSetExpiryModal(id) {
    if (!isOwner()) return showToast('Only the Owner can set expiry.', 'error');
    const d = ownerInventoryAll.find(x => x.id === id);
    if (!d) return;

    document.getElementById('setExpiryDrugId').value = id;
    document.getElementById('setExpiryDrugName').innerText = d.name;
    document.getElementById('setExpiryCurrentDate').innerText = d.expiry_date
        ? `Current expiry: ${d.expiry_date}`
        : 'No expiry date set';

    const dateInput = document.getElementById('setExpiryDateInput');
    dateInput.value = d.expiry_date || '';
    dateInput.min = localDateStr();

    const warning = document.getElementById('setExpiryWarning');
    warning.classList.add('hidden');
    warning.innerText = '';

    dateInput.oninput = () => {
        if (!dateInput.value) {
            warning.classList.add('hidden');
            return;
        }
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const picked = new Date(dateInput.value);
        if (picked < today) {
            warning.classList.remove('hidden');
            warning.innerText = '⚠️ This date is in the past — the drug will be marked expired.';
        } else {
            warning.classList.add('hidden');
        }
    };

    document.getElementById('setExpiryModal').classList.add('active');
}

function openRestockModal(id) {
    if (!canManageInventory()) return showToast('Not authorized.', 'error');
    const d = ownerInventoryAll.find(x => x.id === id);
    if (!d) return;
    document.getElementById('restockDrugId').value = id;
    document.getElementById('restockDrugName').innerText = d.name;
    document.getElementById('restockCurrentStock').innerText = `Current store stock: ${d.store_qty || 0}`;
    document.getElementById('restockQty').value = '';
    document.getElementById('restockBuyPrice').value = d.purchase_price || '';
    document.getElementById('restockSellPrice').value = d.price_per_unit || '';
    document.getElementById('restockExpiry').value = d.expiry_date || '';
    document.getElementById('restockExpiry').dataset.currentExpiry = d.expiry_date || '';
    document.getElementById('restockModal').classList.add('active');
}

async function confirmSetExpiry() {
    if (isProcessing) return showToast('Please wait, previous action still running...', 'error');
    const id = document.getElementById('setExpiryDrugId').value;
    const newExpiry = document.getElementById('setExpiryDateInput').value;

    if (!id) return showToast('Drug ID missing.', 'error');
    if (!newExpiry) return showToast('Please select a date.', 'error');

    const picked = new Date(newExpiry);
    if (isNaN(picked.getTime())) {
        return showToast('Invalid date.', 'error');
    }

    const btn = document.getElementById('btnConfirmSetExpiry');
    setButtonLoading(btn, 'Saving...');
    markProcessing(true);

    try {
        const { error } = await db.rpc('set_drug_expiry', {
            p_drug_id: id,
            p_new_expiry: newExpiry
        });

        if (error) {
            console.error('[confirmSetExpiry] DB error:', error);
            return showToast('Could not update expiry. ' + friendlyError(error), 'error');
        }

        showToast('Expiry updated.', 'success');
        document.getElementById('setExpiryModal').classList.remove('active');
        fetchOwnerData();
    } catch (e) {
        console.error('[confirmSetExpiry] JS error:', e);
        showToast('Could not update expiry. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
        isProcessing = false;
        _isProcessingSetAt = 0;
    }
}

async function confirmRestock() {
    if (isProcessing) return showToast('Please wait, previous action still running...', 'error');
    const id = document.getElementById('restockDrugId').value;

    if (!id) return showToast('Drug ID missing.', 'error');

    const mutationKey = `restock-${id}`;
    if (isMutationLocked(mutationKey)) {
        return showToast('Restock already in progress in another tab.', 'error');
    }

    const qtyRaw = document.getElementById('restockQty').value.trim();
    const qtyParsed = parseFloat(qtyRaw);
    if (!isPositiveNum(qtyParsed)) {
        return showToast('Quantity must be a positive whole number.', 'error');
    }
    let qty = roundUpToInt(qtyRaw);
    if (!isPositiveInt(qty)) {
        return showToast('Quantity must be a positive whole number.', 'error');
    }
    if (String(qty) !== qtyRaw) {
        document.getElementById('restockQty').value = String(qty);
        showToast(`Rounded up to ${qty}`, 'success');
    }

    const buyRaw = document.getElementById('restockBuyPrice').value.trim();
    const buyParsed = parseFloat(buyRaw);
    if (!isNonNegNum(buyParsed)) {
        return showToast('Buy price must be zero or more.', 'error');
    }
    if (!/^\d+(\.\d{1,2})?$/.test(buyRaw)) {
        return showToast('Buy price can have at most 2 decimal places.', 'error');
    }
    const buyPrice = buyParsed;

    const sellRaw = document.getElementById('restockSellPrice').value.trim();
    const sellParsed = parseFloat(sellRaw);
    if (!isPositiveNum(sellParsed)) {
        return showToast('Sell price must be a positive number.', 'error');
    }
    if (!/^\d+(\.\d{1,2})?$/.test(sellRaw)) {
        return showToast('Sell price can have at most 2 decimal places.', 'error');
    }
    const sellPrice = sellParsed;

    const expiry = document.getElementById('restockExpiry').value || null;
    const currentExpiry = document.getElementById('restockExpiry').dataset.currentExpiry;

    const needsExpiryMismatchWarn = currentExpiry && expiry && expiry !== currentExpiry;
    const needsPastExpiryWarn = expiry && new Date(expiry) < new Date(new Date().setHours(0,0,0,0));

    if (needsExpiryMismatchWarn) {
        showConfirmModal(`Current batch expiry is ${currentExpiry}. New expiry ${expiry} will be kept as LEAST (earliest warning). Continue?`, () => {
            if (needsPastExpiryWarn) {
                showConfirmModal('Expiry date is in the past. Continue?', () => _doConfirmRestock(id, mutationKey, qty, buyPrice, sellPrice, expiry));
            } else {
                _doConfirmRestock(id, mutationKey, qty, buyPrice, sellPrice, expiry);
            }
        });
        return;
    }

    if (needsPastExpiryWarn) {
        showConfirmModal('Expiry date is in the past. Continue?', () => _doConfirmRestock(id, mutationKey, qty, buyPrice, sellPrice, expiry));
        return;
    }

    _doConfirmRestock(id, mutationKey, qty, buyPrice, sellPrice, expiry);
}

async function _doConfirmRestock(id, mutationKey, qty, buyPrice, sellPrice, expiry) {
    const btn = document.getElementById('btnConfirmRestock');
    setButtonLoading(btn, 'Restocking...');
    isProcessing = true;
    acquireMutationLock(mutationKey);
    try {
        const { error } = await db.rpc('restock_drug', {
            p_drug_id: id,
            p_add_qty: qty,
            p_unit_buy_price: buyPrice,
            p_unit_sell_price: sellPrice,
            p_expiry_date: expiry
        });
        if (error) {
            console.error('[confirmRestock] DB error:', error);
            return showToast('Could not restock. ' + friendlyError(error), 'error');
        }
        showToast(`Restocked +${qty}!`, 'success');
        document.getElementById('restockModal').classList.remove('active');
        document.getElementById('restockDrugId').value = '';
        fetchOwnerData();
    } catch (e) {
        console.error('[confirmRestock] JS error:', e);
        showToast('Could not restock. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
        isProcessing = false;
        releaseMutationLock(mutationKey);
    }
}

function openAdjustStockModal(id, location = 'store') {
    if (!isOwner()) return showToast('Only the Owner can adjust stock.', 'error');
    const d = ownerInventoryAll.find(x => x.id === id);
    if (!d) return;
    const curQty = location === 'dispensary' ? (d.dispensary_qty || 0) : (d.store_qty || 0);
    document.getElementById('adjustDrugId').value = id;
    const locEl = document.getElementById('adjustLocation');
    if (locEl) locEl.value = location;
    document.getElementById('adjustDrugName').innerText = d.name;
    document.getElementById('adjustCurrentStock').innerText = `Current ${location} stock: ${curQty}`;
    document.getElementById('adjustNewQty').value = curQty;
    document.getElementById('adjustReason').value = '';
    document.getElementById('adjustStockModal').classList.add('active');
}

async function confirmAdjustStock() {
    if (isProcessing) return showToast('Please wait, previous action still running...', 'error');
    const id = document.getElementById('adjustDrugId').value;

    if (!id) return showToast('Drug ID missing.', 'error');

    const location = document.getElementById('adjustLocation')?.value || 'store';

    const mutationKey = `adjust-${id}`;
    if (isMutationLocked(mutationKey)) {
        return showToast('Adjustment already in progress in another tab.', 'error');
    }

    const qtyRaw = document.getElementById('adjustNewQty').value.trim();
    const qtyParsed = parseFloat(qtyRaw);
    if (!isNonNegNum(qtyParsed)) {
        return showToast('New quantity must be zero or more.', 'error');
    }
    let newQty = roundUpToInt(qtyRaw);
    if (!isNonNegInt(newQty)) {
        return showToast('New quantity must be a whole number.', 'error');
    }
    if (String(newQty) !== qtyRaw) {
        document.getElementById('adjustNewQty').value = String(newQty);
    }

    const reason = document.getElementById('adjustReason').value.trim();
    if (!reason || reason.length < 3) return showToast('Reason is required (min 3 chars).', 'error');

    const btn = document.getElementById('btnConfirmAdjust');
    setButtonLoading(btn, 'Adjusting...');
    isProcessing = true;
    acquireMutationLock(mutationKey);
    try {
        const { error } = await db.rpc('adjust_stock', {
            p_drug_id: id,
            p_new_qty: newQty,
            p_reason: reason,
            p_location: location
        });
        if (error) {
            console.error('[confirmAdjustStock] DB error:', error);
            return showToast('Could not adjust stock. ' + friendlyError(error), 'error');
        }
        showToast('Stock adjusted.', 'success');
        document.getElementById('adjustStockModal').classList.remove('active');
        fetchOwnerData();
    } catch (e) {
        console.error('[confirmAdjustStock] JS error:', e);
        showToast('Could not adjust stock. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
        isProcessing = false;
        releaseMutationLock(mutationKey);
    }
}

function openAddDrugModal() {
    if (!canManageInventory()) return showToast('Not authorized.', 'error');
    document.getElementById('modalDrugTitle').innerText = 'Add Drug';
    document.getElementById('editDrugId').value = '';
    document.getElementById('newDrugName').value = '';
    document.getElementById('newDrugPrice').value = '';
    document.getElementById('newDrugPurchasePrice').value = '';
    document.getElementById('newDrugMaxStock').value = '';
    document.getElementById('newDrugStrength').value = '';
    document.getElementById('newDrugExpiry').value = '';
    document.getElementById('newDrugUnit').value = 'Tablet';
    document.getElementById('newDrugStrengthUnit').value = 'mg';
    document.getElementById('strengthFieldsWrapper').style.display = 'flex';
    document.getElementById('newDrugStrengthUnit').style.display = '';
    document.getElementById('addDrugModal').classList.add('active');
}

document.getElementById('newDrugUnit')?.addEventListener('change', function () {
    const isSupply = this.value === 'Supply';
    const ruleB = RULE_B_FORMS.includes(this.value);

    if (isSupply) {
        document.getElementById('strengthFieldsWrapper').style.display = 'flex';
        document.getElementById('newDrugStrengthUnit').style.display = 'none';
    } else {
        document.getElementById('strengthFieldsWrapper').style.display = 'flex';
        document.getElementById('newDrugStrengthUnit').style.display = ruleB ? 'none' : '';
        if (ruleB) {
            document.getElementById('newDrugStrengthUnit').value = 'mg';
        }
    }
});

function editDrug(id) {
    if (!canManageInventory()) return showToast('Not authorized.', 'error');
    const d = ownerInventoryAll.find(x => x.id === id);
    if (!d) return;
    document.getElementById('modalDrugTitle').innerText = 'Edit Drug';
    document.getElementById('editDrugId').value = d.id;
    document.getElementById('newDrugName').value = d.name;
    document.getElementById('newDrugUnit').value = d.unit;
    document.getElementById('newDrugStrength').value = d.strength_amount;
    document.getElementById('newDrugStrengthUnit').value = d.strength_unit || 'mg';
    document.getElementById('newDrugMaxStock').value = d.max_stock_level;
    document.getElementById('newDrugPrice').value = d.price_per_unit;
    document.getElementById('newDrugPurchasePrice').value = d.purchase_price || 0;
    document.getElementById('newDrugExpiry').value = d.expiry_date || '';

    const isSupply = d.unit === 'Supply';
    const ruleB = RULE_B_FORMS.includes(d.unit);
    document.getElementById('strengthFieldsWrapper').style.display = 'flex';
    document.getElementById('newDrugStrengthUnit').style.display = (isSupply || ruleB) ? 'none' : '';

    document.getElementById('addDrugModal').classList.add('active');
}

async function saveNewDrug() {
    if (!canManageInventory()) return showToast('Not authorized.', 'error');
    if (isProcessing) return showToast('Please wait, previous action still running...', 'error');

    const id = document.getElementById('editDrugId').value;
    const name = document.getElementById('newDrugName').value.trim();
    const unit = document.getElementById('newDrugUnit').value;
    const strength = document.getElementById('newDrugStrength').value.trim();
    const sUnit = document.getElementById('newDrugStrengthUnit').value;
    const expiry = document.getElementById('newDrugExpiry').value || null;
    const isNew = !id;

    const maxRaw = document.getElementById('newDrugMaxStock').value.trim() || '100';
    const maxParsed = parseFloat(maxRaw);
    if (!isPositiveNum(maxParsed)) {
        return showToast('Max stock must be at least 1.', 'error');
    }
    let max = roundUpToInt(maxRaw);
    if (!isPositiveInt(max)) {
        return showToast('Max stock must be a whole number.', 'error');
    }

    const priceRaw = document.getElementById('newDrugPrice').value.trim();
    const priceParsed = parseFloat(priceRaw);
    if (!isPositiveNum(priceParsed)) {
        return showToast('Sell price must be a positive number.', 'error');
    }
    if (!/^\d+(\.\d{1,2})?$/.test(priceRaw)) {
        return showToast('Sell price can have at most 2 decimal places.', 'error');
    }
    const price = priceParsed;

    const ppRaw = document.getElementById('newDrugPurchasePrice').value.trim() || '0';
    const ppParsed = parseFloat(ppRaw);
    if (!isNonNegNum(ppParsed)) {
        return showToast('Buy price must be zero or more.', 'error');
    }
    if (!/^\d+(\.\d{1,2})?$/.test(ppRaw)) {
        return showToast('Buy price can have at most 2 decimal places.', 'error');
    }
    const pp = ppParsed;

    if (!name) return showToast('Name is required.', 'error');
    if (name.length > 100) return showToast('Name must be 100 characters or fewer.', 'error');

    if (!expiry) {
        return showToast('Expiry date is required.', 'error');
    }

    const expDate = new Date(expiry);
    if (isNaN(expDate.getTime()) || expDate < new Date('2000-01-01') || expDate > new Date('2100-12-31')) {
        return showToast('Expiry date must be between 2000 and 2100.', 'error');
    }

    const isSupply = unit === 'Supply';
    const isRuleB = RULE_B_FORMS.includes(unit);
    if (!isSupply && !isRuleB) {
        if (!strength) {
            return showToast('Strength is required for tablets/capsules.', 'error');
        }
        const strengthNum = parseFloat(strength);
        if (isNaN(strengthNum) || strengthNum <= 0) {
            return showToast('Strength must be a positive number.', 'error');
        }
    }

    const payload = {
        name, unit,
        max_stock_level: max,
        price_per_unit: price,
        purchase_price: pp,
        strength_amount: strength || null,
        strength_unit: (isSupply || isRuleB) ? null : sUnit,
        expiry_date: expiry
    };

    /* New drugs start with stock in STORE only (dispensary stays 0 until transferred) */
    if (isNew) {
        payload.store_qty = max;
        payload.dispensary_qty = 0;
    }

    const btn = document.getElementById('btnSaveDrug');
    setButtonLoading(btn, 'Saving...');
    markProcessing(true);

    try {
        let newDrugId = null;

        if (id) {
            const { error } = await db.from('drugs').update(payload).eq('id', id);
            if (error) {
                console.error('[saveNewDrug] update error:', error);
                return showToast('Could not save drug. ' + friendlyError(error), 'error');
            }
        } else {
            const { data: inserted, error } = await db.from('drugs').insert([payload]).select('id').single();
            if (error) {
                console.error('[saveNewDrug] insert error:', error);
                return showToast('Could not add drug. ' + friendlyError(error), 'error');
            }
            newDrugId = inserted?.id;
        }

        document.getElementById('addDrugModal').classList.remove('active');

        if (isNew && newDrugId && !ownerInventoryAll.find(d => d.id === newDrugId)) {
            ownerInventoryAll.push({
                id: newDrugId,
                name: name,
                unit: unit,
                strength_amount: strength || null,
                strength_unit: (isSupply || isRuleB) ? null : sUnit,
                store_qty: max,
                dispensary_qty: 0,
                max_stock_level: max,
                price_per_unit: price,
                purchase_price: pp,
                expiry_date: expiry
            });
            ownerInventoryAll.sort((a, b) => a.name.localeCompare(b.name));
        }

        showToast(isNew ? 'Drug added successfully with initial store stock!' : 'Drug updated successfully!', 'success');
        fetchOwnerData();

    } catch (e) {
        console.error('[saveNewDrug] JS error:', e);
        showToast('Could not save drug. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
        isProcessing = false;
        _isProcessingSetAt = 0;
    }
}

async function setStockToZero(id, location = 'store') {
    if (!canManageInventory()) return showToast('Not authorized.', 'error');

    const mutationKey = `zero-${id}`;
    if (isMutationLocked(mutationKey)) {
        return showToast('Action already in progress in another tab.', 'error');
    }

    showConfirmModal(`Set ${location} stock to 0? Drug will disappear from prescriber search if dispensary is 0. Past prescriptions stay.`, () => _doSetStockToZero(id, mutationKey, location));
}

async function _doSetStockToZero(id, mutationKey, location) {
    if (isProcessing) return showToast('Please wait...', 'error');
    isProcessing = true;
    acquireMutationLock(mutationKey);
    try {
        const { error } = await db.rpc('adjust_stock', {
            p_drug_id: id,
            p_new_qty: 0,
            p_reason: 'Set to zero via action menu',
            p_location: location
        });
        if (error) {
            console.error('[setStockToZero] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        showToast('Stock set to 0.', 'success');
        fetchOwnerData();
    } catch (e) {
        console.error('[setStockToZero] JS error:', e);
        showToast('Could not set stock. ' + friendlyError(e), 'error');
    } finally {
        isProcessing = false;
        releaseMutationLock(mutationKey);
    }
}

async function openPurchaseList() {
    const list = document.getElementById('purchaseListBody');
    showSkeleton(list, 'table', 5);
    try {
        const { data: pendingItems, error } = await db
            .from('prescription_items')
            .select('drug_id, prescribed_quantity, prescriptions!inner(status)')
            .eq('prescriptions.status', 'pending')
            .limit(20000);

        if (error) {
            console.error('[openPurchaseList] DB error:', error);
            list.innerHTML = '<p class="alert-item danger">Could not load purchase list.</p>';
            document.getElementById('purchaseListModal').classList.add('active');
            return;
        }

        const pendingByDrug = {};
        (pendingItems || []).forEach(it => {
            pendingByDrug[it.drug_id] = (pendingByDrug[it.drug_id] || 0) + it.prescribed_quantity;
        });

        const today0 = new Date(); today0.setHours(0, 0, 0, 0);
        /* Purchase list is for STORE stock (restock need) */
        const list2 = ownerInventoryAll
            .filter(d => !d.expiry_date || new Date(d.expiry_date) >= today0)
            .map(d => ({
                ...d,
                _pending: pendingByDrug[d.id] || 0,
                _projected: (d.store_qty || 0) - (pendingByDrug[d.id] || 0)
            }))
            .filter(d => d._projected <= ((Number(d.max_stock_level || 100)) * 0.25))
            .sort((a, b) => a._projected - b._projected);

        if (list2.length === 0) {
            list.innerHTML = '<p class="text-center font-bold" style="color:#059669">All store stock levels are healthy!</p>';
            document.getElementById('purchaseListModal').classList.add('active');
            return;
        }

        list.innerHTML = `<table class="inv-table" style="width:100%; border-collapse: collapse;">
<thead><tr style="background:#f8fafc; border-bottom:2px solid #cbd5e1;">
<th style="padding:8px; text-align:left;">Drug</th>
<th style="padding:8px; text-align:center;">Store Qty</th>
<th style="padding:8px; text-align:center;">Pending</th>
<th style="padding:8px; text-align:center;">Order Qty</th>
</tr></thead>
<tbody>${list2.map(d => `<tr style="border-bottom:1px solid #e2e8f0;">
<td style="padding:8px; font-weight:bold;">${esc(d.name)}</td>
<td style="padding:8px; text-align:center; color:#dc2626;">${d.store_qty || 0}</td>
<td style="padding:8px; text-align:center; color:#d97706;">${d._pending}</td>
<td style="padding:8px; text-align:center; font-weight:900; color:#059669;">${Math.max(0, (Number(d.max_stock_level || 100)) - d._projected)}</td>
</tr>`).join('')}</tbody></table>
<button id="btnDownloadPurchaseCSV" class="btn btn-success mt-4" style="font-size: 14px;">⬇️ Download as CSV</button>`;

        document.getElementById('btnDownloadPurchaseCSV')?.addEventListener('click', () => downloadPurchaseListCSV(list2));
        document.getElementById('purchaseListModal').classList.add('active');
    } catch (e) {
        console.error('[openPurchaseList] JS error:', e);
        list.innerHTML = '<p class="alert-item danger">Could not load purchase list.</p>';
        document.getElementById('purchaseListModal').classList.add('active');
    } finally {
        hideSkeleton(list);
    }
}

async function downloadPurchaseListCSV(list) {
    if (list.length === 0) return;
    let csv = 'Drug Name,Store Qty,Pending,Order Quantity\n';
    list.forEach(d => {
        csv += `${csvEscape(d.name)},${d.store_qty || 0},${d._pending},${Math.max(0, (Number(d.max_stock_level || 100)) - d._projected)}\n`;
    });
    await downloadCSV(`Purchase_List_${new Date().toISOString().split('T')[0]}.csv`, csv);
    document.getElementById('purchaseListModal').classList.remove('active');
}

function renderStaffTable(staff) {
    const tb = document.getElementById('staffTableBody');
    if (!tb) return;
    if (!staff || staff.length === 0) {
        tb.innerHTML = '<tr><td colspan="4" style="text-align:center;padding:20px;color:var(--text-muted)">No staff.</td></tr>';
        return;
    }
    const currentUserId = currentUser?.id;
    const admin = canPromoteAdmins();

    tb.innerHTML = staff.map(s => {
        const isSelf = s.id === currentUserId;
        const blocked = s.is_blocked === true;
        const rowCls = blocked ? 'row-blocked' : '';
        const statusHtml = s.is_approved ? '<span class="status-ok">Active</span>' : '<span class="status-low">Pending</span>';
        const badge = blocked ? ' <span class="status-rej">Blocked</span>' : '';

        let actionHtml = '';
        if (isHalfAdmin()) {
            actionHtml = '<span style="color:var(--text-muted); font-size:12px;">—</span>';
        } else if (isSelf) {
            actionHtml = '<span style="color:var(--text-muted); font-size:12px;">You</span>';
        } else if (!s.is_approved) {
            actionHtml = isOwner()
                ? `<div class="flex gap-2">
<button class="btn btn-success btn-sm" data-approve-id="${s.id}">Approve</button>
<button class="btn btn-danger btn-sm" data-reject-id="${s.id}">Reject</button>
</div>`
                : `<div class="flex gap-2">
<button class="btn btn-danger btn-sm" data-reject-id="${s.id}">Reject</button>
</div>`;
        } else if (admin) {
            actionHtml = s.role === 'owner'
                ? `<div class="flex gap-2 items-center">
<span style="color:var(--text-muted); font-size:12px;">Owner (protected)</span>
</div>`
                : `<div class="flex gap-2 items-center">
<div class="toggle-switch ${!blocked ? 'active' : ''}" data-block-id="${s.id}" data-blocked="${blocked}"></div>
<button class="btn btn-danger btn-sm" data-archive-id="${s.id}" title="Archive (remove from list)">🗑️</button>
</div>`;
        } else {
            actionHtml = blocked ? '<span class="status-rej">Blocked</span>' : '<span style="color:var(--text-muted);font-size:12px;">—</span>';
        }

        return `<tr class="${rowCls}">
<td>${esc(s.full_name || '')}</td>
<td style="text-transform:capitalize;">${esc(s.role)}</td>
<td>${statusHtml}${badge}</td>
<td>${actionHtml}</td>
</tr>`;
    }).join('');

    tb.querySelectorAll('[data-approve-id]').forEach(btn => {
        btn.addEventListener('click', () => approveStaff(btn.dataset.approveId));
    });
    tb.querySelectorAll('[data-reject-id]').forEach(btn => {
        btn.addEventListener('click', () => rejectStaff(btn.dataset.rejectId));
    });
    tb.querySelectorAll('[data-block-id]').forEach(el => {
        el.addEventListener('click', () => toggleBlockStaff(el.dataset.blockId, el.dataset.blocked === 'true'));
    });
    tb.querySelectorAll('[data-archive-id]').forEach(btn => {
        btn.addEventListener('click', () => archiveStaff(btn.dataset.archiveId));
    });
}

let _approveTargetId = null;

function approveStaff(targetId) {
    if (!canApproveStaff()) return showToast('Not authorized.', 'error');
    const target = ownerStaffAll.find(s => s.id === targetId);
    _approveTargetId = targetId;
    document.getElementById('approveStaffName').innerText = target?.full_name || 'this user';

    const owner = isOwner();
    const pharmacistBtn = document.querySelector('[data-approve-role="pharmacist"]');
    const ownerNote = document.getElementById('approveOwnerNote');
    if (pharmacistBtn) pharmacistBtn.style.display = owner ? '' : 'none';
    if (ownerNote) ownerNote.style.display = owner ? 'none' : 'block';

    document.getElementById('approveRoleModal').classList.add('active');
}

async function doApproveStaff(role) {
    if (!_approveTargetId) return;
    if (!isOwner()) {
        showToast('Only an Owner can approve staff.', 'error');
        _approveTargetId = null;
        document.getElementById('approveRoleModal').classList.remove('active');
        return;
    }
    if (role !== 'prescriber' && role !== 'pharmacist') {
        return showToast('Role must be prescriber or pharmacist.', 'error');
    }
    const targetId = _approveTargetId;
    _approveTargetId = null;
    document.getElementById('approveRoleModal').classList.remove('active');

    try {
        const { error } = await db.rpc('approve_staff', { p_target_id: targetId, p_role: role });
        if (error) {
            console.error('[approveStaff] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        showToast('Staff approved as ' + role + '.', 'success');
        fetchOwnerData();
    } catch (e) {
        console.error('[approveStaff] JS error:', e);
        showToast('Could not approve staff. ' + friendlyError(e), 'error');
    }
}

async function toggleBlockStaff(targetId, currentlyBlocked) {
    if (!isOwner()) return showToast('Only the Owner can block staff.', 'error');
    const willBlock = !currentlyBlocked;
    if (willBlock) {
        showConfirmModal('Block this staff member? They will be logged out immediately.', () => _doToggleBlockStaff(targetId, true));
        return;
    }
    _doToggleBlockStaff(targetId, false);
}

async function _doToggleBlockStaff(targetId, willBlock) {
    try {
        const { error } = await db.rpc('set_staff_blocked', { p_target_id: targetId, p_blocked: willBlock });
        if (error) {
            console.error('[toggleBlockStaff] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        showToast(willBlock ? 'Staff blocked.' : 'Staff unblocked.', 'success');
        fetchOwnerData();
    } catch (e) {
        console.error('[toggleBlockStaff] JS error:', e);
        showToast('Could not toggle block. ' + friendlyError(e), 'error');
    }
}

async function archiveStaff(targetId) {
    if (!canApproveStaff()) return showToast('Not authorized.', 'error');
    const target = ownerStaffAll.find(s => s.id === targetId);
    const name = target?.full_name || 'this staff member';
    showConfirmModal(`Archive ${name}? This cannot be undone. They will be removed from the staff list and cannot sign in. Their historical prescriptions remain attributed to them.`, async () => {
        try {
            const { error } = await db.rpc('soft_delete_profile', { p_target_id: targetId });
            if (error) {
                console.error('[archiveStaff] DB error:', error);
                return showToast(friendlyError(error), 'error');
            }
            showToast('Staff archived.', 'success');
            fetchOwnerData();
        } catch (e) {
            console.error('[archiveStaff] JS error:', e);
            showToast('Could not archive staff. ' + friendlyError(e), 'error');
        }
    });
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 6 of 8)
   Admin mgmt, audit, export, realtime: refreshAdminLists, openAdminModal,
   renderAdminList, demoteOwner, promoteAdmin, removeAdmin, promoteToOwner,
   periodRange, auditCache, openAuditModal, renderAuditData,
   openAdjustmentsModal, exportAuditCSV, fetchAllPaginated,
   fetchItemsForPrescriptions, handleExportAll, btnAckClose +
   [data-close-modal="prescriberAckModal"] listeners, applyOwnerStats,
   refreshCurrentRole, refreshOwnerStatsOnly, startOwnerRealtime.
   ===================================================================== */

async function refreshAdminLists() {
    document.getElementById('adminSearch').value = '';
    showSkeleton(document.getElementById('currentAdminsList'), 'rows', 3);
    showSkeleton(document.getElementById('potentialAdminsList'), 'rows', 3);
    try {
        const { data, error } = await db.from('profiles').select('id, full_name, role, is_admin, can_edit_inventory, is_approved, is_blocked').neq('id', currentUser.id).limit(500);
        if (error) {
            console.error('[refreshAdminLists] DB error:', error);
            document.getElementById('currentAdminsList').innerHTML = '<p class="text-sm" style="color:#fff;">Could not load admins.</p>';
            document.getElementById('potentialAdminsList').innerHTML = '<p class="text-sm" style="color:#fff;">Could not load staff.</p>';
            return;
        }
        currentAdminData = data || [];
        renderAdminList('');
    } catch (e) {
        console.error('[refreshAdminLists] JS error:', e);
        showToast('Could not load admin list. ' + friendlyError(e), 'error');
    } finally {
        hideSkeleton(document.getElementById('currentAdminsList'));
        hideSkeleton(document.getElementById('potentialAdminsList'));
    }
}

async function openAdminModal() {
    if (!canPromoteAdmins()) return showToast('Only the Owner can manage admins.', 'error');
    const modal = document.getElementById('adminModal');
    if (modal.classList.contains('active')) return;
    modal.classList.add('active');
    await refreshAdminLists();
}

function renderAdminList(sq) {
    const q = (sq || '').toLowerCase();
    const admins = currentAdminData.filter(s => s.is_admin || s.role === 'owner');
    const pots = currentAdminData.filter(s => !s.is_admin && s.role !== 'owner' && s.is_approved && !s.is_blocked);
    const fa = admins.filter(a => (a.full_name || '').toLowerCase().includes(q));
    const fp = pots.filter(p => (p.full_name || '').toLowerCase().includes(q));

    document.getElementById('currentAdminsList').innerHTML = fa.map(a => {
        let actionBtn = '';
        if (a.role === 'owner') {
            actionBtn = `<button class="btn btn-danger btn-sm" data-demote-owner="${a.id}">Demote</button>`;
        } else {
            actionBtn = `<button class="btn btn-danger btn-sm" data-remove-admin="${a.id}">Remove</button>`;
        }
        let levelText = 'Owner';
        if (a.role !== 'owner') {
            levelText = a.can_edit_inventory ? 'Full Admin' : 'Half Admin';
        }
        return `
<div class="admin-card">
<div>
<div class="font-bold">${esc(a.full_name)}</div>
<div class="text-xs">${esc(a.role)} · ${levelText}</div>
</div>
${actionBtn}
</div>`;
    }).join('') || '<p class="text-sm" style="color:#ffffff;">No admins found.</p>';

    document.getElementById('potentialAdminsList').innerHTML = fp.map(p =>
        `<div class="admin-card">
<div>
<div class="font-bold">${esc(p.full_name)}</div>
<div class="text-xs">${esc(p.role)}</div>
</div>
<div class="flex gap-2">
<button class="btn btn-warning btn-sm" style="padding:6px 8px;font-size:11px;" data-promote-half="${p.id}">Half Admin</button>
<button class="btn btn-success btn-sm" style="padding:6px 8px;font-size:11px;" data-promote-full="${p.id}">Full Admin</button>
<button class="btn btn-primary btn-sm" style="padding:6px 8px;font-size:11px;" data-promote-owner="${p.id}">→ Owner</button>
</div>
</div>`
    ).join('') || '<p class="text-sm" style="color:#ffffff;">No staff found.</p>';

    document.querySelectorAll('[data-remove-admin]').forEach(b => {
        b.addEventListener('click', () => removeAdmin(b.dataset.removeAdmin));
    });
    document.querySelectorAll('[data-demote-owner]').forEach(b => {
        b.addEventListener('click', () => demoteOwner(b.dataset.demoteOwner));
    });
    document.querySelectorAll('[data-promote-half]').forEach(b => {
        b.addEventListener('click', () => promoteAdmin(b.dataset.promoteHalf, false));
    });
    document.querySelectorAll('[data-promote-full]').forEach(b => {
        b.addEventListener('click', () => promoteAdmin(b.dataset.promoteFull, true));
    });
    document.querySelectorAll('[data-promote-owner]').forEach(b => {
        b.addEventListener('click', () => promoteToOwner(b.dataset.promoteOwner));
    });
}

async function demoteOwner(targetId) {
    if (!isOwner()) return showToast('Not authorized.', 'error');
    showConfirmModal('Demote this Owner back to Pharmacist? They will lose all admin privileges.', async () => {
        try {
            const { error } = await db.rpc('demote_owner', { p_target_id: targetId });
            if (error) {
                console.error('[demoteOwner] DB error:', error);
                return showToast(friendlyError(error), 'error');
            }
            await refreshAdminLists();
            showToast('Owner demoted to Pharmacist.', 'success');
            fetchOwnerData();
        } catch (e) {
            console.error('[demoteOwner] JS error:', e);
            showToast('Could not demote owner. ' + friendlyError(e), 'error');
        }
    });
}

async function promoteAdmin(targetId, isFull) {
    if (!canPromoteAdmins()) return showToast('Not authorized.', 'error');
    const type = isFull ? 'Full Admin' : 'Half Admin';
    showConfirmModal(`Promote to ${type}?`, async () => {
        try {
            const { error } = await db.rpc('set_admin_flags', {
                p_target_id: targetId,
                p_is_admin: true,
                p_can_edit_inventory: isFull
            });
            if (error) {
                console.error('[promoteAdmin] DB error:', error);
                return showToast(friendlyError(error), 'error');
            }
            await refreshAdminLists();
            showToast(`Promoted to ${type}.`, 'success');
            fetchOwnerData();
        } catch (e) {
            console.error('[promoteAdmin] JS error:', e);
            showToast('Could not promote. ' + friendlyError(e), 'error');
        }
    });
}

async function removeAdmin(targetId) {
    if (!canPromoteAdmins()) return showToast('Not authorized.', 'error');
    showConfirmModal('Remove admin status?', async () => {
        try {
            const { error } = await db.rpc('set_admin_flags', {
                p_target_id: targetId,
                p_is_admin: false,
                p_can_edit_inventory: false
            });
            if (error) {
                console.error('[removeAdmin] DB error:', error);
                return showToast(friendlyError(error), 'error');
            }
            await refreshAdminLists();
            showToast('Admin removed.', 'success');
            fetchOwnerData();
        } catch (e) {
            console.error('[removeAdmin] JS error:', e);
            showToast('Could not remove admin. ' + friendlyError(e), 'error');
        }
    });
}

async function promoteToOwner(targetId) {
    if (!isOwner()) return showToast('Only the Owner can promote.', 'error');
    showConfirmModal('Promote this staff member to OWNER? Their current role will be replaced.', async () => {
        try {
            const { error } = await db.rpc('promote_to_owner', { p_target_id: targetId });
            if (error) {
                console.error('[promoteToOwner] DB error:', error);
                return showToast(friendlyError(error), 'error');
            }
            await refreshAdminLists();
            showToast('Promoted to Owner.', 'success');
            fetchOwnerData();
        } catch (e) {
            console.error('[promoteToOwner] JS error:', e);
            showToast('Could not promote to owner. ' + friendlyError(e), 'error');
        }
    });
}

function periodRange(key) {
    const now = new Date();
    let start = null, label = '';
    if (key === 'today') {
        start = new Date();
        start.setHours(0, 0, 0, 0);
        label = 'Today';
    } else if (key === '7d') {
        start = new Date(now.getTime() - 7 * 864e5);
        label = 'Last 7 Days';
    } else if (key === '3m') {
        start = new Date(now.getFullYear(), now.getMonth() - 3, now.getDate());
        label = 'Last 3 Months';
    } else if (key === '6m') {
        start = new Date(now.getFullYear(), now.getMonth() - 6, now.getDate());
        label = 'Last 6 Months';
    } else if (key === '9m') {
        start = new Date(now.getFullYear(), now.getMonth() - 9, now.getDate());
        label = 'Last 9 Months';
    } else if (key === '1y') {
        start = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate());
        label = 'Last 1 Year';
    } else {
        label = 'All Time';
    }
    return { start, label };
}

let auditCache = {};
let currentAuditPeriodKey = 'today';

async function openAuditModal(periodKey) {
    if (!canSeeAudit()) return showToast('Not authorized.', 'error');
    currentAuditPeriodKey = periodKey;
    const modal = document.getElementById('auditModal');
    if (modal.classList.contains('active')) return;
    document.getElementById('masterDrawer').classList.remove('active');
    document.getElementById('drawerOverlay').classList.remove('active');

    const r = periodRange(periodKey);
    document.getElementById('auditPeriodLabel').innerText = r.label;
    document.getElementById('auditModal').classList.add('active');

    const cacheKey = periodKey;
    const cached = auditCache[cacheKey];
    if (cached && (Date.now() - cached.time < 60000)) {
        renderAuditData(cached.data);
        return;
    }

    ['auditRevenue', 'auditCost', 'auditProfit', 'auditCount'].forEach(id => {
        document.getElementById(id).innerText = '...';
    });
    showSkeleton(document.getElementById('auditTableBody'), 'table', 5);

    try {
        const startIso = r.start ? r.start.toISOString() : null;
        const { data, error } = await db.rpc('get_audit_summary', { p_start: startIso });

        if (error) {
            console.error('[openAuditModal] RPC error:', error);
            showToast('Could not load audit. ' + friendlyError(error), 'error');
            document.getElementById('auditTableBody').innerHTML = '<tr><td colspan="5" style="text-align:center;padding:20px;color:#dc2626;">Failed to load.</td></tr>';
            return;
        }

        const result = data || { revenue: 0, cost: 0, profit: 0, count: 0, per_drug: [] };
        auditCache[cacheKey] = { data: result, time: Date.now() };
        renderAuditData(result);
    } catch (e) {
        console.error('[openAuditModal] JS error:', e);
        showToast('Could not load audit. ' + friendlyError(e), 'error');
    } finally {
        hideSkeleton(document.getElementById('auditTableBody'));
    }
}

function renderAuditData(result) {
    const perDrug = {};
    (result.per_drug || []).forEach(d => {
        const key = d.drug_id || d.name;
        perDrug[key] = { name: d.name, qty: d.qty, rev: d.revenue, cost: d.cost };
    });

    currentAuditData = {
        revenue: result.revenue,
        cost: result.cost,
        profit: result.profit,
        count: result.count,
        perDrug: perDrug
    };

    document.getElementById('auditRevenue').innerText = `${fmtPrice(result.revenue)} ETB`;
    document.getElementById('auditCost').innerText = `${fmtPrice(result.cost)} ETB`;
    const pEl = document.getElementById('auditProfit');
    pEl.innerText = `${fmtPrice(result.profit)} ETB`;
    pEl.className = 'audit-stat-value ' + (result.profit >= 0 ? 'profit-positive' : 'profit-negative');
    document.getElementById('auditCount').innerText = result.count;

    if (!result.per_drug || result.per_drug.length === 0) {
        document.getElementById('auditTableBody').innerHTML = '<tr><td colspan="5" style="text-align:center;padding:20px;color:#64748b;">No dispenses in this period.</td></tr>';
        return;
    }

    const rows = Object.values(currentAuditData.perDrug).map(d => {
        const pr = d.rev - d.cost;
        return `<tr>
<td>${esc(d.name)}</td>
<td>${Math.round(d.qty)}</td>
<td>${fmtPrice(d.cost)}</td>
<td>${fmtPrice(d.rev)}</td>
<td class="profit-cell" style="${pr < 0 ? 'color:#dc2626;' : ''}">${fmtPrice(pr)}</td>
</tr>`;
    }).join('');
    document.getElementById('auditTableBody').innerHTML = rows;
}

async function openAdjustmentsModal() {
    if (!canSeeAudit()) return showToast('Not authorized.', 'error');
    document.getElementById('masterDrawer').classList.remove('active');
    document.getElementById('drawerOverlay').classList.remove('active');
    document.getElementById('adjustmentsModal').classList.add('active');

    const tbody = document.getElementById('adjustmentsTableBody');
    showSkeleton(tbody, 'table', 5);

    try {
        const { data, error } = await db.from('stock_adjustments').select('*, profiles(full_name)').order('created_at', { ascending: false }).limit(100);

        if (error || !data) {
            console.error('[openAdjustmentsModal] DB error:', error);
            tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:20px;">Failed to load.</td></tr>';
            return;
        }

        tbody.innerHTML = data.map(a => {
            const drugName = ownerInventoryAll.find(d => d.id === a.drug_id)?.name || 'Unknown Drug';
            const actorName = a.profiles?.full_name || 'System';
            return `<tr>
                <td>${new Date(a.created_at).toLocaleString()}</td>
                <td>${esc(drugName)}</td>
                <td>${esc(a.location || 'store')}</td>
                <td>${a.old_qty}</td>
                <td>${a.new_qty}</td>
                <td>${esc(a.reason)}</td>
                <td>${esc(actorName)}</td>
            </tr>`;
        }).join('') || '<tr><td colspan="7" style="text-align:center;padding:20px;">No adjustments found.</td></tr>';

    } catch (e) {
        console.error('[openAdjustmentsModal] JS error:', e);
        tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;padding:20px;">Failed to load.</td></tr>';
    } finally {
        hideSkeleton(tbody);
    }
}

async function exportAuditCSV() {
    if (!currentAuditData.perDrug || Object.keys(currentAuditData.perDrug).length === 0) {
        return showToast('No data to export.', 'error');
    }
    let csv = 'Drug Name,Quantity,Cost (ETB),Revenue (ETB),Profit (ETB)\n';
    Object.values(currentAuditData.perDrug).forEach(d => {
        csv += `${csvEscape(d.name)},${Math.round(d.qty)},${Math.round(d.cost)},${Math.round(d.rev)},${Math.round(d.rev - d.cost)}\n`;
    });
    csv += `\nSUMMARY\nTotal Revenue,${Math.round(currentAuditData.revenue)}\nTotal Cost,${Math.round(currentAuditData.cost)}\nTotal Profit,${Math.round(currentAuditData.profit)}\nTotal RX,${currentAuditData.count}\n`;
    await downloadCSV(`Audit_${currentAuditPeriodKey}.csv`, csv);
    document.getElementById('auditModal').classList.remove('active');
}

async function fetchAllPaginated(table, selectCols, orderCol, pageSize, snapshotIso) {
    const size = pageSize || 1000;
    const rows = [];
    let from = 0;
    let done = false;

    while (!done) {
        const to = from + size - 1;
        let q = db.from(table).select(selectCols || '*').range(from, to);
        if (orderCol) q = q.order(orderCol, { ascending: true }).order('id', { ascending: true });
        if (snapshotIso) q = q.lte('created_at', snapshotIso);

        const { data, error } = await q;
        if (error) throw error;

        if (!data || data.length === 0) {
            done = true;
        } else {
            rows.push(...data);
            if (data.length < size) done = true;
            else from += size;
        }
    }

    return rows;
}

async function fetchItemsForPrescriptions(rxIds, snapshotIso) {
    if (!rxIds || rxIds.length === 0) return [];
    const all = [];
    const chunkSize = 500;

    for (let i = 0; i < rxIds.length; i += chunkSize) {
        const chunk = rxIds.slice(i, i + chunkSize);
        let from = 0;
        let done = false;

        while (!done) {
            const to = from + 999;
            let q = db
                .from('prescription_items')
                .select('*')
                .in('prescription_id', chunk)
                .order('id', { ascending: true })
                .range(from, to);
            if (snapshotIso) q = q.lte('created_at', snapshotIso);

            const { data, error } = await q;
            if (error) throw error;

            if (!data || data.length === 0) {
                done = true;
            } else {
                all.push(...data);
                if (data.length < 1000) done = true;
                else from += 1000;
            }
        }
    }

    return all;
}

async function handleExportAll() {
    document.getElementById('masterDrawer').classList.remove('active');
    document.getElementById('drawerOverlay').classList.remove('active');

    if (!isOwner()) return showToast('Only the Owner can export.', 'error');
    if (isProcessing) return showToast('Please wait, previous action still running...', 'error');
    markProcessing(true);

    const btn = document.getElementById('drawerExportBtn');
    const originalText = btn ? btn.innerText : '';
    if (btn) { btn.disabled = true; btn.innerText = 'Exporting... 0%'; }

    try {
        const snapshotIso = new Date().toISOString();

        const counts = await countAllRows(snapshotIso);
        const grandTotal = counts.total;
        const expectedRows = grandTotal;

        if (grandTotal === 0) {
            showToast('Nothing to export — database is empty.', 'error');
            return;
        }

        const updateProgress = (label, pct) => {
            if (btn) btn.innerText = `${label} ${Math.round(pct)}%`;
        };

        let processed = 0;
        const bump = (n) => {
            processed += n;
            updateProgress('Exporting...', Math.min(95, (processed / grandTotal) * 100));
        };

        const rxs = await fetchAllPaginated('prescriptions', '*', 'created_at', 1000, snapshotIso);
        bump(rxs.length);

        const items = await fetchItemsForPrescriptions(rxs.map(r => r.id), snapshotIso);
        bump(items.length);

        const audits = await fetchAllPaginated('dispense_audit', '*', 'created_at', 1000, snapshotIso);
        bump(audits.length);

        const adjustments = await fetchAllPaginated('stock_adjustments', '*', 'created_at', 1000, snapshotIso);
        bump(adjustments.length);

        const receipts = await fetchAllPaginated('stock_receipts', '*', 'created_at', 1000, snapshotIso);
        bump(receipts.length);

        const actualRows = rxs.length + items.length + audits.length + adjustments.length + receipts.length;
        if (actualRows !== expectedRows) {
            throw new Error(`Export incomplete: expected ${expectedRows} rows, got ${actualRows}. Aborting to prevent deletion with bad backup.`);
        }

        let csv = 'EXPORT DATE,' + new Date().toISOString() + '\n\n';

        csv += '--- PRESCRIPTIONS ---\n';
        csv += 'id,rx_number,patient_name,mrn,age,sex,diagnosis,status,total_price,created_at,dispensed_at\n';
        rxs.forEach(rx => {
            csv += `${csvEscape(rx.id)},${csvEscape(rx.rx_number)},${csvEscape(rx.patient_name)},${csvEscape(rx.mrn)},${rx.age},${csvEscape(rx.sex)},${csvEscape(rx.diagnosis)},${csvEscape(rx.status)},${rx.total_price},${csvEscape(rx.created_at)},${csvEscape(rx.dispensed_at)}\n`;
        });

        csv += '\n--- PRESCRIPTION ITEMS ---\n';
        csv += 'id,prescription_id,drug_name,dose,dose_unit,frequency,duration_days,prescribed_quantity,dispensed_quantity,unit_price,saved_purchase_price,saved_unit\n';
        items.forEach(it => {
            csv += `${csvEscape(it.id)},${csvEscape(it.prescription_id)},${csvEscape(it.saved_drug_name)},${it.dose},${csvEscape(it.dose_unit)},${csvEscape(it.frequency)},${it.duration_days},${it.prescribed_quantity},${it.dispensed_quantity ?? ''},${it.saved_price_per_unit},${it.saved_purchase_price},${csvEscape(it.saved_unit)}\n`;
        });

        csv += '\n--- DISPENSE AUDIT ---\n';
        csv += 'id,prescription_id,actor_id,total_before,total_after,created_at\n';
        audits.forEach(a => {
            csv += `${csvEscape(a.id)},${csvEscape(a.prescription_id)},${csvEscape(a.actor_id)},${a.total_before},${a.total_after},${csvEscape(a.created_at)}\n`;
        });

        csv += '\n--- STOCK ADJUSTMENTS ---\n';
        csv += 'id,drug_id,old_qty,new_qty,delta,reason,location,created_at\n';
        adjustments.forEach(s => {
            csv += `${csvEscape(s.id)},${csvEscape(s.drug_id)},${s.old_qty},${s.new_qty},${s.delta},${csvEscape(s.reason)},${csvEscape(s.location || 'store')},${csvEscape(s.created_at)}\n`;
        });

        csv += '\n--- STOCK RECEIPTS ---\n';
        csv += 'id,drug_id,qty,unit_buy_price,unit_sell_price,expiry_date,created_at\n';
        receipts.forEach(r => {
            csv += `${csvEscape(r.id)},${csvEscape(r.drug_id)},${r.qty},${r.unit_buy_price},${r.unit_sell_price},${csvEscape(r.expiry_date)},${csvEscape(r.created_at)}\n`;
        });

        await downloadCSV(`GMH_Rx_FullExport_${new Date().toISOString().split('T')[0]}.csv`, csv);
        updateProgress('Recording...', 98);

        const { data: exportId, error } = await db.rpc('record_export', {
            p_scope: `Full database export as of ${new Date().toISOString()}`,
            p_row_count: actualRows,
            p_format: 'csv'
        });

        if (error) {
            console.error('[handleExportAll] record_export error:', error);
            showToast('Export downloaded, but recording failed. Deletion will be blocked.', 'error');
        } else if (typeof exportId === 'string' && exportId.length > 0) {
            localStorage.setItem('gmh_last_export_id', exportId);
            localStorage.setItem('gmh_last_export_time', String(Date.now()));
            showToast(`Export downloaded (${actualRows} rows). Ready to clear history.`, 'success');
        } else {
            console.warn('[handleExportAll] record_export returned unexpected:', exportId);
            showToast('Export downloaded, but no export ID returned. Retry export before clearing.', 'error');
        }
    } catch (e) {
        console.error('[handleExportAll] JS error:', e);
        showToast('Could not export. ' + friendlyError(e), 'error');
    } finally {
        isProcessing = false;
        _isProcessingSetAt = 0;
        if (btn) { btn.disabled = false; btn.innerText = originalText; }
    }
}

document.getElementById('btnAckClose')?.addEventListener('click', async () => {
    _ackLoadToken++;
    document.getElementById('prescriberAckModal').classList.remove('active');
    await markPrescriptionsAcknowledged();
});

document.addEventListener('click', async (e) => {
    const closeBtn = e.target.closest('[data-close-modal="prescriberAckModal"]');
    if (closeBtn) {
        _ackLoadToken++;
        await markPrescriptionsAcknowledged();
    }
});

/* Kept as a no-op stub (owner stat cards removed from the shell).
   Values are stored in currentOwnerStats for any future use. */
function applyOwnerStats(stats) {
    currentOwnerStats = stats;
}

let _refreshInFlight = false;

async function refreshCurrentRole() {
    if (_refreshInFlight) return;
    if (!navigator.onLine) return showToast('Offline — no connection', 'error');
    if (isProcessing) return showToast('Please wait, action in progress...', 'error');
    if (!currentProfile || currentViewRole === null) return;
    if (document.hidden) return;

    const btn = document.getElementById('btnRefresh');
    const catcher = document.getElementById('refreshClickCatcher');

    _refreshInFlight = true;
    if (btn) { btn.disabled = true; btn.classList.add('refreshing'); }
    if (catcher) catcher.classList.add('active');

    const refreshWork = (async () => {
        if (!currentViewRole && appSettings.system_locked) {
            await loadAppSettings();
            if (!appSettings.system_locked) {
                if (isOwner() || isFullAdmin()) await switchRole('owner');
                else if (isHalfAdmin()) await switchRole('admin_view');
                else if (isPharmacist()) await switchRole('pharmacist');
                else if (isPrescriber()) await switchRole('prescriber');
            }
        } else if (currentViewRole === 'pharmacist') {
            await Promise.all([
                fetchQueue({ showLoader: false }),
                loadRecentlyDispensed({ showLoader: false })
            ]);
            await recomputeBadge();
            await initPharmacist();
        } else if (currentViewRole === 'owner' || currentViewRole === 'admin_view') {
            await fetchOwnerData();
            await startOwnerRealtime();
        } else if (currentViewRole === 'prescriber') {
            prescriberDrugsCacheTime = 0;
            await initPrescriber();
        }

        inventoryCacheTime = 0;
        staffCacheTime = 0;
        prescriberDrugsCacheTime = 0;
    })();

    const timeout = new Promise((_, rej) =>
        setTimeout(() => rej(new Error('Refresh timed out')), 10000)
    );

    try {
        await Promise.race([refreshWork, timeout]);
        showToast('Refreshed', 'success');
    } catch (e) {
        console.error('[refreshCurrentRole] error:', e);
        showToast('Could not refresh — check connection', 'error');
    } finally {
        _refreshInFlight = false;
        if (btn) { btn.disabled = false; btn.classList.remove('refreshing'); }
        if (catcher) catcher.classList.remove('active');
    }
}

async function refreshOwnerStatsOnly() {
    try {
        const { data, error } = await db.rpc('get_owner_dashboard');
        if (error || !data) return;
        currentOwnerStats = data;
        updateStoreCostCards();
        updateDispCostCards();
        await recomputeBadge({ drugs: ownerInventoryAll, staff: ownerStaffAll });
    } catch (e) {
        console.warn('[refreshOwnerStatsOnly] error:', e);
    }
}

async function startOwnerRealtime() {
    try {
        if (ownerChannel) { db.removeChannel(ownerChannel); ownerChannel = null; }
        ownerChannel = db.channel('owner-live')
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'prescriptions' }, () => {
                if (document.hidden) return;
                clearTimeout(ownerRefreshDebounce);
                ownerRefreshDebounce = setTimeout(refreshOwnerStatsOnly, 500);
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'prescriptions' }, () => {
                if (document.hidden) return;
                clearTimeout(ownerRefreshDebounce);
                ownerRefreshDebounce = setTimeout(refreshOwnerStatsOnly, 500);
            })
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'drugs' }, (payload) => {
                if (document.hidden) return;
                const row = payload.new;
                if (!row) return;
                const existingIdx = ownerInventoryAll.findIndex(d => d.id === row.id);
                if (existingIdx === -1) {
                    ownerInventoryAll.push(row);
                } else {
                    ownerInventoryAll[existingIdx] = { ...ownerInventoryAll[existingIdx], ...row };
                }
                clearTimeout(ownerRefreshDebounce);
                ownerRefreshDebounce = setTimeout(() => {
                    renderOwnerInventory();
                    renderDispensaryInventory();
                    renderCalcPicker();
                    recomputeBadge({ drugs: ownerInventoryAll, staff: ownerStaffAll });
                }, 300);
            })
            .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'drugs' }, (payload) => {
                if (document.hidden) return;
                const row = payload.new;
                if (!row) return;
                const existingIdx = ownerInventoryAll.findIndex(d => d.id === row.id);
                if (existingIdx !== -1) {
                    ownerInventoryAll[existingIdx] = { ...ownerInventoryAll[existingIdx], ...row };
                }
                clearTimeout(ownerRefreshDebounce);
                ownerRefreshDebounce = setTimeout(() => {
                    renderOwnerInventory();
                    renderDispensaryInventory();
                    renderCalcPicker();
                    updateStoreCostCards();
                    updateDispCostCards();
                    recomputeBadge({ drugs: ownerInventoryAll, staff: ownerStaffAll });
                }, 300);
            })
            .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'drugs' }, (payload) => {
                if (document.hidden) return;
                const oldRow = payload.old;
                if (!oldRow) return;
                ownerInventoryAll = ownerInventoryAll.filter(d => d.id !== oldRow.id);
                clearTimeout(ownerRefreshDebounce);
                ownerRefreshDebounce = setTimeout(() => {
                    renderOwnerInventory();
                    renderDispensaryInventory();
                    recomputeBadge({ drugs: ownerInventoryAll, staff: ownerStaffAll });
                }, 300);
            })
            .subscribe((status) => updateLiveDot(status === 'SUBSCRIBED' ? 'connected' : 'offline'));
    } catch (e) {
        console.warn('[startOwnerRealtime] error:', e);
    }
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 7 of 8)
   New 4-tab shell features:
   - Tabs & sub-tabs with Half-Admin hiding
   - Store tab: pending transfers batch, direct transfer, cost cards
   - Dispensary tab: request transfer rows, inventory, cost cards
   - Calculator tab: pull-selected, grand totals, write-backs
   - Audit tab: transfers, adjustments, restocks, exports
   ===================================================================== */

/* ---------- Tab & sub-tab control ---------- */
function applyOwnerTabGating() {
    const bar = document.getElementById('ownerTabBar');
    if (!bar) return;
    const canStoreDispCalc = canUseOwnerTabs();
    const canAudit = canUseAuditTab();

    bar.querySelectorAll('.tab-btn').forEach(btn => {
        const tab = btn.dataset.tab;
        let visible = true;
        if (tab === 'store' || tab === 'dispensary' || tab === 'calculator') visible = canStoreDispCalc;
        if (tab === 'audit') visible = canAudit;
        btn.classList.toggle('hidden', !visible);
    });
}

function activateOwnerTab(tab) {
    if (!canUseAuditTab() && tab === 'audit') return;
    if ((tab === 'store' || tab === 'dispensary' || tab === 'calculator') && !canUseOwnerTabs()) return;

    currentOwnerTab = tab;
    document.querySelectorAll('#ownerTabBar .tab-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.tab === tab);
    });
    document.querySelectorAll('.ownertab').forEach(sec => sec.classList.add('hidden'));
    const sec = document.getElementById('tab-' + tab);
    if (sec) sec.classList.remove('hidden');

    if (tab === 'store') {
        renderOwnerInventory();
        updateStoreCostCards();
        loadPendingTransfers();
    } else if (tab === 'dispensary') {
        renderDispensaryInventory();
        updateDispCostCards();
        if (isOwner() || isFullAdmin()) ensureRequestRows();
    } else if (tab === 'calculator') {
        renderCalcPicker();
        renderCalcRows();
    } else if (tab === 'audit') {
        loadAuditSections();
    }
    renderStaffTable(ownerStaffAll);
}

function activateStoreSubtab(sub) {
    currentStoreSubtab = sub;
    document.querySelectorAll('#storeSubtabBar .subtab-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.subtab === sub);
    });
    ['transfer', 'retail', 'buycost'].forEach(s => {
        document.getElementById('store-sub-' + s)?.classList.toggle('hidden', s !== sub);
    });
    if (sub === 'retail' || sub === 'buycost') updateStoreCostCards();
}

function activateDispSubtab(sub) {
    currentDispSubtab = sub;
    document.querySelectorAll('#dispSubtabBar .subtab-btn').forEach(b => {
        b.classList.toggle('active', b.dataset.subtab === sub);
    });
    ['request', 'retail', 'buycost'].forEach(s => {
        document.getElementById('disp-sub-' + s)?.classList.toggle('hidden', s !== sub);
    });
    if (sub === 'retail' || sub === 'buycost') updateDispCostCards();
}

/* ---------- Store cost cards ---------- */
function updateStoreCostCards() {
    const retail = ownerInventoryAll.reduce((s, d) => s + ((d.store_qty || 0) * (Number(d.price_per_unit) || 0)), 0);
    const buy = ownerInventoryAll.reduce((s, d) => s + ((d.store_qty || 0) * (Number(d.purchase_price) || 0)), 0);
    const rEl = document.getElementById('storeRetailValue');
    if (rEl) rEl.innerHTML = `<span class="val-num">${fmtPrice(retail)}</span><span class="val-cur">ETB</span>`;
    const bEl = document.getElementById('storeBuyValue');
    if (bEl) bEl.innerHTML = `<span class="val-num">${fmtPrice(buy)}</span><span class="val-cur">ETB</span>`;
    applyAutoShrink();
}

/* ---------- Dispensary cost cards ---------- */
function updateDispCostCards() {
    const retail = ownerInventoryAll.reduce((s, d) => s + ((d.dispensary_qty || 0) * (Number(d.price_per_unit) || 0)), 0);
    const buy = ownerInventoryAll.reduce((s, d) => s + ((d.dispensary_qty || 0) * (Number(d.purchase_price) || 0)), 0);
    const rEl = document.getElementById('dispRetailValue');
    if (rEl) rEl.innerHTML = `<span class="val-num">${fmtPrice(retail)}</span><span class="val-cur">ETB</span>`;
    const bEl = document.getElementById('dispBuyValue');
    if (bEl) bEl.innerHTML = `<span class="val-num">${fmtPrice(buy)}</span><span class="val-cur">ETB</span>`;
    applyAutoShrink();
}

/* ---------- Dispensary inventory table ---------- */
function renderDispensaryInventory() {
    const tbody = document.getElementById('dispensaryTableBody');
    if (!tbody) return;

    let sorted = [...ownerInventoryAll].filter(d => (d.dispensary_qty || 0) > 0);
    const q = (inventorySearchQuery || '').trim().toLowerCase();
    if (q) sorted = sorted.filter(d => (d.name || '').toLowerCase().includes(q));

    const shown = sorted.slice(0, ownerInventoryShown);
    tbody.innerHTML = shown.map((d, idx) => {
        const et = expiryTier(d);
        let statusHtml = '<span class="status-ok">OK</span>';
        if (et === 'expired') statusHtml = '<span class="status-rej">Expired</span>';
        else if (et === 'very-near') statusHtml = '<span class="status-vnear">&lt;45d</span>';
        else if (et === 'near') statusHtml = '<span class="status-low">45-90d</span>';

        const actionHtml = canManageInventory()
            ? `<button class="action-menu-btn" data-drug-action="${d.id}" data-location="dispensary">⋮</button>`
            : `<span style="color:var(--text-muted); font-size:12px;">—</span>`;

        return `<tr>
<td>${idx + 1}</td>
<td>${esc(d.name)}</td>
<td>${esc(d.strength_amount || '')} ${esc(d.strength_unit || '')}</td>
<td>${d.dispensary_qty || 0}</td>
<td>${d.max_stock_level || 0}</td>
<td>${fmtPriceDec(d.purchase_price || 0)} ETB</td>
<td>${fmtPriceDec(d.price_per_unit)} ETB</td>
<td>${d.expiry_date ? esc(d.expiry_date) : '<span style="color:#dc2626; font-weight:900;">No Expiry</span>'}</td>
<td>${statusHtml}</td>
<td>${actionHtml}</td>
</tr>`;
    }).join('');

    if (!tbody._delegated) {
        tbody._delegated = true;
        tbody.addEventListener('click', (e) => {
            const btn = e.target.closest('[data-drug-action]');
            if (btn) openDrugActionMenu(e, btn.dataset.drugAction, btn.dataset.location || 'dispensary');
        });
    }
    updateDispCostCards();
}

/* ---------- Direct transfer dropdown ---------- */
function populateDirectTransferSelect() {
    const sel = document.getElementById('directTransferDrug');
    if (!sel) return;
    const opts = ['<option value="">— select drug —</option>'].concat(
        ownerInventoryAll
            .filter(d => (d.store_qty || 0) > 0)
            .map(d => `<option value="${d.id}">${esc(d.name)} (store: ${d.store_qty})</option>`)
    );
    sel.innerHTML = opts.join('');
}

/* ---------- Pending transfers (Store tab) ---------- */
async function loadPendingTransfers() {
    const list = document.getElementById('pendingTransfersList');
    if (!list) return;
    showSkeleton(list, 'rows', 3);
    try {
        const { data, error } = await db
            .from('stock_transfers')
            .select('id, drug_id, qty, from_location, to_location, status, requested_by, approved_by, reason, created_at, completed_at, rejected_at, drugs(name)')
            .eq('status', 'pending')
            .order('created_at', { ascending: true })
            .limit(200);
        if (error) {
            console.error('[loadPendingTransfers] DB error:', error);
            list.innerHTML = '<p class="alert-item danger">Could not load transfers.</p>';
            return;
        }
        pendingTransfersAll = data || [];
        selectedTransferIds = new Set();
        renderPendingTransfers();
    } catch (e) {
        console.error('[loadPendingTransfers] JS error:', e);
        list.innerHTML = '<p class="alert-item danger">Could not load transfers.</p>';
    } finally {
        hideSkeleton(list);
    }
}

function renderPendingTransfers() {
    const list = document.getElementById('pendingTransfersList');
    if (!list) return;
    if (pendingTransfersAll.length === 0) {
        list.innerHTML = '<p class="text-sm text-slate-400 p-2">No pending transfer requests.</p>';
        return;
    }

    /* Group rows by request batch: same requested_by + reason + created_at within 2s */
    const groups = [];
    const used = new Set();
    pendingTransfersAll.forEach(t => {
        if (used.has(t.id)) return;
        const batch = [t];
        used.add(t.id);
        pendingTransfersAll.forEach(o => {
            if (used.has(o.id)) return;
            if (o.requested_by === t.requested_by &&
                (o.reason || '') === (t.reason || '') &&
                Math.abs(new Date(o.created_at) - new Date(t.created_at)) < 2000) {
                batch.push(o);
                used.add(o.id);
            }
        });
        groups.push({ key: t.id, items: batch, requested_by: t.requested_by, reason: t.reason, created_at: t.created_at });
    });

    list.innerHTML = groups.map(g => {
        const rows = g.items.map(t => {
            const drugName = t.drugs?.name || 'Unknown';
            const checked = selectedTransferIds.has(t.id) ? 'checked' : '';
            return `<div class="flex justify-between items-center p-2" style="border-bottom:1px solid var(--border-color);gap:8px">
        <label class="flex items-center gap-2" style="flex:1;cursor:pointer">
            <input type="checkbox" data-transfer-check="${t.id}" ${checked} style="width:18px;height:18px">
            <span class="font-bold">${esc(drugName)}</span>
            <span class="text-xs" style="color:var(--text-muted)">× ${t.qty}</span>
        </label>
        <div class="flex gap-2">
            <button class="btn btn-success btn-sm" data-transfer-approve="${t.id}">✓</button>
            <button class="btn btn-danger btn-sm" data-transfer-reject="${t.id}">✗</button>
        </div>
    </div>`;
        }).join('');
        return `<div class="card" style="padding:12px;background:var(--input-bg);margin-bottom:10px">
    <div class="text-xs font-bold" style="color:var(--text-muted)">Request · ${new Date(g.created_at).toLocaleString()}${g.reason ? ' · ' + esc(g.reason) : ''}</div>
    ${rows}
</div>`;
    }).join('');

    list.querySelectorAll('[data-transfer-check]').forEach(cb => cb.addEventListener('change', () => {
        if (cb.checked) selectedTransferIds.add(cb.dataset.transferCheck);
        else selectedTransferIds.delete(cb.dataset.transferCheck);
    }));
    list.querySelectorAll('[data-transfer-approve]').forEach(b => b.addEventListener('click', () => approveTransfers([b.dataset.transferApprove])));
    list.querySelectorAll('[data-transfer-reject]').forEach(b => b.addEventListener('click', () => rejectTransfers([b.dataset.transferReject])));
}

async function approveTransfers(ids) {
    if (!canUseOwnerTabs()) return showToast('Not authorized.', 'error');
    if (!ids || ids.length === 0) return showToast('Select at least one transfer.', 'error');
    showConfirmModal(`Approve ${ids.length} transfer(s)? Stock will move from Store to Dispensary.`, async () => {
        let ok = 0, fail = 0;
        for (const id of ids) {
            try {
                const { error } = await db.rpc('approve_transfer', { p_transfer_id: id });
                if (error) { fail++; console.warn('[approveTransfers] fail', id, error); }
                else ok++;
            } catch (e) { fail++; console.warn('[approveTransfers] ex', id, e); }
        }
        showToast(`Approved ${ok}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'success');
        selectedTransferIds = new Set();
        await loadPendingTransfers();
        fetchOwnerData();
    });
}

async function rejectTransfers(ids) {
    if (!canUseOwnerTabs()) return showToast('Not authorized.', 'error');
    if (!ids || ids.length === 0) return showToast('Select at least one transfer.', 'error');
    showConfirmModal(`Reject ${ids.length} transfer(s)?`, async () => {
        let ok = 0, fail = 0;
        for (const id of ids) {
            try {
                const { error } = await db.rpc('reject_transfer', { p_transfer_id: id, p_reason: 'Rejected by owner/admin' });
                if (error) { fail++; console.warn('[rejectTransfers] fail', id, error); }
                else ok++;
            } catch (e) { fail++; console.warn('[rejectTransfers] ex', id, e); }
        }
        showToast(`Rejected ${ok}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'success');
        selectedTransferIds = new Set();
        await loadPendingTransfers();
        fetchOwnerData();
    });
}

async function directTransfer() {
    if (!canUseOwnerTabs()) return showToast('Not authorized.', 'error');
    const drugId = document.getElementById('directTransferDrug').value;
    const qtyRaw = document.getElementById('directTransferQty').value.trim();
    const qty = roundUpToInt(qtyRaw);
    if (!drugId) return showToast('Select a drug.', 'error');
    if (!isPositiveInt(qty)) return showToast('Quantity must be a positive whole number.', 'error');

    const d = ownerInventoryAll.find(x => x.id === drugId);
    if (!d) return showToast('Drug not found.', 'error');
    if ((d.store_qty || 0) < qty) return showToast(`Only ${d.store_qty || 0} in Store.`, 'error');

    try {
        const { error } = await db.rpc('transfer_stock', { p_items: [{ drug_id: drugId, qty }] });
        if (error) {
            console.error('[directTransfer] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        showToast('✅ Transferred to Dispensary.', 'success');
        document.getElementById('directTransferQty').value = '';
        await loadPendingTransfers();
        fetchOwnerData();
    } catch (e) {
        console.error('[directTransfer] JS error:', e);
        showToast('Could not transfer. ' + friendlyError(e), 'error');
    }
}

/* ---------- Dispensary request-transfer rows ---------- */
function ensureRequestRows() {
    const c = document.getElementById('requestTransferRows');
    if (c && c.children.length === 0) addRequestRow();
}

function addRequestRow() {
    const c = document.getElementById('requestTransferRows');
    if (!c) return;
    const row = document.createElement('div');
    row.className = 'flex gap-2 items-end mb-2 req-row';
    row.style.flexWrap = 'wrap';
    row.innerHTML = `<div style="flex:2;min-width:180px">
        <select class="input-field req-drug" style="margin-bottom:0"></select>
    </div>
    <div style="flex:1;min-width:80px">
        <input type="number" class="input-field req-qty" placeholder="Qty" min="1" style="margin-bottom:0">
    </div>
    <button class="btn btn-danger btn-sm req-del" style="width:auto">✕</button>`;
    c.appendChild(row);
    const sel = row.querySelector('.req-drug');
    sel.innerHTML = ['<option value="">— select drug —</option>'].concat(
        ownerInventoryAll
            .filter(d => (d.store_qty || 0) > 0)
            .map(d => `<option value="${d.id}">${esc(d.name)} (store: ${d.store_qty})</option>`)
    ).join('');
    row.querySelector('.req-del').addEventListener('click', () => row.remove());
}

async function submitTransferRequest() {
    if (!canRequestTransfer()) return showToast('Not authorized.', 'error');
    const rows = document.querySelectorAll('#requestTransferRows .req-row');
    const items = [];
    let err = null;
    rows.forEach(r => {
        const drugId = r.querySelector('.req-drug').value;
        const qtyRaw = r.querySelector('.req-qty').value.trim();
        const qty = roundUpToInt(qtyRaw);
        if (!drugId || !isPositiveInt(qty)) return;
        const d = ownerInventoryAll.find(x => x.id === drugId);
        if (d && (d.store_qty || 0) < qty) err = `Not enough Store stock for ${d.name}.`;
        items.push({ drug_id: drugId, qty });
    });
    if (err) return showToast(err, 'error');
    if (items.length === 0) return showToast('Add at least one drug.', 'error');

    const btn = document.getElementById('btnSubmitTransferRequest');
    setButtonLoading(btn, 'Requesting...');
    try {
        const { data, error } = await db.rpc('request_transfer', {
            p_items: items,
            p_reason: 'Dispensary request'
        });
        if (error) {
            console.error('[submitTransferRequest] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        showToast(`✅ Requested ${data?.requested || items.length} drug(s).`, 'success');
        document.getElementById('requestTransferRows').innerHTML = '';
        addRequestRow();
        await loadPendingTransfers();
    } catch (e) {
        console.error('[submitTransferRequest] JS error:', e);
        showToast('Could not request transfer. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
    }
}

/* ---------- Calculator tab ---------- */
function renderCalcPicker() {
    const list = document.getElementById('calcPickerList');
    if (!list) return;
    const q = (document.getElementById('calcDrugSearch')?.value || '').trim().toLowerCase();
    const src = document.getElementById('calcSource')?.value || 'store';
    const pool = ownerInventoryAll
        .filter(d => ((src === 'store' ? d.store_qty : d.dispensary_qty) || 0) > 0)
        .filter(d => !q || (d.name || '').toLowerCase().includes(q))
        .slice(0, 50);
    calcPickerResults = pool;
    list.innerHTML = pool.map(d => {
        const qty = src === 'store' ? d.store_qty : d.dispensary_qty;
        const checked = calcPickerSelected.has(d.id) ? 'checked' : '';
        return `<label class="flex justify-between items-center p-2" style="border-bottom:1px solid var(--border-color);cursor:pointer">
            <span>
                <input type="checkbox" data-calc-pick="${d.id}" ${checked} style="width:18px;height:18px;margin-right:8px">
                ${esc(d.name)} <span class="text-xs" style="color:var(--text-muted)">(${qty} in ${src})</span>
            </span>
            <span class="text-xs" style="color:var(--text-muted)">buy ${fmtPriceDec(d.purchase_price || 0)} · sell ${fmtPriceDec(d.price_per_unit)}</span>
        </label>`;
    }).join('') || '<p class="text-xs text-slate-400 p-2">No drugs match.</p>';

    list.querySelectorAll('[data-calc-pick]').forEach(cb => cb.addEventListener('change', () => {
        if (cb.checked) {
            calcPickerSelected.add(cb.dataset.calcPick);
            addCalcRowFromDrug(cb.dataset.calcPick);
        } else {
            calcPickerSelected.delete(cb.dataset.calcPick);
        }
    }));
}

function addCalcRowFromDrug(drugId) {
    const d = ownerInventoryAll.find(x => x.id === drugId);
    if (!d) return;
    if (calcRows.find(r => r.drug_id === drugId)) return;
    const src = document.getElementById('calcSource')?.value || 'store';
    calcRows.push({
        id: _calcRowSeq++,
        drug_id: d.id,
        name: d.name,
        qty: 1,
        buy_price: Number(d.purchase_price) || 0,
        sell_price: Number(d.price_per_unit) || 0,
        source: src
    });
    renderCalcRows();
}

function addManualCalcRow() {
    calcRows.push({
        id: _calcRowSeq++,
        drug_id: null,
        name: '',
        qty: 1,
        buy_price: 0,
        sell_price: 0,
        source: document.getElementById('calcSource')?.value || 'store'
    });
    renderCalcRows();
}

function renderCalcRows() {
    const c = document.getElementById('calcRows');
    if (!c) return;
    if (calcRows.length === 0) {
        c.innerHTML = '<p class="text-xs text-slate-400 p-2">No rows yet. Pull from picker or add a manual row.</p>';
        updateCalcTotals();
        return;
    }
    c.innerHTML = calcRows.map(r => `<div class="flex gap-2 items-center mb-2 calc-row" data-calc-row="${r.id}" style="flex-wrap:wrap">
        <input type="text" class="input-field calc-name" value="${esc(r.name)}" placeholder="Drug name" style="flex:2;min-width:140px;margin-bottom:0" ${r.drug_id ? 'readonly' : ''}>
        <input type="number" class="input-field calc-qty" value="${r.qty}" min="1" step="1" placeholder="Qty" style="flex:0 0 80px;margin-bottom:0">
        <input type="number" class="input-field calc-buy" value="${r.buy_price}" min="0" step="0.01" placeholder="Buy" style="flex:0 0 100px;margin-bottom:0">
        <input type="number" class="input-field calc-sell" value="${r.sell_price}" min="0" step="0.01" placeholder="Sell" style="flex:0 0 100px;margin-bottom:0">
        <span class="text-xs" style="min-width:90px;text-align:right" data-calc-line="${r.id}">0 ETB</span>
        <button class="btn btn-danger btn-sm calc-del" style="width:auto">✕</button>
    </div>`).join('');

    c.querySelectorAll('.calc-row').forEach(row => {
        const id = parseInt(row.dataset.calcRow);
        const r = calcRows.find(x => x.id === id);
        if (!r) return;
        row.querySelector('.calc-name').addEventListener('input', e => { r.name = e.target.value; });
        row.querySelector('.calc-qty').addEventListener('input', e => { r.qty = Math.max(1, parseInt(e.target.value, 10) || 1); updateCalcTotals(); });
        row.querySelector('.calc-buy').addEventListener('input', e => { r.buy_price = parseFloat(e.target.value) || 0; updateCalcTotals(); });
        row.querySelector('.calc-sell').addEventListener('input', e => { r.sell_price = parseFloat(e.target.value) || 0; updateCalcTotals(); });
        row.querySelector('.calc-del').addEventListener('click', () => {
            calcRows = calcRows.filter(x => x.id !== id);
            renderCalcRows();
        });
    });
    updateCalcTotals();
}

function updateCalcTotals() {
    let buy = 0, sell = 0;
    calcRows.forEach(r => {
        const qty = Number(r.qty) || 0;
        const b = qty * (Number(r.buy_price) || 0);
        const s = qty * (Number(r.sell_price) || 0);
        buy += b;
        sell += s;
        const lineEl = document.querySelector(`[data-calc-line="${r.id}"]`);
        if (lineEl) lineEl.textContent = `${fmtPrice(s)} ETB`;
    });
    const profit = sell - buy;
    const set = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.innerHTML = `<span class="val-num">${fmtPrice(val)}</span><span class="val-cur">ETB</span>`;
    };
    set('calcTotalBuy', buy);
    set('calcTotalSell', sell);
    set('calcProfit', profit);
    applyAutoShrink();
}

async function calcRestockStore() {
    if (!canManageInventory()) return showToast('Not authorized.', 'error');
    const rows = calcRows.filter(r => r.drug_id && r.qty > 0);
    if (rows.length === 0) return showToast('Pull drugs into rows first.', 'error');
    showConfirmModal(`Restock Store with ${rows.length} drug(s)?`, async () => {
        let ok = 0, fail = 0;
        for (const r of rows) {
            try {
                const { error } = await db.rpc('restock_drug', {
                    p_drug_id: r.drug_id,
                    p_add_qty: Math.ceil(r.qty),
                    p_unit_buy_price: r.buy_price,
                    p_unit_sell_price: r.sell_price,
                    p_expiry_date: null
                });
                if (error) { fail++; console.warn('[calcRestockStore] fail', r.name, error); }
                else ok++;
            } catch (e) { fail++; console.warn('[calcRestockStore] ex', r.name, e); }
        }
        showToast(`Restocked ${ok}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'success');
        fetchOwnerData();
    });
}

async function calcTransfer() {
    if (!canRequestTransfer()) return showToast('Not authorized.', 'error');
    const rows = calcRows.filter(r => r.drug_id && r.qty > 0);
    if (rows.length === 0) return showToast('Pull drugs into rows first.', 'error');
    const items = rows.map(r => ({ drug_id: r.drug_id, qty: Math.ceil(r.qty) }));
    showConfirmModal(`Transfer ${items.length} drug(s) Store → Dispensary?`, async () => {
        try {
            if (canUseOwnerTabs()) {
                const { error } = await db.rpc('transfer_stock', { p_items: items });
                if (error) {
                    console.error('[calcTransfer] DB error:', error);
                    return showToast(friendlyError(error), 'error');
                }
                showToast('✅ Transferred.', 'success');
            } else {
                const { data, error } = await db.rpc('request_transfer', {
                    p_items: items,
                    p_reason: 'Calculator transfer'
                });
                if (error) {
                    console.error('[calcTransfer] DB error:', error);
                    return showToast(friendlyError(error), 'error');
                }
                showToast(`✅ Requested ${data?.requested || items.length}.`, 'success');
            }
            fetchOwnerData();
            loadPendingTransfers();
        } catch (e) {
            console.error('[calcTransfer] JS error:', e);
            showToast('Could not transfer. ' + friendlyError(e), 'error');
        }
    });
}

function openCalcBulkSaleModal(source) {
    if (!canUseOwnerTabs()) return showToast('Not authorized.', 'error');
    const rows = calcRows.filter(r => r.drug_id && r.qty > 0);
    if (rows.length === 0) return showToast('Pull drugs into rows first.', 'error');
    document.getElementById('calcBulkSaleSourceLabel').textContent = `Source: ${source === 'store' ? 'Store' : 'Dispensary'}`;
    const modal = document.getElementById('calcBulkSaleModal');
    modal.dataset.source = source;
    document.getElementById('calcBulkBuyerName').value = '';
    document.getElementById('calcBulkBuyerContact').value = '';
    modal.classList.add('active');
}

async function confirmCalcBulkSale() {
    const modal = document.getElementById('calcBulkSaleModal');
    const source = modal.dataset.source || 'store';
    const rows = calcRows.filter(r => r.drug_id && r.qty > 0);
    if (rows.length === 0) return showToast('No rows.', 'error');
    const buyerName = document.getElementById('calcBulkBuyerName').value.trim();
    const buyerContact = document.getElementById('calcBulkBuyerContact').value.trim();
    const items = rows.map(r => ({ drug_id: r.drug_id, qty: Math.ceil(r.qty), unit_price: r.sell_price }));
    const rpc = source === 'store' ? 'create_bulk_sale' : 'create_dispensary_bulk_sale';

    const btn = document.getElementById('btnConfirmCalcBulkSale');
    setButtonLoading(btn, 'Processing...');
    try {
        const { data, error } = await db.rpc(rpc, {
            p_buyer_name: buyerName,
            p_buyer_contact: buyerContact,
            p_items: items
        });
        if (error) {
            console.error('[confirmCalcBulkSale] DB error:', error);
            return showToast(friendlyError(error), 'error');
        }
        showToast(`✅ Bulk sale ${data?.sale_number || ''} — ${fmtPrice(data?.total_amount || 0)} ETB`, 'success');
        modal.classList.remove('active');
        fetchOwnerData();
    } catch (e) {
        console.error('[confirmCalcBulkSale] JS error:', e);
        showToast('Could not create bulk sale. ' + friendlyError(e), 'error');
    } finally {
        resetButton(btn);
    }
}

async function calcManualDispSale() {
    if (!canUseOwnerTabs()) return showToast('Not authorized.', 'error');
    const rows = calcRows.filter(r => r.drug_id && r.qty > 0);
    if (rows.length === 0) return showToast('Pull drugs into rows first.', 'error');
    showConfirmModal(`Record manual dispensary sale for ${rows.length} drug(s)? This deducts from dispensary stock via Adjust Stock.`, async () => {
        let ok = 0, fail = 0;
        for (const r of rows) {
            const d = ownerInventoryAll.find(x => x.id === r.drug_id);
            if (!d) { fail++; continue; }
            const newQty = Math.max(0, (d.dispensary_qty || 0) - Math.ceil(r.qty));
            try {
                const { error } = await db.rpc('adjust_stock', {
                    p_drug_id: r.drug_id,
                    p_new_qty: newQty,
                    p_reason: 'Manual dispensary sale (Calculator)',
                    p_location: 'dispensary'
                });
                if (error) { fail++; console.warn('[calcManualDispSale] fail', r.name, error); }
                else ok++;
            } catch (e) { fail++; console.warn('[calcManualDispSale] ex', r.name, e); }
        }
        showToast(`Deducted ${ok}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'success');
        fetchOwnerData();
    });
}

/* ---------- Audit tab sections ---------- */
async function loadAuditSections() {
    loadAuditTransfers();
    loadAuditAdjustments();
    loadAuditRestocks();
    loadAuditExports();
}

async function loadAuditTransfers() {
    const el = document.getElementById('auditTransfers');
    if (!el) return;
    el.textContent = 'Loading...';
    try {
        const { data, error } = await db
            .from('stock_transfers')
            .select('id, qty, from_location, to_location, status, reason, created_at, completed_at, rejected_at, drugs(name)')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error || !data) {
            el.innerHTML = '<p class="text-xs text-slate-400">Could not load transfers.</p>';
            return;
        }
        el.innerHTML = data.map(t => `<div class="history-row">
            <div>
                <div class="font-bold">${esc(t.drugs?.name || 'Unknown')} <span style="color:#0d9488;">× ${t.qty}</span></div>
                <div class="text-xs" style="color:var(--text-muted)">${esc(t.from_location)} → ${esc(t.to_location)} · ${esc(t.status)}${t.reason ? ' · ' + esc(t.reason) : ''}</div>
            </div>
            <div class="text-xs" style="color:var(--text-muted)">${new Date(t.created_at).toLocaleString()}</div>
        </div>`).join('') || '<p class="text-xs text-slate-400">No transfers yet.</p>';
    } catch (e) {
        console.error('[loadAuditTransfers] error:', e);
        el.innerHTML = '<p class="text-xs text-slate-400">Could not load transfers.</p>';
    }
}

async function loadAuditAdjustments() {
    const el = document.getElementById('auditAdjustments');
    if (!el) return;
    el.textContent = 'Loading...';
    try {
        const { data, error } = await db
            .from('stock_adjustments')
            .select('*, profiles(full_name)')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error || !data) {
            el.innerHTML = '<p class="text-xs text-slate-400">Could not load adjustments.</p>';
            return;
        }
        el.innerHTML = data.map(a => {
            const drugName = ownerInventoryAll.find(d => d.id === a.drug_id)?.name || 'Unknown';
            const actor = a.profiles?.full_name || 'System';
            return `<div class="history-row">
                <div>
                    <div class="font-bold">${esc(drugName)} <span style="color:#0d9488;">${a.old_qty} → ${a.new_qty}</span></div>
                    <div class="text-xs" style="color:var(--text-muted)">${esc(a.reason)} · ${esc(a.location || 'store')} · ${esc(actor)}</div>
                </div>
                <div class="text-xs" style="color:var(--text-muted)">${new Date(a.created_at).toLocaleString()}</div>
            </div>`;
        }).join('') || '<p class="text-xs text-slate-400">No adjustments yet.</p>';
    } catch (e) {
        console.error('[loadAuditAdjustments] error:', e);
        el.innerHTML = '<p class="text-xs text-slate-400">Could not load adjustments.</p>';
    }
}

async function loadAuditRestocks() {
    const el = document.getElementById('auditRestocks');
    if (!el) return;
    el.textContent = 'Loading...';
    try {
        const { data, error } = await db
            .from('stock_receipts')
            .select('*, drugs(name)')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error || !data) {
            el.innerHTML = '<p class="text-xs text-slate-400">Could not load restocks.</p>';
            return;
        }
        el.innerHTML = data.map(r => `<div class="history-row">
            <div>
                <div class="font-bold">${esc(r.drugs?.name || 'Unknown')} <span style="color:#0d9488;">+${r.qty}</span></div>
                <div class="text-xs" style="color:var(--text-muted)">buy ${fmtPriceDec(r.unit_buy_price)} · sell ${fmtPriceDec(r.unit_sell_price)}${r.expiry_date ? ' · exp ' + esc(r.expiry_date) : ''}</div>
            </div>
            <div class="text-xs" style="color:var(--text-muted)">${new Date(r.created_at).toLocaleString()}</div>
        </div>`).join('') || '<p class="text-xs text-slate-400">No restocks yet.</p>';
    } catch (e) {
        console.error('[loadAuditRestocks] error:', e);
        el.innerHTML = '<p class="text-xs text-slate-400">Could not load restocks.</p>';
    }
}

async function loadAuditExports() {
    const el = document.getElementById('auditExports');
    if (!el) return;
    el.textContent = 'Loading...';
    try {
        const [exp, del] = await Promise.all([
            db.from('export_records').select('id, scope_description, row_count, export_format, created_at, profiles(full_name)').order('created_at', { ascending: false }).limit(30),
            db.from('deletion_events').select('id, scope_description, prescriptions_deleted, recent_history_deleted, created_at, profiles(full_name)').order('created_at', { ascending: false }).limit(30)
        ]);
        let html = '';
        (exp.data || []).forEach(e => {
            html += `<div class="history-row">
                <div>
                    <div class="font-bold">📥 Export (${esc(e.export_format)})</div>
                    <div class="text-xs" style="color:var(--text-muted)">${esc(e.scope_description || '')} · ${e.row_count} rows · ${esc(e.profiles?.full_name || '')}</div>
                </div>
                <div class="text-xs" style="color:var(--text-muted)">${new Date(e.created_at).toLocaleString()}</div>
            </div>`;
        });
        (del.data || []).forEach(d => {
            html += `<div class="history-row">
                <div>
                    <div class="font-bold">🗑️ Clear History</div>
                    <div class="text-xs" style="color:var(--text-muted)">${d.prescriptions_deleted} RX · ${d.recent_history_deleted} recent · ${esc(d.profiles?.full_name || '')}</div>
                </div>
                <div class="text-xs" style="color:var(--text-muted)">${new Date(d.created_at).toLocaleString()}</div>
            </div>`;
        });
        el.innerHTML = html || '<p class="text-xs text-slate-400">No export/clear events yet.</p>';
    } catch (e) {
        console.error('[loadAuditExports] error:', e);
        el.innerHTML = '<p class="text-xs text-slate-400">Could not load events.</p>';
    }
}

/* =====================================================================
   KARL D-SHOP — app.js  (Part 8 of 8)
   Event wiring, DOMContentLoaded bootstrap, auth state change.
   Concatenate after Parts 1–7 to form the complete app.js.
   ===================================================================== */

/* ---------- Global click delegation ---------- */
document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-modal]');
    if (closeBtn) {
        const modalId = closeBtn.dataset.closeModal;
        if (modalId === 'confirmModal' && _confirmModalCancelFn) {
            _confirmModalCancelFn();
        } else {
            document.getElementById(modalId)?.classList.remove('active');
        }
        if (modalId === 'confirmPhraseModal') {
            pendingConfirmAction = null;
        }
    }

    const approveRoleBtn = e.target.closest('[data-approve-role]');
    if (approveRoleBtn) { doApproveStaff(approveRoleBtn.dataset.approveRole); return; }

    const auditBtn = e.target.closest('[data-audit-period]');
    if (auditBtn) { openAuditModal(auditBtn.dataset.auditPeriod); return; }

    const invTabBtn = e.target.closest('[data-inv-tab]');
    if (invTabBtn) { toggleInvTab(invTabBtn.dataset.invTab); return; }

    const dashAction = e.target.closest('[data-dashboard-action]');
    if (dashAction) { handleDashboardAction(dashAction.dataset.dashboardAction, dashAction); return; }

    if (e.target.closest('#btnAlerts')) { openAlertsModal(); return; }
    if (e.target.closest('#btnPrescriberAck')) { openPrescriberAckModal(); return; }
    if (e.target.closest('#btnAddInventory')) { openAddDrugModal(); return; }
    if (e.target.closest('#btnSaveDrug')) { saveNewDrug(); return; }
    if (e.target.closest('#btnConfirmRestock')) { confirmRestock(); return; }
    if (e.target.closest('#btnConfirmSetExpiry')) { confirmSetExpiry(); return; }
    if (e.target.closest('#btnConfirmAdjust')) { confirmAdjustStock(); return; }
    if (e.target.closest('#btnPurchaseList')) { openPurchaseList(); return; }
    if (e.target.closest('#btnSaveProfile')) { saveProfile(); return; }
    if (e.target.closest('#btnSavePassword')) { savePassword(); return; }
    if (e.target.closest('#btnSaveAppName')) { saveAppName(); return; }
    if (e.target.closest('#toggle-lock')) { toggleSystemLock(); return; }
    if (e.target.closest('#drawerExportBtn')) { handleExportAll(); return; }
    if (e.target.closest('#drawerClearHistoryBtn')) { handleClearHistory(); return; }
    if (e.target.closest('#btnExportAuditCSV')) { exportAuditCSV(); return; }
    if (e.target.closest('#btnViewAdjustments')) { openAdjustmentsModal(); return; }
    if (e.target.closest('#btnConfirmPhrase')) { executeConfirmPhrase(); return; }
    if (e.target.closest('#btnInventoryMore')) { handleInventoryMore(); return; }
    if (e.target.closest('#btnGoToPharmacist')) { goToPharmacistView(); return; }
    if (e.target.closest('#btnRefresh')) { refreshCurrentRole(); return; }

    if (e.target.closest('#inventorySearchClear')) {
        inventorySearchQuery = '';
        const inp = document.getElementById('inventorySearch');
        if (inp) inp.value = '';
        document.getElementById('inventorySearchClear')?.classList.remove('visible');
        ownerInventoryShown = 25;
        renderOwnerInventory();
        renderDispensaryInventory();
        return;
    }

    /* Owner 4-tab shell */
    const tabBtn = e.target.closest('#ownerTabBar .tab-btn');
    if (tabBtn) { activateOwnerTab(tabBtn.dataset.tab); return; }

    const storeSub = e.target.closest('#storeSubtabBar .subtab-btn');
    if (storeSub) { activateStoreSubtab(storeSub.dataset.subtab); return; }

    const dispSub = e.target.closest('#dispSubtabBar .subtab-btn');
    if (dispSub) { activateDispSubtab(dispSub.dataset.subtab); return; }

    /* Store: transfer batch actions */
    if (e.target.closest('#btnApproveAllTransfers')) { approveTransfers(pendingTransfersAll.map(t => t.id)); return; }
    if (e.target.closest('#btnRejectAllTransfers')) { rejectTransfers(pendingTransfersAll.map(t => t.id)); return; }
    if (e.target.closest('#btnApproveSelectedTransfers')) { approveTransfers([...selectedTransferIds]); return; }
    if (e.target.closest('#btnRejectSelectedTransfers')) { rejectTransfers([...selectedTransferIds]); return; }
    if (e.target.closest('#btnDirectTransfer')) { directTransfer(); return; }

    /* Dispensary: request rows */
    if (e.target.closest('#btnAddRequestRow')) { addRequestRow(); return; }
    if (e.target.closest('#btnSubmitTransferRequest')) { submitTransferRequest(); return; }
    if (e.target.closest('#btnRequestTransfer')) { activateDispSubtab('request'); return; }

    /* Calculator */
    if (e.target.closest('#btnCalcAddRow')) { addManualCalcRow(); return; }
    if (e.target.closest('#btnCalcRestockStore')) { calcRestockStore(); return; }
    if (e.target.closest('#btnCalcTransfer')) { calcTransfer(); return; }
    if (e.target.closest('#btnCalcBulkSaleStore')) { openCalcBulkSaleModal('store'); return; }
    if (e.target.closest('#btnCalcBulkSaleDisp')) { openCalcBulkSaleModal('dispensary'); return; }
    if (e.target.closest('#btnCalcDispSale')) { calcManualDispSale(); return; }
    if (e.target.closest('#btnConfirmCalcBulkSale')) { confirmCalcBulkSale(); return; }

    /* Audit tab */
    if (e.target.closest('#btnAuditPeriodPick')) { openAuditModal('today'); return; }
});

/* ---------- Global keydown ---------- */
document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
        const openModal = document.querySelector('.modal.active');
        if (openModal) {
            if (openModal.id === 'confirmModal' && _confirmModalCancelFn) {
                _confirmModalCancelFn();
            } else {
                openModal.classList.remove('active');
                if (openModal.id === 'confirmPhraseModal') pendingConfirmAction = null;
            }
            return;
        }
        const dd = document.getElementById('drugDropdown');
        if (dd && !dd.classList.contains('hidden')) {
            dd.classList.add('hidden');
            _drugDropdownIdx = -1;
            return;
        }
        if (openActionMenuEl) { closeActionMenu(); return; }
    }
    if (e.key === 'Enter' || e.key === ' ') {
        const t = e.target;
        if (t.matches('[data-dashboard-action], [data-inv-tab], [data-audit-period], #historyToggle, #recentToggle, .toggle-switch')) {
            if (t.classList.contains('toggle-switch')) return;
            e.preventDefault();
            t.click();
        }
    }
});

/* ---------- Focus management ---------- */
let _lastFocusedBeforeModal = null;
document.addEventListener('click', (e) => {
    const opener = e.target.closest('[data-close-modal]');
    const modalEl = e.target.closest('.modal');
    if (!opener && modalEl) {
        setTimeout(() => {
            const m = document.querySelector('.modal.active');
            if (!m) return;
            if (!m._focusManaged) {
                m._focusManaged = true;
                _lastFocusedBeforeModal = document.activeElement;
                const focusable = m.querySelector('input:not([type="hidden"]), select, textarea, button');
                if (focusable) focusable.focus();
            }
        }, 50);
    }
    if (opener) {
        setTimeout(() => {
            const stillOpen = document.querySelector('.modal.active');
            if (!stillOpen && _lastFocusedBeforeModal) {
                _lastFocusedBeforeModal.focus?.();
                _lastFocusedBeforeModal = null;
            }
        }, 50);
    }
});

/* ---------- Input delegation ---------- */
let _invSearchTimer = null;
document.addEventListener('input', (e) => {
    if (e.target.id === 'adminSearch') {
        renderAdminList(e.target.value);
        return;
    }
    if (e.target.id === 'inventorySearch') {
        const val = e.target.value;
        const clearBtn = document.getElementById('inventorySearchClear');
        if (clearBtn) clearBtn.classList.toggle('visible', val.length > 0);
        clearTimeout(_invSearchTimer);
        _invSearchTimer = setTimeout(() => {
            inventorySearchQuery = val;
            ownerInventoryShown = 25;
            renderOwnerInventory();
            renderDispensaryInventory();
        }, 200);
        return;
    }
    if (e.target.id === 'calcDrugSearch') {
        renderCalcPicker();
        return;
    }
});

/* ---------- Change delegation ---------- */
document.addEventListener('change', (e) => {
    if (e.target.id === 'calcSource') {
        renderCalcPicker();
        return;
    }
    if (e.target.id === 'newDrugUnit') {
        const isSupply = e.target.value === 'Supply';
        const ruleB = RULE_B_FORMS.includes(e.target.value);
        document.getElementById('strengthFieldsWrapper').style.display = 'flex';
        document.getElementById('newDrugStrengthUnit').style.display = (isSupply || ruleB) ? 'none' : '';
        if (ruleB) {
            document.getElementById('newDrugStrengthUnit').value = 'mg';
        }
        return;
    }
});

/* ---------- Online / offline ---------- */
let _onlineRefreshTimer = null;
window.addEventListener('online', () => {
    updateLiveDot('connected');
    if (currentProfile && isPrescriber() && navigator.onLine) {
        retryPendingSubmissions();
    }
    if (!currentProfile || !navigator.onLine) return;
    clearTimeout(_onlineRefreshTimer);
    _onlineRefreshTimer = setTimeout(async () => {
        if (!currentProfile || !navigator.onLine) return;
        try {
            if (currentViewRole === 'pharmacist') {
                await initPharmacist();
            } else if (currentViewRole === 'owner' || currentViewRole === 'admin_view') {
                await fetchOwnerData();
                await startOwnerRealtime();
            } else if (currentViewRole === 'prescriber') {
                await initPrescriber();
            }
            updateLiveDot('connected');
        } catch (e) {
            console.warn('[online refresh] error:', e);
            updateLiveDot('offline');
        }
    }, 800);
});

let _wasOffline = !navigator.onLine;
setInterval(() => {
    const nowOnline = navigator.onLine;
    if (nowOnline && _wasOffline) {
        window.dispatchEvent(new Event('online'));
    }
    _wasOffline = !nowOnline;
}, 5000);

let _probeInFlight = false;
async function probeConnectivity() {
    if (_probeInFlight) return;
    if (document.hidden) return;
    if (!currentProfile) return;
    if (navigator.onLine) return;
    _probeInFlight = true;
    try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 5000);
        const res = await fetch('manifest.json?probe=' + Date.now(), {
            method: 'HEAD',
            cache: 'no-store',
            signal: controller.signal
        });
        clearTimeout(tid);
        if (res && res.ok) {
            window.dispatchEvent(new Event('online'));
        }
    } catch (e) {
    } finally {
        _probeInFlight = false;
    }
}
setInterval(probeConnectivity, 15000);

document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
        probeConnectivity();
    }
});

let _lastVisibilityRefresh = 0;
document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !currentUser) return;
    if (Date.now() - _lastVisibilityRefresh < 15000) return;
    _lastVisibilityRefresh = Date.now();
    if (currentViewRole === 'pharmacist') { fetchQueue(); loadRecentlyDispensed(); }
    else if (currentViewRole === 'owner' || currentViewRole === 'admin_view') { fetchOwnerData(); }
    else if (currentViewRole === 'prescriber') { recomputeBadge(); }
});

/* ---------- Service worker update flow ---------- */
if ('serviceWorker' in navigator) {
    let _reloadingForUpdate = false;

    navigator.serviceWorker.register('sw.js').then((reg) => {
        let _pendingApply = false;

        const applyUpdate = () => {
            if (!_pendingApply) return;
            if (!reg.waiting) return;
            _pendingApply = false;
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
        };

        const markPending = () => {
            if (reg.waiting) {
                _pendingApply = true;
            }
        };
        markPending();

        setTimeout(applyUpdate, 30000);

        reg.addEventListener('updatefound', () => {
            const newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener('statechange', () => {
                if (newWorker.state === 'installed' && reg.waiting) {
                    markPending();
                }
            });
        });

        window.addEventListener('popstate', applyUpdate);
        window.addEventListener('hashchange', applyUpdate);
        document.addEventListener('click', (e) => {
            if (e.target.closest('[data-close-modal]')) applyUpdate();
        });
    }).catch(() => {});

    navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (_reloadingForUpdate) return;
        _reloadingForUpdate = true;
        location.reload();
    });
}

/* ---------- Bootstrap ---------- */
document.addEventListener('DOMContentLoaded', async () => {
    initMutationChannel();
    startSplashSafetyTimer();

    try {
        const raw = localStorage.getItem('gmh_pending_submissions');
        if (raw) {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) pendingSubmissions = parsed;
        }
    } catch { pendingSubmissions = []; }

    setThemeUI(localStorage.getItem('appTheme') || 'light');
    showLoading();
    setSplashCaption('Loading KARL D-SHOP');

    document.getElementById('btnShowSignup')?.addEventListener('click', () => showAuthSubview('signupForm'));
    document.getElementById('btnShowLogin')?.addEventListener('click', () => showAuthSubview('loginForm'));
    document.getElementById('btnLogin')?.addEventListener('click', handleLogin);
    document.getElementById('btnSignup')?.addEventListener('click', handleSignup);

    document.querySelectorAll('[data-pw-toggle]').forEach(el => {
        el.addEventListener('click', () => togglePasswordVisibility(el.dataset.pwToggle, el));
    });

    document.getElementById('toggle-light')?.addEventListener('click', () => setTheme('light'));
    document.getElementById('toggle-dark')?.addEventListener('click', () => setTheme('dark'));
    document.getElementById('toggle-ocean')?.addEventListener('click', () => setTheme('ocean'));

    document.getElementById('btnLogout')?.addEventListener('click', () => handleLogout());
    document.getElementById('drawerLogoutBtn')?.addEventListener('click', () => handleLogout());
    document.getElementById('btnLockedLogout')?.addEventListener('click', () => handleLogout(true));

    document.getElementById('drawerToggleBtn')?.addEventListener('click', () => {
        document.getElementById('masterDrawer').classList.add('active');
        document.getElementById('drawerOverlay').classList.add('active');
    });
    document.getElementById('btnCloseDrawer')?.addEventListener('click', () => {
        document.getElementById('masterDrawer').classList.remove('active');
        document.getElementById('drawerOverlay').classList.remove('active');
    });
    document.getElementById('drawerOverlay')?.addEventListener('click', () => {
        document.getElementById('masterDrawer').classList.remove('active');
        document.getElementById('drawerOverlay').classList.remove('active');
    });

    document.getElementById('drawerRoleContainer')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-role-switch]');
        if (btn) return switchRole(btn.dataset.roleSwitch);

        const actionBtn = e.target.closest('[data-role-action]');
        if (actionBtn) {
            if (actionBtn.dataset.roleAction === 'openAdminModal' && typeof openAdminModal === 'function') {
                document.getElementById('masterDrawer').classList.remove('active');
                document.getElementById('drawerOverlay').classList.remove('active');
                openAdminModal();
            }
        }
    });

    document.getElementById('userNameDisplay')?.addEventListener('click', () => {
        if (!currentProfile) return;
        document.getElementById('editProfileName').value = currentProfile.full_name;
        document.getElementById('editProfileOldPassword').value = '';
        document.getElementById('editProfilePassword').value = '';
        document.getElementById('nameCooldownHint').classList.add('hidden');
        document.getElementById('emailUnverifiedHint').classList.add('hidden');
        document.getElementById('profileModal').classList.add('active');

        document.querySelectorAll('#profileModal [data-pw-toggle]').forEach(el => {
            const newEl = el.cloneNode(true);
            el.parentNode.replaceChild(newEl, el);
            newEl.addEventListener('click', () => togglePasswordVisibility(newEl.dataset.pwToggle, newEl));
        });
    });

    window.addEventListener('online', () => updateLiveDot('connected'));
    window.addEventListener('offline', () => updateLiveDot('offline'));

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredPrompt = e;
        document.getElementById('btnInstall')?.classList.remove('hidden');
    });
    window.addEventListener('appinstalled', () => {
        document.getElementById('btnInstall')?.classList.add('hidden');
        deferredPrompt = null;
    });
    document.getElementById('btnInstall')?.addEventListener('click', () => {
        if (!deferredPrompt) {
            document.getElementById('btnInstall')?.classList.add('hidden');
            showToast('Install prompt is no longer available. Please use your browser menu.', 'error');
            return;
        }
        deferredPrompt.prompt();
        deferredPrompt.userChoice.then((cr) => {
            if (cr.outcome === 'accepted') document.getElementById('btnInstall')?.classList.add('hidden');
            deferredPrompt = null;
        });
    });

    try {
        const { data: { session } } = await db.auth.getSession();

        if (session) {
            currentUser = session.user;

            const [cachedProfile, cachedHistory, cachedFavorites, cachedInventory, cachedStaff] = await Promise.all([
                cacheGet('cached_profile'),
                cacheGet('cached_history'),
                cacheGet('cached_favorites'),
                cacheGet('cached_inventory'),
                cacheGet('cached_staff')
            ]);

            if (cachedProfile && cachedProfile.id === currentUser.id) {
                currentProfile = cachedProfile;

                if (cachedHistory) prescriberHistoryAll = cachedHistory;
                if (cachedFavorites) favList = cachedFavorites;
                if (cachedInventory) { ownerInventoryAll = cachedInventory; }
                if (cachedStaff) { ownerStaffAll = cachedStaff; }

                const savedInvTab = sessionStorage.getItem('gmh_inv_tab');
                if (savedInvTab === 'stock' || savedInvTab === 'expiry') currentInvTab = savedInvTab;

                if (ownerInventoryAll.length) {
                    renderOwnerInventory();
                    renderDispensaryInventory();
                    populateDirectTransferSelect();
                    ensureRequestRows();
                    renderCalcPicker();
                    updateStoreCostCards();
                    updateDispCostCards();
                }
                if (ownerStaffAll.length) {
                    renderStaffTable(ownerStaffAll);
                }

                document.getElementById('authScreen').classList.add('hidden');
                document.getElementById('mainApp').classList.remove('hidden');
                document.getElementById('userNameDisplay').innerText = cachedProfile.full_name;

                if (cachedProfile.role !== 'prescriber') document.getElementById('btnAlerts')?.classList.remove('hidden');
                document.getElementById('drawerToggleBtn')?.classList.remove('hidden');
                document.getElementById('btnRefresh')?.classList.remove('hidden');
                if (cachedProfile.role === 'prescriber') document.getElementById('btnPrescriberAck')?.classList.remove('hidden');

                buildDrawerMenu();
                updateHeaderDate();
                startSessionPolling();
                resetIdleTimer();

                const hasCachedInventory = ownerInventoryAll.length > 0;
                const hasCachedStaff = ownerStaffAll.length > 0;

                if (cachedProfile.role === 'owner' || (cachedProfile.is_admin && cachedProfile.can_edit_inventory)) {
                    document.getElementById('ownerDashboard').classList.remove('hidden');
                    currentViewRole = 'owner';
                    applyOwnerTabGating();
                    activateOwnerTab('store');

                    const dataPromise = fetchOwnerData();
                    if (hasCachedInventory && hasCachedStaff) {
                        hideSplashLoader();
                        dataPromise.then(() => updateLiveDot('connected')).catch(() => updateLiveDot('offline'));
                    } else {
                        dataPromise
                            .then(() => { hideSplashLoader(); updateLiveDot('connected'); })
                            .catch(() => { hideSplashLoader(); updateLiveDot('offline'); });
                    }
                } else if (cachedProfile.is_admin) {
                    /* Half Admin — only Audit tab */
                    document.getElementById('ownerDashboard').classList.remove('hidden');
                    currentViewRole = 'admin_view';
                    applyOwnerTabGating();
                    activateOwnerTab('audit');

                    fetchOwnerData()
                        .then(() => { hideSplashLoader(); updateLiveDot('connected'); })
                        .catch(() => { hideSplashLoader(); updateLiveDot('offline'); });
                } else if (cachedProfile.role === 'pharmacist') {
                    document.getElementById('pharmacistDashboard').classList.remove('hidden');
                    currentViewRole = 'pharmacist';

                    showSkeleton(document.getElementById('pharmacyQueue'), 'cards', 3);
                    Promise.all([fetchQueue(), loadRecentlyDispensed()])
                        .then(() => {
                            hideSkeleton(document.getElementById('pharmacyQueue'));
                            hideSplashLoader();
                            updateLiveDot('connected');
                        })
                        .catch(() => {
                            hideSkeleton(document.getElementById('pharmacyQueue'));
                            hideSplashLoader();
                            updateLiveDot('offline');
                        });

                } else if (cachedProfile.role === 'prescriber') {
                    document.getElementById('prescriberDashboard').classList.remove('hidden');
                    currentViewRole = 'prescriber';
                    renderPrescriberHistory();
                    renderFavorites();
                    Promise.all([loadPrescriberHistory(), loadRealFavorites()])
                        .then(() => { hideSplashLoader(); updateLiveDot('connected'); })
                        .catch(() => { hideSplashLoader(); updateLiveDot('offline'); });
                }

                if (isPrescriber() || isOwner()) {
                    if (prescriberRetryTimer) clearInterval(prescriberRetryTimer);
                    prescriberRetryTimer = setInterval(() => {
                        if (navigator.onLine && pendingSubmissions.length > 0 && !retryInFlight) {
                            retryPendingSubmissions();
                        }
                    }, 30000);
                }

            } else {
                document.getElementById('authScreen').classList.add('hidden');
                document.getElementById('mainApp').classList.add('hidden');
                await fetchProfile();
            }

        } else {
            hideLoading();
            showAuthScreen();
        }
    } catch (e) {
        console.error('[init session] error:', e);
        hideLoading();
        showAuthScreen();
    }

    db.auth.onAuthStateChange(async (event, session) => {
        if (event === 'SIGNED_IN' && session) {
            if (authActionInProgress) return;
            currentUser = session.user;
            setTimeout(() => { fetchProfile(); }, 0);
        } else if (event === 'SIGNED_OUT') {
            stopSessionPolling();
            if (prescriberUnackPollTimer) { clearInterval(prescriberUnackPollTimer); prescriberUnackPollTimer = null; }
            if (pharmChannel) { try { db.removeChannel(pharmChannel); } catch {} pharmChannel = null; }
            if (prescriberChannel) { try { db.removeChannel(prescriberChannel); } catch {} prescriberChannel = null; }
            if (ownerChannel) { try { db.removeChannel(ownerChannel); } catch {} ownerChannel = null; }
            currentUser = null;
            currentProfile = null;
            currentViewRole = null;
            pendingSubmissions = [];
            ownerInventoryAll = [];
            ownerStaffAll = [];
            allPendingQueue = [];
            allRecentlyDispensed = [];
            prescriberDrugs = [];
            showAuthScreen();
        }
    });
});
