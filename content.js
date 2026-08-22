// Isolated-world bridge: relays lint requests from inject.js (MAIN world,
// can't call chrome.runtime.*) to the background service worker and back.

window.addEventListener('message', (event) => {
  if (event.source !== window) return;

  const data = event.data;
  if (!data || data.type !== 'LEETCODE_LINT_REQUEST') return;

  chrome.runtime.sendMessage(
    {
      type: 'LEETCODE_LINT_REQUEST',
      requestId: data.requestId,
      code: data.code,
      language: data.language,
    },
    (response) => {
      if (chrome.runtime.lastError) {
        console.warn('[LeetCode Linter] background message failed:', chrome.runtime.lastError.message);
        window.postMessage(
          { type: 'LEETCODE_LINT_RESPONSE', requestId: data.requestId, errors: [] },
          '*'
        );
        return;
      }
      window.postMessage(response, '*');
    }
  );
});
