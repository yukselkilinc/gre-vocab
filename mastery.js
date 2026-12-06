// =========================================================
// MASTERY MODE
//
// The app's study mode. A word does not count as learned after one correct
// answer; it has to climb a ladder:
//
//   level 0  new          -> shown as: word -> pick the meaning
//   level 1  seen         -> shown as: meaning -> pick the word
//   level 2  familiar     -> shown as: synonyms -> pick the word
//   level 3  solid        -> shown as: sentence with a blank -> pick the word
//   level 4  strong       -> shown as: sentence with a blank -> type the word (once per word)
//   level 5  MASTERED     -> done; never scheduled again
//
// Each correct answer moves a word up one level and the next question for it
// can come up in the same session, so a word can go from new to mastered in
// one sitting. The only thing scheduled for another day is a miss: a wrong
// answer drops the word two levels (a mastered word drops to level 3), it
// must be answered correctly again later in the session, and then it is
// reviewed again the next day.
//
// State lives in localStorage key "greMasteryDB", keyed by "word|type".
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
        missReview: 1 * DAY,                           // a word answered wrong is reviewed again the next day
        never: 8.64e15,                                // "due" value for mastered words (never scheduled)
        retryDelay: 1 * MIN,                           // a missed card comes back "soon"
        retryGap: 3,                                   // other cards between two questions on the same word
        newPerSession: 10,
        maxReviews: 40,
        typoMinLen: 7                                  // typed answers this long forgive 1 typo
    };

    // Question format used at each level.
    const FORMATS = ['def', 'word', 'syn', 'cloze', 'type'];

    function keyOf(w) {
        return String(w.word).trim().toLowerCase() + '|' + String(w.type || '').trim().toLowerCase();
    }

    function formatFor(level) {
        return FORMATS[Math.max(0, Math.min(level, FORMATS.length - 1))];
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
                r.due = now + CFG.missReview;
                event = 'recovered';
            } else {
                r.streak++;
                if (r.lvl < CFG.maxLevel) {
                    r.lvl++;
                    r.due = r.lvl === CFG.maxLevel ? CFG.never : now;   // same-day: next level can come up right away
                    event = r.lvl === CFG.maxLevel ? 'mastered' : 'promoted';
                } else {
                    r.rev++;
                    r.due = CFG.never;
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
    // ctx = { card: cards answered so far, missCard: { key: card# it was last answered at }, lastKey }
    function eligible(pool, recs, now, ctx) {
        const ready = [], due = [], fresh = [], waiting = [];
        for (const w of pool) {
            const k = keyOf(w);
            const r = recs[k];
            if (!r) {
                fresh.push({ w: w, k: k, due: 0 });
            } else if (r.pending) {
                const missedAt = ctx.missCard && ctx.missCard[k];
                const since = missedAt === undefined ? Infinity : ctx.card - missedAt;
                (since >= CFG.retryGap ? ready : waiting).push({ w: w, k: k, due: r.due, wait: since < CFG.retryGap });
            } else if (r.due <= now) {
                const answeredAt = ctx.missCard && ctx.missCard[k];
                const gap = answeredAt === undefined ? Infinity : ctx.card - answeredAt;
                (gap >= CFG.retryGap ? due : waiting).push({ w: w, k: k, due: r.due, wait: gap < CFG.retryGap });
            }
        }
        const byDue = (a, b) => (a.due === b.due ? 0 : a.due < b.due ? -1 : 1);
        due.sort(byDue);
        // Priority: missed cards ready for a retry, due cards, brand-new words, and
        // last of all cards that were asked a moment ago (only reached when nothing
        // else is left).
        return [].concat(ready, due, fresh, waiting);
    }

    // Picks the next card. Returns { word, key, remaining, total } or null when the session is done.
    function pickNext(pool, recs, now, ctx) {
        const list = eligible(pool, recs, now, ctx);
        if (!list.length) return null;
        // Never the same word twice in a row, and (when there is a choice) never the
        // same kind of question twice in a row, so the session keeps changing shape.
        const others = list.filter(c => c.k !== ctx.lastKey);
        const open = others.filter(c => !c.wait);
        const kind = c => formatFor(recs[c.k] ? recs[c.k].lvl : 0);
        const alt = open.find(c => kind(c) !== ctx.lastKind) || open[0] || others[0] || list[0];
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
            else if (r.pending || r.due <= now) {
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
            else if (r.due < CFG.never && (st.nextDue === null || r.due < st.nextDue)) st.nextDue = r.due;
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
        CFG: CFG, FORMATS: FORMATS, keyOf: keyOf, formatFor: formatFor, 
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
// setSelect, showSetup, safeLocalStorageGetJSON, incrementGamification,
// getInflectedWordInfo, applySuffixToWord, formatWordBySetting, showToast,
// haptic.
// ---------------------------------------------------------
let masterySession = null;
let _masteryFlat = null;

const MASTERY_LEVEL_NAMES = ['New', 'Seen', 'Familiar', 'Solid', 'Strong', 'Mastered'];
const MASTERY_FORMAT_LABELS = {
    def: 'Pick the meaning',
    word: 'Pick the word',
    syn: 'Find the word from its synonyms',
    cloze: 'Fill the blank',
    type: 'Type the missing word'
};

function masteryEl(id) { return document.getElementById(id); }

// Progress saved by earlier versions may carry multi-day gaps; pull them in to same-day / next-day.
function masteryLoadDB() {
    const db = safeLocalStorageGetJSON('greMasteryDB', {});
    const C = MasteryCore.CFG;
    Object.keys(db).forEach(k => {
        const r = db[k];
        if (!r) return;
        if (r.lvl >= C.maxLevel) r.due = C.never;
        else if (!r.pending && r.due > (r.last || 0) + C.missReview) r.due = (r.last || 0) + C.missReview;
    });
    return db;
}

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

// n wrong answers. Mostly other words from this session's own word list (so every
// option is one you are studying right now and none can be ruled out as unfamiliar);
// now and then a word from anywhere in the whole vocabulary, for variety. Same part
// of speech is preferred. Falls back to the whole set, then everything, if the
// session has too few words.
const MASTERY_RANDOM_DISTRACTOR_CHANCE = 0.25;
function masteryDistractors(w, n, exclude) {
    const flat = masteryFlat();
    const sessionWords = (masterySession && masterySession.pool) || [];
    const setWords = (masterySession && masterySession.setWords) || flat;
    const word = w.word.toLowerCase();
    const type = (w.type || '').toLowerCase();
    const usedWords = new Set([word]), usedDefs = new Set([w.def]);
    const picked = [];
    const usable = x => !usedWords.has(x.word.toLowerCase()) && !usedDefs.has(x.def) && !(exclude && exclude(x));
    const pickFrom = list => {
        const same = list.filter(x => usable(x) && (x.type || '').toLowerCase() === type);
        const any = same.length ? same : list.filter(usable);
        return any.length ? any[Math.floor(Math.random() * any.length)] : null;
    };
    for (let i = 0; i < n; i++) {
        const first = Math.random() < MASTERY_RANDOM_DISTRACTOR_CHANCE ? flat : sessionWords;
        const x = pickFrom(first) || pickFrom(sessionWords) || pickFrom(setWords) || pickFrom(flat);
        if (!x) break;
        usedWords.add(x.word.toLowerCase()); usedDefs.add(x.def);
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

// For synonym questions: a wrong option must not be one of the shown synonyms, and must not
// list any of them as its own synonym (it would then be a defensible answer).
function masterySynClash(shown) {
    const set = new Set(shown.map(s => s.toLowerCase()));
    return x => set.has(x.word.toLowerCase()) || (x.syns || []).some(s => set.has(String(s).toLowerCase()));
}

function masteryBuildQuestion(w, rec) {
    const lvl = rec ? rec.lvl : 0;
    let fmt = MasteryCore.formatFor(lvl);
    const cloze = masteryMakeCloze(w);
    const syns = (w.syns || []).filter(x => x && x.toLowerCase() !== w.word.toLowerCase());
    if (fmt === 'syn' && syns.length < 2) fmt = 'word';   // not enough synonyms: use the meaning->word format instead
    if (fmt === 'cloze' && !cloze) fmt = 'word';          // no usable sentence: same fallback
    const q = { w: w, key: MasteryCore.keyOf(w), lvl: lvl, fmt: fmt, cloze: cloze, answered: false, options: null };
    if (fmt === 'syn') q.syns = masteryShuffle(syns.slice()).slice(0, 5);

    if (fmt === 'def' || fmt === 'word' || fmt === 'syn' || fmt === 'cloze') {
        const suffix = (fmt === 'cloze' && cloze) ? cloze.suffix : '';
        const label = x => fmt === 'def'
            ? x.def
            : formatWordBySetting(suffix ? applySuffixToWord(x.word, suffix) : x.word);
        const opts = [{ text: label(w), correct: true, w: w }]
            .concat(masteryDistractors(w, 3, fmt === 'syn' ? masterySynClash(q.syns) : null).map(x => ({ text: label(x), correct: false, w: x })));
        q.options = masteryShuffle(opts);
    } else {
        q.accepted = [w.word, cloze && cloze.answer];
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
        setWords: sel.words,
        recs: recs,
        counts: built,
        ctx: { card: 0, missCard: {}, lastKey: null, lastKind: null },
        q: null,
        stats: { answered: 0, correct: 0, promoted: new Set(), mastered: new Set(), lost: new Set(), missed: new Map() },
        startedAt: now
    };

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
    } else if (q.fmt === 'syn') {
        promptEl.className = 'ah-prompt ah-prompt-syn';
        q.syns.forEach(x => promptEl.appendChild(masteryH('span', 'ah-chip', formatWordBySetting(x))));
    } else if (q.fmt === 'word' || (!q.cloze && q.fmt === 'type')) {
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
    S.ctx.lastKind = q.fmt;
    S.ctx.missCard[q.key] = S.ctx.card;

    const st = S.stats;
    st.answered++;
    if (correct) st.correct++;
    if (res.event === 'promoted') st.promoted.add(q.key);
    if (res.event === 'mastered') { st.promoted.add(q.key); st.mastered.add(q.key); }
    if (res.event === 'lost') st.lost.add(q.key);
    if (!correct) st.missed.set(q.key, q.w);

    // Only a genuine climb to level 5 counts as "mastered" for the rest of the app.
    incrementGamification(q.w);

    masteryShowFeedback(q, res, correct, extra || {}, now);
}

function masteryLevelLine(res, now) {
    switch (res.event) {
        case 'promoted':   return 'Level ' + res.from + ' → ' + res.to;
        case 'mastered':   return '🎉 Mastered!';
        case 'maintained': return 'Still mastered';
        case 'recovered':  return 'Back on track · stays at level ' + res.to + ' · review again tomorrow';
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

    const synEl = masteryEl('mastery-fb-syn');
    const syns = q.w.syns || [];
    synEl.innerHTML = '';
    if (syns.length) {
        syns.forEach(x => synEl.appendChild(masteryH('span', 'ah-chip', formatWordBySetting(x))));
        synEl.classList.remove('hidden');
    } else {
        synEl.classList.add('hidden');
    }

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

// Speech notes (iOS Safari is picky):
//  - the ring/silent switch mutes speech synthesis on iPhone unless the page has an active
//    "playback" audio session, so while speaking we also play a silent audio clip (it is
//    started on a tap, which is what iOS requires, and stopped when the speech ends);
//  - speak() right after cancel() is silently dropped, so only cancel when something is
//    actually playing/queued, and then give it a moment;
//  - the utterance must stay referenced until it ends or Safari may garbage-collect it mid-speech;
//  - an explicit English voice is chosen, because an empty default voice list is common on iOS;
//  - if speech never starts, a short message says so instead of failing silently.
const MASTERY_SILENCE = 'data:audio/wav;base64,UklGRmQfAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YUAfAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==';
let _masteryUtter = null, _masterySilence = null, _masterySpeechUnlocked = false, _masterySpeechWatch = null;

function masterySilenceClip() {
    if (!_masterySilence) {
        _masterySilence = new Audio(MASTERY_SILENCE);
        _masterySilence.loop = true;
        _masterySilence.setAttribute('playsinline', '');
    }
    return _masterySilence;
}
function masterySilenceStart() { try { const p = masterySilenceClip().play(); if (p && p.catch) p.catch(() => {}); } catch (e) {} }
function masterySilenceStop() { try { if (_masterySilence) _masterySilence.pause(); } catch (e) {} }

function masteryEnglishVoice() {
    let voices = [];
    try { voices = window.speechSynthesis.getVoices() || []; } catch (e) {}
    return voices.find(v => v.lang === 'en-US' && v.localService)
        || voices.find(v => v.lang === 'en-US')
        || voices.find(v => /^en[-_]/i.test(v.lang))
        || null;
}

// The first tap anywhere unlocks audio and speech so Auto-Pronounce can work later.
function masteryUnlockSpeech() {
    if (_masterySpeechUnlocked) return;
    _masterySpeechUnlocked = true;
    try {
        masterySilenceStart();
        setTimeout(masterySilenceStop, 50);
        if ('speechSynthesis' in window) {
            const u = new SpeechSynthesisUtterance(' ');
            u.volume = 0;
            window.speechSynthesis.speak(u);
        }
    } catch (e) { /* optional */ }
}
['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, masteryUnlockSpeech, { once: true, capture: true, passive: true }));
if ('speechSynthesis' in window && 'onvoiceschanged' in window.speechSynthesis) {
    window.speechSynthesis.onvoiceschanged = () => {};   // makes Safari/Chrome populate getVoices()
}

function masterySpeak(word, userTap) {
    if (!('speechSynthesis' in window)) { if (userTap) showToast('Speech is not supported in this browser', 'error'); return; }
    const synth = window.speechSynthesis;
    masterySilenceStart();   // must happen inside the tap handler on iOS
    const say = () => {
        try {
            const u = new SpeechSynthesisUtterance(word);
            u.lang = 'en-US';
            u.rate = 0.9;
            const v = masteryEnglishVoice();
            if (v) u.voice = v;
            let started = false;
            const done = () => { if (_masteryUtter === u) { _masteryUtter = null; masterySilenceStop(); } clearTimeout(_masterySpeechWatch); };
            u.onstart = () => { started = true; };
            u.onend = done;
            u.onerror = e => { done(); if (userTap && e && e.error && e.error !== 'canceled' && e.error !== 'interrupted') showToast('Speech error: ' + e.error, 'error'); };
            _masteryUtter = u;
            if (synth.paused) synth.resume();
            synth.speak(u);
            clearTimeout(_masterySpeechWatch);
            _masterySpeechWatch = setTimeout(() => {
                if (!started && _masteryUtter === u) {
                    masterySilenceStop();
                    if (userTap) showToast('No sound: turn off silent mode and raise the volume', 'error');
                }
            }, 2500);
        } catch (e) { masterySilenceStop(); }
    };
    try {
        if (synth.speaking || synth.pending) { synth.cancel(); setTimeout(say, 80); }
        else say();
    } catch (e) { masterySilenceStop(); }
}

function masterySpeakCurrent() {
    if (masterySession && masterySession.q && masterySession.q.fmt === 'def') masterySpeak(masterySession.q.w.word, true);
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
    showSetup();
}

// Called by the reset-progress handlers so a stale session can't write old data back.
function masteryAfterReset() {
    masterySession = null;
    const scr = masteryEl('mastery-screen');
    if (scr && !scr.classList.contains('hidden')) {
        showSetup();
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
