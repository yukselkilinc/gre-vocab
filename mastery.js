// =========================================================
// MASTERY MODE
//
// A study mode with its own algorithm, separate from Quiz / Flashcard /
// Match / Fill in the Blanks. In those modes a single correct answer marks
// a word "mastered". Here a word has to climb a ladder:
//
//   level 0  new          -> shown as: word -> pick the meaning
//   level 1  seen         -> shown as: meaning -> pick the word
//   level 2  familiar     -> shown as: sentence with a blank -> pick the word
//   level 3  solid        -> shown as: sentence with a blank -> type the word (first letter given)
//   level 4  strong       -> shown as: sentence with a blank -> type the word (no hint)
//   level 5  MASTERED     -> maintenance checks at 30, 60, then 120 day gaps
//
// Each correct answer moves a word up one level and schedules the next
// review (10 min, 1 day, 3 days, 7 days, 30 days). Words at level 2+ are
// only shown once they are due, so mastery needs correct answers on
// separate days, in progressively harder formats. A wrong answer drops the
// word two levels (a mastered word drops to level 3), and the word must be
// answered correctly again later in the same session.
//
// State lives in localStorage key "greMasteryDB", keyed by "word|type".
// This file never touches progressDB or missedWordsDB. The only link to the
// rest of the app is recordWordGameStatus(): a word becomes "mastered" there
// when it reaches level 5, and "bookmarked" if it later loses mastery.
// =========================================================

