// >>> YOGAI-VOICE-HOOK START (optional voice control; delete this whole block to disable it) >>>
window.YogaiVoiceAPI = {
  // --- practice ---
  inPractice: () => activeScreenId() === "practice-screen",
  startDaily: () => { const p = getTodayPlan(); if (!p || !p.steps.length) return false; startTodayPractice(); },
  stop: () => window.stopPractice(),
  // Skip / previous work in single-pose practice only for now (routines need a core-loop change).
  skip: () => { if (practiceMode !== "single") return false; window.stepPose(1); },
  previous: () => { if (practiceMode !== "single") return false; window.stepPose(-1); },
  currentPose: () => { const name = getCurrentExerciseName(); return { name, info: name ? POSE_INFO[name] : null }; },
  currentStep: () => {
    const name = getCurrentExerciseName(); if (!name) return null;
    return practiceMode === "sequence" ? { name, step: sequenceIndex + 1, total: sequenceSteps.length } : { name };
  },
  adjustHold: (d) => {
    const box = document.getElementById("hold-mode-controls");
    if (!box || box.style.display === "none") return false;
    window.adjustTimer(d); return holdSecondsTarget;
  },
  resetCounter: () => {
    const box = document.getElementById("counter-mode-controls");
    if (!box || box.style.display === "none") return false;
    window.resetCounter();
  },
  repCount: () => {
    const box = document.getElementById("counter-mode-controls");
    return (!box || box.style.display === "none") ? false : counterCount;
  },
  // --- screens ---
  screen: () => activeScreenId(),
  goHome: () => window.goToScreen("home"),
  showProgress: () => window.showProgressScreen(),
  showHistory: () => window.showHistoryScreen(),
  showSettings: () => window.showSettings(),
  showPreferences: () => window.showPersonalizeScreen(false),
  showMeditation: () => window.showMeditation(),
  showLearn: () => window.showLearnList(),
  showChat: () => window.showChat(),
  showMessages: () => window.showMessages(),
  showFavorites: () => window.showFavoritesScreen(),
  showAccount: () => window.showAccountScreen(),
  endMeditation: () => { if (window.endMeditation) window.endMeditation(); },
  // --- your data, for spoken answers ---
  isLoggedIn: () => !!authUser,
  dataReady: () => !!(userData && userData.loaded && userData.available),
  getSessions: () => userData.sessions,
  today: () => todayStr(),
  getStats: () => computeStats(userData.sessions, todayStr()),
  sessionTitle: (s) => sessionTitle(s),
  relDay: (d, t) => relDay(d, t),
  // --- Gemini (chat Worker) and AI voice ---
  workerUrl: WORKER_URL,
  ttsUrl: WORKER_URL.replace("/api/chat", "/api/tts"),
  systemPrompt: () => currentSystemPrompt,
  appContext: () => buildAppContext(),
};
import("./voice/voice-ui.mjs").then((m) => m.mountVoice(window.YogaiVoiceAPI)).catch((e) => console.warn("Voice control not loaded:", e));
// <<< YOGAI-VOICE-HOOK END <<<
