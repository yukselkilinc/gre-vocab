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
// recordWordGameStatus, incrementGamification, getInflectedWordInfo,
// applySuffixToWord, formatWordBySetting, showToast, haptic,
// mode.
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
        const opts = [{ text: label(w), correct: true, w: w }]
            .concat(masteryDistractors(w, 3).map(x => ({ text: label(x), correct: false, w: x })));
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

    // The speaker only exists on cards that already show the word; on meaning/sentence cards it would give the answer away.
    const speakBtn = masteryEl('mastery-speak');
    if (speakBtn) speakBtn.classList.toggle('hidden', q.fmt !== 'def');
    if (q.fmt === 'def' && localStorage.getItem('greAutoPronounce') === 'true') masterySpeak(q.w.word);

    // level pips
    const pips = masteryEl('mastery-pips');
    pips.innerHTML = '';
    for (let i = 1; i <= 5; i++) {
        pips.appendChild(masteryH('span', 'ah-pip' + (i <= q.lvl ? ' on' : '')));
    }
    pips.title = 'Level ' + q.lvl + ' · ' + MASTERY_LEVEL_NAMES[q.lvl];
    pips.setAttribute('aria-label', 'Level ' + q.lvl + ' of 5, ' + MASTERY_LEVEL_NAMES[q.lvl]);

    // prompt
    const typeEl = masteryEl('mastery-prompt-type');
    const promptEl = masteryEl('mastery-prompt');
    promptEl.innerHTML = '';
    typeEl.textContent = q.w.type || '';

    if (q.fmt === 'def') {
        promptEl.className = 'ah-prompt ah-prompt-word';
        promptEl.textContent = formatWordBySetting(q.w.word);
    } else if (q.fmt === 'word' || (!q.cloze && (q.fmt === 'typeHint' || q.fmt === 'type'))) {
        promptEl.className = 'ah-prompt ah-prompt-text';
        promptEl.textContent = q.w.def;
    } else {
        promptEl.className = 'ah-prompt ah-prompt-text';
        promptEl.appendChild(document.createTextNode(q.cloze.before));
        const blank = masteryH('span', 'ah-blank', ' ');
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
            const btn = masteryH('button', 'mastery-opt ah-row ah-row-button ah-opt');
            btn.type = 'button';
            btn.appendChild(masteryH('span', 'ah-opt-key', String(i + 1)));
            btn.appendChild(masteryH('span', 'ah-opt-text' + (q.fmt === 'def' ? '' : ' ah-opt-word'), opt.text));
            btn.appendChild(masteryH('span', 'ah-opt-mark'));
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
    incrementGamification(q.w);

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
        const opt = q.options[i];
        const mark = btn.querySelector('.ah-opt-mark');
        // Reveal what every choice was: its meaning (word cards) or its word (meaning cards).
        const body = btn.querySelector('.ah-opt-text');
        if (body && opt.w && !body.querySelector('.ah-opt-sub')) {
            const sub = masteryH('span', 'ah-opt-sub');
            if (q.fmt === 'def') {
                sub.appendChild(masteryH('b', '', formatWordBySetting(opt.w.word)));
            } else {
                sub.textContent = opt.w.def;
            }
            body.appendChild(sub);
        }
        if (opt.correct) {
            btn.classList.add('is-correct');
            if (mark) mark.textContent = '✓';
        } else if (extra.chosen === i) {
            btn.classList.add('is-wrong');
            if (mark) mark.textContent = '✗';
        } else {
            btn.classList.add('is-dim');
        }
    });
    masteryEl('mastery-input').disabled = true;
    masteryEl('mastery-check').disabled = true;
    masteryEl('mastery-skip').classList.add('hidden');

    // reveal the answer inside the blank
    const blank = masteryEl('mastery-blank');
    if (blank && q.cloze) {
        blank.textContent = formatWordBySetting(q.cloze.answer);
        blank.classList.add('filled');
    }

    const box = masteryEl('mastery-fb-box');
    box.className = 'ah-fb-box ' + (correct ? 'is-correct' : 'is-wrong');

    const verdict = masteryEl('mastery-fb-verdict');
    verdict.className = 'ah-fb-verdict';
    if (extra.skipped) verdict.textContent = '✗ Skipped';
    else if (correct && extra.typo) verdict.textContent = '✓ Correct · check the spelling: ' + extra.spelled;
    else if (correct) verdict.textContent = '✓ Correct';
    else if (extra.typed) verdict.textContent = '✗ Not quite · you typed “' + extra.typed + '”';
    else verdict.textContent = '✗ Not quite';

    masteryEl('mastery-fb-word').textContent = formatWordBySetting(q.w.word);
    masteryEl('mastery-fb-type').textContent = q.w.type || '';
    masteryEl('mastery-fb-def').textContent = q.w.def;

    // Short and long example sentences, with the word highlighted in each.
    const fillExample = (el, sentence) => {
        el.innerHTML = '';
        if (!sentence) { el.classList.add('hidden'); return; }
        const hit = getInflectedWordInfo(q.w.word, sentence);
        if (hit) {
            el.appendChild(document.createTextNode(sentence.slice(0, hit.index)));
            el.appendChild(masteryH('strong', 'ah-em', sentence.slice(hit.index, hit.index + hit.length)));
            el.appendChild(document.createTextNode(sentence.slice(hit.index + hit.length)));
        } else {
            el.textContent = sentence;
        }
        el.classList.remove('hidden');
    };
    fillExample(masteryEl('mastery-fb-example'), q.w.example);
    const longSentence = (q.w.long_example && q.w.long_example !== q.w.example) ? q.w.long_example : '';
    fillExample(masteryEl('mastery-fb-long'), longSentence || (q.w.example ? '' : q.w.long_example));

    masteryEl('mastery-fb-level').textContent = masteryLevelLine(res, now);

    const fb = masteryEl('mastery-feedback');
    fb.classList.remove('hidden');
    setTimeout(() => fb.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 30);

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
    if (masterySession && masterySession.q && masterySession.q.fmt === 'def') masterySpeak(masterySession.q.w.word);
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

    box.appendChild(masteryH('h2', 'ah-sum-title', idle ? 'You’re all caught up' : 'Session complete'));

    if (!idle) {
        const s = S.stats;
        const acc = s.answered ? Math.round((s.correct / s.answered) * 100) : 0;
        box.appendChild(masteryH('p', 'ah-footnote', s.answered + ' answers · ' + acc + '% correct'));

        const grid = masteryH('div', 'ah-stats ah-stats-3');
        [['Moved up', s.promoted.size], ['Newly mastered', s.mastered.size], ['Missed', s.missed.size]].forEach(pair => {
            const cell = masteryH('div', 'ah-stat');
            cell.appendChild(masteryH('span', 'ah-stat-num', String(pair[1])));
            cell.appendChild(masteryH('span', 'ah-stat-label', pair[0]));
            grid.appendChild(cell);
        });
        box.appendChild(grid);

        if (s.missed.size) {
            box.appendChild(masteryH('h3', 'ah-section-label', 'Words to watch'));
            const list = masteryH('div', 'ah-group ah-watch');
            Array.from(s.missed.values()).forEach(w => {
                const row = masteryH('div', 'ah-row ah-row-static');
                const txt = masteryH('span', 'ah-watch-text');
                txt.appendChild(masteryH('strong', 'ah-watch-word', formatWordBySetting(w.word)));
                txt.appendChild(masteryH('span', 'ah-watch-def', w.def));
                row.appendChild(txt);
                list.appendChild(row);
            });
            box.appendChild(list);
        }
    }

    const line = masteryH('p', 'ah-footnote');
    let text = st.mastered + ' of ' + st.total + ' mastered in this selection';
    if (st.nextDue !== null) text += ' · next review in ' + MasteryCore.formatWait(st.nextDue - t);
    line.textContent = text;
    box.appendChild(line);

    const actions = masteryH('div', 'ah-actions');
    const more = !idle && (st.due > 0 || st.fresh > 0);
    if (more) {
        const again = masteryH('button', 'ah-btn ah-btn-primary ah-btn-block', 'Keep going');
        again.type = 'button';
        again.onclick = () => startMasterySession();
        actions.appendChild(again);
    }
    const done = masteryH('button', 'ah-btn ah-btn-secondary ah-btn-block', 'Done');
    done.type = 'button';
    done.onclick = () => exitMasterySession();
    actions.appendChild(done);
    box.appendChild(actions);
}