// ---------------------------------------------------------
// 1. ALGORITHM CORE (pure, no DOM, testable in Node)
// ---------------------------------------------------------
(function (root) {
    'use strict';

    const MIN = 60 * 1000;
    const HOUR = 60 * MIN;
    const DAY = 24 * HOUR;

    const CFG = {
        maxLevel: 5,                                   // level 5 = mastered
        intervals: { 1: 10 * MIN, 2: 1 * DAY, 3: 3 * DAY, 4: 7 * DAY },
        masteredBase: 30 * DAY,                        // first maintenance gap
        masteredMax: 120 * DAY,                        // maintenance gaps double up to this
        retryDelay: 1 * MIN,                           // a missed card comes back "soon"
        learnWindow: 15 * MIN,                         // level 0/1 cards may be shown this early
        retryGap: 3,                                   // other cards between a miss and its retry
        newPerSession: 10,
        maxReviews: 40,
        typoMinLen: 7                                  // typed answers this long forgive 1 typo
    };

    // Question format used at each level.
    const FORMATS = ['def', 'word', 'cloze', 'typeHint', 'type', 'type'];

    function keyOf(w) {
        return String(w.word).trim().toLowerCase() + '|' + String(w.type || '').trim().toLowerCase();
    }

    function formatFor(level) {
        return FORMATS[Math.max(0, Math.min(level, FORMATS.length - 1))];
    }

    function intervalFor(level, rev) {
        if (level <= 0) return CFG.intervals[1];
        if (level >= CFG.maxLevel) {
            return Math.min(CFG.masteredBase * Math.pow(2, Math.min(rev || 0, 2)), CFG.masteredMax);
        }
        return CFG.intervals[level];
    }

    function newRec() {
        return { lvl: 0, streak: 0, seen: 0, ok: 0, lapses: 0, rev: 0, pending: false, due: 0, last: 0 };
    }

    // Applies one answer to a word's record. Returns { rec, from, to, event }.
    // event: promoted | mastered | maintained | recovered | missed | demoted | lost
    function grade(prev, correct, now) {
        const r = Object.assign(newRec(), prev || {});
        const from = r.lvl;
        let event;
        r.seen++;
        r.last = now;

        if (correct) {
            r.ok++;
            if (r.pending) {
                // Re-answered correctly after a miss in this session: reinforces the
                // word but does not climb, so a miss always costs a real review.
                r.pending = false;
                r.streak = 1;
                r.due = now + intervalFor(r.lvl, r.rev);
                event = 'recovered';
            } else {
                r.streak++;
                if (r.lvl < CFG.maxLevel) {
                    r.lvl++;
                    r.due = now + intervalFor(r.lvl, r.rev);
                    event = r.lvl === CFG.maxLevel ? 'mastered' : 'promoted';
                } else {
                    r.rev++;
                    r.due = now + intervalFor(CFG.maxLevel, r.rev);
                    event = 'maintained';
                }
            }
        } else {
            const wasMastered = r.lvl >= CFG.maxLevel;
            r.lapses++;
            r.streak = 0;
            r.pending = true;
            r.due = now + CFG.retryDelay;
            if (wasMastered) {
                r.lvl = 3;
                r.rev = 0;
                event = 'lost';
            } else {
                r.lvl = Math.max(0, r.lvl - 2);
                event = r.lvl < from ? 'demoted' : 'missed';
            }
        }
        return { rec: r, from: from, to: r.lvl, event: event };
    }

    // Orders every card in the pool that can be shown right now.
    // ctx = { card: cards answered so far, missCard: { key: card# of last miss }, lastKey }
    function eligible(pool, recs, now, ctx) {
        const ready = [], due = [], fresh = [], early = [], waiting = [];
        for (const w of pool) {
            const k = keyOf(w);
            const r = recs[k];
            if (!r) {
                fresh.push({ w: w, k: k, due: 0 });
            } else if (r.pending) {
                const missedAt = ctx.missCard && ctx.missCard[k];
                const since = missedAt === undefined ? Infinity : ctx.card - missedAt;
                (since >= CFG.retryGap ? ready : waiting).push({ w: w, k: k, due: r.due });
            } else if (r.due <= now) {
                due.push({ w: w, k: k, due: r.due });
            } else if (r.lvl <= 1 && r.due <= now + CFG.learnWindow) {
                early.push({ w: w, k: k, due: r.due });
            }
        }
        const byDue = (a, b) => (a.due === b.due ? 0 : a.due < b.due ? -1 : 1);
        due.sort(byDue);
        early.sort(byDue);
        // Priority: missed cards ready for a retry, due reviews, brand-new words,
        // learning steps that are almost due, and last of all a miss that has not
        // had its gap yet (only reached when nothing else is left).
        return [].concat(ready, due, fresh, early, waiting);
    }

    // Picks the next card. Returns { word, key, remaining, total } or null when the session is done.
    function pickNext(pool, recs, now, ctx) {
        const list = eligible(pool, recs, now, ctx);
        if (!list.length) return null;
        const alt = list.find(c => c.k !== ctx.lastKey) || list[0];
        return { word: alt.w, key: alt.k, remaining: list.length, total: pool.length };
    }

    // Builds the word list for a session: due/learning/missed reviews first,
    // then up to newLimit words that have never been studied in this mode.
    function buildPool(words, recs, now, opts) {
        const o = Object.assign({ newLimit: CFG.newPerSession, maxReviews: CFG.maxReviews }, opts || {});
        const seen = new Set();
        const reviews = [], fresh = [];
        for (const w of words) {
            const k = keyOf(w);
            if (seen.has(k)) continue;
            seen.add(k);
            const r = recs[k];
            if (!r) fresh.push(w);
            else if (r.pending || r.due <= now || (r.lvl <= 1 && r.due <= now + CFG.learnWindow)) {
                reviews.push({ w: w, due: r.pending ? 0 : r.due });
            }
        }
        reviews.sort((a, b) => (a.due === b.due ? 0 : a.due < b.due ? -1 : 1));
        const picked = reviews.slice(0, o.maxReviews).map(x => x.w);
        const newPicked = fresh.slice(0, o.newLimit);
        return {
            pool: picked.concat(newPicked),
            reviews: picked.length,
            reviewsTotal: reviews.length,
            fresh: newPicked.length,
            freshTotal: fresh.length
        };
    }

    // Summary numbers for a list of words (shown on the setup screen).
    function setStats(words, recs, now) {
        const seen = new Set();
        const st = { total: 0, mastered: 0, learning: 0, fresh: 0, due: 0, nextDue: null };
        for (const w of words) {
            const k = keyOf(w);
            if (seen.has(k)) continue;
            seen.add(k);
            st.total++;
            const r = recs[k];
            if (!r) { st.fresh++; continue; }
            if (r.lvl >= CFG.maxLevel) st.mastered++; else st.learning++;
            if (r.pending || r.due <= now) st.due++;
            else if (st.nextDue === null || r.due < st.nextDue) st.nextDue = r.due;
        }
        return st;
    }

    // ---- typed answers ----
    function normalizeTyped(s) {
        return String(s || '').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
    }

    // true if a and b differ by at most one substitution, insertion, deletion or adjacent swap
    function withinOneEdit(a, b) {
        if (a === b) return true;
        const la = a.length, lb = b.length;
        if (Math.abs(la - lb) > 1) return false;
        let i = 0;
        while (i < la && i < lb && a[i] === b[i]) i++;
        if (la === lb) {
            if (a.slice(i + 1) === b.slice(i + 1)) return true;
            return a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2);
        }
        if (la > lb) return a.slice(i + 1) === b.slice(i);
        return b.slice(i + 1) === a.slice(i);
    }

    // accepted: every spelling that counts (base word, inflected form from the sentence)
    function checkTyped(input, accepted) {
        const x = normalizeTyped(input);
        if (!x) return { ok: false };
        const targets = accepted.filter(Boolean).map(normalizeTyped);
        if (targets.indexOf(x) !== -1) return { ok: true, exact: true };
        for (const t of targets) {
            if (t.length >= CFG.typoMinLen && withinOneEdit(x, t)) return { ok: true, exact: false, typo: true, spelled: t };
        }
        return { ok: false };
    }

    function formatWait(ms) {
        if (ms < 90 * 1000) return 'about a minute';
        const mins = Math.round(ms / MIN);
        if (mins < 60) return mins + ' min';
        const hrs = Math.round(ms / HOUR);
        if (hrs < 24) return hrs + (hrs === 1 ? ' hour' : ' hours');
        const days = Math.round(ms / DAY);
        if (days < 45) return days + (days === 1 ? ' day' : ' days');
        const months = Math.round(days / 30);
        return months + ' months';
    }

    const core = {
        CFG: CFG, FORMATS: FORMATS, keyOf: keyOf, formatFor: formatFor, intervalFor: intervalFor,
        newRec: newRec, grade: grade, eligible: eligible, pickNext: pickNext, buildPool: buildPool,
        setStats: setStats, normalizeTyped: normalizeTyped, withinOneEdit: withinOneEdit,
        checkTyped: checkTyped, formatWait: formatWait
    };
    root.MasteryCore = core;
    if (typeof module !== 'undefined' && module.exports) module.exports = core;
})(typeof globalThis !== 'undefined' ? globalThis : this);


