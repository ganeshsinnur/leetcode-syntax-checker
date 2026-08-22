// MAIN-world script: runs in the page's own JS context, so it can see
// window.monaco directly. It cannot call chrome.runtime.* (isolated-world
// only), so it talks to content.js via window.postMessage.
(function () {
  const MARKER_OWNER = 'leetcode-syntax-linter';
  const DEBOUNCE_MS = 400;

  // LeetCode's Monaco language ids -> our tree-sitter grammar keys.
  const LANGUAGE_MAP = {
    python: 'python',
    python3: 'python',
    java: 'java',
    cpp: 'cpp',
    'c++': 'cpp',
    mysql: 'sql',
    mssql: 'sql',
    oraclesql: 'sql',
  };

  let requestCounter = 0;
  const pendingRequests = new Map();

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== 'LEETCODE_LINT_RESPONSE') return;

    const resolve = pendingRequests.get(data.requestId);
    if (!resolve) return;
    pendingRequests.delete(data.requestId);
    resolve(data.errors || []);
  });

  function requestLint(code, language) {
    const requestId = `lint-${Date.now()}-${requestCounter++}`;
    return new Promise((resolve) => {
      pendingRequests.set(requestId, resolve);
      window.postMessage({ type: 'LEETCODE_LINT_REQUEST', requestId, code, language }, '*');
    });
  }

  function waitForMonaco() {
    return new Promise((resolve) => {
      if (window.monaco && window.monaco.editor) {
        resolve(window.monaco);
        return;
      }
      const interval = setInterval(() => {
        if (window.monaco && window.monaco.editor) {
          clearInterval(interval);
          resolve(window.monaco);
        }
      }, 300);
    });
  }

  function detectLanguage(model) {
    const rawId = typeof model.getLanguageId === 'function' ? model.getLanguageId() : model.getModeId();
    return LANGUAGE_MAP[(rawId || '').toLowerCase()] || null;
  }

  function makeDebounced(fn, ms) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), ms);
    };
  }

  async function lintModel(monaco, model) {
    const language = detectLanguage(model);
    if (!language) {
      monaco.editor.setModelMarkers(model, MARKER_OWNER, []);
      return;
    }

    const code = model.getValue();
    const errors = await requestLint(code, language);

    // The model (or its editor) may have been torn down while we awaited.
    if (model.isDisposed()) return;
    monaco.editor.setModelMarkers(model, MARKER_OWNER, errors);
  }

  function attachToModel(monaco, model) {
    const scheduleLint = makeDebounced(() => lintModel(monaco, model), DEBOUNCE_MS);
    scheduleLint();
    const disposable = model.onDidChangeContent(scheduleLint);
    model.onWillDispose(() => disposable.dispose());
  }

  async function main() {
    const monaco = await waitForMonaco();
    const trackedModels = new WeakSet();

    function trackModel(model) {
      if (trackedModels.has(model)) return;
      trackedModels.add(model);
      attachToModel(monaco, model);
    }

    monaco.editor.getModels().forEach(trackModel);
    monaco.editor.onDidCreateModel(trackModel);
  }

  main();
})();