function exitMasterySession() {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    masterySession = null;
    _navStack = ['setup-screen'];
    _showScreen('setup-screen');
    updateMasteryInfo();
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

// ---- home screen (hero card + word-set stats) ----
function updateMasteryInfo() {
    const hero = masteryEl('ah-hero-title');
    const box = masteryEl('mastery-info');
    if (!box || typeof catSelect === 'undefined' || !catSelect.value) return;

    const sel = masteryCollectWords();
    const st = MasteryCore.setStats(sel.words, masteryLoadDB(), Date.now());
    masteryEl('mastery-info-mastered').textContent = st.mastered;
    masteryEl('mastery-info-learning').textContent = st.learning;
    masteryEl('mastery-info-due').textContent = st.due;
    masteryEl('mastery-info-new').textContent = st.fresh;

    const nothing = (st.due === 0 && st.fresh === 0);
    if (hero) {
        hero.textContent = nothing ? 'All caught up'
            : (st.due > 0 ? st.due + (st.due === 1 ? ' word is due' : ' words are due')
                          : 'Ready to learn ' + Math.min(10, st.fresh) + ' new');
    }
    masteryEl('mastery-info-next').textContent = (st.due === 0 && st.nextDue !== null)
        ? 'Next review in ' + MasteryCore.formatWait(st.nextDue - Date.now()) + '.'
        : (st.due > 0 && st.fresh > 0 ? 'Plus new words, ten at a time.' : '');
    const btn = masteryEl('launch-btn');
    if (btn) {
        btn.classList.toggle('hidden', nothing);   // nothing to study right now: the card says so instead
        if (!nothing) btn.textContent = (st.mastered + st.learning > 0 ? 'Continue' : 'Start');
    }
}

if (typeof document !== 'undefined') {
    document.addEventListener('change', e => {
        const t = e.target;
        if (t && (t.id === 'category-select' || t.id === 'set-select')) setTimeout(updateMasteryInfo, 0);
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