// ---------------------------------------------------------
// 2. SESSION UI (browser only)
// Uses these globals from index.js: vocabularyDB, flatWordList, catSelect,
// setSelect, _navStack, _showScreen, safeLocalStorageGetJSON,
// recordWordGameStatus, addToLastSeen, getInflectedWordInfo,
// applySuffixToWord, formatWordBySetting, showToast, haptic,
// updateDashboard, pushToCloud, hasUnsavedChanges, mode.
// ---------------------------------------------------------
let masterySession = null;
let _masteryFlat = null;

const MASTERY_LEVEL_NAMES = ['New', 'Seen', 'Familiar', 'Solid', 'Strong', 'Mastered'];
const MASTERY_FORMAT_LABELS = {
    def: 'Pick the meaning',
    word: 'Pick the word',
    cloze: 'Fill the blank',
    typeHint: 'Type it · first letter given',
    type: 'Type it · from memory'
};

function masteryEl(id) { return document.getElementById(id); }

function masteryIsActive() {
    const scr = document.getElementById('mastery-screen');
    return !!(masterySession && scr && !scr.classList.contains('hidden'));
}

function masteryLoadDB() { return safeLocalStorageGetJSON('greMasteryDB', {}); }

function masterySaveRec(key, rec) {
    const db = masteryLoadDB();
    db[key] = rec;
    try {
        localStorage.setItem('greMasteryDB', JSON.stringify(db));
    } catch (err) {
        console.error('Could not save mastery progress:', err);
        showToast('Could not save progress (storage full?)', 'error');
    }
    hasUnsavedChanges = true;
}

function masteryShuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
}

function masteryH(tag, cls, text) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text !== undefined) el.textContent = text;
    return el;
}

// Words for the category/set currently chosen on the setup screen.
function masteryCollectWords() {
    const cat = catSelect.value, set = setSelect.value;
    if (cat === 'Random') {
        const all = [], seen = new Set();
        Object.keys(vocabularyDB).forEach(c => Object.keys(vocabularyDB[c]).forEach(s => {
            vocabularyDB[c][s].forEach(w => {
                const k = MasteryCore.keyOf(w);
                if (!seen.has(k)) { seen.add(k); all.push(w); }
            });
        }));
        return { words: all, title: 'All words', random: true };
    }
    const words = (vocabularyDB[cat] && vocabularyDB[cat][set]) ? vocabularyDB[cat][set].slice() : [];
    return { words: words, title: cat + ' / ' + set, random: false };
}

function masteryFlat() {
    if (_masteryFlat) return _masteryFlat;
    const seen = new Set(), out = [];
    flatWordList.forEach(w => {
        const k = MasteryCore.keyOf(w);
        if (!seen.has(k)) { seen.add(k); out.push(w); }
    });
    _masteryFlat = out;
    return out;
}

