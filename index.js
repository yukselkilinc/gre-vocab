        // =========================================================
        // 1. DATA & STATE ARCHITECTURE
        // =========================================================
        
        const fallbackCore = { "GRE-Remaining": {}, "GRE-Frequent": {}, "GRE-Selected": {}, "GRE-Extra": {} };
        const vocabularyDB = typeof coreDatabase !== 'undefined' ? coreDatabase : fallbackCore;

        // Stable, flattened list of every word in the database, built once at
        // load time (same object references as vocabularyDB, not copies). This
        // lets us save/sync a word as a single number instead of duplicating its
        // full word/type/def/example text in localStorage and the cloud save.
        const flatWordList = [];
        const wordIndexMap = new Map(); // "word\u0000def" -> index in flatWordList
        Object.keys(vocabularyDB).forEach(cat => {
            Object.keys(vocabularyDB[cat]).forEach(set => {
                vocabularyDB[cat][set].forEach(w => {
                    const key = w.word + '\u0000' + w.def;
                    if (!wordIndexMap.has(key)) wordIndexMap.set(key, flatWordList.length);
                    flatWordList.push(w);
                });
            });
        });

        // Resolves a word object - whether it's a direct database reference or a
        // shallow copy of one (e.g. the {..., _idx} objects used by the matching
        // game) - back to its stable index in flatWordList.
        function getWordIndex(wordObj) {
            if (!wordObj || !wordObj.word) return -1;
            const key = wordObj.word + '\u0000' + wordObj.def;
            if (wordIndexMap.has(key)) return wordIndexMap.get(key);
            // Fallback: match by word text alone (covers hand-edited data or a
            // def that no longer matches exactly) so the reference isn't lost.
            for (let i = 0; i < flatWordList.length; i++) {
                if (flatWordList[i].word === wordObj.word) return i;
            }
            return -1;
        }

        function getWordByIndex(idx) {
            return (typeof idx === 'number' && idx >= 0 && idx < flatWordList.length) ? flatWordList[idx] : null;
        }

        // One-time migration: older saves (local or pulled from the cloud) stored
        // the full word object for each missed/last-seen word. Convert those into
        // indexes the first time they're encountered so existing progress isn't
        // lost when this version loads. Mutates the object/array in place and
        // returns whether anything changed.
        function migrateMissedWordsToIndexes(db) {
            let changed = false;
            Object.keys(db).forEach(key => {
                const val = db[key];
                if (val && typeof val === 'object') {
                    db[key] = getWordIndex(val);
                    changed = true;
                }
            });
            return changed;
        }

        function migrateLastSeenToIndexes(list) {
            let changed = false;
            const migrated = list.map(entry => {
                if (entry && typeof entry === 'object' && typeof entry.idx !== 'number') {
                    changed = true;
                    return { idx: getWordIndex(entry), isCorrect: entry.isCorrect };
                }
                return entry;
            });
            return { migrated, changed };
        }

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

        // Escapes regex metacharacters in a word before it's dropped into a
        // dynamically-built RegExp (used to bold the word inside example
        // sentences). Words can contain characters like "-", "'", "(", ")", "."
        // etc.; without escaping, some of those can throw a SyntaxError or match
        // incorrectly when used unescaped in a pattern.
        function escapeRegExp(str) {
            return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }

        let appData = [];
        let currentIndex = 0;
        let mode = 'mcq';
        let isFlipped = false;
        let isAnswered = false;
        let isReviewMode = false;
        let isSessionComplete = false;
        let sessionEndTimeout = null;
        let isCardCollapsed = false;
        let hasAutoPronouncedThisCard = false;
        
        let missedWordsDB = safeLocalStorageGetJSON('greMissedWords', {});
        if (migrateMissedWordsToIndexes(missedWordsDB)) {
            localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
        }
        (function migrateLastSeenStorage() {
            const list = safeLocalStorageGetJSON('greLastSeenWords', []);
            const { migrated, changed } = migrateLastSeenToIndexes(list);
            if (changed) localStorage.setItem('greLastSeenWords', JSON.stringify(migrated));
        })();
        let progressDB = safeLocalStorageGetJSON('greProgressDB', {});

        // Swipe & Toss state variables
        let preventNextFlip = false;
        let startX = 0;
        let startY = 0;
        let startTime = 0;
        let isDraggingCard = false;
        const dragThreshold = 15; // Increased to 15 to make quick tapping more forgiving
        const tossThreshold = 140; // Reduced to 140px to make swiping easier
        const rotationFactor = 0.18;
        const maxGlowDistance = 300;
        let justTossed = false;

        // Drag Match state variables
        let sessionMatchedIndices = new Set();
        let currentMatchingWords = [];
        let matchedCount = 0;
        let matchingMistakes = new Set();
        let selectedWordEl = null; // for tap-to-match fallback
        let successLiftTimeout = null;
        let activeDragPointerId = null;
        let activeDragEl = null;
        let activeDragWordObj = null;
        let initialX = 0;
        let initialY = 0;

        // Fill in the Blanks shuffled order
        let fillBlanksOrder = null; // shuffled index array, or null if not fill-blanks
        let fillBlanksPointer = 0; // pointer into fillBlanksOrder
        let reviewTossPending = false;
        let reviewCorrectCount = 0;

        // =========================================================
        // 2. THEME & UI TOGGLES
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

        let _navStack = ['setup-screen'];

        function _hideAllContentScreens() {
            // Grouped-background look belongs to the redesigned screens only (_showScreen re-adds it).
            document.body.classList.remove('ah-on');
            // Reset PC-only scroll locks
            const mainEl = document.querySelector('main');
            if (mainEl) {
                mainEl.classList.remove('md:overflow-hidden');
            }
            document.body.classList.remove('md:overflow-hidden');

            ['setup-screen','settings-screen','study-screen','mastery-screen'].forEach(id => {
                const el = document.getElementById(id);
                if (!el) return;
                if (id === 'study-screen' || id === 'mastery-screen') {
                    el.classList.add('hidden');
                    el.classList.remove('flex');
                } else {
                    el.classList.add('hidden');
                }
            });
            document.getElementById('game-header').classList.add('hidden');
            document.getElementById('game-header').classList.remove('flex');
            document.getElementById('next-btn-container').classList.add('hidden');
        }

        function _showScreen(id) {
            _hideAllContentScreens();
            // The redesigned screens (home + Mastery) get the grouped-background look; other pages are untouched.
            if (id === 'setup-screen' || id === 'mastery-screen') document.body.classList.add('ah-on');
            if (id === 'setup-screen') {
                document.getElementById('setup-screen').classList.remove('hidden');
                document.getElementById('end-session-btn').classList.add('hidden');
                document.getElementById('nav-branding').classList.remove('hidden');
                document.querySelector('main').style.paddingTop = 'max(1.25rem, 2.5vh)';
                document.body.classList.remove('overflow-hidden');
                document.body.style.touchAction = '';
                updateMissedUI();
                updateSetOptions();
                if (typeof updateMasteryInfo === 'function') updateMasteryInfo();
                if (typeof renderHomeHeader === 'function') renderHomeHeader();
            } else if (id === 'mastery-screen') {
                document.getElementById('mastery-screen').classList.remove('hidden');
                document.getElementById('mastery-screen').classList.add('flex');
                document.getElementById('end-session-btn').classList.remove('hidden');
                document.getElementById('nav-branding').classList.add('hidden');
                document.querySelector('main').style.paddingTop = '0.5rem';
                document.body.classList.remove('overflow-hidden');
                document.body.style.touchAction = '';
            } else if (id === 'study-screen') {
                document.getElementById('study-screen').classList.remove('hidden');
                document.getElementById('study-screen').classList.add('flex');
                document.getElementById('end-session-btn').classList.remove('hidden');
                document.getElementById('nav-branding').classList.add('hidden');
                document.querySelector('main').style.paddingTop = '0.5rem';
                document.getElementById('game-header').classList.remove('hidden');
                document.getElementById('game-header').classList.add('flex');
                document.body.classList.add('overflow-hidden');
                document.body.style.touchAction = 'none';
            } else {
                document.getElementById(id).classList.remove('hidden');
                document.getElementById('end-session-btn').classList.add('hidden');
                document.getElementById('nav-branding').classList.remove('hidden');
            }
        }

        function showSetup() {
            _navStack = ['setup-screen'];
            _showScreen('setup-screen');
        }

        function goToMainFromNav() {
            if (_navStack.includes('study-screen') && !confirm('Leave your current study session and return to main menu? Progress will be saved.')) {
                return;
            }
            _navStack = ['setup-screen'];
            const setupScreen = document.getElementById('setup-screen');
            setupScreen.classList.remove('fade-in');
            _showScreen('setup-screen');
            requestAnimationFrame(() => {
                setupScreen.classList.add('fade-in');
            });
        }

        function _goBack() {
            _navStack.pop();
            _showScreen(_navStack[_navStack.length - 1] || 'setup-screen');
        }

        function getFriendlyModeName(rawMode) {
            if (rawMode === 'mcq') return 'Quiz';
            if (rawMode === 'flashcard') return 'Flashcard';
            if (rawMode === 'matching') return 'Match';
            if (rawMode === 'fillblanks') return 'Fill in the Blanks';
            if (rawMode === 'mastery') return 'Mastery';
            return rawMode;
        }

        function recordWordGameStatus(word, status) {
            if (!word) return;
            const cleanWord = word.trim().toLowerCase();
            const friendlyMode = getFriendlyModeName(mode);
            
            const wordStatuses = safeLocalStorageGetJSON('greWordStatuses', {});
            wordStatuses[cleanWord] = {
                status: status,
                mode: friendlyMode,
                timestamp: Date.now()
            };
            
            localStorage.setItem('greWordStatuses', JSON.stringify(wordStatuses));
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
            const isHidden = document.getElementById('settings-screen').classList.contains('hidden');
            if (isHidden) {
                if (_navStack.includes('study-screen') && !confirm('Leave your current study session and go to Settings? Progress will be saved.')) {
                    return;
                }
                _navStack.push('settings-screen');
                initSettings();
                _showScreen('settings-screen');
            } else {
                showSetup();
            }
        }

        initThemeIcon(); 

        // =========================================================
        // 3. SETTINGS & RESET
        // =========================================================
        function showNavControls() {
            const navControls = document.getElementById('nav-controls');
            if (navControls && mode === 'flashcard') {
                navControls.classList.remove('opacity-0', 'pointer-events-none', 'h-2', 'overflow-hidden');
                navControls.classList.add('opacity-100', 'pointer-events-none', 'h-14', 'mt-4', 'mb-2');
            }
        }

        function hideNavControls() {
            const navControls = document.getElementById('nav-controls');
            if (navControls) {
                navControls.classList.add('opacity-0', 'pointer-events-none', 'h-2', 'overflow-hidden');
                navControls.classList.remove('opacity-100', 'pointer-events-auto', 'h-14', 'mt-4', 'mb-2');
            }
        }

        function initSettings() {
            const autoPronounce = document.getElementById('setting-auto-pronounce');
            if (autoPronounce) autoPronounce.checked = localStorage.getItem('greAutoPronounce') === 'true';
        }

        function toggleAutoPronounce(checked) {
            localStorage.setItem('greAutoPronounce', checked);
        }

        function applyWordCase() {
            const wordCase = localStorage.getItem('greWordCase') || 'lowercase';
            const frontWord = document.getElementById('card-front-word');
            const backWord = document.getElementById('card-back-word');
            
            frontWord.classList.remove('capitalize', 'lowercase', 'uppercase', 'normal-case');
            backWord.classList.remove('capitalize', 'lowercase', 'uppercase', 'normal-case');
            
            frontWord.classList.add(wordCase);
            backWord.classList.add(wordCase);
        }

        function resetProgress() {
                if (!confirm('Reset all progress? This erases your study data on this device.')) return;
                localStorage.removeItem('greMasteryDB');
                if (typeof masteryAfterReset === 'function') masteryAfterReset();
                localStorage.removeItem('greLastSeenWords');
                localStorage.removeItem('greMissedWords');
                localStorage.removeItem('greProgressDB');
                localStorage.removeItem('greStreak');
                localStorage.removeItem('greLastStudyDate');
                localStorage.removeItem('greWordsLearnedToday');
                localStorage.removeItem('learned-words');
                localStorage.removeItem('greWordStatuses');
                localStorage.removeItem('greSyncMasteredToLearned');
                missedWordsDB = {};
                progressDB = {};
                if (typeof initGamification === 'function') initGamification();

                toggleSettings();
                // Force end any active session and return to main page
                if (!document.getElementById('study-screen').classList.contains('hidden')) {
                    if (sessionEndTimeout) { clearTimeout(sessionEndTimeout); sessionEndTimeout = null; }
                    isSessionComplete = true;
                    endSession();
                }
                updateMissedUI();
                updateSetOptions();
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
            updateGamificationUI(streak, wordsToday);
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
            updateGamificationUI(streak, wordsToday);
        }

        function updateGamificationUI(streak, wordsToday) {
            const streakEl = document.getElementById('gamification-streak');
            const wordsEl = document.getElementById('gamification-words');
            if (streakEl) streakEl.innerText = streak;
            if (wordsEl) wordsEl.innerText = wordsToday;
        }

        function addToLastSeen(wordObj, isCorrect) {
            let lastSeen = safeLocalStorageGetJSON('greLastSeenWords', []);
            const idx = getWordIndex(wordObj);
            lastSeen = lastSeen.filter(w => w.idx !== idx);
            const entry = { idx: idx, isCorrect: isCorrect };
            lastSeen.unshift(entry);
            lastSeen = lastSeen.slice(0, 10);
            localStorage.setItem('greLastSeenWords', JSON.stringify(lastSeen));
            incrementGamification(wordObj);
        }

        // =========================================================
        // 4. MENU SETUP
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
            // Restore saved study mode
            const savedMode = localStorage.getItem('greStudyMode');
            if (savedMode) {
                const radio = document.querySelector(`input[name="mode"][value="${savedMode}"]`);
                if (radio) {
                    radio.checked = true;
                }
            }
            updateMissedUI();
        }

        function updateSetOptions(isCategoryChange = false) {
            const cat = catSelect.value;
            if (!cat) return;
            localStorage.setItem('greLastCategory', cat);
            
            if (cat === 'Random') {
                setSelect.innerHTML = `<option value="Random">Every word</option>`;
                setSelect.disabled = true;
                currentSetsList = [];
                if (setPrevBtn) setPrevBtn.disabled = true;
                if (setNextBtn) setNextBtn.disabled = true;
                updateSetProgressUI();
                return;
            } else {
                setSelect.disabled = false;
            }

            const sets = Object.keys(vocabularyDB[cat] || {});
            // Categories like GRE-Frequent/Remaining/Extra store sets as "Set 1", "Set 2", ...
            // but object key order for those isn't numeric (e.g. "Set 1", "Set 10", "Set 11", ...
            // "Set 2"), so they need a numeric sort to display correctly. Other categories
            // (like GRE-Selected, with custom-named sets such as "Basic 1", "Core", "Top")
            // are deliberately ordered in the database file itself, so leave those as-is.
            const isNumberedSetList = sets.every(s => /^Set \d+$/i.test(s));
            if (isNumberedSetList) {
                sets.sort((a, b) => a.localeCompare(b, undefined, {numeric: true, sensitivity: 'base'}));
            }
            currentSetsList = sets;
            
            setSelect.innerHTML = sets.map(s => {
                const progressKey = `${cat}|${s}`;
                const progressVal = progressDB[progressKey];
                
                let optionText = s;
                let optionStyle = ''; 
                let extraClass = '';

                if (progressVal === 'COMPLETED') {
                    optionText = `${s} (Completed)`;
                    optionStyle = 'color: #94a3b8;';
                    extraClass = 'text-slate-400 dark:text-slate-500';
                }

                return `<option value="${s}" style="${optionStyle}" class="${extraClass}">${optionText}</option>`;
            }).join('');
            
            if (isCategoryChange) {
                // Auto-select the latest touched set: the last non-completed set
                // that has any progress (sequential or matched). Skip completed
                // sets. If no set has progress, default to Set 1 (first set).
                let targetSet = sets[0];
                for (const s of sets) {
                    const progressKey = `${cat}|${s}`;
                    const progressVal = progressDB[progressKey];
                    if (progressVal === 'COMPLETED') continue;
                    const matchedList = progressDB[progressKey + '_matched'];
                    const hasProgress = (typeof progressVal === 'number' && progressVal > 0) ||
                                        (Array.isArray(matchedList) && matchedList.length > 0);
                    if (hasProgress) {
                        targetSet = s;
                    }
                }
                setSelect.value = targetSet;
                localStorage.setItem('greLastSet', targetSet);
            } else {
                const savedSet = localStorage.getItem('greLastSet');
                if (savedSet && sets.includes(savedSet)) {
                    setSelect.value = savedSet;
                }
            }
            
            updateSetNavButtons();
            updateSetProgressUI();
        }

        function updateSetNavButtons() {
            if (!setPrevBtn || !setNextBtn) return;
            const idx = currentSetsList.indexOf(setSelect.value);
            if (idx === -1) {
                setPrevBtn.disabled = true;
                setNextBtn.disabled = true;
                return;
            }
            // Cycle through sets instead of graying out at the first/last set —
            // only disable when there's nothing to cycle through at all.
            setPrevBtn.disabled = currentSetsList.length <= 1;
            setNextBtn.disabled = currentSetsList.length <= 1;
        }

        function navigateSet(direction) {
            const idx = currentSetsList.indexOf(setSelect.value);
            if (idx === -1) return;
            if (currentSetsList.length <= 1) return;
            const newIdx = (idx + direction + currentSetsList.length) % currentSetsList.length;

            setSelect.value = currentSetsList[newIdx];
            localStorage.setItem('greLastSet', setSelect.value);
            updateSetNavButtons();
            updateSetProgressUI();
        }

        // Home screen: a one-line note under the pickers, plus the Mastery stats.
        function updateSetProgressUI() {
            const cat = catSelect.value;
            const set = setSelect.value;
            const note = document.getElementById('ah-set-note');
            if (note) {
                if (cat === 'Random') {
                    note.textContent = 'Draws from every word in every category.';
                } else if (cat && set && vocabularyDB[cat] && vocabularyDB[cat][set]) {
                    const n = vocabularyDB[cat][set].length;
                    note.textContent = n + ' words in this set.';
                } else {
                    note.textContent = '';
                }
            }
            if (typeof updateMasteryInfo === 'function') updateMasteryInfo();
        }

        catSelect.addEventListener('change', () => {
            updateSetOptions(true);
        });
        setSelect.addEventListener('change', () => {
            localStorage.setItem('greLastSet', setSelect.value);
            updateSetNavButtons();
            updateSetProgressUI();
        });
        initSetupMenus(); 
        initSettings(); 
        initGamification();

        // =========================================================
        // 4.5 HOME HEADER + PRACTICE MODES SHEET (hidden classic modes)
        // =========================================================
        function renderHomeHeader() {
            const d = document.getElementById('ah-date');
            if (d) d.textContent = new Date().toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
            const s = document.getElementById('ah-streak');
            if (s) {
                const streak = parseInt(localStorage.getItem('greStreak') || '0', 10) || 0;
                const today = new Date().toDateString();
                const wordsToday = localStorage.getItem('greLastStudyDate') === today ? (parseInt(localStorage.getItem('greWordsLearnedToday') || '0', 10) || 0) : 0;
                const bits = [];
                if (streak > 0) bits.push(streak + '-day streak');
                if (wordsToday > 0) bits.push(wordsToday + (wordsToday === 1 ? ' word today' : ' words today'));
                s.textContent = bits.join(' · ');
                s.classList.toggle('hidden', bits.length === 0);
            }
        }

        let _sheetReturnFocus = null;
        function openPracticeSheet() {
            const root = document.getElementById('practice-sheet');
            if (!root || !root.classList.contains('hidden')) return;
            _sheetReturnFocus = document.activeElement;
            root.classList.remove('hidden');
            requestAnimationFrame(() => root.classList.add('open'));
            document.body.classList.add('ah-sheet-open');
            const panel = document.getElementById('practice-sheet-panel');
            if (panel) setTimeout(() => panel.focus(), 30);
            if (typeof haptic === 'function') haptic();
        }

        function closePracticeSheet() {
            const root = document.getElementById('practice-sheet');
            if (!root || root.classList.contains('hidden')) return;
            root.classList.remove('open');
            document.body.classList.remove('ah-sheet-open');
            const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            setTimeout(() => root.classList.add('hidden'), reduce ? 0 : 280);
            if (_sheetReturnFocus && _sheetReturnFocus.focus) { try { _sheetReturnFocus.focus(); } catch (e) {} }
        }

        document.addEventListener('keydown', e => {
            const root = document.getElementById('practice-sheet');
            if (e.key === 'Escape' && root && !root.classList.contains('hidden')) closePracticeSheet();
        });

        (function initHiddenGesture() {
            const title = document.getElementById('ah-title');
            if (!title) return;
            let timer = null, sx = 0, sy = 0;
            const cancel = () => { if (timer) { clearTimeout(timer); timer = null; } };
            title.addEventListener('pointerdown', e => {
                sx = e.clientX; sy = e.clientY;
                cancel();
                timer = setTimeout(() => { timer = null; openPracticeSheet(); }, 650);
            });
            title.addEventListener('pointermove', e => {
                if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel();
            });
            ['pointerup', 'pointercancel', 'pointerleave'].forEach(ev => title.addEventListener(ev, cancel));
            title.addEventListener('contextmenu', e => e.preventDefault());
        })();
        renderHomeHeader();

        // =========================================================
        // FLASHCARD GESTURE (SWIPE / TOSS) CONTROLLER
        // =========================================================
        function initFlashcardGestures() {
            const flashcard = document.getElementById('flashcard');
            if (!flashcard) return;

            flashcard.addEventListener('pointerdown', (e) => {
                if (mode !== 'flashcard' || isSessionComplete) return;
                
                // Only allow dragging/swiping when the card is flipped (definition is displayed)
                if (!isFlipped) return;
                
                // Avoid dragging on button or voice icon taps
                if (e.target.closest('button') || e.target.closest('a')) return;
                
                preventNextFlip = false; // Reset flip prevention for new gesture
                startX = e.clientX;
                startY = e.clientY;
                startTime = Date.now();
                isDraggingCard = true;
                
                flashcard.setPointerCapture(e.pointerId);
                flashcard.style.transition = 'none';
                flashcard.style.touchAction = 'none'; // Lock scrolling during active swipe drag
            });

            flashcard.addEventListener('pointermove', (e) => {
                if (!isDraggingCard) return;
                
                const deltaX = e.clientX - startX;
                const deltaY = e.clientY - startY;
                
                // Determine if we crossed the threshold to distinguish drag from tap
                if (Math.abs(deltaX) > dragThreshold || Math.abs(deltaY) > dragThreshold) {
                    preventNextFlip = true;
                }
                
                if (preventNextFlip) {
                    const disclaimer = document.getElementById('swipe-disclaimer');
                    if (disclaimer) disclaimer.classList.add('hidden');
                    
                    let rotation = deltaX * rotationFactor;
                    
                    // Render translation & rotation
                    if (isFlipped) {
                        flashcard.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0) rotate(${-rotation}deg) rotateY(180deg)`;
                    } else {
                        flashcard.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0) rotate(${rotation}deg)`;
                    }
                    
                    // Update visual stamps (Review / Knew It) opacity
                    const leftOverlays = document.querySelectorAll('.swipe-overlay-left');
                    const rightOverlays = document.querySelectorAll('.swipe-overlay-right');
                    
                    const progress = Math.min(Math.abs(deltaX) / maxGlowDistance, 1);
                    const opacity = Math.pow(progress, 0.7); // Rises faster at the start so the glow triggers immediately and smoothly
                    
                    if (deltaX < 0) {
                        leftOverlays.forEach(el => el.style.opacity = opacity);
                        rightOverlays.forEach(el => el.style.opacity = 0);
                    } else {
                        rightOverlays.forEach(el => el.style.opacity = opacity);
                        leftOverlays.forEach(el => el.style.opacity = 0);
                    }
                }
            });

            flashcard.addEventListener('pointerup', (e) => {
                if (!isDraggingCard) return;
                isDraggingCard = false;
                
                try {
                    flashcard.releasePointerCapture(e.pointerId);
                } catch (err) {}
                
                const deltaX = e.clientX - startX;
                const elapsedTime = Date.now() - startTime;
                const velocityX = deltaX / (elapsedTime || 1); // Avoid division by zero
                const isFlick = Math.abs(velocityX) > 0.55 && Math.abs(deltaX) > 50; // Flick detection (speed > 0.55px/ms & distance > 50px)
                
                // Add smooth transition for reset or flyaway animation
                const randomDuration = 0.12 + Math.random() * 0.08; // 120ms to 200ms
                flashcard.style.transition = `transform ${randomDuration}s cubic-bezier(0.1, 0.8, 0.3, 1), opacity ${randomDuration}s ease`;
                
                if (preventNextFlip && (Math.abs(deltaX) > tossThreshold || isFlick)) {
                    // Toss action!
                    justTossed = true;
                    const knewIt = deltaX > 0;
                    const targetX = knewIt ? 1000 : -1000;
                    const randomAngle = 55 + Math.random() * 30; // Random tilt between 55 and 85 degrees
                    const targetRotation = knewIt ? randomAngle : -randomAngle;
                    const targetY = (Math.random() - 0.5) * 160; // Random vertical variation (-80px to +80px)
                    
                    if (isFlipped) {
                        flashcard.style.transform = `translate3d(${targetX}px, ${targetY}px, 0) rotate(${-targetRotation}deg) rotateY(180deg)`;
                    } else {
                        flashcard.style.transform = `translate3d(${targetX}px, ${targetY}px, 0) rotate(${targetRotation}deg)`;
                    }
                    flashcard.style.opacity = '0';
                    
                    // Keep the winning stamp fully visible during toss
                    const leftOverlays = document.querySelectorAll('.swipe-overlay-left');
                    const rightOverlays = document.querySelectorAll('.swipe-overlay-right');
                    if (knewIt) {
                        rightOverlays.forEach(el => el.style.opacity = 1);
                        leftOverlays.forEach(el => el.style.opacity = 0);
                    } else {
                        leftOverlays.forEach(el => el.style.opacity = 1);
                        rightOverlays.forEach(el => el.style.opacity = 0);
                    }
                    
                    const durationMs = Math.round(randomDuration * 1000);
                    setTimeout(() => {
                        processSelfRating(knewIt);
                        
                        // Reset card state (will render the new card word)
                        flashcard.style.transition = 'none';
                        flashcard.style.transform = ''; // Clear inline transform so stylesheet CSS can govern flip states
                        flashcard.style.opacity = '1';
                        // Since next card starts unflipped, lock scroll
                        flashcard.style.touchAction = 'none';
                        
                        document.querySelectorAll('.swipe-overlay').forEach(el => {
                            el.style.transition = 'none';
                            el.style.opacity = 0;
                        });
                        
                        setTimeout(() => {
                            flashcard.style.transition = '';
                            preventNextFlip = false;
                            justTossed = false;
                            document.querySelectorAll('.swipe-overlay').forEach(el => {
                                el.style.transition = '';
                            });
                        }, 100);
                    }, durationMs);
                } else {
                    // Snap back to center
                    flashcard.style.transform = ''; // Clear inline transform so stylesheet CSS can govern flip states
                    
                    const disclaimer = document.getElementById('swipe-disclaimer');
                    if (disclaimer) disclaimer.classList.remove('hidden');
                    
                    document.querySelectorAll('.swipe-overlay').forEach(el => {
                        el.style.transition = 'opacity 0.2s ease';
                        el.style.opacity = 0;
                        setTimeout(() => {
                            el.style.transition = '';
                        }, 200);
                    });
                    
                    // Reset flip prevention much faster so subsequent taps respond immediately
                    setTimeout(() => {
                        flashcard.style.transition = '';
                        preventNextFlip = false;
                        flashcard.style.touchAction = 'none';
                    }, 100);
                }
            });

            flashcard.addEventListener('pointercancel', (e) => {
                if (!isDraggingCard) return;
                isDraggingCard = false;
                try {
                    flashcard.releasePointerCapture(e.pointerId);
                } catch (err) {}
                
                flashcard.style.transition = 'transform 0.15s cubic-bezier(0.1, 0.8, 0.3, 1)';
                flashcard.style.transform = ''; // Clear inline transform so stylesheet CSS can govern flip states
                
                const disclaimer = document.getElementById('swipe-disclaimer');
                if (disclaimer) disclaimer.classList.remove('hidden');
                
                document.querySelectorAll('.swipe-overlay').forEach(el => {
                    el.style.opacity = 0;
                });
                
                // Reset flip prevention much faster so subsequent taps respond immediately
                setTimeout(() => {
                    flashcard.style.transition = '';
                    preventNextFlip = false;
                    flashcard.style.touchAction = 'none';
                }, 100);
            });
        }
        initFlashcardGestures();

        function updateMissedUI() {
            const arr = Object.values(missedWordsDB);
            const group = document.getElementById('ah-review-group');
            const count = document.getElementById('missed-count');
            if (count) count.innerText = arr.length;
            if (group) group.classList.toggle('hidden', arr.length === 0);
        }

        // The study-mode radios now live (hidden) behind the Practice Modes sheet.
        function getPracticeMode() {
            const r = document.querySelector('input[name="mode"]:checked');
            return r ? r.value : 'mcq';
        }

        // =========================================================
        // 5. SESSION LAUNCH & LOGIC
        // =========================================================
        // The home screen's main button: Mastery (its own session flow and store, mastery.js).
        function startStandardSession() {
            if (!catSelect.value || !setSelect.value) return;
            startMasterySession();
        }

        // Classic modes, launched from the Practice Modes sheet.
        function launchPracticeMode(m) {
            const radio = document.querySelector(`input[name="mode"][value="${m}"]`);
            if (!radio) return;
            radio.checked = true;
            localStorage.setItem('greStudyMode', m);
            closePracticeSheet();
            startClassicSession();
        }

        function startClassicSession() {
            const cat = catSelect.value;
            const set = setSelect.value;
            if(!cat || !set) return;

            if (cat === 'Random') {
                let allWords = [];
                const seenWords = new Set();
                Object.keys(vocabularyDB).forEach(c => {
                    Object.keys(vocabularyDB[c]).forEach(s => {
                        vocabularyDB[c][s].forEach(w => {
                            // De-dupe by word text in case the same word appears in
                            // more than one category/set, so appData never contains
                            // two entries with the same word text.
                            if (!seenWords.has(w.word)) {
                                seenWords.add(w.word);
                                allWords.push(w);
                            }
                        });
                    });
                });
                
                if (allWords.length === 0) return;
                
                // Sample WITHOUT replacement. Drag Match identifies a word's slot in
                // appData via indexOf/findIndex on word text, which always resolves
                // to the first match — duplicate words in the same session broke that.
                const shuffled = allWords.sort(() => 0.5 - Math.random());
                appData = shuffled.slice(0, Math.min(25, shuffled.length));
                isReviewMode = false;
                fillBlanksOrder = null;
                document.getElementById('session-title').innerText = `Random Practice`;
                launchCoreSession();
                return;
            }

            const progressKey = `${cat}|${set}`;
            if (progressDB[progressKey] === 'COMPLETED') {
                if(!confirm("You've already completed this set. Are you sure you want to study it again?")) {
                    return;
                }
                progressDB[progressKey] = 0;
                delete progressDB[progressKey + '_matched'];
                localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                updateSetOptions(); 
            }

            appData = [...vocabularyDB[cat][set]]; 
            // Fill in the Blanks: build a shuffled presentation order so words
            // are shown in random sequence but appData indices stay stable for
            // progress tracking (sessionMatchedIndices).
            const selectedStudyMode = getPracticeMode();
            if (selectedStudyMode === 'fillblanks') {
                fillBlanksOrder = Array.from({length: appData.length}, (_, i) => i).sort(() => 0.5 - Math.random());
            } else {
                fillBlanksOrder = null;
            }
            isReviewMode = false;
            document.getElementById('session-title').innerText = `${cat} / ${set}`;
            launchCoreSession();
        }

        function startReviewSession() {
            appData = Object.values(missedWordsDB)
                .map(idx => getWordByIndex(idx))
                .filter(Boolean)
                .sort(() => 0.5 - Math.random());
            if (appData.length === 0) return;
            
            isReviewMode = true;
            document.getElementById('session-title').innerText = "Reviewing Missed Words";

            // Set fillBlanksOrder for the current mode and appData so a stale
            // array from a previous fill-blanks session doesn't cause early exit.
            const selectedMode = getPracticeMode();
            if (selectedMode === 'fillblanks') {
                fillBlanksOrder = Array.from({length: appData.length}, (_, i) => i).sort(() => 0.5 - Math.random());
            } else {
                fillBlanksOrder = null;
            }

            launchCoreSession();
        }

        function launchCoreSession() {
            _navStack.push('study-screen');
            mode = getPracticeMode();
            localStorage.setItem('greStudyMode', mode);

            // Cancel any pending auto-end timeout from a previous session
            if (sessionEndTimeout) { clearTimeout(sessionEndTimeout); sessionEndTimeout = null; }

            if (!isReviewMode) {
                const progressKey = `${catSelect.value}|${setSelect.value}`;
                currentIndex = parseInt(progressDB[progressKey]) || 0;
                
                if (typeof sessionMatchedIndices !== 'undefined') {
                    sessionMatchedIndices.clear();
                    const savedMatched = progressDB[progressKey + '_matched'];
                    if (Array.isArray(savedMatched)) {
                        sessionMatchedIndices = new Set(savedMatched);
                    } else {
                        // Populate based on sequential index if no matched list exists
                        for (let i = 0; i < currentIndex; i++) {
                            sessionMatchedIndices.add(i);
                        }
                    }
                    
                    // Re-calculate the first unmatched index to start cleanly from
                    if (fillBlanksOrder) {
                        // For fill-blanks, find the first unmatched entry in the shuffled order
                        fillBlanksPointer = 0;
                        while (fillBlanksPointer < fillBlanksOrder.length && sessionMatchedIndices.has(fillBlanksOrder[fillBlanksPointer])) {
                            fillBlanksPointer++;
                        }
                        currentIndex = fillBlanksPointer < fillBlanksOrder.length ? fillBlanksOrder[fillBlanksPointer] : 0;
                    } else {
                        let startIdx = 0;
                        while (startIdx < appData.length && sessionMatchedIndices.has(startIdx)) {
                            startIdx++;
                        }
                        currentIndex = startIdx;
                    }
                }
            } else {
                currentIndex = 0;
                fillBlanksPointer = 0;
                if (typeof sessionMatchedIndices !== 'undefined') {
                    sessionMatchedIndices.clear();
                }
            }

            isSessionComplete = false;
            isCardCollapsed = false;
            reviewCorrectCount = 0;
            _hideAllContentScreens();
            document.getElementById('study-screen').classList.remove('hidden');
            document.getElementById('study-screen').classList.add('flex');
            document.getElementById('end-session-btn').classList.remove('hidden');
            document.getElementById('nav-branding').classList.add('hidden');
            
            document.body.classList.add('overflow-hidden');
            document.body.style.touchAction = 'none';
            document.querySelector('main').style.paddingTop = '0.5rem';
            document.getElementById('game-header').classList.remove('hidden');
            document.getElementById('game-header').classList.add('flex');
            
            document.getElementById('card-container').classList.add('cursor-pointer');
            renderCard();
        }

        function endSession() {
            // Mastery answers are saved one by one, so leaving needs no confirmation.
            if (typeof masteryIsActive === 'function' && masteryIsActive()) {
                exitMasterySession();
                return;
            }
            if (sessionEndTimeout) { clearTimeout(sessionEndTimeout); sessionEndTimeout = null; }
            if (document.getElementById('study-screen').classList.contains('hidden')) return;
            if ('speechSynthesis' in window) window.speechSynthesis.cancel();
            if(isSessionComplete || confirm("Exit the current study session? Progress is saved locally.")) {
                document.getElementById('matching-container').classList.add('hidden');
                showSetup();
            }
        }

        function updateSessionProgress() {
            const progressText = document.getElementById('session-progress-text');
            const progressBar = document.getElementById('progress-bar');
            if (!progressText || !progressBar) return;

            const completed = typeof sessionMatchedIndices !== 'undefined' ? sessionMatchedIndices.size : 0;

            if (mode === 'matching') {
                progressText.innerText = `Completed ${completed} of ${appData.length} words`;
                const pct = appData.length > 0 ? (completed / appData.length) * 100 : 0;
                progressBar.style.width = `${pct}%`;
            } else if (isReviewMode) {
                const wordNum = Math.min(reviewCorrectCount + 1, appData.length);
                progressText.innerText = `Word ${wordNum} of ${appData.length}`;
                const pct = appData.length > 0 ? (reviewCorrectCount / appData.length) * 100 : 0;
                progressBar.style.width = `${pct}%`;
            } else {
                const wordNum = Math.min(completed + 1, appData.length);
                progressText.innerText = `Word ${wordNum} of ${appData.length}`;
                const pct = appData.length > 0 ? (completed / appData.length) * 100 : 0;
                progressBar.style.width = `${pct}%`;
            }
        }
        function completeWord(idx) {
            if (isReviewMode) return;
            
            sessionMatchedIndices.add(idx);
            
            if (catSelect.value !== 'Random') {
                const progressKey = `${catSelect.value}|${setSelect.value}`;
                progressDB[progressKey + '_matched'] = Array.from(sessionMatchedIndices);
                
                // Re-calculate the first unmatched index to see what to set progressDB[progressKey] to
                let startIdx = 0;
                while (startIdx < appData.length && sessionMatchedIndices.has(startIdx)) {
                    startIdx++;
                }
                
                if (startIdx >= appData.length) {
                    progressDB[progressKey] = 'COMPLETED';
                    delete progressDB[progressKey + '_matched'];
                } else {
                    progressDB[progressKey] = startIdx;
                }
                
                // Sync progress for this word to all other sets/categories
                if (appData[idx] && appData[idx].word) {
                    const cleanWord = appData[idx].word.trim().toLowerCase();
                    const targetType = appData[idx].type ? appData[idx].type.trim().toLowerCase() : '';
                    
                    Object.keys(vocabularyDB).forEach(otherCat => {
                        Object.keys(vocabularyDB[otherCat]).forEach(otherSet => {
                            if (otherCat === catSelect.value && otherSet === setSelect.value) return;
                            
                            const otherWords = vocabularyDB[otherCat][otherSet];
                            otherWords.forEach((w, otherIdx) => {
                                // Match both word spelling and part of speech (crucial for steep adj. vs steep verb)
                                const otherWordClean = w.word.trim().toLowerCase();
                                const otherTypeClean = w.type ? w.type.trim().toLowerCase() : '';
                                
                                if (otherWordClean === cleanWord && otherTypeClean === targetType) {
                                    const otherProgressKey = `${otherCat}|${otherSet}`;
                                    
                                    // Expand existing matched list or create new
                                    let otherMatched = progressDB[otherProgressKey + '_matched'];
                                    if (!Array.isArray(otherMatched)) {
                                        const currentVal = progressDB[otherProgressKey];
                                        otherMatched = [];
                                        if (currentVal === 'COMPLETED') {
                                            for (let i = 0; i < otherWords.length; i++) otherMatched.push(i);
                                        } else {
                                            const limit = parseInt(currentVal) || 0;
                                            for (let i = 0; i < limit; i++) otherMatched.push(i);
                                        }
                                    }
                                    
                                    if (!otherMatched.includes(otherIdx)) {
                                        otherMatched.push(otherIdx);
                                        progressDB[otherProgressKey + '_matched'] = otherMatched;
                                        
                                        // Re-calculate
                                        let sIdx = 0;
                                        while (sIdx < otherWords.length && otherMatched.includes(sIdx)) {
                                            sIdx++;
                                        }
                                        if (sIdx >= otherWords.length) {
                                            progressDB[otherProgressKey] = 'COMPLETED';
                                            delete progressDB[otherProgressKey + '_matched'];
                                        } else {
                                            progressDB[otherProgressKey] = sIdx;
                                        }
                                    }
                                }
                            });
                        });
                    });
                }
                
                localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
            }
        }

        function renderCard() {
            isFlipped = false;
            isAnswered = false;
            hasAutoPronouncedThisCard = false;
            const flashcard = document.getElementById('flashcard');
            flashcard.classList.remove('flipped');
            flashcard.style.touchAction = 'none'; // non-scrollable before flipped
            
            if (mode === 'fillblanks') {
                flashcard.classList.remove('cursor-pointer');
                flashcard.classList.add('cursor-default');
            } else {
                flashcard.classList.add('cursor-pointer');
                flashcard.classList.remove('cursor-default');
            }
            
            const disclaimer = document.getElementById('swipe-disclaimer');
            if (disclaimer) disclaimer.classList.add('hidden');
            
            const wordObj = appData[currentIndex];
            const frontText = document.getElementById('card-front-word');
            frontText.classList.remove('hidden', 'text-emerald-600', 'dark:text-emerald-400', 'normal-case');
            frontText.classList.add('text-slate-800', 'dark:text-white');
            document.getElementById('card-front-fillblanks').classList.add('hidden');
            document.getElementById('card-front-fillblanks').classList.remove('flex');
            const typeEl = document.getElementById('card-front-type');
            if (mode === 'flashcard') {
                document.getElementById('card-front-word').innerText = wordObj.word;
                if (typeEl) {
                    typeEl.innerText = `${wordObj.type}`;
                    typeEl.classList.remove('hidden');
                }
            } else {
                document.getElementById('card-front-word').innerText = wordObj.word;
                if (typeEl) {
                    typeEl.classList.add('hidden');
                }
            }
            document.getElementById('card-back-word').innerText = wordObj.word;
            
            applyWordCase();
            document.getElementById('card-back-type').innerText = wordObj.type;
            document.getElementById('card-back-def').innerText = wordObj.def;

            // Apply current collapse state
            if (mode === 'mcq') {
                const autoShow = localStorage.getItem('greAutoShowSentences') === 'true';
                isCardCollapsed = !autoShow;
            } else {
                isCardCollapsed = false;
            }
            const container = document.getElementById('card-container');
            const btns = [document.getElementById('example-btn-front'), document.getElementById('example-btn-back')];
            if (isCardCollapsed) {
                container.classList.add('card-collapsed');
                btns.forEach(btn => {
                    if (btn) btn.title = "Expand Card";
                });
            } else {
                container.classList.remove('card-collapsed');
                btns.forEach(btn => {
                    if (btn) {
                        if (mode === 'mcq') {
                            btn.title = "Collapse Card";
                        } else {
                            btn.title = "Show Example";
                        }
                    }
                });
            }

            updateSessionProgress();

            // FIX: Set wrapper to invisible initially instead of display: none
            hideNavControls();

            document.getElementById('flashcard-rating-controls').classList.add('hidden');
            document.getElementById('next-btn').disabled = true;
            if (mode === 'mcq' || mode === 'matching' || mode === 'fillblanks') {
                document.getElementById('next-btn-container').classList.remove('hidden');
            } else {
                document.getElementById('next-btn-container').classList.add('hidden');
            }
            
            // Ensure pronounce buttons are visible for normal cards
            document.getElementById('pronounce-btn-front').classList.remove('hidden');
            document.getElementById('pronounce-btn-back').classList.remove('hidden');
            
            const autoShow = localStorage.getItem('greAutoShowSentences') === 'true';
            if (wordObj.example) {
                if (mode === 'mcq' || (mode === 'flashcard' && autoShow)) {
                    document.getElementById('card-front-example').classList.remove('hidden');
                } else {
                    document.getElementById('card-front-example').classList.add('hidden');
                }
            } else {
                document.getElementById('card-front-example').classList.add('hidden');
            }
            document.getElementById('card-back-example').classList.add('hidden');
            
            if (wordObj.example || mode === 'mcq' || mode === 'fillblanks') {
                document.getElementById('example-btn-front').classList.remove('hidden');
                document.getElementById('example-btn-back').classList.remove('hidden');
                
                const exampleSentence = (mode === 'flashcard' || mode === 'mcq') ? wordObj.example : (wordObj.long_example || wordObj.example);
                if (exampleSentence) {
                    // For the front and back, replace the word (plus any alphabetical suffixes) with its bold lowercase version
                    let regex = new RegExp("(" + escapeRegExp(wordObj.word) + "[a-zA-Z]*)", "gi");
                    let frontExample = exampleSentence.replace(regex, (match) => `<strong class="font-bold text-slate-800 dark:text-white">${match}</strong>`);
                    let backExample = exampleSentence.replace(regex, (match) => `<strong class="font-bold text-white">${match}</strong>`);
                    
                    let voiceIconFront = ` <button onclick="pronounceSentence(event)" class="inline-flex items-center justify-center p-1.5 ml-1 rounded-full hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-400 dark:text-slate-500 hover:text-primary-600 dark:hover:text-primary-400 transition-colors focus:outline-none align-middle" title="Pronounce sentence"><svg class="w-4 h-4 sm:w-5 sm:h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"></path></svg></button>`;
                    let voiceIconBack = ` <button onclick="pronounceSentence(event)" class="inline-flex items-center justify-center p-1.5 ml-1 rounded-full hover:bg-white/20 text-primary-200 hover:text-white transition-colors focus:outline-none align-middle" title="Pronounce sentence"><svg class="w-4 h-4 sm:w-5 sm:h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"></path></svg></button>`;
     
                    const frontExEl = document.getElementById('card-front-example');
                    const backExEl = document.getElementById('card-back-example');
                    
                    frontExEl.innerHTML = frontExample + voiceIconFront;
                    backExEl.innerHTML = backExample + voiceIconBack;
                    
                    // Re-trigger animation when switching words
                    frontExEl.classList.remove('fade-in-slow');
                    backExEl.classList.remove('fade-in-slow');
                    void frontExEl.offsetWidth; // force reflow
                    frontExEl.classList.add('fade-in-slow');
                    backExEl.classList.add('fade-in-slow');
                } else {
                    document.getElementById('card-front-example').innerHTML = '';
                    document.getElementById('card-back-example').innerHTML = '';
                }
            } else {
                document.getElementById('example-btn-front').classList.add('hidden');
                document.getElementById('example-btn-back').classList.add('hidden');
            }
 
            const hint = document.getElementById('flashcard-hint');
            const studyScreen = document.getElementById('study-screen');
            if (mode === 'matching') {
                if (studyScreen) {
                    studyScreen.classList.remove('flashcard-mode', 'mcq-mode', 'fillblanks-mode');
                    studyScreen.classList.add('matching-mode');
                }
                document.getElementById('card-container-wrapper').classList.add('hidden');
                document.getElementById('mcq-options').classList.add('hidden');
                document.getElementById('matching-container').classList.remove('hidden');
                hint.classList.add('hidden');
                generateMatchingRound();
            } else if (mode === 'mcq') {
                if (studyScreen) {
                    studyScreen.classList.remove('flashcard-mode', 'matching-mode', 'fillblanks-mode');
                    studyScreen.classList.add('mcq-mode');
                }
                document.getElementById('card-container-wrapper').classList.remove('hidden');
                document.getElementById('matching-container').classList.add('hidden');
                document.getElementById('mcq-options').classList.remove('hidden');
                hint.classList.add('hidden');
                generateMCQ(wordObj);
            } else if (mode === 'fillblanks') {
                if (studyScreen) {
                    studyScreen.classList.remove('flashcard-mode', 'matching-mode');
                    studyScreen.classList.add('mcq-mode', 'fillblanks-mode');
                }
                document.getElementById('card-front-word').classList.add('hidden');
                document.getElementById('card-front-example').classList.add('hidden');
                document.getElementById('card-front-fillblanks').classList.remove('hidden');
                
                document.getElementById('pronounce-btn-front').classList.add('hidden');
                document.getElementById('example-btn-front').classList.add('hidden');
                document.getElementById('example-btn-back').classList.add('hidden');
                
                document.getElementById('card-container-wrapper').classList.remove('hidden');
                document.getElementById('matching-container').classList.add('hidden');
                document.getElementById('mcq-options').classList.remove('hidden');
                hint.classList.add('hidden');
                
                const sentence = wordObj.long_example || wordObj.example;
                const match = getInflectedWordInfo(wordObj.word, sentence);
                if (match) {
                    const suffix = match.text.substring(match.lcpLength);
                    let blankHTML = '';
                    if (suffix) {
                        const dispSuffix = (suffix === 'ed' || suffix === 'd') ? '(e)d' : suffix;
                        blankHTML = `<span class="font-mono font-bold text-slate-400 dark:text-neutral-500 tracking-widest select-none">_____</span>` +
                            `<span class="text-primary-600 dark:text-primary-400 font-sans font-semibold select-none">${dispSuffix}</span>`;
                    } else {
                        blankHTML = `<span class="font-mono font-bold text-slate-400 dark:text-neutral-500 tracking-widest select-none">_____</span>`;
                    }
                    let beforeText = sentence.substring(0, match.index);
                    beforeText = beforeText.replace(/\b(an|a)\s+$/i, (m, p1) => {
                        const isCapital = p1[0] === 'A';
                        return (isCapital ? 'A(n)' : 'a(n)') + ' ';
                    });
                    const afterText = sentence.substring(match.index + match.length);
                    document.getElementById('card-front-fillblanks').innerHTML = beforeText + blankHTML + afterText;
                } else {
                    const wordRegex = new RegExp(`\\b(an|a)\\s+(${escapeRegExp(wordObj.word)})\\b`, 'gi');
                    let sentenceUpdated = sentence.replace(wordRegex, (m, p1, p2) => {
                        const isCapital = p1[0] === 'A';
                        return (isCapital ? 'A(n)' : 'a(n)') + ' ' + `<span class="font-mono font-bold text-slate-400 dark:text-neutral-500 mx-1 select-none">_____</span>`;
                    });
                    if (sentenceUpdated === sentence) {
                        sentenceUpdated = sentence.replace(new RegExp(escapeRegExp(wordObj.word), "gi"), `<span class="font-mono font-bold text-slate-400 dark:text-neutral-500 mx-1 select-none">_____</span>`);
                    }
                    document.getElementById('card-front-fillblanks').innerHTML = sentenceUpdated;
                }
                generateFillBlanks(wordObj);
            } else {
                if (studyScreen) {
                    studyScreen.classList.add('flashcard-mode');
                    studyScreen.classList.remove('mcq-mode', 'matching-mode', 'fillblanks-mode');
                }
                document.getElementById('card-container-wrapper').classList.remove('hidden');
                document.getElementById('matching-container').classList.add('hidden');
                document.getElementById('mcq-options').classList.add('hidden');
                hint.classList.remove('hidden');
            }
         }
 
        function handleCardClick() {
            if (mode === 'matching' || mode === 'fillblanks') return;
            if (justTossed) return;
            if (preventNextFlip) {
                preventNextFlip = false;
                return;
            }
            if (window.getSelection().toString().length > 0) return;
            if (isSessionComplete) return;
            if (mode === 'mcq' && !isAnswered) return; 
            
            const cardEl = document.getElementById('flashcard');
            isFlipped = !isFlipped;
            
            const disclaimer = document.getElementById('swipe-disclaimer');
            if (isFlipped) {
                cardEl.classList.add('flipped');
                cardEl.style.touchAction = 'none'; // allow scroll if needed once flipped
                document.getElementById('flashcard-hint').classList.add('opacity-0');
                if (disclaimer && mode === 'flashcard') disclaimer.classList.remove('hidden');
                if (mode === 'flashcard') {
                    // Show example on the back automatically when flipped
                    const wordObj = appData[currentIndex];
                    if (wordObj.example) {
                        document.getElementById('card-back-example').classList.remove('hidden');
                    }
                    
                    document.getElementById('flashcard-rating-controls').classList.remove('hidden');
                    document.getElementById('flashcard-rating-controls').classList.add('flex');
                    
                    showNavControls();

                    // Auto-pronounce word if enabled (only once per card reveal, after flipping)
                    const autoPronounce = localStorage.getItem('greAutoPronounce') === 'true';
                    if (autoPronounce && !hasAutoPronouncedThisCard) {
                        hasAutoPronouncedThisCard = true;
                        pronounceWord();
                    }
                }
            } else {
                cardEl.classList.remove('flipped');
                cardEl.style.touchAction = 'none'; // non-scrollable before flipped
                document.getElementById('flashcard-hint').classList.remove('opacity-0');
                if (disclaimer) disclaimer.classList.add('hidden');
            }
        }

        function pronounceWord(e) {
            if (e) e.stopPropagation(); 
            if (!('speechSynthesis' in window)) return;

            // In Fill in the Blanks mode, the sound button reads the whole
            // sentence back (with the word filled in) rather than just the word.
            if (mode === 'fillblanks') {
                pronounceSentence(e);
                return;
            }
            
            // Cancel any ongoing speech
            window.speechSynthesis.cancel();
            
            const currentWord = appData[currentIndex].word;
            const utterance = new SpeechSynthesisUtterance(currentWord);
            utterance.lang = 'en-US';
            utterance.rate = 0.9; 
            window.speechSynthesis.speak(utterance);
        }

        function pronounceSentence(e) {
            if (e) e.stopPropagation(); 
            if (!('speechSynthesis' in window)) return;
            
            window.speechSynthesis.cancel();
            
            const currentWordObj = appData[currentIndex];
            const sentence = (mode === 'flashcard' || mode === 'mcq') ? currentWordObj.example : (currentWordObj.long_example || currentWordObj.example);
            if (!sentence) {
                // If there's no sentence, fall back to pronouncing the word
                const currentWord = currentWordObj.word;
                const utterance = new SpeechSynthesisUtterance(currentWord);
                utterance.lang = 'en-US';
                utterance.rate = 0.9;
                window.speechSynthesis.speak(utterance);
                return;
            }
            
            const utterance = new SpeechSynthesisUtterance(sentence);
            utterance.lang = 'en-US';
            utterance.rate = 1.4; 
            window.speechSynthesis.speak(utterance);
        }

        function toggleExample(e, side) {
            e.stopPropagation();
            if (mode === 'mcq') {
                toggleCardCollapse(e);
                return;
            }
            if (side === 'front') {
                document.getElementById('card-front-example').classList.toggle('hidden');
            } else {
                document.getElementById('card-back-example').classList.toggle('hidden');
            }
        }

        function toggleCardCollapse(e) {
            if (e) e.stopPropagation();
            isCardCollapsed = !isCardCollapsed;
            const container = document.getElementById('card-container');
            const btns = [document.getElementById('example-btn-front'), document.getElementById('example-btn-back')];
            if (isCardCollapsed) {
                container.classList.add('card-collapsed');
                btns.forEach(btn => {
                    if (btn) btn.title = "Expand Card";
                });
            } else {
                container.classList.remove('card-collapsed');
                btns.forEach(btn => {
                    if (btn) btn.title = "Collapse Card";
                });
            }
        }

        // =========================================================
        // DRAG MATCH MODE FUNCTIONS
        // =========================================================

        function pronounceCustomWord(e, word) {
            if (e) e.stopPropagation();
            if (!('speechSynthesis' in window)) return;
            window.speechSynthesis.cancel();
            const utterance = new SpeechSynthesisUtterance(word);
            utterance.lang = 'en-US';
            utterance.rate = 0.9;
            window.speechSynthesis.speak(utterance);
        }

        function pronounceCustomSentence(e, sentence) {
            if (e) e.stopPropagation();
            if (!('speechSynthesis' in window)) return;
            window.speechSynthesis.cancel();
            const utterance = new SpeechSynthesisUtterance(sentence);
            utterance.lang = 'en-US';
            utterance.rate = 1.4;
            window.speechSynthesis.speak(utterance);
        }

        function generateMatchingRound() {
            matchedCount = 0;
            matchingMistakes.clear();
            selectedWordEl = null;
            
            if (successLiftTimeout) {
                clearTimeout(successLiftTimeout);
                successLiftTimeout = null;
            }
            
            const inst = document.getElementById('matching-instruction');
            if (inst) {
                inst.innerText = 'Drag words to their correct definitions';
                inst.classList.remove('animate-pulse', 'text-primary-600', 'dark:text-primary-400', 'font-semibold');
                inst.classList.add('text-slate-400', 'dark:text-slate-500', 'font-medium');
            }
            
            const defsCol = document.getElementById('matching-defs-column');
            if (defsCol) {
                defsCol.style.transition = 'none';
                defsCol.classList.remove('success-lift');
                void defsCol.offsetHeight;
                defsCol.style.transition = '';
            }
            
            const gridWrapper = document.getElementById('matching-grid-wrapper');
            if (gridWrapper) {
                gridWrapper.style.transition = 'none';
                gridWrapper.classList.remove('success-grid');
                void gridWrapper.offsetHeight;
                gridWrapper.style.transition = '';
            }
            
            const targetWord = appData[currentIndex];
            const targetType = targetWord.type;
            
            // Build an index-annotated pool of same-type words so each entry is uniquely identifiable
            const sameTypePool = appData.map((w, i) => ({ ...w, _idx: i })).filter(w => w.type === targetType);
            
            // Filter out words that have already been matched, except the current targetWord (by index)
            const unmatchedPool = sameTypePool.filter(w => w._idx === currentIndex || !sessionMatchedIndices.has(w._idx));
            
            // Annotate the target with its index
            const targetWithIdx = { ...targetWord, _idx: currentIndex };
            
            let selection = [];
            if (unmatchedPool.length >= 4) {
                // Ensure targetWord is first in the list
                selection = [targetWithIdx];
                const remainingPool = unmatchedPool.filter(w => w._idx !== currentIndex);
                
                // Prefer non-mastered words as distractors
                const nonMasteredRemaining = remainingPool.filter(w => !isMasteredWord(w));
                const preferredPool = nonMasteredRemaining.length >= 3 ? nonMasteredRemaining : remainingPool;
                
                // Shuffle remaining and pick 3
                const shuffledRemaining = preferredPool.sort(() => 0.5 - Math.random());
                selection = selection.concat(shuffledRemaining.slice(0, 3));
            } else {
                // Just use whatever unmatched same-type words are left in this set (can be 1, 2, or 3)
                selection = unmatchedPool;
            }
            
            currentMatchingWords = selection;
            
            // Update progress header for matching mode
            updateSessionProgress();

            
            // Update badge/type display
            document.getElementById('matching-type-badge').innerText = targetType || 'Word';
            
            renderMatchingUI();
        }

        function renderMatchingUI() {
            const wordsCol = document.getElementById('matching-words-column');
            const defsCol = document.getElementById('matching-defs-column');
            
            wordsCol.innerHTML = '';
            defsCol.innerHTML = '';
            
            // Shuffle word chips and definitions independently
            const shuffledWords = [...currentMatchingWords].sort(() => 0.5 - Math.random());
            const shuffledDefs = [...currentMatchingWords].sort(() => 0.5 - Math.random());
            
            shuffledWords.forEach(wordObj => {
                const chip = document.createElement('div');
                chip.className = 'matching-word-chip cursor-pointer select-none bg-white dark:bg-neutral-900 border-2 border-slate-200 dark:border-neutral-800 px-5 py-3.5 rounded-xl flex items-center justify-center font-bold text-black dark:text-slate-200 shadow-sm transition-all hover:border-primary-400 touch-none flex-grow md:flex-grow-0 min-w-[120px] text-sm sm:text-base whitespace-nowrap relative';
                chip.setAttribute('data-word', wordObj.word);
                chip.setAttribute('data-idx', String(wordObj._idx));
                
                // Add the word text
                const textSpan = document.createElement('span');
                textSpan.innerText = formatWordBySetting(wordObj.word);
                chip.appendChild(textSpan);

                // Add a small speaker button absolute-positioned in the top-left
                const speakBtn = document.createElement('button');
                speakBtn.className = 'absolute top-1 left-1 p-1 rounded-full text-slate-400 hover:text-primary-600 hover:bg-slate-100 dark:text-slate-500 dark:hover:text-primary-400 dark:hover:bg-neutral-800 transition-colors focus:outline-none flex items-center justify-center';
                speakBtn.title = 'Pronounce word';
                speakBtn.addEventListener('pointerdown', (e) => {
                    e.stopPropagation();
                });
                speakBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    pronounceCustomWord(e, wordObj.word);
                });
                speakBtn.innerHTML = `
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"></path>
                    </svg>
                `;
                chip.appendChild(speakBtn);
                
                setupDraggable(chip, wordObj);
                
                wordsCol.appendChild(chip);
            });
            
            shuffledDefs.forEach(wordObj => {
                const card = document.createElement('div');
                card.className = 'matching-card w-full cursor-pointer select-none';
                
                let regex = new RegExp("(" + escapeRegExp(wordObj.word) + "[a-zA-Z]*)", "gi");
                let boldExample = wordObj.example ? wordObj.example.replace(regex, (match) => `<strong class="font-bold text-emerald-950 dark:text-white">${match}</strong>`) : "No example sentence available.";
                
                card.innerHTML = `
                    <div class="matching-card-inner">
                        <!-- Front Face: Definition -->
                        <div class="matching-drop-zone card-face bg-white dark:bg-neutral-900 border-2 border-dashed border-slate-200 dark:border-neutral-800 py-3.5 px-5 rounded-xl text-slate-600 dark:text-slate-300 min-h-[80px] sm:min-h-[92px] flex items-center justify-center text-center text-sm sm:text-[15.5px] font-medium shadow-sm transition-all duration-200" data-correct-idx="${wordObj._idx}">
                            ${wordObj.def}
                        </div>
                        <!-- Back Face: Example Sentence -->
                        <div class="card-face rotate-y-180 bg-emerald-50 dark:bg-emerald-950/20 border-2 border-solid border-emerald-500 py-3.5 pr-8 pl-5 rounded-xl text-emerald-800 dark:text-emerald-300 min-h-[80px] sm:min-h-[92px] flex items-center justify-center text-center text-sm sm:text-base font-medium shadow-sm relative">
                            <span>${boldExample}</span>
                        </div>
                    </div>
                `;

                // Add Pronounce Example Button
                const backFace = card.querySelector('.card-face.rotate-y-180');
                const backSpeakBtn = document.createElement('button');
                backSpeakBtn.className = 'absolute top-2 right-2 p-1.5 rounded-full hover:bg-white/20 text-emerald-700 dark:text-emerald-300 hover:text-emerald-950 dark:hover:text-white transition-colors focus:outline-none z-10 flex items-center justify-center';
                backSpeakBtn.title = 'Pronounce example sentence';
                backSpeakBtn.innerHTML = `
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.536 8.464a5 5 0 010 7.072m2.828-9.9a9 9 0 010 12.728M5.586 15H4a1 1 0 01-1-1v-4a1 1 0 011-1h1.586l4.707-4.707C10.923 3.663 12 4.109 12 5v14c0 .891-1.077 1.337-1.707.707L5.586 15z"></path>
                    </svg>
                `;
                backSpeakBtn.addEventListener('pointerdown', (e) => {
                    e.stopPropagation();
                });
                backSpeakBtn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (wordObj.example) {
                        pronounceCustomSentence(e, wordObj.example);
                    }
                });
                backFace.appendChild(backSpeakBtn);
                
                card.addEventListener('click', (e) => {
                    if (card.classList.contains('matched')) {
                        const cardInner = card.querySelector('.matching-card-inner');
                        if (cardInner) {
                            cardInner.classList.toggle('flipped');
                        }
                    }
                });
                
                const dropZone = card.querySelector('.matching-drop-zone');
                setupDropZone(dropZone, wordObj);
                
                defsCol.appendChild(card);
            });
        }

        function setupDraggable(chip, wordObj) {
            chip.addEventListener('pointerdown', (e) => {
                if (matchedCount === currentMatchingWords.length) return;
                if (activeDragPointerId !== null) return;
                
                if (selectedWordEl) {
                    selectedWordEl.classList.remove('border-primary-500', 'dark:border-primary-500', 'bg-primary-50/50', 'dark:bg-primary-950/20');
                }
                selectedWordEl = chip;
                chip.classList.add('border-primary-500', 'dark:border-primary-500', 'bg-primary-50/50', 'dark:bg-primary-950/20');
                
                activeDragPointerId = e.pointerId;
                activeDragEl = chip;
                activeDragWordObj = wordObj;
                
                initialX = e.clientX;
                initialY = e.clientY;
                
                chip.setPointerCapture(e.pointerId);
                chip.style.transition = 'none';
                chip.style.zIndex = '50';
            });
            
            chip.addEventListener('pointermove', (e) => {
                if (activeDragEl !== chip || activeDragPointerId !== e.pointerId) return;
                
                const deltaX = e.clientX - initialX;
                const deltaY = e.clientY - initialY;
                
                chip.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0)`;
                
                const zones = document.querySelectorAll('.matching-drop-zone');
                zones.forEach(zone => {
                    const card = zone.closest('.matching-card');
                    if (card && card.classList.contains('matched')) return;
                    
                    const rect = zone.getBoundingClientRect();
                    if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
                        zone.classList.add('bg-primary-50/30', 'dark:bg-primary-900/20', 'border-primary-500');
                    } else {
                        zone.classList.remove('bg-primary-50/30', 'dark:bg-primary-900/20', 'border-primary-500');
                    }
                });
            });
            
            chip.addEventListener('pointerup', (e) => {
                if (activeDragEl !== chip || activeDragPointerId !== e.pointerId) return;
                
                activeDragPointerId = null;
                activeDragEl = null;
                activeDragWordObj = null;
                
                try {
                    chip.releasePointerCapture(e.pointerId);
                } catch (err) {}
                
                chip.style.transition = 'transform 0.2s ease';
                chip.style.zIndex = '';
                
                let droppedZone = null;
                const zones = document.querySelectorAll('.matching-drop-zone');
                zones.forEach(zone => {
                    const card = zone.closest('.matching-card');
                    if (card && card.classList.contains('matched')) return;
                    
                    const rect = zone.getBoundingClientRect();
                    if (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom) {
                        droppedZone = zone;
                    }
                    zone.classList.remove('bg-primary-50/30', 'dark:bg-primary-900/20', 'border-primary-500');
                });
                
                if (droppedZone) {
                    const correctIdx = parseInt(droppedZone.getAttribute('data-correct-idx'), 10);
                    if (correctIdx === wordObj._idx) {
                        if (selectedWordEl === chip) selectedWordEl = null;
                        handleMatchSuccess(chip, droppedZone, wordObj, false);
                    } else {
                        chip.style.transform = 'translate3d(0, 0, 0)';
                        const correctWordObj = currentMatchingWords.find(w => w._idx === correctIdx);
                        handleMatchFailure(chip, droppedZone, wordObj, correctWordObj);
                    }
                } else {
                    chip.style.transform = 'translate3d(0, 0, 0)';
                }
            });
            
            chip.addEventListener('pointercancel', (e) => {
                if (activeDragEl !== chip || activeDragPointerId !== e.pointerId) return;
                activeDragPointerId = null;
                activeDragEl = null;
                activeDragWordObj = null;
                
                try {
                    chip.releasePointerCapture(e.pointerId);
                } catch (err) {}
                
                chip.style.transition = 'transform 0.2s ease';
                chip.style.transform = 'translate3d(0, 0, 0)';
                chip.style.zIndex = '';
                
                const zones = document.querySelectorAll('.matching-drop-zone');
                zones.forEach(zone => {
                    zone.classList.remove('bg-primary-50/30', 'dark:bg-primary-900/20', 'border-primary-500');
                });
            });
        }

        function setupDropZone(zone, correctWordObj) {
            zone.addEventListener('click', (e) => {
                e.stopPropagation();
                const card = zone.closest('.matching-card');
                if (card && card.classList.contains('matched')) return;
                if (matchedCount === currentMatchingWords.length) return;
                if (zone.classList.contains('pointer-events-none')) return;
                
                if (selectedWordEl) {
                    const selectedIdx = parseInt(selectedWordEl.getAttribute('data-idx'), 10);
                    const correctIdx = correctWordObj._idx;
                    const selectedWordObj = currentMatchingWords.find(w => w._idx === selectedIdx);
                    
                    if (selectedIdx === correctIdx) {
                        const chip = selectedWordEl;
                        selectedWordEl.classList.remove('border-primary-500', 'dark:border-primary-500', 'bg-primary-50/50', 'dark:bg-primary-950/20');
                        selectedWordEl = null;
                        handleMatchSuccess(chip, zone, selectedWordObj, true);
                    } else {
                        const chip = selectedWordEl;
                        selectedWordEl.classList.remove('border-primary-500', 'dark:border-primary-500', 'bg-primary-50/50', 'dark:bg-primary-950/20');
                        selectedWordEl = null;
                        handleMatchFailure(chip, zone, selectedWordObj, correctWordObj);
                    }
                }
            });
        }

        function handleMatchSuccess(wordChip, dropZone, wordObj, isClickMatch = false) {
            // Fade out and scale down the matched wordChip
            if (isClickMatch) {
                // Calculate distance between chip and zone
                const chipRect = wordChip.getBoundingClientRect();
                const zoneRect = dropZone.getBoundingClientRect();
                const deltaX = (zoneRect.left + zoneRect.width / 2) - (chipRect.left + chipRect.width / 2);
                const deltaY = (zoneRect.top + zoneRect.height / 2) - (chipRect.top + chipRect.height / 2);
                
                wordChip.style.zIndex = '50';
                wordChip.style.transition = 'transform 0.45s cubic-bezier(0.25, 1, 0.5, 1), opacity 0.4s ease';
                wordChip.style.transform = `translate3d(${deltaX}px, ${deltaY}px, 0) scale(0.65)`;
                wordChip.style.opacity = '0';
                wordChip.style.pointerEvents = 'none';
            } else {
                wordChip.style.transition = 'transform 0.4s ease, opacity 0.4s ease';
                wordChip.style.transform = `${wordChip.style.transform} scale(0)`;
                wordChip.style.opacity = '0';
                wordChip.style.pointerEvents = 'none';
            }
            
            const card = dropZone.closest('.matching-card');
            if (card) {
                card.classList.add('matched');
            }
            
            // Flip the closest card to show only the example sentence on the back
            dropZone.style.pointerEvents = 'none';
            const cardInner = card ? card.querySelector('.matching-card-inner') : null;
            if (cardInner) {
                cardInner.classList.add('flipped');
            }
            
            const idx = wordObj._idx;
            if (idx !== undefined && idx !== -1) {
                sessionMatchedIndices.add(idx);
                updateSessionProgress();
                completeWord(idx);
            }
            
            matchedCount++;
            
            const madeMistake = matchingMistakes.has(wordObj.word);
            addToLastSeen(wordObj, !madeMistake);
            
            if (madeMistake) {
                recordWordGameStatus(wordObj.word, 'bookmarked');
            } else {
                recordWordGameStatus(wordObj.word, 'mastered');
            }
            
            // Update words in review: remove from missedWordsDB if matched correctly in review mode
            if (isReviewMode && !madeMistake) {
                delete missedWordsDB[wordObj.word];
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
            } else if (!isReviewMode && catSelect.value === 'Random' && !madeMistake) {
                progressDB['RM_' + wordObj.word] = true;
                localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
            }
            
            if (matchedCount === currentMatchingWords.length) {
                document.getElementById('next-btn').disabled = false;
                showNavControls();
                
                const inst = document.getElementById('matching-instruction');
                if (inst) {
                    inst.innerText = 'Click a card to view definition';
                    inst.classList.remove('text-slate-400', 'dark:text-slate-500', 'font-medium');
                    inst.classList.add('animate-pulse', 'text-primary-600', 'dark:text-primary-400', 'font-semibold');
                }
                
                successLiftTimeout = setTimeout(() => {
                    const defsCol = document.getElementById('matching-defs-column');
                    const gridWrapper = document.getElementById('matching-grid-wrapper');
                    const isDesktop = window.matchMedia('(min-width: 768px)').matches;
                    if (isDesktop && gridWrapper) {
                        // Desktop: animate parent into centered 2x2 grid
                        gridWrapper.classList.add('success-grid');
                    } else if (defsCol) {
                        // Mobile: simple lift up
                        defsCol.classList.add('success-lift');
                    }
                    successLiftTimeout = null;
                }, 400);
            }
        }

        // Incorrect drop zone handler
        function handleMatchFailure(wordChip, dropZone, wordObj, correctWordObj) {
            matchingMistakes.add(wordObj.word);
            matchingMistakes.add(correctWordObj.word);
            
            // Only add the dragged word to missed words (not the drop zone's word which wasn't attempted)
            if (!(wordObj.word in missedWordsDB)) {
                missedWordsDB[wordObj.word] = getWordIndex(wordObj);
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
            }
            recordWordGameStatus(wordObj.word, 'bookmarked');
            
            const card = dropZone.closest('.matching-card');
            
            wordChip.classList.add('animate-shake', 'border-red-500', 'dark:border-red-500');
            if (card) card.classList.add('animate-shake');
            dropZone.classList.add('border-red-500', 'dark:border-red-500');
            
            setTimeout(() => {
                wordChip.classList.remove('animate-shake', 'border-red-500', 'dark:border-red-500');
                if (card) card.classList.remove('animate-shake');
                dropZone.classList.remove('border-red-500', 'dark:border-red-500');
            }, 500);
        }

        // Helper: check if a word is "mastered" (seen in a completed/progressed set and NOT in missedWordsDB)
        function isMasteredWord(wordObj) {
            if (wordObj.word in missedWordsDB) return false;
            // Check if the word appears in any set that has been progressed past it
            for (const cat of Object.keys(vocabularyDB)) {
                for (const set of Object.keys(vocabularyDB[cat])) {
                    const setWords = vocabularyDB[cat][set];
                    const progressKey = `${cat}|${set}`;
                    const progressVal = progressDB[progressKey];
                    let seenCount = 0;
                    if (progressVal === 'COMPLETED') seenCount = setWords.length;
                    else if (progressVal > 0) seenCount = parseInt(progressVal);
                    const idx = setWords.indexOf(wordObj);
                    if (idx !== -1 && idx < seenCount) return true;
                }
            }
            // Also check Random mode mastery
            if (progressDB['RM_' + wordObj.word]) return true;
            return false;
        }


        function generateMCQ(correctWord) {
            const mcqOptions = document.getElementById('mcq-options');
            mcqOptions.innerHTML = '';
            
            let allWordsFlat = [];
            Object.values(vocabularyDB).forEach(cat => {
                Object.values(cat).forEach(set => { allWordsFlat = allWordsFlat.concat(set); });
            });
            if(allWordsFlat.length < 4) allWordsFlat = appData;

            // Filter wrong options to be of the same type (noun, verb, adj., etc.)
            let pool = allWordsFlat.filter(w => w.word !== correctWord.word && w.type === correctWord.type);
            // Fallback if there aren't enough words of the same type
            if (pool.length < 3) {
                pool = allWordsFlat.filter(w => w.word !== correctWord.word);
            }

            // Prefer non-mastered words as distractors
            const nonMastered = pool.filter(w => !isMasteredWord(w));
            if (nonMastered.length >= 3) {
                pool = nonMastered;
            }
            
            pool = pool.sort(() => 0.5 - Math.random());
            let options = [correctWord.def, ...pool.slice(0, 3).map(w => w.def)].sort(() => 0.5 - Math.random());

            options.forEach(opt => {
                const btn = document.createElement('button');
                btn.className = 'option-btn select-none relative overflow-hidden bg-white dark:bg-neutral-900 border-2 border-slate-200 dark:border-neutral-800 p-[14px] sm:p-[18px] rounded-xl text-left text-[15.5px] sm:text-[17.5px] text-slate-700 dark:text-slate-200 hover:border-primary-400 dark:hover:border-primary-500 hover:bg-primary-50 dark:hover:bg-slate-700 focus:outline-none transition-all font-medium leading-relaxed shadow-sm';
                btn.innerText = opt;
                btn.onclick = (e) => { e.stopPropagation(); handleMCQGuess(btn, opt === correctWord.def); };
                mcqOptions.appendChild(btn);
            });
        }

        function handleMCQGuess(selectedBtn, isCorrect) {
            if (isAnswered) return;
            isAnswered = true;
            const currentWordObj = appData[currentIndex];
            addToLastSeen(currentWordObj, isCorrect);

            if (!isCorrect) {
                missedWordsDB[currentWordObj.word] = getWordIndex(currentWordObj);
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
                recordWordGameStatus(currentWordObj.word, 'bookmarked');
                if (isReviewMode) {
                    const tossed = appData.splice(currentIndex, 1)[0];
                    appData.push(tossed);
                    reviewTossPending = true;
                }
            } else if (isReviewMode && isCorrect) {
                delete missedWordsDB[currentWordObj.word];
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
                reviewCorrectCount++;
                recordWordGameStatus(currentWordObj.word, 'mastered');
            }

            // Save progress immediately in Quiz mode on every answer
            if (!isReviewMode) {
                completeWord(currentIndex);
                if (isCorrect) {
                    recordWordGameStatus(currentWordObj.word, 'mastered');
                    if (catSelect.value === 'Random') {
                        progressDB['RM_' + currentWordObj.word] = true;
                        localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                    }
                }
            }

            document.querySelectorAll('.option-btn').forEach(btn => {
                btn.disabled = true;
                btn.classList.remove('border-slate-200', 'dark:border-neutral-800', 'hover:border-primary-400', 'dark:hover:border-primary-500', 'hover:bg-primary-50', 'dark:hover:bg-slate-700', 'cursor-pointer', 'transition-all');
                btn.classList.add('cursor-default');
                
                if (btn.innerText === currentWordObj.def) {
                    btn.classList.add('border-emerald-500', 'dark:border-emerald-500', 'bg-emerald-50', 'dark:bg-emerald-900/30', 'text-emerald-900', 'dark:text-emerald-300');
                } else if (btn === selectedBtn && !isCorrect) {
                    btn.classList.add('border-red-500', 'dark:border-red-500');
                } else {
                    btn.classList.add('border-primary-400', 'dark:border-primary-500', 'opacity-40', 'dark:opacity-30', 'bg-slate-50', 'dark:bg-black');
                }
            });

            // Expand the card if it was collapsed
            if (isCardCollapsed) {
                isCardCollapsed = false;
                const container = document.getElementById('card-container');
                if (container) container.classList.remove('card-collapsed');
                const btns = [document.getElementById('example-btn-front'), document.getElementById('example-btn-back')];
                btns.forEach(btn => {
                    if (btn) btn.title = "Collapse Card";
                });
            }

            isFlipped = true;
            document.getElementById('flashcard').classList.add('flipped');
            
            // Show example sentence automatically on the back after picking an option
            if (currentWordObj.example) {
                document.getElementById('card-back-example').classList.remove('hidden');
            }
            
            // FIX: Fade in the wrapper while unhiding the next button
            document.getElementById('next-btn').disabled = false;
            showNavControls();

            // Auto-pronounce word if enabled (only once per card reveal, after guessing)
            const autoPronounce = localStorage.getItem('greAutoPronounce') === 'true';
            if (autoPronounce && !hasAutoPronouncedThisCard) {
                hasAutoPronouncedThisCard = true;
                pronounceWord();
            }
        }

        function processSelfRating(knewIt) {
            const currentWordObj = appData[currentIndex];
            addToLastSeen(currentWordObj, knewIt);
            if (!knewIt) {
                missedWordsDB[currentWordObj.word] = getWordIndex(currentWordObj);
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
                recordWordGameStatus(currentWordObj.word, 'bookmarked');
                if (isReviewMode) {
                    appData.splice(currentIndex, 1);
                    appData.push(currentWordObj);
                    renderCard();
                    return;
                }
            } else if (isReviewMode && knewIt) {
                delete missedWordsDB[currentWordObj.word];
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
                reviewCorrectCount++;
                recordWordGameStatus(currentWordObj.word, 'mastered');
            } else if (!isReviewMode && catSelect.value === 'Random' && knewIt) {
                progressDB['RM_' + currentWordObj.word] = true;
                localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                recordWordGameStatus(currentWordObj.word, 'mastered');
            } else {
                recordWordGameStatus(currentWordObj.word, 'mastered');
            }
            nextWord();
        }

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
            const wordCase = localStorage.getItem('greWordCase') || 'lowercase';
            if (wordCase === 'uppercase') {
                return word.toUpperCase();
            } else if (wordCase === 'capitalize') {
                return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
            } else if (wordCase === 'lowercase') {
                return word.toLowerCase();
            }
            return word; // normal-case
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

        function generateFillBlanks(correctWord) {
            const mcqOptions = document.getElementById('mcq-options');
            mcqOptions.innerHTML = '';
            
            let allWordsFlat = [];
            Object.values(vocabularyDB).forEach(cat => {
                Object.values(cat).forEach(set => { allWordsFlat = allWordsFlat.concat(set); });
            });
            
            // De-duplicate flat word list by word name
            const seen = new Set();
            const uniqueWordsFlat = [];
            allWordsFlat.forEach(w => {
                if (!seen.has(w.word)) {
                    seen.add(w.word);
                    uniqueWordsFlat.push(w);
                }
            });
            allWordsFlat = uniqueWordsFlat;
            
            if(allWordsFlat.length < 4) allWordsFlat = appData;

            // Filter wrong options to be of the same type (noun, verb, adj., etc.)
            let pool = allWordsFlat.filter(w => w.word !== correctWord.word && w.type === correctWord.type);
            // Fallback if there aren't enough words of the same type
            if (pool.length < 3) {
                pool = allWordsFlat.filter(w => w.word !== correctWord.word);
            }

            // Prefer non-mastered words as distractors
            const nonMastered = pool.filter(w => !isMasteredWord(w));
            if (nonMastered.length >= 3) {
                pool = nonMastered;
            }
            
            pool = pool.sort(() => 0.5 - Math.random());
            let options = [correctWord, ...pool.slice(0, 3)].sort(() => 0.5 - Math.random());

            // Extract the suffix to inflect options
            const sentence = correctWord.long_example || correctWord.example;
            const match = getInflectedWordInfo(correctWord.word, sentence);
            const suffix = match ? match.text.substring(match.lcpLength) : '';

            options.forEach(opt => {
                const btn = document.createElement('button');
                btn.className = 'option-btn select-none relative overflow-hidden bg-white dark:bg-neutral-900 border-2 border-slate-200 dark:border-neutral-800 p-[14px] sm:p-[18px] rounded-xl text-left text-slate-700 dark:text-slate-200 hover:border-primary-400 dark:hover:border-primary-500 hover:bg-primary-50 dark:hover:bg-slate-700 focus:outline-none transition-all font-medium leading-relaxed shadow-sm w-full';
                btn.dataset.originalWord = opt.word;
                btn.dataset.originalDef = opt.def;
                
                const wordSpan = document.createElement('span');
                wordSpan.className = 'word-label text-base sm:text-lg font-bold text-slate-800 dark:text-white';
                // Inflect all options with the suffix, then format case!
                const inflectedWord = applySuffixToWord(opt.word, suffix);
                wordSpan.innerText = formatWordBySetting(inflectedWord);
                btn.appendChild(wordSpan);
                
                const defSpan = document.createElement('span');
                defSpan.className = 'def-label text-xs sm:text-sm font-normal text-slate-500 dark:text-slate-400 hidden';
                defSpan.innerText = ' — ' + opt.def;
                btn.appendChild(defSpan);
                
                btn.onclick = (e) => { 
                    e.stopPropagation(); 
                    handleFillBlanksGuess(btn, opt, correctWord); 
                };
                mcqOptions.appendChild(btn);
            });
        }

        function handleFillBlanksGuess(selectedBtn, selectedWordObj, correctWordObj) {
            if (isAnswered) return;
            isAnswered = true;
            
            const isCorrect = (selectedWordObj.word === correctWordObj.word);
            addToLastSeen(correctWordObj, isCorrect);

            if (!isCorrect) {
                missedWordsDB[correctWordObj.word] = getWordIndex(correctWordObj);
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
                recordWordGameStatus(correctWordObj.word, 'bookmarked');
                if (isReviewMode) {
                    const tossed = appData.splice(currentIndex, 1)[0];
                    appData.push(tossed);
                    reviewTossPending = true;
                }
            } else if (isReviewMode && isCorrect) {
                delete missedWordsDB[correctWordObj.word];
                localStorage.setItem('greMissedWords', JSON.stringify(missedWordsDB));
                reviewCorrectCount++;
                recordWordGameStatus(correctWordObj.word, 'mastered');
            }

            // Save progress immediately on every answer so progress bar advances
            if (!isReviewMode) {
                completeWord(currentIndex);
                if (isCorrect) {
                    recordWordGameStatus(correctWordObj.word, 'mastered');
                    if (catSelect.value === 'Random') {
                        progressDB['RM_' + correctWordObj.word] = true;
                        localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                    }
                }
            }

            // Reveal definitions and color option buttons
            document.querySelectorAll('.option-btn').forEach(btn => {
                btn.disabled = true;
                btn.classList.remove('border-slate-200', 'dark:border-neutral-800', 'hover:border-primary-400', 'dark:hover:border-primary-500', 'hover:bg-primary-50', 'dark:hover:bg-slate-700', 'cursor-pointer', 'transition-all');
                btn.classList.add('cursor-default');
                
                const defLabel = btn.querySelector('.def-label');
                if (defLabel) defLabel.classList.remove('hidden');
                
                const originalWord = btn.dataset.originalWord.trim().toLowerCase();
                const correctWord = correctWordObj.word.trim().toLowerCase();
                const guessedWord = selectedWordObj.word.trim().toLowerCase();
                
                // Revert choices to base word according to settings
                const wordLabel = btn.querySelector('.word-label');
                if (wordLabel) {
                    wordLabel.innerText = formatWordBySetting(btn.dataset.originalWord);
                }
                
                if (originalWord === correctWord) {
                    btn.classList.add('border-emerald-500', 'dark:border-emerald-500', 'bg-emerald-50', 'dark:bg-emerald-900/30', 'text-emerald-900', 'dark:text-emerald-300');
                    if (wordLabel) wordLabel.classList.add('text-emerald-700', 'dark:text-emerald-300');
                } else if (originalWord === guessedWord && !isCorrect) {
                    btn.classList.add('border-red-500', 'dark:border-red-500', 'bg-red-50', 'dark:bg-red-900/30');
                    if (wordLabel) wordLabel.classList.add('text-red-700', 'dark:text-red-300');
                } else {
                    btn.classList.add('border-primary-400', 'dark:border-primary-500', 'opacity-60', 'dark:opacity-40', 'bg-slate-50', 'dark:bg-black');
                }
            });

            // Update the blank with the correct word, coloring only the root!
            const sentence = correctWordObj.long_example || correctWordObj.example;
            const match = getInflectedWordInfo(correctWordObj.word, sentence);
            
            if (match) {
                const root = match.text.substring(0, match.lcpLength);
                const suffix = match.text.substring(match.lcpLength);
                
                const colorClass = 'text-primary-600 dark:text-primary-400';
                const displayRoot = formatWordBySetting(root);
                const displaySuffix = formatWordBySetting(suffix);
                
                const filledHTML = `<span class="select-none mx-1">` +
                    `<strong class="${colorClass} font-bold">${displayRoot}</strong>` +
                    `<span class="text-slate-800 dark:text-white">${displaySuffix}</span>` +
                    `</span>`;
                    
                const beforeText = sentence.substring(0, match.index);
                const afterText = sentence.substring(match.index + match.length);
                
                document.getElementById('card-front-fillblanks').innerHTML = beforeText + filledHTML + afterText;
            }

            document.getElementById('next-btn').disabled = false;
            document.getElementById('pronounce-btn-front').classList.remove('hidden');
            
            // Auto-pronounce word if enabled (only once per card reveal, after guessing)
            const autoPronounce = localStorage.getItem('greAutoPronounce') === 'true';
            if (autoPronounce && !hasAutoPronouncedThisCard) {
                hasAutoPronouncedThisCard = true;
                pronounceWord();
            }
        }

        function nextWord() {
            if ('speechSynthesis' in window) window.speechSynthesis.cancel();
            if (reviewTossPending) {
                reviewTossPending = false;
                renderCard();
                return;
            }
            if (mode === 'matching') {
                let nextIdx = currentIndex + 1;
                while (nextIdx < appData.length && sessionMatchedIndices.has(nextIdx)) {
                    nextIdx++;
                }
                
                if (nextIdx < appData.length) {
                    currentIndex = nextIdx;
                    if (!isReviewMode && catSelect.value !== 'Random') {
                        const progressKey = `${catSelect.value}|${setSelect.value}`;
                        progressDB[progressKey] = currentIndex;
                        progressDB[progressKey + '_matched'] = Array.from(sessionMatchedIndices);
                        localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                    }
                    renderCard();
                } else {
                    if (!isReviewMode && catSelect.value !== 'Random') {
                        const progressKey = `${catSelect.value}|${setSelect.value}`;
                        progressDB[progressKey] = 'COMPLETED'; 
                        delete progressDB[progressKey + '_matched'];
                        localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                    }

                    isSessionComplete = true;
                    
                    document.getElementById('card-container-wrapper').classList.remove('hidden');
                    document.getElementById('matching-container').classList.add('hidden');
                    const fillblanksEl = document.getElementById('card-front-fillblanks');
                    fillblanksEl.classList.add('hidden');
                    fillblanksEl.innerHTML = '';
                    document.getElementById('study-screen').classList.remove('fillblanks-mode');
                    
                    const frontText = document.getElementById('card-front-word');
                    frontText.classList.remove('hidden');
                    const frontType = document.getElementById('card-front-type');
                    if (frontType) frontType.classList.add('hidden');
                    const flashcard = document.getElementById('flashcard');
                    
                    frontText.innerText = "🎉 Set Complete!";
                    frontText.classList.remove('text-slate-800', 'dark:text-white', 'capitalize', 'lowercase', 'uppercase');
                    frontText.classList.add('text-emerald-600', 'dark:text-emerald-400', 'normal-case');
                    
                    flashcard.classList.remove('cursor-pointer');
                    flashcard.classList.remove('flipped');
                    
                    document.getElementById('mcq-options').classList.add('hidden');
                    document.getElementById('flashcard-hint').classList.add('hidden');
                    
                    document.getElementById('pronounce-btn-front').classList.add('hidden');
                    document.getElementById('pronounce-btn-back').classList.add('hidden');
                    document.getElementById('example-btn-front').classList.add('hidden');
                    document.getElementById('example-btn-back').classList.add('hidden');
                    document.getElementById('card-front-example').classList.add('hidden');
                    document.getElementById('card-back-example').classList.add('hidden');
                    
                    hideNavControls();
                    document.getElementById('next-btn-container').classList.add('hidden');

                    const countdownContainer = document.getElementById('countdown-container');
                    const countdownBar = document.getElementById('countdown-bar');
                    const cardBottomDeco = document.getElementById('card-bottom-deco');
                    if (cardBottomDeco) cardBottomDeco.classList.add('hidden');
                    if (countdownContainer && countdownBar) {
                        countdownContainer.classList.remove('hidden');
                        countdownBar.style.transition = 'none';
                        countdownBar.style.width = '100%';
                        countdownBar.offsetHeight; // force reflow
                        setTimeout(() => {
                            countdownBar.style.transition = 'width 2.5s linear';
                            countdownBar.style.width = '0%';
                        }, 50);
                    }
                    
                    sessionEndTimeout = setTimeout(() => {
                        endSession();
                        frontText.classList.add('text-slate-800', 'dark:text-white');
                        frontText.classList.remove('text-emerald-600', 'dark:text-emerald-400', 'normal-case');
                        if (cardBottomDeco) cardBottomDeco.classList.remove('hidden');
                        if (countdownContainer && countdownBar) {
                            countdownContainer.classList.add('hidden');
                            countdownBar.style.transition = 'none';
                            countdownBar.style.width = '100%';
                        }
                    }, 2500);
                }

                return;
            }

            // Flashcard, MCQ, or Fill-blanks mode
            // completeWord is only needed for flashcard; MCQ/fillblanks call it in their guess handlers
            if (mode === 'flashcard') {
                completeWord(currentIndex);
            }
            
            let nextIdx;
            if (fillBlanksOrder && !isReviewMode) {
                // Follow the shuffled presentation order for fill-blanks
                // In review mode, skip this branch: splice/push toss operations
                // shift array elements, making fillBlanksOrder indices stale.
                fillBlanksPointer++;
                while (fillBlanksPointer < fillBlanksOrder.length && sessionMatchedIndices.has(fillBlanksOrder[fillBlanksPointer])) {
                    fillBlanksPointer++;
                }
                nextIdx = fillBlanksPointer < fillBlanksOrder.length ? fillBlanksOrder[fillBlanksPointer] : appData.length;
            } else {
                nextIdx = currentIndex + 1;
                while (nextIdx < appData.length && sessionMatchedIndices.has(nextIdx)) {
                    nextIdx++;
                }
            }
            
            if (nextIdx < appData.length) {
                currentIndex = nextIdx;
                renderCard();
            } else {
                if (!isReviewMode && catSelect.value !== 'Random') {
                    const progressKey = `${catSelect.value}|${setSelect.value}`;
                    progressDB[progressKey] = 'COMPLETED'; 
                    delete progressDB[progressKey + '_matched'];
                    localStorage.setItem('greProgressDB', JSON.stringify(progressDB));
                }

                isSessionComplete = true;
                const fillblanksEl = document.getElementById('card-front-fillblanks');
                fillblanksEl.classList.add('hidden');
                fillblanksEl.innerHTML = '';
                document.getElementById('study-screen').classList.remove('fillblanks-mode');
                const frontText = document.getElementById('card-front-word');
                frontText.classList.remove('hidden');
                const frontType = document.getElementById('card-front-type');
                if (frontType) frontType.classList.add('hidden');
                const flashcard = document.getElementById('flashcard');
                
                frontText.innerText = "🎉 Set Complete!";
                frontText.classList.remove('text-slate-800', 'dark:text-white', 'capitalize', 'lowercase', 'uppercase');
                frontText.classList.add('text-emerald-600', 'dark:text-emerald-400', 'normal-case');
                
                flashcard.classList.remove('cursor-pointer');
                flashcard.classList.remove('flipped');
                
                document.getElementById('mcq-options').classList.add('hidden');
                document.getElementById('flashcard-hint').classList.add('hidden');
                
                document.getElementById('pronounce-btn-front').classList.add('hidden');
                document.getElementById('pronounce-btn-back').classList.add('hidden');
                document.getElementById('example-btn-front').classList.add('hidden');
                document.getElementById('example-btn-back').classList.add('hidden');
                document.getElementById('card-front-example').classList.add('hidden');
                document.getElementById('card-back-example').classList.add('hidden');
                
                // FIX: Hide nav controls properly at end screen
                hideNavControls();
                document.getElementById('next-btn-container').classList.add('hidden');

                // Trigger countdown animation
                const countdownContainer = document.getElementById('countdown-container');
                const countdownBar = document.getElementById('countdown-bar');
                const cardBottomDeco = document.getElementById('card-bottom-deco');
                if (cardBottomDeco) cardBottomDeco.classList.add('hidden');
                if (countdownContainer && countdownBar) {
                    countdownContainer.classList.remove('hidden');
                    countdownBar.style.transition = 'none';
                    countdownBar.style.width = '100%';
                    countdownBar.offsetHeight; // force reflow
                    setTimeout(() => {
                        countdownBar.style.transition = 'width 2.5s linear';
                        countdownBar.style.width = '0%';
                    }, 50);
                }
                
                sessionEndTimeout = setTimeout(() => {
                    endSession();
                    frontText.classList.add('text-slate-800', 'dark:text-white');
                    frontText.classList.remove('text-emerald-600', 'dark:text-emerald-400', 'normal-case');
                    if (cardBottomDeco) cardBottomDeco.classList.remove('hidden');
                    if (countdownContainer && countdownBar) {
                        countdownContainer.classList.add('hidden');
                        countdownBar.style.transition = 'none';
                        countdownBar.style.width = '100%';
                    }
                }, 2500);
            }
        }
        if ('serviceWorker' in navigator) {
            window.addEventListener('load', () => {
                navigator.serviceWorker.register('sw.js').then(registration => {
                    console.log('ServiceWorker registered with scope:', registration.scope);
                }).catch(error => {
                    console.log('ServiceWorker registration failed:', error);
                });
            });
        }

        // Completely block zoom on mobile
        document.addEventListener('touchstart', function(e) {
            if (e.touches.length > 1) e.preventDefault();
        }, { passive: false });

        document.addEventListener('gesturestart', function(e) {
            e.preventDefault();
        }, { passive: false });

        let lastTouchEnd = 0;
        document.addEventListener('touchend', function(e) {
            const now = Date.now();
            if (now - lastTouchEnd <= 300) {
                e.preventDefault();
            }
            lastTouchEnd = now;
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
                const touchX = e.touches[0].clientX;
                const touchY = e.touches[0].clientY;
                const diffX = touchX - touchStartX;
                const diffY = touchY - touchStartY;

                // If the touch started near the left or right edges (within 30px) and is a horizontal swipe
                if ((touchStartX < 30 || touchStartX > window.innerWidth - 30) && Math.abs(diffX) > Math.abs(diffY)) {
                    e.preventDefault();
                }
            }
        }, { passive: false });

        document.addEventListener('DOMContentLoaded', () => {
            initHapticOverlays();
        });
        if (document.readyState !== 'loading') {
            initHapticOverlays();
        }