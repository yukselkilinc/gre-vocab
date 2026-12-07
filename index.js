        // =========================================================
        // 1. DATA
        // =========================================================

        const fallbackCore = { "GRE-Remaining": {}, "GRE-Frequent": {}, "GRE-Selected": {}, "GRE-Extra": {} };
        const vocabularyDB = typeof coreDatabase !== 'undefined' ? coreDatabase : fallbackCore;

        // Flattened list of every word in the database (same object references as vocabularyDB).
        const flatWordList = [];
        Object.keys(vocabularyDB).forEach(cat => {
            Object.keys(vocabularyDB[cat]).forEach(set => {
                vocabularyDB[cat][set].forEach(w => flatWordList.push(w));
            });
        });

        // Reads a JSON value from localStorage without ever throwing. If the stored
        // value is corrupted (manual edit, interrupted write, browser bug, etc.),
        // a raw JSON.parse would throw synchronously and, at top-level, would stop
        // the rest of this script from running at all. Instead we log it, remove
        // the bad key so it doesn't keep failing on every future load, and fall
        // back to a safe default.
        function safeLocalStorageGetJSON(key, fallback) {
            let raw = null;
            try {
                raw = localStorage.getItem(key);
            } catch (err) {
                console.error(`Could not read localStorage key "${key}":`, err);
                return fallback;
            }
            if (!raw) return fallback;
            try {
                return JSON.parse(raw);
            } catch (err) {
                console.error(`Corrupted data in localStorage key "${key}", resetting to default:`, err);
                try { localStorage.removeItem(key); } catch (e) {}
                return fallback;
            }
        }

        // =========================================================
        // 1b. PRONUNCIATION (recorded audio, accent & playback)
        // =========================================================
        // Recordings live in ./audio/<accent>/<slug>.mp3.
        // Only words that have a real recording in the chosen accent get a speaker button.
        // One shared <audio> element is "unlocked" by the first tap anywhere, so
        // Auto-Pronounce may play later without a tap (iOS).
        const PRONUNCIATION_ACCENTS = ['us', 'au', 'gb'];
        const PRONUNCIATION_SILENCE = 'data:audio/wav;base64,UklGRmQGAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YUAGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
        let _pronunciationVoiceEl = null, _pronunciationAudioUnlocked = false;

        function pronunciationAccent() {
            let a = null;
            try { a = localStorage.getItem('greAccent'); } catch (e) {}
            return PRONUNCIATION_ACCENTS.indexOf(a) >= 0 ? a : 'us';
        }

        function pronunciationAudioSlug(word) {
            return String(word).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
        }

        function pronunciationHasRecording(word) {
            return !!pronunciationAudioSlug(word);
        }

        function pronunciationRecordingNote() {
            const slugs = new Set(flatWordList.map(w => pronunciationAudioSlug(w.word)));
            return slugs.size.toLocaleString() + ' words have a recording in this accent.';
        }

        function pronunciationVoiceEl() {
            if (!_pronunciationVoiceEl) {
                _pronunciationVoiceEl = new Audio();
                _pronunciationVoiceEl.setAttribute('playsinline', '');
                _pronunciationVoiceEl.preload = 'auto';
            }
            return _pronunciationVoiceEl;
        }

        function unlockPronunciationAudio() {
            if (_pronunciationAudioUnlocked) return;
            _pronunciationAudioUnlocked = true;
            try {
                const a = pronunciationVoiceEl();
                a.src = PRONUNCIATION_SILENCE;
                const p = a.play(); if (p && p.catch) p.catch(() => {});
            } catch (e) { /* optional */ }
        }
        ['touchend', 'click', 'keydown'].forEach(ev => document.addEventListener(ev, unlockPronunciationAudio, { once: true, capture: true, passive: true }));

        function stopPronunciation() {
            try { if (_pronunciationVoiceEl) _pronunciationVoiceEl.pause(); } catch (e) {}
        }

        function speakWord(word, userTap) {
            const slug = pronunciationAudioSlug(word);
            if (!slug || !pronunciationHasRecording(word)) return;
            try {
                const a = pronunciationVoiceEl();
                a.onerror = () => { if (userTap && typeof showToast === 'function') showToast('Could not play this recording', 'error'); };
                a.src = 'audio/' + pronunciationAccent() + '/' + slug + '.mp3';
                const p = a.play();
                if (p && p.catch) p.catch(() => {});
            } catch (e) { /* audio is optional */ }
        }

        // =========================================================
        // 2. THEME, SCREENS & TOASTS
        // =========================================================
        function initThemeIcon() {
            const isDark = document.documentElement.classList.contains('dark');
            const icon = document.getElementById('theme-icon');
            if(isDark) {
                icon.innerHTML = `<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"></path>`; 
            } else {
                icon.innerHTML = `<path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"></path>`; 
            }
        }

        function toggleDarkMode() {
            const isDark = document.documentElement.classList.toggle('dark');
            localStorage.setItem('greDarkMode', isDark ? 'dark' : 'light');
            initThemeIcon();
        }

        function _hideAllContentScreens() {
            document.body.classList.remove('ah-on');
            ['setup-screen', 'settings-screen', 'mastery-screen', 'words-screen'].forEach(id => {
                const el = document.getElementById(id);
                if (!el) return;
                el.classList.add('hidden');
                el.classList.remove('flex');
            });
        }

        function _showScreen(id) {
            _hideAllContentScreens();
            // Home and Mastery get the grouped-background look.
            if (id === 'setup-screen' || id === 'mastery-screen' || id === 'words-screen') document.body.classList.add('ah-on');
            const el = document.getElementById(id);
            el.classList.remove('hidden');
            if (id === 'mastery-screen') el.classList.add('flex');
            const main = document.querySelector('main'), words = id === 'words-screen';
            document.querySelector('nav').classList.toggle('hidden', words);   // the Words page has its own full-width top bar
            main.style.paddingTop = words ? '0' : (id === 'mastery-screen' ? '0.5rem' : 'max(1.25rem, 2.5vh)');
            main.style.paddingLeft = words ? '0' : 'max(1rem, env(safe-area-inset-left))';
            main.style.paddingRight = words ? '0' : 'max(1rem, env(safe-area-inset-right))';
            if (id === 'setup-screen') {
                updateSetOptions();
                updateMasteryInfo();
                renderHomeHeader();
            }
        }

        // ---- Words of the selected set: tap a word to open its details ----
        function showWords() {
            const sel = masteryCollectWords();
            if (sel.random) return;
            _showScreen('words-screen');
            const recs = masteryLoadDB(), now = Date.now();
            document.getElementById('words-title').textContent = sel.title;
            document.getElementById('words-count').textContent = sel.words.length + (sel.words.length === 1 ? ' word' : ' words');
            const list = document.getElementById('words-list');
            list.innerHTML = '';
            _wordOpen = null;
            sel.words.forEach(w => list.appendChild(wordsRow(w, MasteryCore.statusOf(recs[MasteryCore.keyOf(w)], now))));
            document.querySelector('main').scrollTop = 0;
        }

        let _wordOpen = null;   // only one word is expanded at a time

        function wordsRow(w, status) {
            const wrap = document.createElement('div');
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'ah-row ah-row-button';
            btn.setAttribute('aria-expanded', 'false');
            btn.innerHTML = '<span class="ah-row-title"><span class="ah-opt-word"></span> <span class="ah-pos"></span></span><span class="ah-tag"></span>';
            btn.querySelector('.ah-opt-word').textContent = formatWordBySetting(w.word);
            btn.querySelector('.ah-pos').textContent = w.type || '';
            const tag = btn.querySelector('.ah-tag');
            tag.textContent = status;
            tag.classList.add('ah-tag-' + status.toLowerCase());
            let detail = null;
            const close = () => { if (detail) { detail.remove(); detail = null; } btn.setAttribute('aria-expanded', 'false'); if (_wordOpen === close) _wordOpen = null; };
            btn.onclick = () => {
                if (detail) { close(); return; }
                if (_wordOpen) _wordOpen();
                detail = document.createElement('div');
                detail.className = 'ah-word-detail';
                const head = document.createElement('div');
                head.className = 'ah-word-head';
                const def = document.createElement('p');
                def.className = 'ah-fb-def';
                def.textContent = w.def || '';
                const say = document.createElement('button');
                say.type = 'button';
                say.className = 'ah-icon-btn';
                say.setAttribute('aria-label', 'Pronounce ' + w.word);
                say.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M11 5L6 9H3v6h3l5 4V5zM15.5 8.5a5 5 0 010 7M18.5 5.5a9 9 0 010 13"/></svg>';
                say.onclick = e => { e.stopPropagation(); speakWord(w.word, true); };
                head.appendChild(def);
                if (pronunciationHasRecording(w.word)) head.appendChild(say);
                detail.appendChild(head);
                if (w.syns && w.syns.length) {
                    const s = document.createElement('div');
                    s.className = 'ah-fb-syn';
                    w.syns.forEach(x => { const c = document.createElement('span'); c.className = 'ah-chip'; c.textContent = formatWordBySetting(x); s.appendChild(c); });
                    detail.appendChild(s);
                }
                [w.example, w.long_example].forEach(sentence => {
                    if (!sentence) return;
                    const p = document.createElement('p');
                    p.className = 'ah-fb-example';
                    masteryFillHighlighted(p, w.word, sentence);
                    detail.appendChild(p);
                });
                wrap.appendChild(detail);
                btn.setAttribute('aria-expanded', 'true');
                _wordOpen = close;
            };
            wrap.appendChild(btn);
            return wrap;
        }

        function showSetup() {
            _showScreen('setup-screen');
        }

        function goToMainFromNav() {
            const setupScreen = document.getElementById('setup-screen');
            setupScreen.classList.remove('fade-in');
            _showScreen('setup-screen');
            requestAnimationFrame(() => {
                setupScreen.classList.add('fade-in');
            });
        }

        function haptic() {
            if (navigator.vibrate) navigator.vibrate(10);
        }

        function showToast(message, type) {
            const toast = document.createElement('div');
            const colors = type === 'success'
                ? 'bg-emerald-600 text-white'
                : type === 'error'
                    ? 'bg-rose-600 text-white'
                    : 'bg-slate-700 text-white';
            toast.className = 'fixed left-1/2 -translate-x-1/2 z-[200] px-5 py-3 rounded-xl shadow-2xl text-sm font-semibold ' + colors;
            toast.style.top = 'calc(env(safe-area-inset-top) + 4.5rem)';
            toast.textContent = message;
            toast.style.transition = 'opacity 0.3s ease, transform 0.3s ease';
            toast.style.opacity = '1';
            document.body.appendChild(toast);
            setTimeout(() => {
                toast.style.opacity = '0';
                toast.style.transform = 'translateX(-50%) translateY(-10px)';
                setTimeout(() => toast.remove(), 300);
            }, 1500);
        }

        function initHapticOverlays() {
            const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent)
                || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
            if (!isIOS) return;
            document.querySelectorAll('[data-haptic]').forEach(el => {
                if (el.querySelector('[data-haptic-trigger]')) return;
                const sw = document.createElement('input');
                sw.type = 'checkbox';
                sw.setAttribute('switch', '');
                sw.setAttribute('data-haptic-trigger', '');
                sw.setAttribute('aria-hidden', 'true');
                sw.tabIndex = -1;
                Object.assign(sw.style, {
                    position: 'absolute', inset: '0', width: '100%', height: '100%',
                    margin: '0', opacity: '0', clipPath: 'inset(0 round 999px)',
                    touchAction: 'manipulation', zIndex: '9999'
                });
                sw.style.setProperty('-webkit-tap-highlight-color', 'transparent');
                if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
                el.appendChild(sw);
            });
        }

        function toggleSettings() {
            if (document.getElementById('settings-screen').classList.contains('hidden')) {
                initSettings();
                _showScreen('settings-screen');
            } else {
                showSetup();
            }
        }

        initThemeIcon();

        // =========================================================
        // 3. SETTINGS, RESET & STREAK
        // =========================================================
        function initSettings() {
            const sw = document.getElementById('setting-auto-pronounce');
            if (sw) sw.setAttribute('aria-checked', localStorage.getItem('greAutoPronounce') === 'true' ? 'true' : 'false');
            renderAccentPicker();
        }

        function renderAccentPicker() {
            const cur = pronunciationAccent();
            document.querySelectorAll('#accent-list .ah-acc').forEach(b => b.setAttribute('aria-checked', b.dataset.accent === cur ? 'true' : 'false'));
            const note = document.getElementById('accent-note');
            if (note) note.textContent = pronunciationRecordingNote();
        }

        function setAccent(id) {
            try { localStorage.setItem('greAccent', id); } catch (e) {}
            renderAccentPicker();
            haptic();
        }

        function toggleAutoPronounce() {
            const sw = document.getElementById('setting-auto-pronounce');
            const on = localStorage.getItem('greAutoPronounce') !== 'true';
            localStorage.setItem('greAutoPronounce', on ? 'true' : 'false');
            if (sw) sw.setAttribute('aria-checked', on ? 'true' : 'false');
            haptic();
        }

        function resetProgress() {
            if (!confirm('Reset all progress? This erases your study data on this device.')) return;
            ['greMasteryDB', 'greStreak', 'greLastStudyDate', 'greWordsLearnedToday', 'grePracticedTodayDate', 'grePracticedTodayKeys']
                .forEach(k => localStorage.removeItem(k));
            if (typeof masteryAfterReset === 'function') masteryAfterReset();
            initGamification();
            toggleSettings();
        }

        function initGamification() {
            const today = new Date().toDateString();
            let lastDate = localStorage.getItem('greLastStudyDate');
            let streak = parseInt(localStorage.getItem('greStreak') || '0');
            let wordsToday = parseInt(localStorage.getItem('greWordsLearnedToday') || '0');

            if (lastDate !== today) {
                if (lastDate) {
                    const last = new Date(lastDate);
                    const now = new Date(today);
                    // Set both to midnight to avoid daylight saving time issues
                    last.setHours(0,0,0,0);
                    now.setHours(0,0,0,0);
                    const diffDays = Math.round((now - last) / (1000 * 60 * 60 * 24));
                    
                    if (diffDays > 1) {
                        streak = 0; // Streak broken
                    }
                }
                wordsToday = 0; // New day
                localStorage.setItem('greWordsLearnedToday', 0);
                localStorage.setItem('greStreak', streak);
            }
        }

        function incrementGamification(wordObj) {
            const today = new Date().toDateString();
            let lastDate = localStorage.getItem('greLastStudyDate');
            let streak = parseInt(localStorage.getItem('greStreak') || '0');
            let wordsToday = parseInt(localStorage.getItem('greWordsLearnedToday') || '0');

            // Track unique word+type keys practiced today
            let practicedTodayDate = localStorage.getItem('grePracticedTodayDate');
            let practicedTodaySet = new Set();
            if (practicedTodayDate === today) {
                try { practicedTodaySet = new Set(JSON.parse(localStorage.getItem('grePracticedTodayKeys') || '[]')); } catch(e) { practicedTodaySet = new Set(); }
            }
            if (wordObj) {
                practicedTodaySet.add(wordObj.word + '\u0000' + wordObj.type);
            }

            if (lastDate !== today) {
                if (lastDate) {
                    const last = new Date(lastDate);
                    const now = new Date(today);
                    last.setHours(0,0,0,0);
                    now.setHours(0,0,0,0);
                    const diffDays = Math.round((now - last) / (1000 * 60 * 60 * 24));
                    
                    if (diffDays === 1) {
                        streak++;
                    } else if (diffDays > 1) {
                        streak = 1;
                    }
                } else {
                    streak = 1;
                }
                wordsToday = practicedTodaySet.size;
            } else {
                if (streak === 0) streak = 1;
                wordsToday = practicedTodaySet.size;
            }

            localStorage.setItem('greLastStudyDate', today);
            localStorage.setItem('greStreak', streak);
            localStorage.setItem('grePracticedTodayDate', today);
            localStorage.setItem('grePracticedTodayKeys', JSON.stringify(Array.from(practicedTodaySet)));
            localStorage.setItem('greWordsLearnedToday', wordsToday);
        }

        // =========================================================
        // 4. HOME: CATEGORY / SET PICKER
        // =========================================================
        const catSelect = document.getElementById('category-select');
        const setSelect = document.getElementById('set-select');
        const launchBtn = document.getElementById('launch-btn');
        const setPrevBtn = document.getElementById('set-prev-btn');
        const setNextBtn = document.getElementById('set-next-btn');
        let currentSetsList = [];

        function initSetupMenus() {
            const populatedCategories = Object.keys(vocabularyDB).filter(cat => Object.keys(vocabularyDB[cat]).length > 0);

            if (populatedCategories.length > 0) {
                populatedCategories.push("Random");
                catSelect.innerHTML = populatedCategories.map(c => `<option value="${c}">${c}</option>`).join('');

                const savedCat = localStorage.getItem('greLastCategory');
                if (savedCat && populatedCategories.includes(savedCat)) {
                    catSelect.value = savedCat;
                }

                launchBtn.disabled = false;
                updateSetOptions();
            } else {
                catSelect.innerHTML = `<option value="" disabled selected>No database.js found. Read setup guide.</option>`;
                setSelect.innerHTML = '';
                launchBtn.disabled = true;
                launchBtn.innerText = "Waiting for data...";
            }
        }

        function updateSetOptions(isCategoryChange = false) {
            const cat = catSelect.value;
            if (!cat) return;
            localStorage.setItem('greLastCategory', cat);

            if (cat === 'Random') {
                setSelect.innerHTML = `<option value="Random">Every word</option>`;
                setSelect.disabled = true;
                currentSetsList = [];
                setPrevBtn.disabled = true;
                setNextBtn.disabled = true;
                updateSetProgressUI();
                return;
            }
            setSelect.disabled = false;

            const sets = Object.keys(vocabularyDB[cat] || {});
            // Numbered sets ("Set 1", "Set 10", "Set 2") need a numeric sort; custom-named
            // sets (e.g. "Basic 1", "Core") are deliberately ordered in the database file.
            if (sets.every(s => /^Set \d+$/i.test(s))) {
                sets.sort((a, b) => a.localeCompare(b, undefined, {numeric: true, sensitivity: 'base'}));
            }
            currentSetsList = sets;
            setSelect.innerHTML = sets.map(s => `<option value="${s}">${s}</option>`).join('');

            if (isCategoryChange) {
                // Jump to the first set that still has words to master.
                const recs = masteryLoadDB();
                const now = Date.now();
                const target = sets.find(s => {
                    const st = MasteryCore.setStats(vocabularyDB[cat][s], recs, now);
                    return st.mastered < st.total;
                }) || sets[0];
                setSelect.value = target;
                localStorage.setItem('greLastSet', target);
            } else {
                const savedSet = localStorage.getItem('greLastSet');
                if (savedSet && sets.includes(savedSet)) setSelect.value = savedSet;
            }

            updateSetNavButtons();
            updateSetProgressUI();
        }

        function updateSetNavButtons() {
            // Cycle through sets; only disable when there is nothing to cycle through.
            const canStep = currentSetsList.length > 1 && currentSetsList.includes(setSelect.value);
            setPrevBtn.disabled = !canStep;
            setNextBtn.disabled = !canStep;
        }

        function navigateSet(direction) {
            const idx = currentSetsList.indexOf(setSelect.value);
            if (idx === -1 || currentSetsList.length <= 1) return;
            setSelect.value = currentSetsList[(idx + direction + currentSetsList.length) % currentSetsList.length];
            localStorage.setItem('greLastSet', setSelect.value);
            updateSetNavButtons();
            updateSetProgressUI();
        }

        // A one-line note under the pickers, plus the Mastery stats.
        function updateSetProgressUI() {
            const cat = catSelect.value;
            const set = setSelect.value;
            const note = document.getElementById('ah-set-note');
            if (note) {
                if (cat === 'Random') {
                    note.textContent = 'Draws from every word in every category.';
                } else if (cat && set && vocabularyDB[cat] && vocabularyDB[cat][set]) {
                    note.textContent = vocabularyDB[cat][set].length + ' words in this set.';
                } else {
                    note.textContent = '';
                }
            }
            if (typeof updateMasteryInfo === 'function') updateMasteryInfo();
        }

        catSelect.addEventListener('change', () => updateSetOptions(true));
        setSelect.addEventListener('change', () => {
            localStorage.setItem('greLastSet', setSelect.value);
            updateSetNavButtons();
            updateSetProgressUI();
        });
        initSetupMenus();
        initSettings();
        initGamification();

        // =========================================================
        // 5. HOME HEADER (greeting + streak)
        // =========================================================
        function renderHomeHeader() {
            const d = document.getElementById('ah-date');
            if (d) d.textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
            const g = document.getElementById('ah-greeting');
            if (g) {
                const hr = new Date().getHours();
                g.textContent = hr >= 5 && hr < 12 ? 'Good morning' : hr >= 12 && hr < 17 ? 'Good afternoon' : hr >= 17 && hr < 22 ? 'Good evening' : 'Good night';
            }
            const s = document.getElementById('ah-streak');
            if (s) {
                // The streak counts only while it is alive (studied today or yesterday).
                let streak = parseInt(localStorage.getItem('greStreak') || '0', 10) || 0;
                let wordsToday = 0;
                const last = localStorage.getItem('greLastStudyDate');
                if (last) {
                    const days = Math.round((new Date(new Date().toDateString()) - new Date(last)) / 86400000);
                    if (days > 1) streak = 0;
                    if (days === 0) wordsToday = parseInt(localStorage.getItem('greWordsLearnedToday') || '0', 10) || 0;
                }
                const bits = [];
                if (streak > 0) bits.push(streak + '-day streak');
                if (wordsToday > 0) bits.push(wordsToday + (wordsToday === 1 ? ' word today' : ' words today'));
                s.textContent = bits.join(' \u00b7 ');
                s.classList.toggle('hidden', bits.length === 0);
            }
        }
        renderHomeHeader();

        // =========================================================
        // 6. WORD HELPERS (used by Mastery)
        // =========================================================
        // =========================================================
        // FILL THE BLANKS GAME MODE LOGIC
        // =========================================================
        function getInflectedWordInfo(word, sentence) {
            const cleanWord = word.trim().toLowerCase();
            const lowerSentence = sentence.toLowerCase();
            
            // Check for exact substring match first if it's a whole-word match (fast & accurate for non-inflected)
            const exactIdx = lowerSentence.indexOf(cleanWord);
            if (exactIdx !== -1) {
                const charBefore = exactIdx > 0 ? sentence[exactIdx - 1] : '';
                const charAfter = exactIdx + word.length < sentence.length ? sentence[exactIdx + word.length] : '';
                const isWordBoundary = !/[a-zA-Z]/.test(charBefore) && !/[a-zA-Z]/.test(charAfter);
                
                if (isWordBoundary) {
                    return {
                        index: exactIdx,
                        length: word.length,
                        text: sentence.substring(exactIdx, exactIdx + word.length),
                        lcpLength: word.length
                    };
                }
            }
            
            // If not found exactly (e.g. inflected: "abased" for "abase"),
            // token-based prefix matching
            const regex = /\b[a-zA-Z-]+\b/g;
            let match;
            let bestMatch = null;
            let bestScore = 0;
            
            while ((match = regex.exec(sentence)) !== null) {
                const token = match[0];
                const cleanToken = token.toLowerCase();
                
                // Compute LCP
                let lcp = "";
                const minLen = Math.min(cleanWord.length, cleanToken.length);
                for (let i = 0; i < minLen; i++) {
                    if (cleanWord[i] === cleanToken[i]) {
                        lcp += cleanWord[i];
                    } else {
                        break;
                    }
                }
                
                // If LCP is significant, score it
                if (lcp.length >= Math.min(3, cleanWord.length)) {
                    let score = lcp.length;
                    if (score > bestScore) {
                        bestScore = score;
                        bestMatch = {
                            index: match.index,
                            length: token.length,
                            text: token,
                            lcpLength: lcp.length
                        };
                    }
                }
            }
            
            if (bestMatch) {
                return bestMatch;
            }
            
            return null;
        }

        function formatWordBySetting(word) {
            return word.toLowerCase();
        }

        function applySuffixToWord(word, suffix) {
            if (!suffix) return word;
            
            const cleanWord = word.trim().toLowerCase();
            const cleanSuffix = suffix.trim().toLowerCase();
            
            if (cleanSuffix === 'd' || cleanSuffix === 'ed') {
                if (cleanWord.endsWith('e')) {
                    return word + 'd';
                } else if (cleanWord.endsWith('y') && !cleanWord.endsWith('ey')) {
                    return word.slice(0, -1) + 'ied';
                } else {
                    return word + 'ed';
                }
            }
            
            if (cleanSuffix === 'ing') {
                if (cleanWord.endsWith('e') && !cleanWord.endsWith('ee')) {
                    return word.slice(0, -1) + 'ing';
                } else {
                    return word + 'ing';
                }
            }
            
            if (cleanSuffix === 's' || cleanSuffix === 'es' || cleanSuffix === 'ies') {
                if (cleanWord.endsWith('y') && !cleanWord.endsWith('ey')) {
                    return word.slice(0, -1) + 'ies';
                } else if (cleanWord.endsWith('sh') || cleanWord.endsWith('ch') || cleanWord.endsWith('x') || cleanWord.endsWith('s')) {
                    return word + 'es';
                } else {
                    return word + 's';
                }
            }
            
            return word + suffix;
        }

        // =========================================================
        // 7. PWA & TOUCH BEHAVIOUR
        // =========================================================
        if ('serviceWorker' in navigator) {
            window.addEventListener('load', () => {
                navigator.serviceWorker.register('sw.js').then(registration => {
                    console.log('ServiceWorker registered with scope:', registration.scope);
                }).catch(error => {
                    console.log('ServiceWorker registration failed:', error);
                });
            });
        }

        // Completely block pinch zoom on mobile
        document.addEventListener('touchstart', function(e) {
            if (e.touches.length > 1) e.preventDefault();
        }, { passive: false });

        document.addEventListener('gesturestart', function(e) {
            e.preventDefault();
        }, { passive: false });

        // Disable iOS swipe-to-go-back gesture
        let touchStartX = 0;
        let touchStartY = 0;

        document.addEventListener('touchstart', function(e) {
            if (e.touches.length === 1) {
                touchStartX = e.touches[0].clientX;
                touchStartY = e.touches[0].clientY;
            }
        }, { passive: true });

        document.addEventListener('touchmove', function(e) {
            if (e.touches.length === 1) {
                const diffX = e.touches[0].clientX - touchStartX;
                const diffY = e.touches[0].clientY - touchStartY;
                // A horizontal swipe that starts within 30px of either screen edge
                if ((touchStartX < 30 || touchStartX > window.innerWidth - 30) && Math.abs(diffX) > Math.abs(diffY)) {
                    e.preventDefault();
                }
            }
        }, { passive: false });

        document.addEventListener('DOMContentLoaded', initHapticOverlays);
        if (document.readyState !== 'loading') initHapticOverlays();