// n wrong answers of the same part of speech (falls back to any word).
function masteryDistractors(w, n) {
    const flat = masteryFlat();
    const word = w.word.toLowerCase();
    const type = (w.type || '').toLowerCase();
    let pool = flat.filter(x => x.word.toLowerCase() !== word && (x.type || '').toLowerCase() === type && x.def !== w.def);
    if (pool.length < n) pool = flat.filter(x => x.word.toLowerCase() !== word && x.def !== w.def);
    const picked = [], usedWords = new Set(), usedDefs = new Set();
    let guard = 0;
    while (picked.length < n && pool.length && guard++ < 500) {
        const x = pool[Math.floor(Math.random() * pool.length)];
        const xw = x.word.toLowerCase();
        if (usedWords.has(xw) || usedDefs.has(x.def)) continue;
        usedWords.add(xw); usedDefs.add(x.def);
        picked.push(x);
    }
    return picked;
}

// Sentence with the target word cut out, or null if it can't be located.
function masteryMakeCloze(w) {
    const sentence = w.long_example || w.example;
    if (!sentence) return null;
    const m = getInflectedWordInfo(w.word, sentence);
    if (!m) return null;
    return {
        before: sentence.slice(0, m.index),
        after: sentence.slice(m.index + m.length),
        answer: m.text,
        suffix: m.text.substring(m.lcpLength)
    };
}

function masteryBuildQuestion(w, rec) {
    const lvl = rec ? rec.lvl : 0;
    let fmt = MasteryCore.formatFor(lvl);
    const cloze = masteryMakeCloze(w);
    if (fmt === 'cloze' && !cloze) fmt = 'word';   // no usable sentence: use the meaning->word format instead
    const q = { w: w, key: MasteryCore.keyOf(w), lvl: lvl, fmt: fmt, cloze: cloze, answered: false, options: null };

    if (fmt === 'def' || fmt === 'word' || fmt === 'cloze') {
        const suffix = (fmt === 'cloze' && cloze) ? cloze.suffix : '';
        const label = x => fmt === 'def'
            ? x.def
            : formatWordBySetting(suffix ? applySuffixToWord(x.word, suffix) : x.word);
        const opts = [{ text: label(w), correct: true }]
            .concat(masteryDistractors(w, 3).map(x => ({ text: label(x), correct: false })));
        q.options = masteryShuffle(opts);
    } else {
        q.accepted = [w.word, cloze && cloze.answer];
        // hint: first letter plus one underscore per remaining letter, spaces kept
        const base = w.word.trim();
        q.hint = base.split('').map((ch, i) => (ch === ' ' ? '  ' : (i === 0 ? ch.toUpperCase() : '_'))).join(' ');
    }
    return q;
}

// ---- session lifecycle ----
function startMasterySession() {
    const sel = masteryCollectWords();
    if (!sel.words.length) { showToast('No words in this selection', 'error'); return; }
    const recs = masteryLoadDB();
    const now = Date.now();
    const words = sel.random ? masteryShuffle(sel.words) : sel.words;
    const built = MasteryCore.buildPool(words, recs, now);

    masterySession = {
        title: sel.title,
        pool: built.pool,
        recs: recs,
        counts: built,
        ctx: { card: 0, missCard: {}, lastKey: null },
        q: null,
        stats: { answered: 0, correct: 0, promoted: new Set(), mastered: new Set(), lost: new Set(), missed: new Map() },
        startedAt: now
    };

    mode = 'mastery';   // so recordWordGameStatus labels these words "Mastery" in the Library
    if (sessionEndTimeout) { clearTimeout(sessionEndTimeout); sessionEndTimeout = null; }
    _navStack = ['setup-screen', 'mastery-screen'];
    _showScreen('mastery-screen');
    masteryEl('mastery-subtitle').textContent = sel.title;

    if (!built.pool.length) {
        masteryShowSummary(true, recs, sel.words, now);
        return;
    }
    masteryNext();
}

function masteryNext() {
    const S = masterySession;
    if (!S) return;
    if (S.q && !S.q.answered) return;   // guards against a double Enter / click

    const now = Date.now();
    const pick = MasteryCore.pickNext(S.pool, S.recs, now, S.ctx);
    masteryUpdateProgress(pick, S);
    if (!pick) { masteryShowSummary(false); return; }

    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    S.q = masteryBuildQuestion(pick.word, S.recs[pick.key] || null);
    masteryRenderQuestion(S.q);
}

function masteryUpdateProgress(pick, S) {
    const remaining = pick ? pick.remaining : 0;
    const total = S.pool.length || 1;
    masteryEl('mastery-counter').textContent = remaining + (remaining === 1 ? ' card left' : ' cards left');
    masteryEl('mastery-progress-fill').style.width = Math.round(((total - remaining) / total) * 100) + '%';
}

function masteryRenderQuestion(q) {
    masteryEl('mastery-play').classList.remove('hidden');
    masteryEl('mastery-summary').classList.add('hidden');
    masteryEl('mastery-feedback').classList.add('hidden');

    masteryEl('mastery-format-label').textContent = MASTERY_FORMAT_LABELS[q.fmt];

    // level pips
    const pips = masteryEl('mastery-pips');
    pips.innerHTML = '';
    for (let i = 1; i <= 5; i++) {
        pips.appendChild(masteryH('span',
            'w-2.5 h-2.5 rounded-full ' + (i <= q.lvl ? 'bg-primary-500 dark:bg-primary-400' : 'bg-slate-200 dark:bg-neutral-700')));
    }
    pips.title = 'Level ' + q.lvl + ' · ' + MASTERY_LEVEL_NAMES[q.lvl];

    // prompt
    const typeEl = masteryEl('mastery-prompt-type');
    const promptEl = masteryEl('mastery-prompt');
    promptEl.innerHTML = '';
    typeEl.textContent = q.w.type || '';

    if (q.fmt === 'def') {
        promptEl.className = 'font-serif text-3xl sm:text-5xl font-bold text-slate-800 dark:text-white tracking-tight break-words';
        promptEl.textContent = formatWordBySetting(q.w.word);
    } else if (q.fmt === 'word' || (!q.cloze && (q.fmt === 'typeHint' || q.fmt === 'type'))) {
        promptEl.className = 'font-serif text-lg sm:text-2xl font-medium text-slate-800 dark:text-white leading-relaxed';
        promptEl.textContent = q.w.def;
    } else {
        promptEl.className = 'font-serif text-lg sm:text-xl text-slate-700 dark:text-neutral-200 leading-relaxed';
        promptEl.appendChild(document.createTextNode(q.cloze.before));
        const blank = masteryH('span', 'inline-block min-w-[5.5rem] mx-1 border-b-2 border-primary-500 text-primary-600 dark:text-primary-400 font-bold align-baseline', ' ');
        blank.id = 'mastery-blank';
        promptEl.appendChild(blank);
        promptEl.appendChild(document.createTextNode(q.cloze.after));
    }

    const optsEl = masteryEl('mastery-options');
    const typedEl = masteryEl('mastery-typed');
    optsEl.innerHTML = '';
    if (q.options) {
        typedEl.classList.add('hidden');
        optsEl.classList.remove('hidden');
        q.options.forEach((opt, i) => {
            const btn = masteryH('button',
                'mastery-opt select-none text-left bg-white dark:bg-neutral-900 border-2 border-slate-200 dark:border-neutral-800 p-3.5 sm:p-4 rounded-xl text-slate-700 dark:text-slate-200 hover:border-primary-400 dark:hover:border-primary-500 hover:bg-primary-50 dark:hover:bg-neutral-800 focus:outline-none transition-all font-medium leading-relaxed shadow-sm flex gap-3 items-start');
            btn.appendChild(masteryH('span', 'shrink-0 text-xs font-bold text-slate-400 dark:text-slate-500 mt-1', String(i + 1)));
            btn.appendChild(masteryH('span', q.fmt === 'def' ? 'text-[15px] sm:text-base' : 'text-base sm:text-lg font-semibold', opt.text));
            btn.onclick = () => masteryChoose(i);
            optsEl.appendChild(btn);
        });
    } else {
        optsEl.classList.add('hidden');
        typedEl.classList.remove('hidden');
        const hintEl = masteryEl('mastery-hint');
        if (q.fmt === 'typeHint') { hintEl.textContent = q.hint; hintEl.classList.remove('hidden'); }
        else { hintEl.textContent = ''; hintEl.classList.add('hidden'); }
        const input = masteryEl('mastery-input');
        input.value = '';
        input.disabled = false;
        masteryEl('mastery-check').disabled = false;
        setTimeout(() => input.focus(), 50);
    }
    masteryEl('mastery-skip').classList.remove('hidden');
    masteryEl('mastery-skip').disabled = false;
}

function masteryChoose(i) {
    const S = masterySession;
    if (!S || !S.q || S.q.answered || !S.q.options || !S.q.options[i]) return;
    masteryHandleAnswer(S.q.options[i].correct, { chosen: i });
}

function masterySubmitTyped() {
    const S = masterySession;
    if (!S || !S.q || S.q.answered || S.q.options) return;
    const input = masteryEl('mastery-input');
    const typed = input.value;
    if (!MasteryCore.normalizeTyped(typed)) { input.focus(); return; }
    const res = MasteryCore.checkTyped(typed, S.q.accepted);
    masteryHandleAnswer(res.ok, { typed: typed.trim(), typo: !!res.typo, spelled: res.spelled });
}

function masteryDontKnow() {
    const S = masterySession;
    if (!S || !S.q || S.q.answered) return;
    masteryHandleAnswer(false, { skipped: true });
}

function masteryHandleAnswer(correct, extra) {
    const S = masterySession;
    const q = S.q;
    q.answered = true;
    const now = Date.now();

    const res = MasteryCore.grade(S.recs[q.key] || null, correct, now);
    S.recs[q.key] = res.rec;
    masterySaveRec(q.key, res.rec);

    S.ctx.card++;
    S.ctx.lastKey = q.key;
    if (!correct) S.ctx.missCard[q.key] = S.ctx.card;

    const st = S.stats;
    st.answered++;
    if (correct) st.correct++;
    if (res.event === 'promoted') st.promoted.add(q.key);
    if (res.event === 'mastered') { st.promoted.add(q.key); st.mastered.add(q.key); }
    if (res.event === 'lost') st.lost.add(q.key);
    if (!correct) st.missed.set(q.key, q.w);

    // Only a genuine climb to level 5 counts as "mastered" for the rest of the app.
    if (res.event === 'mastered') recordWordGameStatus(q.w.word, 'mastered');
    else if (res.event === 'lost') recordWordGameStatus(q.w.word, 'bookmarked');
    addToLastSeen(q.w, correct);

    masteryShowFeedback(q, res, correct, extra || {}, now);
}

function masteryLevelLine(res, now) {
    const wait = MasteryCore.formatWait(res.rec.due - now);
    switch (res.event) {
        case 'promoted':   return 'Level ' + res.from + ' → ' + res.to + ' · next review in ' + wait;
        case 'mastered':   return '🎉 Mastered! Next check in ' + wait;
        case 'maintained': return 'Still mastered · next check in ' + wait;
        case 'recovered':  return 'Back on track · stays at level ' + res.to + ' · next review in ' + wait;
        case 'lost':       return 'Mastery lost · back to level ' + res.to + ' · you’ll see it again shortly';
        case 'demoted':    return 'Level ' + res.from + ' → ' + res.to + ' · you’ll see it again shortly';
        default:           return 'Stays at level ' + res.to + ' · you’ll see it again shortly';
    }
}

function masteryShowFeedback(q, res, correct, extra, now) {
    // lock the question
    document.querySelectorAll('#mastery-options .mastery-opt').forEach((btn, i) => {
        btn.disabled = true;
        btn.classList.remove('hover:border-primary-400', 'dark:hover:border-primary-500', 'hover:bg-primary-50', 'dark:hover:bg-neutral-800');
        const opt = q.options[i];
        if (opt.correct) {
            btn.classList.remove('border-slate-200', 'dark:border-neutral-800');
            btn.classList.add('border-emerald-500', 'bg-emerald-50', 'dark:bg-emerald-900/30');
        } else if (extra.chosen === i) {
            btn.classList.remove('border-slate-200', 'dark:border-neutral-800');
            btn.classList.add('border-red-500', 'bg-red-50', 'dark:bg-red-900/30');
        } else {
            btn.classList.add('opacity-40');
        }
    });
    masteryEl('mastery-input').disabled = true;
    masteryEl('mastery-check').disabled = true;
    masteryEl('mastery-skip').classList.add('hidden');

    // reveal the answer inside the blank
    const blank = masteryEl('mastery-blank');
    if (blank && q.cloze) {
        blank.textContent = formatWordBySetting(q.cloze.answer);
        blank.classList.remove('min-w-[5.5rem]');
    }

    const box = masteryEl('mastery-fb-box');
    box.className = 'rounded-xl border-2 p-4 sm:p-5 text-left ' + (correct
        ? 'border-emerald-300 dark:border-emerald-800/60 bg-emerald-50/60 dark:bg-emerald-900/20'
        : 'border-rose-300 dark:border-rose-800/60 bg-rose-50/60 dark:bg-rose-900/20');

    const verdict = masteryEl('mastery-fb-verdict');
    verdict.className = 'text-xs font-bold uppercase tracking-wider ' + (correct ? 'text-emerald-700 dark:text-emerald-400' : 'text-rose-700 dark:text-rose-400');
    if (extra.skipped) verdict.textContent = 'Skipped';
    else if (correct && extra.typo) verdict.textContent = 'Correct · check the spelling: ' + extra.spelled;
    else if (correct) verdict.textContent = 'Correct';
    else if (extra.typed) verdict.textContent = 'Not quite · you typed “' + extra.typed + '”';
    else verdict.textContent = 'Not quite';

    masteryEl('mastery-fb-word').textContent = formatWordBySetting(q.w.word);
    masteryEl('mastery-fb-type').textContent = q.w.type || '';
    masteryEl('mastery-fb-def').textContent = q.w.def;

    const exEl = masteryEl('mastery-fb-example');
    exEl.innerHTML = '';
    const sentence = q.w.example || q.w.long_example;
    if (sentence) {
        const m = getInflectedWordInfo(q.w.word, sentence);
        if (m) {
            exEl.appendChild(document.createTextNode(sentence.slice(0, m.index)));
            exEl.appendChild(masteryH('strong', 'not-italic font-bold text-primary-600 dark:text-primary-400', sentence.slice(m.index, m.index + m.length)));
            exEl.appendChild(document.createTextNode(sentence.slice(m.index + m.length)));
        } else {
            exEl.textContent = sentence;
        }
        exEl.classList.remove('hidden');
    } else {
        exEl.classList.add('hidden');
    }

    masteryEl('mastery-fb-level').textContent = masteryLevelLine(res, now);

    const fb = masteryEl('mastery-feedback');
    fb.classList.remove('hidden');
    setTimeout(() => fb.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 30);

    if (localStorage.getItem('greAutoPronounce') === 'true') masterySpeak(q.w.word);
}

function masterySpeak(word) {
    if (!('speechSynthesis' in window)) return;
    try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(word);
        u.lang = 'en-US';
        window.speechSynthesis.speak(u);
    } catch (e) { /* speech is optional */ }
}

function masterySpeakCurrent() {
    if (masterySession && masterySession.q) masterySpeak(masterySession.q.w.word);
}

// ---- summary / idle screen ----
function masteryShowSummary(idle, recs, words, now) {
    const S = masterySession;
    masteryEl('mastery-play').classList.add('hidden');
    masteryEl('mastery-pips').innerHTML = '';
    const box = masteryEl('mastery-summary');
    box.innerHTML = '';
    box.classList.remove('hidden');
    masteryEl('mastery-progress-fill').style.width = '100%';
    masteryEl('mastery-counter').textContent = idle ? 'Nothing due' : 'Session complete';

    const selection = masteryCollectWords();
    const dbNow = masteryLoadDB();
    const t = Date.now();
    const st = MasteryCore.setStats(selection.words, dbNow, t);

    box.appendChild(masteryH('p', 'text-center font-serif text-2xl sm:text-3xl font-bold text-emerald-600 dark:text-emerald-400 mb-1',
        idle ? 'You’re all caught up' : 'Session complete'));

    if (!idle) {
        const s = S.stats;
        const acc = s.answered ? Math.round((s.correct / s.answered) * 100) : 0;
        box.appendChild(masteryH('p', 'text-center text-sm text-slate-500 dark:text-slate-400 mb-5',
            s.answered + ' answers · ' + acc + '% correct'));

        const grid = masteryH('div', 'grid grid-cols-3 gap-3 mb-5');
        [['Moved up', s.promoted.size], ['Newly mastered', s.mastered.size], ['Missed', s.missed.size]].forEach(pair => {
            const cell = masteryH('div', 'rounded-xl bg-slate-50 dark:bg-neutral-800/50 border border-slate-200 dark:border-neutral-800 p-3 text-center');
            cell.appendChild(masteryH('div', 'text-2xl font-bold text-slate-800 dark:text-white', String(pair[1])));
            cell.appendChild(masteryH('div', 'text-[11px] uppercase tracking-wider font-semibold text-slate-400 dark:text-slate-500', pair[0]));
            grid.appendChild(cell);
        });
        box.appendChild(grid);

        if (s.missed.size) {
            box.appendChild(masteryH('p', 'text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 mb-2', 'Words to watch'));
            const list = masteryH('div', 'flex flex-col gap-2 mb-5 max-h-48 overflow-y-auto');
            Array.from(s.missed.values()).forEach(w => {
                const row = masteryH('div', 'rounded-lg border border-rose-200 dark:border-rose-800/40 bg-rose-50/60 dark:bg-rose-900/20 px-3 py-2 text-left');
                row.appendChild(masteryH('span', 'font-semibold text-slate-800 dark:text-white', formatWordBySetting(w.word)));
                row.appendChild(masteryH('span', 'text-slate-500 dark:text-slate-400 text-sm', ' — ' + w.def));
                list.appendChild(row);
            });
            box.appendChild(list);
        }
    }

    const line = masteryH('p', 'text-center text-sm text-slate-500 dark:text-slate-400 mb-5');
    let text = st.mastered + ' of ' + st.total + ' mastered in this selection';
    if (st.nextDue !== null) text += ' · next review in ' + MasteryCore.formatWait(st.nextDue - t);
    line.textContent = text;
    box.appendChild(line);

    const actions = masteryH('div', 'flex flex-col sm:flex-row gap-3');
    const more = (st.due > 0 || st.fresh > 0);
    if (more) {
        const again = masteryH('button', 'flex-1 bg-primary-600 hover:bg-primary-700 text-white font-bold py-3.5 px-6 rounded-xl shadow-md transition-all', idle ? 'Study anyway' : 'Keep going');
        again.onclick = () => startMasterySession();
        actions.appendChild(again);
    }
    const done = masteryH('button', 'flex-1 border-2 border-slate-200 dark:border-neutral-700 text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-neutral-800 font-bold py-3.5 px-6 rounded-xl transition-all', 'Back to setup');
    done.onclick = () => exitMasterySession();
    actions.appendChild(done);
    box.appendChild(actions);

    pushToCloud();
}

function exitMasterySession() {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    masterySession = null;
    _navStack = ['setup-screen'];
    _showScreen('setup-screen');
    updateDashboard();
    updateMasteryInfo();
    pushToCloud();
}

// Called by the reset-progress handlers so a stale session can't write old data back.
function masteryAfterReset() {
    masterySession = null;
    const scr = masteryEl('mastery-screen');
    if (scr && !scr.classList.contains('hidden')) {
        _navStack = ['setup-screen'];
        _showScreen('setup-screen');
    }
    updateMasteryInfo();
}

// ---- setup screen info box ----
function updateMasteryInfo() {
    const box = masteryEl('mastery-info');
    if (!box) return;
    const radio = document.querySelector('input[name="mode"]:checked');
    if (!radio || radio.value !== 'mastery') { box.classList.add('hidden'); return; }
    if (!catSelect.value) { box.classList.add('hidden'); return; }

    const sel = masteryCollectWords();
    const st = MasteryCore.setStats(sel.words, masteryLoadDB(), Date.now());
    masteryEl('mastery-info-mastered').textContent = st.mastered + ' / ' + st.total;
    masteryEl('mastery-info-learning').textContent = st.learning;
    masteryEl('mastery-info-due').textContent = st.due;
    masteryEl('mastery-info-new').textContent = st.fresh;
    masteryEl('mastery-info-next').textContent = (st.due === 0 && st.nextDue !== null)
        ? 'Next review in ' + MasteryCore.formatWait(st.nextDue - Date.now()) + '.'
        : '';
    box.classList.remove('hidden');
}

if (typeof document !== 'undefined') {
    document.addEventListener('change', e => {
        const t = e.target;
        if (t && (t.name === 'mode' || t.id === 'category-select' || t.id === 'set-select')) setTimeout(updateMasteryInfo, 0);
    });
    document.addEventListener('click', e => {
        if (e.target && e.target.closest && e.target.closest('#set-prev-btn, #set-next-btn')) setTimeout(updateMasteryInfo, 0);
    });
    document.addEventListener('keydown', e => {
        const scr = document.getElementById('mastery-screen');
        if (!scr || scr.classList.contains('hidden') || !masterySession || !masterySession.q) return;
        const q = masterySession.q;
        if (e.key === 'Enter') {
            if (e.target && e.target.tagName === 'BUTTON') return;   // let the focused button handle it
            if (q.answered) { e.preventDefault(); masteryNext(); }
            else if (!q.options) { e.preventDefault(); masterySubmitTyped(); }
        } else if (!q.answered && q.options && /^[1-4]$/.test(e.key) && !(e.target && e.target.tagName === 'INPUT')) {
            masteryChoose(parseInt(e.key, 10) - 1);
        }
    });
    updateMasteryInfo();
}
